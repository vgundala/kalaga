import type { AgentConfig, AgentKey, HookConfig } from '../config.ts';

export interface UsageSnapshot {
  tokens: number;
  lastUsed: number | null;
  sessionHint: string | null;
  /** FEAT-012 U3: session records discovered for this repo. null = unknown,
   *  and a `?` is honest where a guess is not. */
  sessions?: number | null;
  /** FEAT-012 U11: recorded compaction entries. null = scan budget exhausted. */
  compactions?: number | null;
  /** FEAT-012 U10: the real context window of the model this session runs.
   *  Only for agents that publish a local catalog (pi). Never a quota. */
  contextWindow?: number | null;
  /** `provider/modelId` of the session's active model. */
  model?: string | null;
}

export interface VendorAdapter {
  key: AgentKey;
  config: AgentConfig;
  usage(repoDir: string): Promise<UsageSnapshot>;
  sessionFresh(repoDir: string, rec: { id: string; at: string }): Promise<boolean>;
  lastSessionText(repoDir: string): Promise<string>;
  resumeArgv(id: string): string[];
  liveAskArgv(prompt: string, sessionId: string | undefined, trust: boolean): string[];
}

export interface HookStatusSlice {
  installed: boolean;
  events: string[];
  error: string | null;
}

export interface VendorHookAdapter {
  key: AgentKey;
  relPath: string;
  install(repoDir: string, kalaBin: string, cfg: HookConfig): { gitignoreWarning: boolean };
  uninstall(repoDir: string): boolean;
  status(repoDir: string): HookStatusSlice;
  allowStopNudge(payload: Record<string, unknown>): boolean;
  formatOutput(event: string, nudge: string): Record<string, unknown>;
}
