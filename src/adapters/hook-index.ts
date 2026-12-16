import type { AgentKey } from '../config.ts';
import { agyHook } from './agy-hook.ts';
import { claudeHook } from './claude-hook.ts';
import { codexHook } from './codex-hook.ts';
import { cursorHook } from './cursor-hook.ts';
import { grokHook } from './grok-hook.ts';
import { piHook } from './pi-hook.ts';

const HOOKS = {
  agy: agyHook,
  cursor: cursorHook,
  grok: grokHook,
  claude: claudeHook,
  codex: codexHook,
  pi: piHook,
};

export type HookPolicy = (typeof HOOKS)[AgentKey];

export function hookAdapterFor(key: string): HookPolicy {
  const h = HOOKS[key as AgentKey];
  if (!h) throw new Error(`unknown hook agent '${key}'`);
  return h;
}
