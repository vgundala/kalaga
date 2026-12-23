#!/usr/bin/env python3
"""Regression tests for tests/e2e/pty_drive.py prompt detectors (no PTY required)."""
from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

PTY = Path(__file__).resolve().parent / "pty_drive.py"
spec = importlib.util.spec_from_file_location("pty_drive", PTY)
mod = importlib.util.module_from_spec(spec)
assert spec.loader
spec.loader.exec_module(mod)


class TrustMenus(unittest.TestCase):
    AGY = """
do you trust the contents of this project?
antigravity cli requires permission
 > Yes, I trust this folder
 No, exit
↑/↓ navigate · enter confirm
""".lower()

    CLAUDE = """
trust this folder?
/tmp/foo
files here can run code without asking
❯ No, exit
 Yes, I trust this folder
enter to confirm · esc to cancel
""".lower()

    KALAGA_HOOKS_CLAUDE = (
        "kalaga: skipping live-ask — checkpointed by hooks\n" + CLAUDE
    )

    def test_agy_highlight_yes(self) -> None:
        self.assertEqual(mod.trust_menu_highlight(self.AGY), "yes")
        self.assertTrue(mod.vendor_folder_trust_pending(self.AGY))

    def test_claude_highlight_no(self) -> None:
        self.assertEqual(mod.trust_menu_highlight(self.CLAUDE), "no")
        self.assertTrue(mod.claude_folder_trust_pending(self.CLAUDE))

    def test_grok_not_claude_with_hooks_scrollback(self) -> None:
        self.assertFalse(mod.grok_folder_trust_pending(self.KALAGA_HOOKS_CLAUDE))
        self.assertTrue(mod.vendor_folder_trust_pending(self.KALAGA_HOOKS_CLAUDE))

    def test_vendor_action_agy(self) -> None:
        label, down = mod.vendor_trust_plan(self.AGY)
        self.assertEqual(label, "vendor-trust-enter-yes")
        self.assertFalse(down)

    def test_vendor_action_claude(self) -> None:
        label, down = mod.vendor_trust_plan(self.CLAUDE)
        self.assertEqual(label, "vendor-trust-down-enter")
        self.assertTrue(down)


class GrokPermissions(unittest.TestCase):
    def test_permission_card(self) -> None:
        t = "allow once\nreject once\nyes, proceed"
        self.assertTrue(mod.grok_permission_pending(t))

    def test_handoff_next_step_approval(self) -> None:
        t = "Proposed next_step (Milestone 3)\nApprove that, or tell me a different next_step"
        self.assertTrue(mod.grok_handoff_approval_pending(t))


class PiTrust(unittest.TestCase):
    def test_project_trust(self) -> None:
        t = "trust project folder?\nload .pi settings and resources"
        self.assertTrue(mod.pi_project_trust_pending(t))


class AgyQuota(unittest.TestCase):
    QUOTA = """
antigravity cli quota limit reached
quota limit reached (google ai pro)
> upgrade to ai ultra
switch model
continue with another available model (/model)
not now
↑/↓ navigate enter select
""".lower()

    def test_quota_modal(self) -> None:
        self.assertTrue(mod.agy_quota_limit_pending(self.QUOTA))


class CodexGates(unittest.TestCase):
    def test_continue_anyway(self) -> None:
        t = "WARNING: TERM is set to dumb. Continue anyway? [y/N]:"
        self.assertEqual(mod.codex_startup_gate_pending(t), "continue")

    def test_update_nag(self) -> None:
        t = "A new version of Codex is available. Update to the latest version? [Y/n]"
        self.assertEqual(mod.codex_startup_gate_pending(t), "decline-update")


class CodexTrust(unittest.TestCase):
    CODEX = """
>_ openai codex (v0.172.0) /tmp/kala-ledgerlite-abc
folder access /tmp/kala-ledgerlite-abc
trust this folder? codex can read, edit, and run files here
› 1. trust and continue
2. back to agent command center
enter continue · esc back
""".lower()

    def test_codex_trust_detected(self) -> None:
        self.assertTrue(mod.codex_folder_trust_pending(self.CODEX))

    def test_codex_not_claude_trust(self) -> None:
        self.assertFalse(mod.claude_folder_trust_pending(self.CODEX))
        self.assertFalse(mod.vendor_folder_trust_pending(self.CODEX))


if __name__ == "__main__":
    _r = unittest.main(verbosity=2, exit=False)
    sys.exit(0 if _r.result.wasSuccessful() else 1)