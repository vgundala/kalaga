import type { AgentConfig, AgentKey } from '../config.ts';
import { agyAdapter } from './agy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { cursorAdapter } from './cursor.ts';
import { grokAdapter } from './grok.ts';
import { piAdapter } from './pi.ts';
import type { VendorAdapter } from './types.ts';

const ADAPTERS: Record<AgentKey, VendorAdapter> = {
  agy: agyAdapter,
  cursor: cursorAdapter,
  grok: grokAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  pi: piAdapter,
};

export const AGENT_ORDER: AgentKey[] = ['agy', 'cursor', 'grok', 'claude', 'codex', 'pi'];

export function adapterFor(key: string): VendorAdapter {
  const a = ADAPTERS[key as AgentKey];
  if (!a) throw new Error(`unknown agent '${key}' (known: ${AGENT_ORDER.join(', ')})`);
  return a;
}

/** Built-in roster. Ceilings are fixed; ~/.kala/config.yaml does not override them. */
export const AGENTS: Record<AgentKey, AgentConfig> = Object.fromEntries(
  AGENT_ORDER.map((k) => [k, ADAPTERS[k].config]),
) as Record<AgentKey, AgentConfig>;

/** Shallow copies so callers cannot mutate the builtins (SEC-001 M1). */
export function loadAgents(): Record<AgentKey, AgentConfig> {
  return Object.fromEntries(
    AGENT_ORDER.map((k) => {
      // Deep copy: a caller that pushes into `headless` or `trustFlags` of the
      // loaded copy must not corrupt the built-in roster (it shares no arrays).
      return [k, structuredClone(AGENTS[k])];
    }),
  ) as Record<AgentKey, AgentConfig>;
}

export function agentFor(key: string): AgentConfig {
  const a = loadAgents()[key as AgentKey];
  if (!a) throw new Error(`unknown agent '${key}' (known: ${AGENT_ORDER.join(', ')})`);
  return a;
}
