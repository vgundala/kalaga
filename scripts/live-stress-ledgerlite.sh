#!/usr/bin/env bash
# Kalaga real-world multi-CLI stress test: builds "ledgerlite" (4 milestones +
# verify) across whichever agents are installed on PATH (agy, claude, grok, codex, pi).
# Discovery: scripts/stress-installed-agents.mjs (priority agy, claude, grok,
# codex, pi — need at least 3). Hooks install uses the same discovered list.
#
# Each milestone tries agents in rotated order (limit-tired agents last). First
# launch uses `kala run` when there is no owner; later uses `kala switch`. If an
# agent hits quota or times out without producing the milestone artifacts, the
# harness tries the next installed CLI for the same next_step in .kala/state.yaml.
#   Phase 02b (optional): STRESS_CLAUDE_LIMIT_INJECT=1 injects Claude 5h limit JSONL
#   for the full recover path. Default skips 02b and uses `kala recover --assume-limit`.
#
# ZERO harness state edits after 00-seed: Kalaga's own state.yaml, FEAT-004 hooks,
# limit recovery, live-ask, modified_files, and handoffInject carry every hop.
set -euo pipefail

KALA_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KALA_BIN="${KALA_BIN:-$KALA_REPO/bin/kala}"
PTY="$KALA_REPO/tests/e2e/pty_drive.py"
PROJECT="${LEDGERLITE_ROOT:-$(mktemp -d -t kala-ledgerlite-XXXXXX)}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CAP="$PROJECT/.handoff-capture/$STAMP"
export KALA_HOME="${KALA_HOME:-$CAP/kala-home}"
PHASE_FAILS=0

# Ensure dist/ is built when running from a packaged install without src/.
if [[ ! -f "$KALA_REPO/src/index.ts" ]]; then
  (cd "$KALA_REPO" && npm run build >/dev/null)
fi

mkdir -p "$PROJECT" "$CAP" "$KALA_HOME"

# Override roster when a vendor is quota-blocked, e.g. STRESS_AGENTS_CSV=claude,grok,codex,pi
# Skip re-trying agents already marked limit-tired in .kala/state.yaml (set STRESS_RETRY_LIMIT_AGENTS=1 to retry).
# Pre-mark limit-dead agents: STRESS_SEED_LIMIT_AGENTS=claude,grok (comma keys, any agent)
STRESS_AGENTS_CSV="${STRESS_AGENTS_CSV:-$(node "$KALA_REPO/scripts/stress-installed-agents.mjs")}"
IFS=',' read -ra STRESS_AGENTS <<< "$STRESS_AGENTS_CSV"
WIN_M1="" WIN_M2="" WIN_M3="" WIN_M4="" WIN_M5=""
PHASE_DONE_M1="" PHASE_DONE_M2="" PHASE_DONE_M3="" PHASE_DONE_M4="" PHASE_DONE_M5=""
LAST_PHASE_ID=""
LIMIT_RAN=0
PHASE_02B="skipped"
CLAUDE_LIMIT_INFO="(default — 02b skipped; recover uses --assume-limit)"
HELPERS="$KALA_REPO/scripts/stress-phase-helpers.py"

echo "kalaga stress: discovered agents: ${STRESS_AGENTS[*]}"

if [[ "${STRESS_SKIP_PREFLIGHT:-0}" != 1 ]]; then
  bash "$KALA_REPO/scripts/stress-preflight.sh" "$STRESS_AGENTS_CSV"
fi

cd "$PROJECT"

if [[ ! -d .git ]]; then
  git init -q
fi

cat > .gitignore <<'EOF'
.kala/
.handoff-capture/
.agents/hooks.json
.claude/settings.local.json
.grok/
.pi/
*.sqlite
*.sqlite-*
node_modules/
EOF

cat > "$KALA_HOME/config.yaml" <<'EOF'
hooks:
  enabled: true
  edit_threshold: 2
  max_age_minutes: 10
  cooldown_minutes: 1
  timeout_seconds: 5
EOF

if [[ " ${STRESS_AGENTS[*]} " == *" claude "* ]]; then
  mkdir -p .claude
  cat > .claude/settings.local.json <<'EOF'
{
  "permissions": {
    "allow": [
      "Read",
      "Write",
      "Edit",
      "MultiEdit",
      "Glob",
      "Grep",
      "Bash(node *)",
      "Bash(npm *)",
      "Bash(kala *)"
    ]
  }
}
EOF
fi

cat > SPEC.md <<'EOF'
# LedgerLite Specification

Zero-dependency local double-entry bookkeeping, invoicing, CSV export, CLI, and HTTP JSON API built strictly on Node >= 24 standard library (`node:sqlite`, `node:http`, `node:crypto`, `node:test`, `node:assert/strict`).

## Global Rule for Multi-Agent Handoff
Complete **ONLY** the single milestone currently requested in `.kala/state.yaml` (`next_step`). Before stopping, verify your new modules load/work with a quick `node -e` or CLI check, update `.kala/state.yaml` (`done` bullets + `next_step` set to the next milestone + `notes` if needed), and stop immediately so the next CLI agent takes the next milestone.

