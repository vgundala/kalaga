// The "router" — deliberately dumb per the design decision.
// No context-window logic, no tag affinity, and (FEAT-012 U5) no headroom term:
// a limit hit is the trigger and it cannot be forecast from token counts, so
// ranking is (owns the handoff state) → (least recently used) → (installed).
// The result is a shortlist with a recommended pick; the user always confirms.
import type { AgentUsage } from './ledger.ts';
import type { HandoffState } from './state/state.ts';

export interface Recommendation {
  agent: AgentUsage['agent'];
  reason: string;
  score: number; // higher = better; only for ordering, not shown as a magic number
}

/** Rank agents that can take over (or start with). Uninstalled CLIs are
 *  never listed; the exhausted one is excluded. No agent is demoted for having
 *  "low headroom" — that number was never the vendor's balance. */
/** Agents recorded as limit-hit in handoff state — deprioritized until no one else is left. */
export function limitTiredAgents(state: HandoffState | null | undefined): Set<string> {
  const tired = new Set<string>();
  if (!state) return tired;
  for (const line of state.negative_constraints ?? []) {
    const m = /^([a-z]+) limit hit:/i.exec(line.trim());
    if (m) tired.add(m[1].toLowerCase());
  }
  return tired;
}

export function rankTakers(
  ledger: AgentUsage[],
  dead: string | null,
  stateOwner: string | null,
  state: HandoffState | null = null,
  allowTired = false,
): Recommendation[] {
  const tired = allowTired ? new Set<string>() : limitTiredAgents(state);
  const recs: Recommendation[] = [];
  for (const u of ledger) {
    if (u.agent === dead) continue;
    if (tired.has(u.agent)) continue;
    if (!u.installed) continue;
    let score = 0;
    const bits: string[] = [];
    // least recently used wins (never used = most fresh)
    const age = u.lastUsed ? Date.now() - u.lastUsed : Infinity;
    score += Math.min(age / 3_600_000, 100); // up to +100 per hour since last use
    bits.push(u.lastUsed ? `used ${ago(u.lastUsed)} ago` : 'unused this window');
    // owns the current handoff state → lossless resume
    if (stateOwner && u.agent === stateOwner) {
      score += 250;
      bits.unshift('owns current handoff state');
    }
    recs.push({ agent: u.agent, reason: bits.join(', '), score });
  }
  const sorted = recs.sort((a, b) => b.score - a.score);
  if (sorted.length === 0 && !allowTired && tired.size > 0) {
    return rankTakers(ledger, dead, stateOwner, state, true);
  }
  return sorted;
}

function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
