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


def capture_limitish(phase_dir: pathlib.Path) -> bool:
    plain = phase_dir / "pty.plain.txt"
    if not plain.is_file():
        return False
    t = plain.read_text(encoding="utf-8", errors="replace").lower()
    return any(s in t for s in LIMIT_SNIPPETS)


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
    print(f"unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())