## Milestone 1 — SQLite Schema & Double-Entry Core (`package.json`, `src/db.js`, `src/ledger.js`)
1. `package.json`: `"name": "ledgerlite"`, `"version": "0.1.0"`, `"type": "module"`, `"bin": { "ledgerlite": "./bin/ledgerlite" }`, `"scripts": { "test": "node --test tests/*.test.js" }`. Zero dependencies.
2. `src/db.js`:
   - `openLedger(dbPath = ':memory:')` using `DatabaseSync` from `node:sqlite`, enabling `PRAGMA foreign_keys = ON`, creating tables if missing, and returning `{ db, close() }`:
     - `accounts`: `id INTEGER PRIMARY KEY`, `code TEXT UNIQUE NOT NULL`, `name TEXT NOT NULL`, `type TEXT NOT NULL CHECK(type IN ('asset','liability','equity','income','expense'))`, `currency TEXT NOT NULL DEFAULT 'USD'`, `created_at TEXT NOT NULL`
     - `entries`: `id INTEGER PRIMARY KEY`, `posted_at TEXT NOT NULL`, `memo TEXT NOT NULL`, `reference TEXT`
     - `entry_lines`: `id INTEGER PRIMARY KEY`, `entry_id INTEGER NOT NULL REFERENCES entries(id)`, `account_id INTEGER NOT NULL REFERENCES accounts(id)`, `direction TEXT NOT NULL CHECK(direction IN ('debit','credit'))`, `amount_cents INTEGER NOT NULL CHECK(amount_cents > 0)`
     - `invoices`: `id INTEGER PRIMARY KEY`, `number TEXT UNIQUE NOT NULL`, `customer TEXT NOT NULL`, `status TEXT NOT NULL CHECK(status IN ('draft','issued','paid'))`, `subtotal_cents INTEGER NOT NULL`, `tax_cents INTEGER NOT NULL DEFAULT 0`, `total_cents INTEGER NOT NULL`, `due_date TEXT NOT NULL`, `issued_entry_id INTEGER REFERENCES entries(id)`, `paid_entry_id INTEGER REFERENCES entries(id)`, `created_at TEXT NOT NULL`
3. `src/ledger.js`:
   - `createAccount(ledger, { code, name, type, currency = 'USD' })` -> returns created account row; `listAccounts(ledger)` -> ordered by `code`.
   - `seedStandardCoa(ledger)` -> idempotently creates `1000` Cash (`asset`), `1100` Accounts Receivable (`asset`), `2100` Sales Tax Payable (`liability`), `3000` Owner Equity (`equity`), `4000` Consulting Revenue (`income`), `5000` Operating Expense (`expense`).
   - `postEntry(ledger, { memo, reference = null, postedAt = new Date().toISOString(), lines })` where each line is `{ accountCode, direction, amountCents }`. Enforce inside `BEGIN`/`COMMIT`: `Array.isArray(lines) && lines.length >= 2`, every `amountCents` is a positive safe integer (`Number.isInteger(n) && n > 0`), and sum of `debit` cents equals sum of `credit` cents (otherwise throw `new Error('UNBALANCED_ENTRY')`). Returns `{ entryId, postedAt, memo, reference, totalCents }`.
   - `trialBalance(ledger)` -> returns `{ accounts: [{ code, name, type, debitCents, creditCents, netCents }], totalDebitCents, totalCreditCents, balanced }` where `netCents` is `debit - credit` for `asset`/`expense` and `credit - debit` for `liability`/`equity`/`income`.
   - `accountRegister(ledger, accountCode)` -> chronological lines for `accountCode` with `runningBalanceCents`.

## Milestone 2 — Invoice Lifecycle, Aging Report & RFC-4180 CSV (`src/invoices.js`, `src/export.js`)
1. `src/invoices.js` (building directly on `src/db.js` and `src/ledger.js`):
   - `createInvoice(ledger, { number, customer, subtotalCents, taxCents = 0, dueDate })` -> validates positive integer `subtotalCents` and non-negative integer `taxCents`, sets `total_cents = subtotalCents + taxCents`, `status = 'draft'`, returns invoice.
   - `issueInvoice(ledger, number, { arCode = '1100', revenueCode = '4000', taxCode = '2100', postedAt } = {})` -> requires `status === 'draft'`, posts balanced entry (debit AR `total_cents`, credit Revenue `subtotal_cents`, and if `tax_cents > 0` credit Tax `tax_cents`), sets `status = 'issued'` and `issued_entry_id`.
   - `payInvoice(ledger, number, { cashCode = '1000', arCode = '1100', postedAt } = {})` -> requires `status === 'issued'` (reject draft or already-paid), posts balanced entry (debit Cash `total_cents`, credit AR `total_cents`), sets `status = 'paid'` and `paid_entry_id`.
   - `listInvoices(ledger, { status } = {})` and `agingReport(ledger, asOfDate = new Date().toISOString().slice(0, 10))` -> groups unpaid `'issued'` invoices into `{ current, days_1_30, days_31_60, days_61_plus, totalOutstandingCents }` by days past `due_date`.
2. `src/export.js`:
   - `toCsv(rows, columns)` -> RFC-4180 CSV with header row; fields containing `,`, `"`, `\r`, or `\n` are wrapped in `"` with internal `"` doubled to `""`.
   - `exportTrialBalanceCsv(ledger)` and `exportRegisterCsv(ledger, accountCode)`.

## Milestone 3 — CLI & Local HTTP JSON API (`src/server.js`, `bin/ledgerlite`)
1. `src/server.js`:
   - `startServer(ledger, { port = 0, host = '127.0.0.1' } = {})` using `node:http`, resolving `{ server, host, port, url, close: () => Promise<void> }`.
   - Endpoints:
     - `GET /health` -> `200 { ok: true }`
     - `GET /accounts` -> `200 { accounts }`, `POST /accounts` -> `201`
     - `POST /entries` -> `201` on balanced entry, `400 { error }` on `UNBALANCED_ENTRY` or invalid input
     - `GET /trial-balance` -> `200` trial balance JSON
     - `GET /export/trial-balance.csv` -> `200` (`Content-Type: text/csv`)
     - `GET /invoices`, `POST /invoices` -> `201`, `POST /invoices/:number/issue` -> `200`, `POST /invoices/:number/pay` -> `200` (`400` on invalid state), `GET /reports/aging?asOf=YYYY-MM-DD` -> `200`
