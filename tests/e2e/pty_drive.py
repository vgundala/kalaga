#!/usr/bin/env python3
"""PTY driver for Kalaga real-agent E2E regression.

Spawns `node <kala> <args…>` under a PTY, navigates common vendor trust
prompts, auto-approves Antigravity file/run, Claude Bash confirmation menus,
Grok Build permission / folder-trust cards, Codex folder-trust menus, plus Pi project-trust selectors,
optionally forces /exit after --post-path-grace-secs once wait-paths exist,
sends an exit, and answers Kalaga's clean-exit stay menu.

Exit codes:
  0  child exited; transcript + state left for the shell harness to assert
  1  usage / env error
  2  timed out (child killed)
  6  limit/quota captured but Kalaga did not hand off within --limit-response-secs
"""
from __future__ import annotations

import argparse
import os
import re
import select
import signal
import struct
import sys
import time

try:
    import fcntl
    import pty
    import termios
except ImportError:  # Windows: pattern tests import helpers without driving a POSIX PTY
    fcntl = None  # type: ignore[assignment]
    pty = None  # type: ignore[assignment]
    termios = None  # type: ignore[assignment]

CSI_RE = re.compile(r"\x1b\[[0-9;?<=>!]*[A-Za-z]|\x1b\].*?(?:\x07|\x1b\\)|\x1b.")
# Recent PTY bytes used for trust menus (avoid stale scrollback from kalaga stderr).
TRUST_SCREEN_BYTES = 4500
APPROVAL_SCREEN_BYTES = 12000
HIGHLIGHT_LINE_RE = re.compile(r"^[ \t]*[❯>*]\s*(.+)$", re.MULTILINE)

# Generic vendor limit / quota snippets (aligned with LedgerLite live validation harness).
LIMIT_STRESS_SNIPPETS = (
    "limit hit",
    "quota limit",
    "quota exceeded",
    "usage limit",
    "google ai pro quota",
    "antigravity cli quota",
    "rate limit reached",
    "out of quota",
    "insufficient_quota",
    "you've reached your",
    "quota resets",
)


def limit_bail_pending(plain: str) -> bool:
    """Hard vendor quota UI — not inline warnings while the agent is still working."""
    if agy_quota_limit_pending(plain):
        return True
    t = plain.lower()
    if "limit hit —" in t or "limit hit -" in t:
        return True
    if "usage limit reached" in t and "resets in" in t:
        return True
    if "5-hour session limit" in t:
        return True
    return False


def kalaga_handoff_launch_seen(plain_tail: str) -> bool:
    t = plain_tail.lower()
    return "kalaga → launching" in t or "kalaga: launching" in t


def strip_ansi(raw: bytes | str) -> str:
    text = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else raw
    text = CSI_RE.sub(" ", text)
    return re.sub(r"[ \t]+", " ", text)


def set_winsize(fd: int, rows: int = 40, cols: int = 120) -> None:
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def reply_term_queries(fd: int, raw: bytes) -> bool:
    replied = False
    if b"\x1b[c" in raw or b"\x1b[0c" in raw:
        os.write(fd, b"\x1b[?1;2c")
        replied = True
    if b"\x1b[>0q" in raw:
        os.write(fd, b"\x1bP>|pty_drive\x1b\\")
        replied = True
    if b"\x1b[?u" in raw:
        os.write(fd, b"\x1b[?0u")
        replied = True
    return replied


def claude_bash_approval_pending(plain_tail: str) -> bool:
    """Claude Code asks before Bash(rm …) and similar when rules require confirmation."""
    t = plain_tail.lower()
    if "do you want to proceed" in t and ("1. yes" in t or "yes" in t and "2. no" in t):
        return True
    if "bash command" in t and "want to proceed" in t:
        return True
    return False


