// Per-agent headroom. Vendor store parsers live in src/adapters/<agent>.ts.
// This module only asks the registry and reports logged vs estimated honestly.
import { loadAgents, AGENT_ORDER, isInstalled, cursorAgentFoldsIntoGrok } from './config.ts';
import type { AgentKey, AgentConfig } from './config.ts';
import { adapterFor } from './adapters/index.ts';
import { grokSessionHint } from './adapters/grok.ts';
import { isValidSessionId } from './util/sessionid.ts';

export { normalizeEpochMs, repoPathVariants } from './adapters/store-shared.ts';
export { parseGrokTokenTotal, grokSessionHint } from './adapters/grok.ts';
export { agyCliRoot, agyConversationDbPath, resolveAgySession, agySessionHint } from './adapters/agy.ts';
export { codexHome, codexSessionHint } from './adapters/codex.ts';
export type { CodexThreadHit } from './adapters/codex.ts';

export interface AgentUsage {
  agent: AgentKey;
  installed: boolean;
  tokens: number;
  exact: boolean;
  /** FEAT-012 U3: sessions discovered for this repo. null = unknown. */
  sessions: number | null;
  /** FEAT-012 U11: compaction entries recorded for this repo. null = unknown. */
  compactions: number | null;
  /** FEAT-012 U10: real context window of the active model, when cataloged. */
  contextWindow: number | null;
  /** Active model as `provider/modelId`, when known. */
  model: string | null;
  lastUsed: number | null;
  sessionHint: string | null;
}

export function exactFor(agent: AgentConfig): boolean {
  return agent.store.kind === 'jsonl' || agent.store.kind === 'sqlite';
}

/** Captured session token for one agent, or null when nothing is known.
 *  Grok's usage() may spawn `grok usage`; the id itself comes from sqlite only. */
export async function sessionHintFor(agent: AgentConfig, repoDir: string): Promise<string | null> {
  if (agent.key === 'grok') {
    const hint = await grokSessionHint(repoDir);
    return hint.sid && isValidSessionId(hint.sid) ? hint.sid : null;
  }
  const hint = (await adapterFor(agent.key).usage(repoDir)).sessionHint;
  if (agent.key === 'codex' || agent.key === 'agy') {
    return hint && isValidSessionId(hint) ? hint : null;
  }
  return hint;
}

export async function readLedger(repoDir: string): Promise<AgentUsage[]> {
  const agents = loadAgents();
  const folded = cursorAgentFoldsIntoGrok();
  const keys = AGENT_ORDER.filter((key) => !(folded && key === 'cursor'));
  return Promise.all(keys.map(async (key) => {
    const cfg = agents[key];
    const u = await adapterFor(key).usage(repoDir);
    return {
      agent: key,
      installed: isInstalled(cfg),
      tokens: u.tokens,
      exact: exactFor(cfg),
      sessions: u.sessions ?? null,
      compactions: u.compactions ?? null,
      contextWindow: u.contextWindow ?? null,
      model: u.model ?? null,
      lastUsed: u.lastUsed,
      sessionHint: u.sessionHint,
    };
  }));
}