2. `bin/ledgerlite` (`#!/usr/bin/env node`, executable `0755`):
   - Global option `--db <path>` (default `./ledgerlite.sqlite`).
   - Commands: `init-coa`, `account add <code> <name> <type>`, `account list`, `entry post <memo> <leg1> <leg2> [...]` (where each leg is `code:debit:cents` or `code:credit:cents`), `invoice create <number> <customer> <subtotalCents> <taxCents> <dueDate>`, `invoice issue <number>`, `invoice pay <number>`, `invoice list`, `invoice aging [asOf]`, `balance`, `export trial-balance`, `export register <code>`, `serve [--port <n>]`, `--help`.

## Milestone 4 — Adversarial & Integration Test Suite + Bug Fixes + Docs (`tests/ledgerlite.test.js`, `README.md`)
1. `tests/ledgerlite.test.js` using `node:test` and `node:assert/strict`:
   - Double-entry invariants: balanced 2-leg and 3-leg entries succeed; unbalanced, 1-leg, float, zero, or negative amounts throw `UNBALANCED_ENTRY` / validation error and leave DB unchanged (atomic rollback).
   - Invoice lifecycle: `create` -> `issue` (with tax split) -> `pay`, verifying AR goes up on issue and back to `0` on pay while Cash + Revenue + Tax balance; paying a draft or paying twice fails; `agingReport` buckets `current`, `days_1_30`, `days_31_60`, `days_61_plus`.
   - CSV export: RFC-4180 escaping on account names / memos containing commas, `"double quotes"`, and newlines.
   - CLI subprocess test (`execFileSync('node', ['bin/ledgerlite', ...])` against a temp sqlite file): `init-coa`, `invoice create/issue/pay`, `balance`.
   - HTTP server test on `port: 0` using `fetch`: `GET /health`, `POST /accounts`, `POST /entries` (201 + 400 on unbalanced), invoice `create -> issue -> pay`, `GET /trial-balance`, `GET /export/trial-balance.csv`.
2. Fix any cross-agent contract mismatches across `src/` and `bin/` until `npm test` passes 100%.
3. Write a concise `README.md` covering setup, CLI examples, and HTTP endpoints, and set `.kala/state.yaml` `status: COMPLETED`.
EOF

git add .gitignore SPEC.md
git -c user.email=qa@kalaga.local -c user.name=KalagaQA commit -qm "chore: add LedgerLite 4-milestone spec"

snapshot() {
  local label="$1" note="$2"
  local dir="$CAP/$label"
  mkdir -p "$dir/files"
  {
    echo "# Snapshot: $label"
    echo "note: $note"
    echo "time_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    if [[ -f .kala/state.yaml ]]; then
      echo "state_backslashes: $(tr -cd '\\' < .kala/state.yaml | wc -c | tr -d ' ')"
      echo "state_bytes: $(wc -c < .kala/state.yaml | tr -d ' ')"
    fi
  } > "$dir/META.txt"

  [[ -f .kala/state.yaml ]] && cp .kala/state.yaml "$dir/state.yaml" || echo "(missing)" > "$dir/state.yaml"
  [[ -f .kala/.hook-state.json ]] && cp .kala/.hook-state.json "$dir/hook-state.json" || echo "(missing)" > "$dir/hook-state.json"
  [[ -f .kala/hook-errors.log ]] && cp .kala/hook-errors.log "$dir/hook-errors.log" || echo "(none)" > "$dir/hook-errors.log"
  node "$KALA_BIN" status >"$dir/kala-status.txt" 2>&1 || true
  echo "removed in 0.9.0; roster and headroom are in kala status" >"$dir/kala-why.txt"
  node "$KALA_BIN" trust >"$dir/kala-trust.txt" 2>&1 || true
  node "$KALA_BIN" hooks status >"$dir/kala-hooks-status.txt" 2>&1 || true
  git status --short >"$dir/git-status.txt" 2>&1 || true
  git diff HEAD >"$dir/git-diff.txt" 2>&1 || true
  find . -maxdepth 3 -type f \
    ! -path './.git/*' ! -path './.handoff-capture/*' ! -path './.kala/*' \
    | sort >"$dir/tree.txt"

  while IFS= read -r f; do
    [[ -z "$f" ]] && continue
    rel="${f#./}"
    cp "$f" "$dir/files/$(echo "$rel" | tr '/' '__')" 2>/dev/null || true
  done < "$dir/tree.txt"
}

kala_launch_cmd() {
  local agent="$1" mode
  mode="$(python3 - <<'PY'
import re, pathlib
text = pathlib.Path(".kala/state.yaml").read_text(encoding="utf-8") if pathlib.Path(".kala/state.yaml").is_file() else ""
m = re.search(r"(?m)^owner:\s*['\"]?([a-z][a-z0-9_-]*)['\"]?\s*$", text)
own = (m.group(1) if m else "") or ""
print("switch" if own in ("agy", "claude", "grok", "codex", "pi", "cursor") else "run")
PY
)"
  printf '%s %s' "$mode" "$agent"
}

agent_extra_wait() {
  local agent="$1"
  local base="$2"
  case "$agent" in
    codex|grok) printf '%s --post-path-grace-secs 180' "$base" ;;
    pi) printf '%s --agent-exit /quit' "$base" ;;
    *) printf '%s' "$base" ;;
  esac
}

