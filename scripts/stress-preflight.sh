#!/usr/bin/env bash
# Quick checks before scripts/live-stress-ledgerlite.sh (~30–50 min of agent quota).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENTS_CSV="${1:-}"

if [[ -z "$AGENTS_CSV" ]]; then
  AGENTS_CSV="$(node "$ROOT/scripts/stress-installed-agents.mjs")"
fi

echo "stress preflight: agents=$AGENTS_CSV"

command -v python3 >/dev/null || { echo "ERROR: python3 required for pty_drive" >&2; exit 1; }
[[ -f "$ROOT/tests/e2e/pty_drive.py" ]] || { echo "ERROR: missing pty_drive.py" >&2; exit 1; }

python3 "$ROOT/tests/e2e/test_pty_drive_patterns.py" >/dev/null

IFS=',' read -ra LIST <<< "$AGENTS_CSV"
for a in "${LIST[@]}"; do
  case "$a" in
    agy) bin=agy ;;
    claude) bin=claude ;;
    grok) bin=grok ;;
    codex) bin=codex ;;
    pi) bin=pi ;;
    *) echo "ERROR: unknown agent key $a" >&2; exit 1 ;;
  esac
  if ! command -v "$bin" >/dev/null; then
    echo "ERROR: $bin not on PATH (roster includes $a)" >&2
    exit 1
  fi
done

if [[ "${STRESS_PREFLIGHT_FULL_TEST:-0}" == 1 && -f "$ROOT/src/index.ts" ]]; then
  node "$ROOT/tests/run.ts" >/dev/null
  echo "stress preflight: npm test passed"
fi

echo "stress preflight: OK — run: bash $ROOT/scripts/live-stress-ledgerlite.sh"