def agy_quota_limit_pending(plain_tail: str) -> bool:
    """Antigravity billing quota modal — blocks until user picks upgrade / switch / wait."""
    t = plain_tail.lower()
    if "antigravity cli quota limit reached" in t:
        return True
    if "quota limit reached" in t and "google ai pro" in t:
        return True
    if "reached your google ai pro quota limit" in t:
        return True
    if "switch model" in t and "continue with another available model" in t:
        return True
    return False


def agy_approval_pending(plain_tail: str) -> bool:
    """Antigravity CLI blocks on human approval before writing files or running commands."""
    t = plain_tail.lower()
    if "allow creation of this file" in t or "allow edit of this file" in t:
        return True
    if "allow execution" in t and "deny" in t:
        return True
    if "needs you" in t and (
        "allow creation" in t
        or "deny creation" in t
        or "allow edit" in t
        or "deny edit" in t
    ):
        return True
    if "yes, allow creation" in t and "deny creation" in t:
        return True
    return False


def codex_startup_gate_pending(plain_tail: str) -> str | None:
    """Codex prompts before the main TUI (TERM warning, CLI update nag)."""
    t = plain_tail.lower()
    if "continue anyway?" in t and ("[y/n]" in t or "y/n" in t):
        return "continue"
    if "update to the latest version" in t or "update to latest version" in t:
        return "decline-update"
    if "new version" in t and "codex" in t and "update" in t:
        return "decline-update"
    if "upgrade codex" in t or "update codex cli" in t:
        return "decline-update"
    return None


def codex_folder_trust_pending(plain_tail: str) -> bool:
    """OpenAI Codex folder-trust menu (numbered Trust and continue / Agent Command Center)."""
    t = plain_tail.lower()
    if "trust and continue" in t and "agent command center" in t:
        return True
    if "trust this folder?" in t and "codex can read" in t:
        return True
    if "folder access" in t and "trust this folder" in t and "openai codex" in t:
        return True
    return False


def claude_folder_trust_pending(plain_tail: str) -> bool:
    """Claude Code workspace trust on a folder it has not accepted yet."""
    t = plain_tail.lower()
    if codex_folder_trust_pending(t):
        return False
    if "trust this folder?" in t:
        return True
    if "yes, i trust this folder" in t and "no, exit" in t:
        return True
    if "files here can run code without asking" in t and "trust this folder" in t:
        return True
    if "didn't start because this folder isn't trusted" in t:
        return True
    return False


def screen_plain(out: bytearray, n: int) -> str:
    return strip_ansi(bytes(out[-n:])).lower()


def trust_menu_highlight(plain_tail: str) -> str | None:
    """Return 'yes' | 'no' when a trust menu row is highlighted (❯/>/*)."""
    hits: list[tuple[int, str]] = []
    for m in HIGHLIGHT_LINE_RE.finditer(plain_tail):
        label = m.group(1).strip().lower()
        if label.startswith("no"):
            hits.append((m.start(), "no"))
        elif label.startswith("yes") or "trust" in label:
            hits.append((m.start(), "yes"))
        else:
            hits.append((m.start(), "unknown"))
    if not hits:
        return None
    return hits[-1][1]


def vendor_folder_trust_pending(plain_tail: str) -> bool:
    """Shared vendor folder-trust choosers (agy, Claude Code, Grok Build)."""
    t = plain_tail.lower()
    if codex_folder_trust_pending(t):
        return False
    if claude_folder_trust_pending(t):
        return True
    if "trust the contents of this project" in t:
        return True
    if "trust the contents of this directory" in t:
        return True
    if "trust this folder?" in t:
        return True
    if "quick safety check" in t or "is this a project you created" in t:
        return True
    # Require menu chrome, not bare prose mentioning trust.
    if "trust this folder" in t and ("enter to confirm" in t or "navigate" in t or "❯" in plain_tail or ">" in plain_tail):
        return True
    return False