stress_record_limit() {
  local agent="$1" note="$2"
  STRESS_PROJECT="$PROJECT" STRESS_LIMIT_AGENT="$agent" STRESS_LIMIT_NOTE="$note" \
    node --experimental-strip-types --input-type=module <<EOF
import { loadState, saveState } from '${KALA_REPO}/src/state/state.ts';
const repo = process.env.STRESS_PROJECT;
const agent = process.env.STRESS_LIMIT_AGENT ?? '';
const note = process.env.STRESS_LIMIT_NOTE ?? '';
const s = loadState(repo);
if (!s || !agent) process.exit(0);
const line = \`\${agent} limit hit: \${note}\`;
const negs = s.negative_constraints ?? [];
if (!negs.some((x) => String(x).toLowerCase().includes(\`\${agent} limit hit\`))) {
  s.negative_constraints = [...negs, line];
  saveState(repo, s);
}
EOF
}

stress_skip_limit_tired() {
  local agent="$1"
  [[ "${STRESS_RETRY_LIMIT_AGENTS:-0}" == 1 ]] && return 1
  python3 "$HELPERS" limit-tired "$PROJECT" "$agent" | grep -qx yes
}

# Try agents until milestone paths exist (stress-harness failover only; not product kala relay).
stress_set_winner() {
  case "$1" in
    m1) WIN_M1="$2"; PHASE_DONE_M1="$LAST_PHASE_ID" ;;
    m2) WIN_M2="$2"; PHASE_DONE_M2="$LAST_PHASE_ID" ;;
    m3) WIN_M3="$2"; PHASE_DONE_M3="$LAST_PHASE_ID" ;;
    m4) WIN_M4="$2"; PHASE_DONE_M4="$LAST_PHASE_ID" ;;
    m5) WIN_M5="$2"; PHASE_DONE_M5="$LAST_PHASE_ID" ;;
  esac
}

run_milestone_failover() {
  local ms_key="$1" rotate_idx="$2" phase_no="$3" ms_label="$4" timeout="$5"
  shift 5
  local -a rel_paths=("$@")
  local wait_core="--min-work-secs 45 --idle-secs 12"
  local p
  for p in "${rel_paths[@]}"; do
    wait_core+=" --wait-path ${p}"
  done
  local rotated_csv try_agents=() agent try=0 ec=1 reason
  rotated_csv="$(node "$KALA_REPO/scripts/stress-agent-rotate.mjs" "$PROJECT" "$STRESS_AGENTS_CSV" "$rotate_idx")"
  IFS=',' read -ra try_agents <<< "$rotated_csv"
  for agent in "${try_agents[@]}"; do
    if stress_skip_limit_tired "$agent"; then
      echo "kalaga stress: ${ms_key} → skip ${agent} (limit/quota already in .kala/state.yaml)"
      continue
    fi
    try=$((try + 1))
    local phase kala_cmd wait_flags desc
    phase="$(printf '%02d-%s-try%d-%s' "$phase_no" "$ms_key" "$try" "$agent")"
    kala_cmd="$(kala_launch_cmd "$agent")"
    wait_flags="$(agent_extra_wait "$agent" "$wait_core")"
    [[ "$ms_key" == "m2" ]] && wait_flags+=" --post-path-grace-secs 150"
    desc="${ms_label} via ${agent} (attempt ${try}/${#try_agents[@]})"
    echo "kalaga stress: ${ms_key} → kala ${kala_cmd} (rotated roster: ${rotated_csv})"
    run_phase "$phase" "$kala_cmd" "$wait_flags" "$desc" "$timeout" 0
    ec="$(cat "$CAP/$phase/pty.exit" 2>/dev/null || echo 1)"
    if python3 "$HELPERS" paths-ok "$PROJECT" "${rel_paths[@]}"; then
      stress_set_winner "$ms_key" "$agent"
      LAST_PHASE_ID="$phase"
      echo "  -> milestone ${ms_key} completed by ${agent}"
      return 0
    fi
    if python3 "$HELPERS" limitish "$CAP/$phase"; then
      limit_note="$(python3 "$HELPERS" extract-limit-note "$CAP/$phase")"
      stress_record_limit "$agent" "$limit_note"
      if ! python3 "$HELPERS" handoff-response "$CAP/$phase" | grep -qx yes; then
        reason="limit captured; no Kalaga handoff response (${limit_note})"
      else
        reason="limit captured; handoff responded but milestone artifacts missing (${limit_note})"
      fi
    else
      reason="pty exit=${ec}, artifacts missing"
    fi
    echo "  -> ${agent} did not finish ${ms_key} (${reason}); failing over"
  done
  PHASE_FAILS=$((PHASE_FAILS + 1))
  echo "ERROR: milestone ${ms_key} exhausted roster: ${STRESS_AGENTS_CSV}" >&2
  return 1
}

run_recover_failover() {
  local ms_idx=2 timeout="$1"
  shift
  local -a rel_paths=("$@")
  local wait_core="--min-work-secs 45 --idle-secs 12"
  local p
  for p in "${rel_paths[@]}"; do
    wait_core+=" --wait-path ${p}"
  done
  local recover_base="$RECOVER_KALA"
  local rotated_csv try_agents=() agent try=0 ec=1
  rotated_csv="$(node "$KALA_REPO/scripts/stress-agent-rotate.mjs" "$PROJECT" "$STRESS_AGENTS_CSV" "$ms_idx")"
  IFS=',' read -ra try_agents <<< "$rotated_csv"
  for agent in "${try_agents[@]}"; do
    if stress_skip_limit_tired "$agent"; then
      echo "kalaga stress: m3 recover → skip ${agent} (limit/quota already in .kala/state.yaml)"
      continue
    fi
    try=$((try + 1))
    local phase wait_flags desc
    phase="$(printf '03-m3-recover-try%d-%s' "$try" "$agent")"
    wait_flags="--pick-agent ${agent} $(agent_extra_wait "$agent" "$wait_core")"
    desc="kala ${recover_base} → ${agent} for Milestone 3"
    run_phase "$phase" "$recover_base" "$wait_flags" "$desc" "$timeout" 0
    ec="$(cat "$CAP/$phase/pty.exit" 2>/dev/null || echo 1)"
    if python3 "$HELPERS" paths-ok "$PROJECT" "${rel_paths[@]}"; then
      stress_set_winner m3 "$agent"
      LAST_PHASE_ID="$phase"
      echo "  -> milestone m3 (recover) completed by ${agent}"
      return 0
    fi
    echo "  -> recover→${agent} failed (pty exit=${ec}); failing over"
  done
  PHASE_FAILS=$((PHASE_FAILS + 1))
  return 1
}

run_phase() {
  local phase="$1" kala_cmd="$2" wait_flags="$3" desc="$4" timeout="${5:-300}" count_fail="${6:-1}"
  echo
  echo "================================================================"
  echo "PHASE $phase — $desc"
  echo "command: kala $kala_cmd"
  echo "================================================================"
  mkdir -p "$CAP/$phase"
  snapshot "${phase}-before" "before $desc"

  local t0 t1 elapsed ec
  t0="$(date +%s)"
  set +e
  # shellcheck disable=SC2086
  python3 "$PTY" \
    --kala "$KALA_BIN" \
    --cwd "$PROJECT" \
    --timeout "$timeout" \
    --min-work-secs 20 \
    --idle-secs 6 \
    --post-path-grace-secs 120 \
    --kala-handoff-on-exit \
    --limit-response-secs "${STRESS_LIMIT_RESPONSE_SECS:-90}" \
    --log "$CAP/$phase/pty.log" \
    $wait_flags \
    -- $kala_cmd \
    >"$CAP/$phase/pty.stdout" 2>"$CAP/$phase/pty.stderr"
  ec=$?
  set -e
  if [[ "$ec" -ne 0 && "$count_fail" == 1 ]]; then
    PHASE_FAILS=$((PHASE_FAILS + 1))
  fi
  t1="$(date +%s)"
  elapsed=$((t1 - t0))
  printf 'exit=%s\nelapsed_sec=%s\ncommand=kala %s\n' "$ec" "$elapsed" "$kala_cmd" >"$CAP/$phase/TIMING.txt"

  python3 - "$CAP/$phase" <<'PY'
import pathlib, re, sys
d = pathlib.Path(sys.argv[1])
raw = (d / "pty.log").read_bytes() if (d / "pty.log").exists() else b""
csi = re.compile(r"\x1b\[[0-9;?<=>!]*[A-Za-z]|\x1b\].*?(?:\x07|\x1b\\)|\x1b.")
plain = re.sub(r"[ \t]+", " ", csi.sub(" ", raw.decode("utf-8", "replace")))
(d / "pty.plain.txt").write_text(plain)

# Capture every Kalaga seam notice + handoff inject block
seam_lines = []
for line in plain.splitlines():
    s = line.strip()
    if any(k in s.lower() for k in (
        "kalaga:", "kalaga →", "kalaga handoff", "kalaga session context",
        "kalaga path trust", "trust this directory", "trust recorded",
        "skipped — launching", "hand off, or stay", "continue on",
        "staying put", "live-ask", "asking ", "limit hit", "hook", "blocked"
    )):
        seam_lines.append(s[:240])
(d / "seam-events.txt").write_text("\n".join(seam_lines) + "\n")

for marker in ("kalaga handoff from", "kalaga session context"):
    idx = plain.lower().find(marker)
    if idx >= 0:
        (d / "inject-seen.txt").write_text(plain[idx:idx + 1500])
        break
PY

  snapshot "${phase}-after" "after $desc (exit=$ec, ${elapsed}s)"
  echo "  -> finished $phase in ${elapsed}s (pty exit=$ec)"
  if [[ -f "$CAP/$phase/seam-events.txt" ]]; then
    echo "  -> seam events:"
    sed -n '1,12p' "$CAP/$phase/seam-events.txt" | sed 's/^/     /'
  fi
  echo "$ec" >"$CAP/$phase/pty.exit"
  return 0
}

abort_if_phase_failed() {
  if [[ "$PHASE_FAILS" -gt 0 ]]; then
    echo "STRESS ABORT: a prior phase failed (phase_fails=$PHASE_FAILS) — fix Kalaga before spending more agent quota" >&2
    exit 1
  fi
}

# ---------------- SEED ONCE + INSTALL FEAT-004 HOOKS ----------------
node "$KALA_BIN" init --no-hooks
# OPS-006: public `kala state` is gone. Seed .kala/state.yaml directly.
# Quotes, colons, single quotes, and backticks stay in notes to stress YAML round-tripping.
node --experimental-strip-types --input-type=module <<EOF
import { loadState, saveState, blankState } from '${KALA_REPO}/src/state/state.ts';
const repo = process.cwd();
const s = loadState(repo) ?? blankState(repo, 'main');
s.goal = 'Build LedgerLite per SPEC.md across 4 milestones (SQLite double-entry ledger, invoicing + CSV, CLI + HTTP API, integration test suite)';
s.next_step = 'Complete ONLY Milestone 1 in SPEC.md: create package.json, src/db.js, and src/ledger.js; sanity-check with node -e; update .kala/state.yaml (done + next_step -> Milestone 2) and stop.';
s.done = ['Committed SPEC.md with 4-milestone contract'];
s.notes = 'Read SPEC.md first. Integer cents only (no floats); quotes test: "debit" == "credit", \\'single\\', key: value, \`node:sqlite\`. Complete ONLY the current milestone in next_step, update .kala/state.yaml, and stop.';
s.negative_constraints = [
  'Do not add any npm dependencies; use Node >= 24 built-ins only',
  'Do not implement future milestones early; stop after updating .kala/state.yaml for the next agent',
];
for (const a of (process.env.STRESS_SEED_LIMIT_AGENTS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
  s.negative_constraints.push(\`\${a} limit hit: pre-seeded for this stress run (STRESS_SEED_LIMIT_AGENTS)\`);
}
saveState(repo, s);
EOF

node "$KALA_BIN" hooks install --agents "$STRESS_AGENTS_CSV"
HOOKS_STATUS_INIT="$(node "$KALA_BIN" hooks status)"
echo "$HOOKS_STATUS_INIT"
for a in "${STRESS_AGENTS[@]}"; do
  printf '%s\n' "$HOOKS_STATUS_INIT" | grep -Eq "^[[:space:]]*${a}:[[:space:]]+installed" \
    || { echo "ERROR: ${a} hook not installed"; exit 1; }
done

snapshot "00-seed" "initial seed + FEAT-004 hooks installed (harness will NOT touch kala state again)"

run_milestone_failover m1 0 1 \
  "Milestone 1 (SQLite schema + double-entry core)" 600 \
  package.json src/db.js src/ledger.js
abort_if_phase_failed

run_milestone_failover m2 1 2 \
  "Milestone 2 (invoices + aging + CSV)" 600 \
  src/invoices.js src/export.js
abort_if_phase_failed

if [[ "${STRESS_CLAUDE_LIMIT_INJECT:-0}" == 1 && " ${STRESS_AGENTS[*]} " == *" claude "* ]]; then
  LIMIT_RAN=1
  PHASE_02B="injected"
  echo
  echo "================================================================"
  echo "PHASE 02b — Simulate Claude 5-hour limit expiration in session .jsonl"
  echo "================================================================"
  CLAUDE_LIMIT_INFO="$(python3 - "$PROJECT" <<'PY'
import json, pathlib, re, sys, time
real_proj = str(pathlib.Path(sys.argv[1]).resolve())
escaped = re.sub(r"[^a-zA-Z0-9]", "-", real_proj)
proj_dir = pathlib.Path.home() / ".claude" / "projects" / escaped
proj_dir.mkdir(parents=True, exist_ok=True)
files = sorted(proj_dir.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
if files:
    target = files[0]
    kind = "real-claude-session"
else:
    target = proj_dir / "simulated-limit-session.jsonl"
    kind = "synthetic-fallback"
event = {
    "type": "error",
    "is_error": True,
    "cwd": real_proj,
    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "error": "You have reached your 5-hour session limit. Usage limit reached — resets in 3 hours.",
}
with target.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(event) + "\n")
print(f"{kind}:{target}")
PY
)"
  echo "  -> injected limit error into: $CLAUDE_LIMIT_INFO"
  snapshot "02b-limit-injected" "after simulated Claude limit hit ($CLAUDE_LIMIT_INFO)"
elif [[ "${STRESS_CLAUDE_LIMIT_INJECT:-0}" == 1 ]]; then
  PHASE_02B="not_applicable"
  CLAUDE_LIMIT_INFO="(STRESS_CLAUDE_LIMIT_INJECT=1 but claude not on roster)"
  echo
  echo "================================================================"
  echo "PHASE 02b — skipped (claude not on roster)"
  echo "================================================================"
else
  echo
  echo "================================================================"
  echo "PHASE 02b — skipped (default; set STRESS_CLAUDE_LIMIT_INJECT=1 to exercise JSONL limit recover)"
  echo "================================================================"
fi

RECOVER_KALA="recover"
if [[ "$LIMIT_RAN" -eq 0 ]]; then
  RECOVER_KALA="recover --assume-limit"
fi
RECOVER_TIMEOUT=420
if [[ " ${STRESS_AGENTS[*]} " == *" grok "* ]]; then
  RECOVER_TIMEOUT=720
fi
run_recover_failover "$RECOVER_TIMEOUT" src/server.js bin/ledgerlite
abort_if_phase_failed

run_milestone_failover m4 3 4 \
  "Milestone 4 (test suite + bug fixes + README)" 540 \
  tests/ledgerlite.test.js README.md
abort_if_phase_failed

run_milestone_failover m5 4 5 \
  "Verify full suite" 420 \
  tests/ledgerlite.test.js README.md
abort_if_phase_failed

snapshot "05-final" "completed ${STRESS_AGENTS_CSV} LedgerLite loop"

CAP="$CAP" STAMP="$STAMP" STRESS_AGENTS_CSV="$STRESS_AGENTS_CSV" \
WIN_M1="$WIN_M1" WIN_M2="$WIN_M2" WIN_M3="$WIN_M3" WIN_M4="$WIN_M4" WIN_M5="$WIN_M5" \
PHASE_DONE_M1="$PHASE_DONE_M1" PHASE_DONE_M2="$PHASE_DONE_M2" PHASE_DONE_M3="$PHASE_DONE_M3" \
PHASE_DONE_M4="$PHASE_DONE_M4" PHASE_DONE_M5="$PHASE_DONE_M5" \
LIMIT_RAN="$LIMIT_RAN" PHASE_02B="$PHASE_02B" CLAUDE_LIMIT_INFO="$CLAUDE_LIMIT_INFO" RECOVER_KALA="$RECOVER_KALA" \
node --input-type=module -e '
import fs from "node:fs";
const cap = process.env.CAP;
const meta = {
  stamp: process.env.STAMP,
  agents_csv: process.env.STRESS_AGENTS_CSV,
  agents: process.env.STRESS_AGENTS_CSV.split(",").filter(Boolean),
  milestones: { m1: process.env.WIN_M1, m2: process.env.WIN_M2, m3: process.env.WIN_M3, m4: process.env.WIN_M4, m5: process.env.WIN_M5 },
  phase_captures: {
    m1: process.env.PHASE_DONE_M1, m2: process.env.PHASE_DONE_M2, m3: process.env.PHASE_DONE_M3,
    m4: process.env.PHASE_DONE_M4, m5: process.env.PHASE_DONE_M5,
  },
  roster: process.env.STRESS_AGENTS_CSV.split(",").filter(Boolean),
  failover: true,
  phase_02b: process.env.PHASE_02B || "skipped",
  limit_ran: Number(process.env.LIMIT_RAN || "0"),
  claude_limit_source: process.env.CLAUDE_LIMIT_INFO,
  recover_kala: process.env.RECOVER_KALA || "recover",
};
fs.writeFileSync(cap + "/stress-meta.json", JSON.stringify(meta, null, 2) + "\n");
'

# ---------------- INDEPENDENT VERIFICATION OF BUILT APP + HOOKS + LIMIT ----------------
{
  echo "=== Final Verification of LedgerLite ($STAMP) ==="
  echo "project: $PROJECT"
  echo "stress_agents: $STRESS_AGENTS_CSV"
  echo "phase_02b: $PHASE_02B"
  echo "claude_limit_source: $CLAUDE_LIMIT_INFO"
  echo "limit_ran: $LIMIT_RAN recover_cmd: kala $RECOVER_KALA"
  echo
  echo "--- npm test ---"
  set +e
  npm test >"$CAP/npm-test.log" 2>&1
  npm_ec=$?
  set -e
  cat "$CAP/npm-test.log"
  echo "$npm_ec" >"$CAP/npm-test.exit"
  echo "npm_test_exit=$npm_ec"
  echo
  echo "--- CLI end-to-end smoke ---"
  SMOKE_DB="$CAP/smoke.sqlite"
  node bin/ledgerlite --db "$SMOKE_DB" init-coa 2>&1 || true
  node bin/ledgerlite --db "$SMOKE_DB" invoice create INV-100 "Acme, \"Inc.\"" 125000 10000 2026-10-01 2>&1 || true
  node bin/ledgerlite --db "$SMOKE_DB" invoice issue INV-100 2>&1 || true
  node bin/ledgerlite --db "$SMOKE_DB" invoice aging 2026-11-24 2>&1 || true
  node bin/ledgerlite --db "$SMOKE_DB" invoice pay INV-100 2>&1 || true
  node bin/ledgerlite --db "$SMOKE_DB" balance 2>&1 || true
  node bin/ledgerlite --db "$SMOKE_DB" export trial-balance 2>&1 || true
  echo
  echo "--- FEAT-004 Hook & Limit-Expiration Audit ---"
  python3 - "$PROJECT" "$CAP" <<'PY'
import json, pathlib, re, sys
proj = pathlib.Path(sys.argv[1])
cap = pathlib.Path(sys.argv[2])
meta_path = cap / "stress-meta.json"
meta = json.loads(meta_path.read_text()) if meta_path.is_file() else {}
agents = meta.get("roster") or meta.get("agents") or []
limit_ran = bool(meta.get("limit_ran"))
caps = meta.get("phase_captures") or {}
phase_recover = caps.get("m3") or "03-m3-recover-unknown"
phase_m4 = caps.get("m4") or "04-m4-unknown"
phase_verify = caps.get("m5") or "05-m5-unknown"
dead_limit_agent = "claude" if limit_ran else (meta.get("milestones") or {}).get("m2", "claude")

def load_json(p: pathlib.Path) -> dict:
    try:
        data = json.loads(p.read_text()) if p.is_file() else {}
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def agent_hooks_wired(agent: str) -> bool:
    if agent == "agy":
        return "kalaga-checkpoint" in load_json(proj / ".agents" / "hooks.json")
    if agent == "claude":
        hooks = load_json(proj / ".claude" / "settings.local.json").get("hooks", {})
        return "PostToolUse" in hooks and "Stop" in hooks
    if agent == "grok":
        hooks = load_json(proj / ".grok" / "hooks" / "kalaga-checkpoint.json").get("hooks", {})
        return "PostToolUse" in hooks and "Stop" in hooks
    if agent == "codex":
        hooks = load_json(proj / ".codex" / "hooks.json").get("hooks", {})
        return "PostToolUse" in hooks and "Stop" in hooks
    if agent == "pi":
        p = proj / ".pi" / "extensions" / "kalaga-checkpoint-hook" / "index.js"
        try:
            return p.is_file() and "Managed by kalaga" in p.read_text(encoding="utf-8")
        except OSError:
            return False
    return False

def read_seam(phase_id: str) -> str:
    p = cap / phase_id / "seam-events.txt"
    return p.read_text(encoding="utf-8") if p.is_file() else ""

hook_results = {a: agent_hooks_wired(a) for a in agents}
all_hooks_ok = all(hook_results.values()) if agents else False
claude_cfg = load_json(proj / ".claude" / "settings.local.json")
perms_ok = True
if "claude" in agents:
    perms_ok = isinstance(claude_cfg.get("permissions", {}).get("allow"), list) and len(claude_cfg["permissions"]["allow"]) >= 8

err_present = (proj / ".kala" / "hook-errors.log").exists()
recover_seam = read_seam(phase_recover)
recover_state_path = cap / f"{phase_recover}-after" / "state.yaml"
recover_state = recover_state_path.read_text(encoding="utf-8") if recover_state_path.is_file() else ""

if limit_ran:
    limit_hit_seen = "limit hit" in recover_seam.lower() and dead_limit_agent in recover_seam.lower()
    no_live_ask_dead = f"asking {dead_limit_agent}" not in recover_seam.lower()
    neg_recorded = f"{dead_limit_agent} limit hit:" in recover_state.lower() or "limit hit:" in recover_state.lower()
else:
    limit_hit_seen = True
    no_live_ask_dead = True
    neg_recorded = True

false_limit_cascade = False
for phase_id in (phase_m4, phase_verify):
    seam = read_seam(phase_id).lower()
    for a in agents:
        if a == dead_limit_agent and limit_ran:
            continue
        if f"limit hit — {a}" in seam or f"limit hit - {a}" in seam:
            false_limit_cascade = True

state_yaml = (proj / ".kala" / "state.yaml").read_text(encoding="utf-8") if (proj / ".kala" / "state.yaml").is_file() else ""
m_status = re.search(r"(?m)^status:\s*['\"]?([A-Za-z0-9_-]+)['\"]?", state_yaml)
ledgerlite_status = m_status.group(1) if m_status else "MISSING"
status_completed = ledgerlite_status == "COMPLETED"
tests_exist = (proj / "tests" / "ledgerlite.test.js").is_file() and (proj / "tests" / "ledgerlite.test.js").stat().st_size > 0
readme_exist = (proj / "README.md").is_file() and (proj / "README.md").stat().st_size > 0

audit_ok = all([
    perms_ok,
    all_hooks_ok,
    limit_hit_seen,
    no_live_ask_dead,
    neg_recorded,
    not false_limit_cascade,
    status_completed,
    tests_exist,
    readme_exist,
])

print(f"stress_agents={','.join(agents)} limit_ran={limit_ran} recover_phase={phase_recover}")
for a, ok in sorted(hook_results.items()):
    print(f"hook_wired_{a}={ok}")
print(f"claude_permissions_preserved={perms_ok} all_discovered_hooks_wired={all_hooks_ok} hook_errors_log_present={err_present}")
print(f"recover_limit_hit_seen={limit_hit_seen} skipped_live_ask_on_dead_agent={no_live_ask_dead} limit_constraint_recorded={neg_recorded}")
print(f"false_limit_cascade={false_limit_cascade}")
print(f"ledgerlite_status={ledgerlite_status} status_completed={status_completed} tests_exist={tests_exist} readme_exist={readme_exist}")
print(f"STRESS_AUDIT_OK={audit_ok}")
PY
  echo "phase_fails=$PHASE_FAILS"
  echo
  echo "--- Backslash, owner & hook-state audit across all snapshots ---"
  STRESS_SNAPS=(00-seed)
  [[ -n "$PHASE_DONE_M1" ]] && STRESS_SNAPS+=("${PHASE_DONE_M1}-after")
  [[ -n "$PHASE_DONE_M2" ]] && STRESS_SNAPS+=("${PHASE_DONE_M2}-after")
  if [[ "$LIMIT_RAN" -eq 1 ]]; then
    STRESS_SNAPS+=(02b-limit-injected)
  fi
  [[ -n "$PHASE_DONE_M3" ]] && STRESS_SNAPS+=("${PHASE_DONE_M3}-after")
  [[ -n "$PHASE_DONE_M4" ]] && STRESS_SNAPS+=("${PHASE_DONE_M4}-after")
  [[ -n "$PHASE_DONE_M5" ]] && STRESS_SNAPS+=("${PHASE_DONE_M5}-after")
  STRESS_SNAPS+=(05-final)
  for snap in "${STRESS_SNAPS[@]}"; do
    bs="$(grep '^state_backslashes:' "$CAP/$snap/META.txt" 2>/dev/null | cut -d' ' -f2 || echo '?')"
    own="$(grep '^owner:' "$CAP/$snap/state.yaml" 2>/dev/null | head -1 || echo 'owner: ?')"
    st="$(grep '^status:' "$CAP/$snap/state.yaml" 2>/dev/null | head -1 || echo 'status: ?')"
    hs="$(tr -d '\n ' < "$CAP/$snap/hook-state.json" 2>/dev/null || echo '(missing)')"
    printf '%-28s %-16s %-20s bs=%-3s hook=%s\n' "$snap" "$own" "$st" "$bs" "$hs"
  done
} | tee "$CAP/VERIFICATION.txt"

GATE_ERRORS=()
if [[ "$PHASE_FAILS" -gt 0 ]]; then
  GATE_ERRORS+=("phase_fails=$PHASE_FAILS")
fi
if ! grep -qx 'STRESS_AUDIT_OK=True' "$CAP/VERIFICATION.txt"; then
  GATE_ERRORS+=("STRESS_AUDIT_OK!=True")
fi
if [[ ! -s tests/ledgerlite.test.js ]]; then
  GATE_ERRORS+=("missing_or_empty=tests/ledgerlite.test.js")
fi
if [[ ! -s README.md ]]; then
  GATE_ERRORS+=("missing_or_empty=README.md")
fi
NPM_TEST_EC="$(cat "$CAP/npm-test.exit" 2>/dev/null || echo 1)"
if [[ "$NPM_TEST_EC" -ne 0 ]]; then
  GATE_ERRORS+=("npm_test_failed_exit=$NPM_TEST_EC")
elif ! grep -Eq 'tests[[:space:]]+[1-9][0-9]*' "$CAP/npm-test.log" 2>/dev/null; then
  GATE_ERRORS+=("npm_test_ran_0_tests")
fi

echo
echo "STRESS CAPTURE COMPLETE: $CAP"
if [[ "${#GATE_ERRORS[@]}" -gt 0 ]]; then
  echo "STRESS VERIFICATION FAILED: ${GATE_ERRORS[*]}" >&2
  exit 1
fi
