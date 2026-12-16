// The "router" — deliberately dumb per the design decision.
// No context-window logic, no tag affinity, and (FEAT-012 U5) no headroom term:
// a limit hit is the trigger and it cannot be forecast from token counts, so
// ranking is (owns the handoff state) → (least recently used) → (installed).
// The result is a shortlist with a recommended pick; the user always confirms.
import type { AgentUsage } from './ledger.ts';

export interface Recommendation {
  agent: AgentUsage['agent'];
  reason: string;
  score: number; // higher = better; only for ordering, not shown as a magic number
}

/** Rank agents that can take over (or start with). Uninstalled CLIs are
 *  never listed; the exhausted one is excluded. No agent is demoted for having
 *  "low headroom" — that number was never the vendor's balance. */
export function rankTakers(
  ledger: AgentUsage[],
  dead: string | null,
  stateOwner: string | null,
): Recommendation[] {
  const recs: Recommendation[] = [];
  for (const u of ledger) {
    if (u.agent === dead) continue;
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
  return recs.sort((a, b) => b.score - a.score);
}

function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