def vendor_trust_plan(plain_tail: str) -> tuple[str, bool]:
    """Return (action_label, needs_down_enter) for a visible vendor trust menu."""
    hl = trust_menu_highlight(plain_tail)
    if hl == "yes":
        return ("vendor-trust-enter-yes", False)
    if hl == "no":
        return ("vendor-trust-down-enter", True)
    if claude_folder_trust_pending(plain_tail):
        return ("vendor-trust-claude-default", True)
    return ("vendor-trust-enter-yes", False)


def grok_folder_trust_pending(plain_tail: str) -> bool:
    """Grok Build folder-trust gate (project hooks, MCP, skills) before automation runs."""
    t = plain_tail.lower()
    if vendor_folder_trust_pending(t):
        return False
    if "folder trust" in t:
        return True
    if "hooks-trust" in t or "/hooks-trust" in t:
        return True
    if "trust this project" in t and "hook" in t:
        return True
    if "not trusted" in t and ("hook" in t or "mcp" in t or ".grok" in t):
        return True
    if ".grok" in t and "trust" in t and ("folder" in t or "project" in t):
        return True
    return False


def grok_handoff_approval_pending(plain_tail: str) -> bool:
    """Grok Build FEAT-014 pause: proposed next_step needs approval before work."""
    t = plain_tail.lower()
    if "approve that" in t and "next_step" in t:
        return True
    if "proposed next_step" in t:
        return True
    if "different next_step" in t and "change direction" in t:
        return True
    if "accept suggestion" in t and "next_step" in t:
        return True
    return False


def grok_permission_pending(plain_tail: str) -> bool:
    """Grok Build tool permission card (auto-review escalate, ask rules, hook ask)."""
    t = plain_tail.lower()
    if "allow once" in t and "reject once" in t:
        return True
    if "yes, proceed" in t and ("reject once" in t or "allow once" in t):
        return True
    if "permission mode:" in t and ("allow once" in t or "yes, proceed" in t):
        return True
    if "auto-review blocked" in t or "auto mode blocked" in t:
        return True
    if "permission rule asks" in t and ("yes, proceed" in t or "allow once" in t):
        return True
    if "allow edits in this folder" in t and "memory" in t:
        return True
    return False


def pi_project_trust_pending(plain_tail: str) -> bool:
    """Pi Coding Agent project-trust select (protected .pi resources / extensions)."""
    t = plain_tail.lower()
    if "trust project folder" in t:
        return True
    if "load .pi settings" in t and "resources" in t:
        return True
    if "execute project extensions" in t and "trust" in t:
        return True
    if "do not trust" in t and ("trust (this session only)" in t or "trust parent folder" in t):
        return True
    return False


