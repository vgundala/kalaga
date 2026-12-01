import type { VendorHookAdapter } from './types.ts';

export const cursorHook: Pick<VendorHookAdapter, 'key' | 'relPath' | 'allowStopNudge' | 'formatOutput'> = {
  key: 'cursor',
  relPath: '.cursor/hooks.json',
  allowStopNudge(payload) {
    if (payload.stop_hook_active === true || payload.status === 'aborted') return false;
    if (typeof payload.loop_count === 'number' && payload.loop_count > 0) return false;
    return true;
  },
  formatOutput(event, nudge) {
    if (event === 'PostToolUse') return { additional_context: nudge };
    if (event === 'Stop') return { followup_message: nudge };
    return {};
  },
};
