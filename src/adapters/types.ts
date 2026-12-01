import type { AgentConfig, AgentKey, HookConfig } from '../config.ts';

export interface UsageSnapshot {
  tokens: number;
  lastUsed: number | null;
  sessionHint: string | null;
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
