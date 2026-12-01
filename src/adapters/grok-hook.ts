import type { VendorHookAdapter } from './types.ts';

export const grokHook: Pick<VendorHookAdapter, 'key' | 'relPath' | 'allowStopNudge' | 'formatOutput'> = {
  key: 'grok',
  relPath: '.grok/hooks/kalaga-checkpoint.json',
  allowStopNudge(payload) {
    if (payload.stopHookActive === true || payload.stop_hook_active === true) return false;
    if (typeof payload.subagentType === 'string' && payload.subagentType.length > 0) return false;
    if (typeof payload.reason === 'string' && payload.reason !== 'end_turn') return false;
    return true;
  },
  formatOutput(event, nudge) {
    if (event === 'PostToolUse') {
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: nudge } };
    }
    if (event === 'Stop') return { decision: 'block', reason: nudge };
    return {};
  },
};
