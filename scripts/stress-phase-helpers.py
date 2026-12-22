#!/usr/bin/env python3
"""Small checks for live-stress-ledgerlite.sh (paths + limit signatures in capture)."""
from __future__ import annotations

import pathlib
import sys

LIMIT_SNIPPETS = (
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


def paths_ok(project: pathlib.Path, paths: list[str]) -> bool:
    for rel in paths:
        p = project / rel
        try:
            if p.stat().st_size <= 0:
                return False
        except OSError:
            return False
    return True


def _load_state_text(project: pathlib.Path) -> str:
    p = project / ".kala/state.yaml"
    if not p.is_file():
        return ""
    return p.read_text(encoding="utf-8", errors="replace")


def agent_limit_tired(project: pathlib.Path, agent: str) -> bool:
    """Match scripts/stress-agent-rotate.mjs deprioritization."""
    blob = _load_state_text(project).lower()
    a = agent.lower()
    if a not in blob:
        return False
    if f"{a} limit hit" in blob:
        return True
    if "quota limit" in blob or "quota exceeded" in blob:
        return a in blob
    return False


def capture_limitish(phase_dir: pathlib.Path) -> bool:
    plain = phase_dir / "pty.plain.txt"
    if not plain.is_file():
        return False
    t = plain.read_text(encoding="utf-8", errors="replace").lower()
    return any(s in t for s in LIMIT_SNIPPETS)


def extract_limit_note(phase_dir: pathlib.Path) -> str:
    """Best-effort one-line reason from PTY capture for negative_constraints."""
    plain = phase_dir / "pty.plain.txt"
    if not plain.is_file():
        return "limit/quota seen in stress capture (no pty.plain.txt)"
    for line in plain.read_text(encoding="utf-8", errors="replace").splitlines():
        low = line.lower()
        if any(s in low for s in LIMIT_SNIPPETS):
            note = " ".join(line.split()).strip()
            if note:
                return note[:240]
    return "limit/quota seen in stress capture (signature matched, no line)"


def handoff_response_seen(phase_dir: pathlib.Path) -> bool:
    """Kalaga launched a taker after limit/stay menu (same kala process)."""
    for name in ("pty.plain.txt", "seam-events.txt"):
        p = phase_dir / name
        if not p.is_file():
            continue
        low = p.read_text(encoding="utf-8", errors="replace").lower()
        if "kalaga → launching" in low or "kalaga: launching" in low:
            return True
    return False


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: paths-ok <project> <relpath>...", file=sys.stderr)
        return 2
    cmd = sys.argv[1]
    if cmd == "paths-ok":
        proj = pathlib.Path(sys.argv[2])
        rels = sys.argv[3:]
        print("yes" if paths_ok(proj, rels) else "no")
        return 0 if paths_ok(proj, rels) else 1
    if cmd == "limitish":
        d = pathlib.Path(sys.argv[2])
        return 0 if capture_limitish(d) else 1
    if cmd == "limit-tired":
        proj = pathlib.Path(sys.argv[2])
        agent = sys.argv[3]
        print("yes" if agent_limit_tired(proj, agent) else "no")
        return 0
    if cmd == "extract-limit-note":
        d = pathlib.Path(sys.argv[2])
        print(extract_limit_note(d))
        return 0
    if cmd == "handoff-response":
        d = pathlib.Path(sys.argv[2])
        print("yes" if handoff_response_seen(d) else "no")
        return 0
    print(f"unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())