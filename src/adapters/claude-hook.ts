import type { VendorHookAdapter } from './types.ts';

export const claudeHook: Pick<VendorHookAdapter, 'key' | 'relPath' | 'allowStopNudge' | 'formatOutput'> = {
  key: 'claude',
  relPath: '.claude/settings.local.json',
  allowStopNudge(payload) {
    return payload.stop_hook_active !== true;
  },
  formatOutput(event, nudge) {
    if (event === 'PostToolUse') {
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: nudge } };
    }
    if (event === 'Stop') return { decision: 'block', reason: nudge };
    return {};
  },
};
