import type { AgentConfig } from '../config.ts';
import { isValidSessionId } from '../util/sessionid.ts';

export function resumeArgv(agent: AgentConfig, id: string): string[] {
  if (!isValidSessionId(id)) throw new Error(`invalid session id for resume: ${JSON.stringify(id)}`);
  return [...agent.resumeByIdPrefix, id];
}

export function liveAskArgv(agent: AgentConfig, prompt: string, sessionId: string | undefined, trust: boolean): string[] {
  if (sessionId && agent.headlessResumePrefix) {
    resumeArgv(agent, sessionId);
    const trustArgs = trust && agent.trustFlags.length ? agent.trustFlags : [];
    return [...agent.headlessResumePrefix, ...trustArgs, sessionId, prompt];
  }
  const head: string[] = [];
  if (sessionId) {
    head.push(...resumeArgv(agent, sessionId));
    if (trust && agent.trustFlags.length) head.push(...agent.trustFlags);
  }
  return [...head, ...agent.headless, prompt];
}