def main() -> int:
    ap = argparse.ArgumentParser(description="PTY-drive a Kalaga invocation")
    ap.add_argument("--kala", required=True)
    ap.add_argument("--cwd", required=True)
    ap.add_argument("--timeout", type=float, default=90.0)
    ap.add_argument("--log", default="")
    ap.add_argument("--agent-exit", default="/exit")
    ap.add_argument(
        "--wait-path",
        action="append",
        default=[],
        help="Relative path(s) under --cwd; delay /exit until each exists (or timeout)",
    )
    ap.add_argument(
        "--min-work-secs",
        type=float,
        default=0.0,
        help="After ready, wait at least this many seconds before /exit",
    )
    ap.add_argument(
        "--idle-secs",
        type=float,
        default=0.0,
        help="After wait-paths exist, wait until PTY output is quiet for N secs so the turn finishes",
    )
    ap.add_argument(
        "--post-path-grace-secs",
        type=float,
        default=0.0,
        help="After all wait-paths exist (and min-work-secs), force /exit once this many seconds "
        "have passed even if the TUI keeps animating (0 = disabled)",
    )
    ap.add_argument(
        "--pick-agent",
        default="",
        help="Agent key to select from Kalaga's continue/start picker (e.g. grok)",
    )
    ap.add_argument(
        "--kala-handoff-on-exit",
        action="store_true",
        help="After an agent exits, pick [1] on Kalaga's 'hand off, or stay?' when milestone wait-paths are still missing (do not press Enter/stay).",
    )
    ap.add_argument(
        "--limit-response-secs",
        type=float,
        default=0.0,
        help="After limit/quota text appears, Ctrl+C the agent and fail if Kalaga does not launch a handoff within N seconds.",
    )
    ap.add_argument("kala_args", nargs=argparse.REMAINDER)
    args = ap.parse_args()
    wait_paths = [os.path.join(args.cwd, p) for p in (args.wait_path or [])]
    ready_since: float | None = None

    def milestone_paths_missing() -> bool:
        if not wait_paths:
            return False
        for p in wait_paths:
            try:
                if os.path.getsize(p) <= 0:
                    return True
            except OSError:
                return True
        return False
    # argparse.REMAINDER keeps a leading "--"; callers may also pass one.
    # Strip every leading "--" so we never invoke bare `kala` (which is doStart).
    kala_args = list(args.kala_args)
    while kala_args and kala_args[0] == "--":
        kala_args = kala_args[1:]
    if not kala_args:
        print("pty_drive: missing kala args after --", file=sys.stderr)
        return 1
    print(f"pty_drive: exec node {args.kala} {' '.join(kala_args)}", flush=True)

    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(args.cwd)
        os.environ["TERM"] = "xterm-256color"
        os.environ["COLORTERM"] = "truecolor"
        os.execvp("node", ["node", args.kala, *kala_args])

    set_winsize(fd)
    deadline = time.time() + args.timeout
    out = bytearray()
    phase = "boot"  # boot → trust → ready → working → exiting → stay → done
    last_action = 0.0
    last_rx = time.time()
    paths_logged = False
    paths_satisfied_since: float | None = None
    queries_done = False
    pick_done = False
    kala_trust_done = False
    child_code: int | None = None
    limit_bail_at: float | None = None
    limit_bail_clicks = 0
    handoff_menu_acked = False
    trust_clicks = 0
    agy_approve_clicks = 0
    claude_bash_clicks = 0
    grok_folder_clicks = 0
    grok_perm_clicks = 0
    grok_handoff_clicks = 0
    pi_trust_clicks = 0
    codex_trust_clicks = 0
    codex_gate_clicks = 0
    last_vendor_trust_act = 0.0

    def act(label: str, payload: bytes) -> None:
        nonlocal last_action
        os.write(fd, payload)
        last_action = time.time()
        print(f"pty_drive: ACTION {label} phase={phase}", flush=True)

    def recent_plain(n: int = 4096) -> str:
        return strip_ansi(bytes(out[-n:])).lower()

    def wait_paths_ready() -> bool:
        for p in wait_paths:
            try:
                if os.path.getsize(p) <= 0:
                    return False
            except OSError:
                return False
        return True

    def work_done() -> bool:
        nonlocal ready_since, paths_logged, paths_satisfied_since
        if ready_since is None:
            ready_since = time.time()
            print("pty_drive: working (waiting for paths / min-work-secs)", flush=True)
        if args.min_work_secs and (time.time() - ready_since) < args.min_work_secs:
            return False
        if wait_paths:
            if not wait_paths_ready():
                return False
            if not paths_logged:
                paths_logged = True
                paths_satisfied_since = time.time()
                print(f"pty_drive: wait-path satisfied: {wait_paths}", flush=True)
            if args.post_path_grace_secs and paths_satisfied_since is not None:
                grace_elapsed = time.time() - paths_satisfied_since
                if grace_elapsed >= args.post_path_grace_secs:
                    print(
                        f"pty_drive: post-path grace elapsed ({grace_elapsed:.0f}s) → exit",
                        flush=True,
                    )
                    return True
            if args.idle_secs and (time.time() - last_rx) < args.idle_secs:
                return False
            return True
        if args.idle_secs and (time.time() - last_rx) < args.idle_secs:
            return False
        return True

    try:
        while time.time() < deadline:
            r, _, _ = select.select([fd], [], [], 0.35)
            if fd in r:
                try:
                    chunk = os.read(fd, 16384)
                except OSError:
                    break
                if not chunk:
                    break
                out.extend(chunk)
                last_rx = time.time()
                if not queries_done and len(out) > 200:
                    if reply_term_queries(fd, bytes(out)):
                        last_action = time.time()
                    queries_done = True

            now = time.time()
            if now - last_action < 1.2:
                w = os.waitpid(pid, os.WNOHANG)
                if w[0] == pid:
                    child_code = w[1] >> 8
                    break
                continue

            tail = recent_plain()
            menu_tail = recent_plain(2200)

            if kalaga_handoff_launch_seen(tail):
                handoff_menu_acked = False
                if limit_bail_at is not None:
                    print("pty_drive: Kalaga handoff response seen after limit capture", flush=True)
                    limit_bail_at = None

            if limit_bail_at is not None and args.limit_response_secs > 0 and milestone_paths_missing():
                if "press ctrl+c again to exit" in tail and limit_bail_clicks < 4:
                    limit_bail_clicks += 1
                    act("limit-bail-ctrl-c-again", b"\x03")
                    continue
                if time.time() - limit_bail_at > args.limit_response_secs:
                    print(
                        "pty_drive: FAIL limit/quota captured; no Kalaga handoff within "
                        f"{args.limit_response_secs}s",
                        flush=True,
                    )
                    return 6

            # --- Kalaga "hand off, or stay?" — press 1 once, wait for launch (not Enter/stay) ---
            if (
                args.kala_handoff_on_exit
                and milestone_paths_missing()
                and not handoff_menu_acked
                and "hand off, or stay" in menu_tail
                and "[1]" in menu_tail
                and "staying put" not in menu_tail
                and "nothing launched" not in menu_tail
            ):
                act("kala-handoff-pick-1", b"1")
                handoff_menu_acked = True
                kala_trust_done = False
                if limit_bail_at is None:
                    limit_bail_at = time.time()
                    deadline = min(deadline, limit_bail_at + args.limit_response_secs + 120.0)
                phase = "boot"
                ready_since = None
                trust_clicks = 0
                agy_approve_clicks = 0
                claude_bash_clicks = 0
                grok_perm_clicks = 0
                grok_handoff_clicks = 0
                pi_trust_clicks = 0
                codex_trust_clicks = 0
                continue

            # --- Kalaga startup / recover picker ---
            if args.pick_agent and not pick_done and phase == "boot" and (
                "continue on" in tail or "start with" in tail
            ):
                m = re.search(rf"\[(\d+)\]\s+{re.escape(args.pick_agent.lower())}\b", tail)
                if m:
                    pick_done = True
                    act(f"kala-pick-{args.pick_agent}", m.group(1).encode())
                    continue

            # --- Kalaga path trust (gates vendor --trust / --approve on grant) ---
            if not kala_trust_done and phase in ("boot", "trust") and (
                "kalaga path trust" in tail or "trust this directory for kalaga" in tail
            ):
                kala_trust_done = True
                phase = "trust"
                act("kala-trust-y", b"y")
                continue

            # --- Codex startup gates (TERM warning, update nag) before trust/TUI ---
            if codex_gate_clicks < 8 and phase in ("boot", "trust", "ready"):
                gate_tail = screen_plain(out, APPROVAL_SCREEN_BYTES)
                gate = codex_startup_gate_pending(gate_tail)
                if gate == "continue":
                    codex_gate_clicks += 1
                    act("codex-continue-y", b"y\r")
                    continue
                if gate == "decline-update":
                    codex_gate_clicks += 1
                    if "not now" in gate_tail.lower() or "skip" in gate_tail.lower():
                        act("codex-update-skip-enter", b"\r")
                    else:
                        act("codex-update-n", b"n\r")
                    continue

            # --- Codex folder trust (before Claude-style vendor handler — same question text) ---
            if codex_trust_clicks < 12 and phase in ("boot", "trust", "ready"):
                codex_tail = screen_plain(out, TRUST_SCREEN_BYTES)
                if codex_folder_trust_pending(codex_tail):
                    codex_trust_clicks += 1
                    phase = "trust"
                    hl = trust_menu_highlight(codex_tail)
                    back_highlighted = (
                        re.search(r"^[ \t]*[❯>*]\s*2\.\s*back", codex_tail, re.MULTILINE)
                        or "› 2. back" in codex_tail
                    )
                    if hl == "no" or back_highlighted:
                        act("codex-trust-up-enter", b"\x1b[A\r")
                    else:
                        act("codex-trust-enter", b"\r")
                    last_vendor_trust_act = time.time()
                    continue

            # --- Vendor / Claude / agy workspace trust (screen tail only; before Grok) ---
            trust_screen = screen_plain(out, TRUST_SCREEN_BYTES)
            if (
                phase in ("boot", "trust", "ready")
                and trust_clicks < 8
                and now - last_vendor_trust_act > 1.5
                and vendor_folder_trust_pending(trust_screen)
            ):
                phase = "trust"
                trust_clicks += 1
                label, down_enter = vendor_trust_plan(trust_screen)
                if down_enter:
                    time.sleep(0.5)
                    act("vendor-trust-down", b"\x1b[B")
                    time.sleep(0.6)
                    act("vendor-trust-enter", b"\r")
                    last_vendor_trust_act = time.time()
                    print(f"pty_drive: {label}", flush=True)
                else:
                    act(label, b"\r")
                    last_vendor_trust_act = time.time()
                continue

            # --- Grok Build folder trust (hooks / MCP gate; complements --trust) ---
            if grok_folder_clicks < 20 and phase in ("boot", "trust", "ready"):
                grok_tail = screen_plain(out, TRUST_SCREEN_BYTES)
                if grok_folder_trust_pending(grok_tail):
                    grok_folder_clicks += 1
                    phase = "trust"
                    if "yes, proceed" in grok_tail:
                        act("grok-folder-trust-yes-proceed", b"\r")
                    else:
                        act("grok-folder-trust-enter", b"\r")
                    continue

            # Advance out of trust once the chooser leaves the recent screen
            if phase == "trust":
                trust_screen = screen_plain(out, TRUST_SCREEN_BYTES)
                signing_in = "signing in" in trust_screen and vendor_folder_trust_pending(trust_screen)
                if (
                    not signing_in
                    and not vendor_folder_trust_pending(trust_screen)
                    and not grok_folder_trust_pending(trust_screen)
                    and not codex_folder_trust_pending(trust_screen)
                ):
                    phase = "ready"
                    print("pty_drive: trust screen cleared → ready", flush=True)

            # --- Ready → working → exit when wait conditions met ---
            ready_hints = (
                "escape to interrupt",
                "esc to interrupt",
                "shift+tab",
                "type a message",
                "ask anything",
                "auto ·",
                "composer",
                "╭─",
                "generating",
                "thinking",
                "inferring",
                "? for shortcuts",
                "orchestrator",
                "thought for",
                "ask codex to do anything",
                "openai codex",
            )
            if phase in ("boot", "ready") and any(h in tail for h in ready_hints):
                phase = "working"
                ready_since = time.time()
                print("pty_drive: agent UI ready → working", flush=True)
                continue

            # boot with lots of output and no trust → treat as ready/working
            if phase == "boot" and len(out) > 5000 and "trust" not in tail:
                phase = "working"
                ready_since = time.time()

            # --- Vendor limit/quota in the TUI: stop the agent; Kalaga should hand off ---
            if (
                limit_bail_at is None
                and args.limit_response_secs > 0
                and phase in ("boot", "trust", "ready", "working", "exiting")
            ):
                lim_tail = screen_plain(out, APPROVAL_SCREEN_BYTES)
                if limit_bail_pending(lim_tail):
                    act("limit-bail-ctrl-c", b"\x03")
                    limit_bail_clicks += 1
                    phase = "exiting"
                    print(
                        "pty_drive: limit/quota modal — Ctrl+C agent until Kalaga handoff menu",
                        flush=True,
                    )
                    continue

            # --- Antigravity (agy) write/run approval ("needs you") ---
            if agy_approve_clicks < 50 and phase in ("boot", "trust", "ready", "working"):
                approval_tail = screen_plain(out, APPROVAL_SCREEN_BYTES)
                if agy_approval_pending(approval_tail):
                    agy_approve_clicks += 1
                    if phase in ("boot", "ready"):
                        phase = "working"
                    if ready_since is None:
                        ready_since = time.time()
                    act("agy-approve-enter", b"\r")
                    continue

            # --- Claude Code Bash(rule) confirmation ---
            if claude_bash_clicks < 40 and phase in ("boot", "trust", "ready", "working"):
                bash_tail = screen_plain(out, APPROVAL_SCREEN_BYTES)
                if claude_bash_approval_pending(bash_tail):
                    claude_bash_clicks += 1
                    if phase in ("boot", "ready"):
                        phase = "working"
                    if ready_since is None:
                        ready_since = time.time()
                    act("claude-bash-approve", b"\r")
                    continue

            # --- Grok handoff next_step approval (Composer pause after Kalaga inject) ---
            if grok_handoff_clicks < 30 and phase in ("boot", "trust", "ready", "working"):
                handoff_tail = screen_plain(out, APPROVAL_SCREEN_BYTES)
                if grok_handoff_approval_pending(handoff_tail):
                    grok_handoff_clicks += 1
                    if phase in ("boot", "ready"):
                        phase = "working"
                    if ready_since is None:
                        ready_since = time.time()
                    # Accept suggested "Yes…" / proposed next_step, then confirm.
                    if "accept suggestion" in handoff_tail.lower():
                        act("grok-handoff-tab", b"\t")
                        time.sleep(0.15)
                    act("grok-handoff-enter", b"\r")
                    continue

            # --- Grok Build permission card (shell/edit/MCP under auto-review) ---
            if grok_perm_clicks < 60 and phase in ("boot", "trust", "ready", "working"):
                grok_perm_tail = screen_plain(out, APPROVAL_SCREEN_BYTES)
                if grok_permission_pending(grok_perm_tail):
                    grok_perm_clicks += 1
                    if phase in ("boot", "ready"):
                        phase = "working"
                    if ready_since is None:
                        ready_since = time.time()
                    act("grok-permission-approve", b"\r")
                    continue

            # --- Pi project trust (.pi/extensions; Kalaga passes --approve when path grant exists) ---
            if pi_trust_clicks < 15 and phase in ("boot", "trust", "ready", "working"):
                pi_tail = screen_plain(out, TRUST_SCREEN_BYTES)
                if pi_project_trust_pending(pi_tail):
                    pi_trust_clicks += 1
                    if phase in ("boot", "ready"):
                        phase = "working"
                    if ready_since is None:
                        ready_since = time.time()
                    # Default highlight is "Trust" — Enter confirms.
                    act("pi-project-trust-enter", b"\r")
                    continue

            if phase == "working":
                # Exit only when all wait-paths exist (and idle/min timers met).
                # Do not force /exit near the deadline while files are still missing —
                # that leaves the agent "interrupted" and files only in the TUI preview.
                if work_done():
                    phase = "exiting"
                    time.sleep(0.5)
                    # Clear input line first (Ctrl+U) so stray bytes never prefix /exit
                    act("line-clear", b"\x15")
                    time.sleep(0.2)
                    act(f"agent-exit:{args.agent_exit}", args.agent_exit.encode() + b"\r")
                    time.sleep(0.6)
                    act("agent-exit-confirm", b"\r")
                continue

            # Agent slash palette visible — confirm highlighted slash command
            if phase == "exiting" and (
                "/exit exit" in tail
                or "/quit exit" in tail
                or "/quit quit" in tail
                or (args.agent_exit.startswith("/quit") and "/quit" in tail)
            ):
                act("slash-confirm-enter", b"\r")
                continue

            # Kalaga limit probe after a short agent exit — answer no so recover can run later.
            if "assume it hit its limit" in tail and phase in ("boot", "trust", "ready", "working", "exiting", "stay"):
                act("kala-limit-assume-n", b"n\r")
                continue

            if phase == "exiting":
                if any(x in tail for x in ("stay / back", "hand off, or stay", "nothing launched", "staying put")):
                    if not (args.kala_handoff_on_exit and milestone_paths_missing() and "hand off, or stay" in tail):
                        phase = "stay"
                        act("kala-stay-enter", b"\r")
                        continue
                if "continue on" in tail or "start with" in tail:
                    if not (args.kala_handoff_on_exit and milestone_paths_missing()):
                        phase = "stay"
                        act("kala-stay-enter", b"\r")
                        continue
                if now - last_action > 12 and not args.kala_handoff_on_exit:
                    # Ctrl+C, Ctrl+U, /quit, and Ctrl+Q (Grok quit) as fallback
                    act("agent-ctrl-c", b"\x03\x15")
                    time.sleep(0.4)
                    act("agent-quit", b"/quit\r")
                    time.sleep(0.4)
                    act("agent-quit-confirm", b"\r\x11")
                    phase = "stay"
                    continue

            if phase == "stay":
                if "staying put" in tail or "nothing launched" in tail:
                    # Kalaga finished; reap or SIGTERM the wrapper if it lingers
                    time.sleep(0.5)
                    w = os.waitpid(pid, os.WNOHANG)
                    if w[0] == pid:
                        child_code = w[1] >> 8
                        break
                    try:
                        os.kill(pid, signal.SIGTERM)
                        time.sleep(0.8)
                        w = os.waitpid(pid, os.WNOHANG)
                        if w[0] == pid:
                            child_code = w[1] >> 8
                            break
                    except ProcessLookupError:
                        child_code = 0
                        break
                if now - last_action > 8:
                    act("kala-stay-q", b"q\r")
                    last_action = now

            w = os.waitpid(pid, os.WNOHANG)
            if w[0] == pid:
                child_code = w[1] >> 8
                break
        else:
            try:
                os.kill(pid, signal.SIGTERM)
                time.sleep(0.5)
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                os.waitpid(pid, 0)
            except ChildProcessError:
                pass
            print(f"pty_drive: TIMEOUT phase={phase} out_len={len(out)}", flush=True)
            if args.log:
                open(args.log, "wb").write(out)
            print(strip_ansi(bytes(out))[-1800:], flush=True)
            return 2
    finally:
        if args.log:
            open(args.log, "wb").write(out)

    print(f"pty_drive: DONE child_exit={child_code} phase={phase} out_len={len(out)}", flush=True)
    print(strip_ansi(bytes(out))[-1800:], flush=True)
    if wait_paths:
        missing = []
        for p in wait_paths:
            try:
                if os.path.getsize(p) <= 0:
                    missing.append(p)
            except OSError:
                missing.append(p)
        if missing:
            print(f"pty_drive: FAIL missing wait-paths: {missing}", flush=True)
            if child_code not in (None, 0):
                print(f"pty_drive: child exited {child_code} before milestone files landed", flush=True)
            elif phase in ("boot", "trust", "ready", "stay") and wait_paths:
                print(
                    "pty_drive: agent never reached working phase — check trust/sign-in in pty.plain.txt",
                    flush=True,
                )
            return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
