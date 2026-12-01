import type { VendorHookAdapter } from './types.ts';

export const agyHook: Pick<VendorHookAdapter, 'key' | 'relPath' | 'allowStopNudge' | 'formatOutput'> = {
  key: 'agy',
  relPath: '.agents/hooks.json',
  allowStopNudge(payload) {
    if (payload.continuationActive === true) return false;
    return payload.terminationReason === 'NO_TOOL_CALL';
  },
  formatOutput(event, nudge) {
    if (event === 'PostToolUse') return {};
    if (event === 'PreInvocation') {
      return { injectSteps: [{ systemMessage: { systemMessage: nudge } }] };
    }
    if (event === 'Stop') return { decision: 'continue', reason: nudge };
    return {};
  },
};
