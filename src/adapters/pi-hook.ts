import type { VendorHookAdapter } from './types.ts';

/** Project-local pi extension. Pi auto-discovers `.pi/extensions/<name>/*.js`
 *  one level deep, but loads it only after the project is trusted. */
export const PI_EXTENSION_REL = '.pi/extensions/kalaga-checkpoint/index.js';

/** pi has no hooks.json and no stop_hook_active re-entry flag; kalaga's own
 *  edit-count gate (stopNudgedEdits) is what keeps a Stop from looping. */
export const piHook: Pick<VendorHookAdapter, 'key' | 'relPath' | 'allowStopNudge' | 'formatOutput'> = {
  key: 'pi',
  relPath: PI_EXTENSION_REL,
  allowStopNudge(payload) {
    return payload.stop_hook_active !== true;
  },
  // Same JSON shape as the other vendors so the shim reads one field. The shim
  // turns it into a `custom_message` entry; pi decides whether to keep running.
  formatOutput(event, nudge) {
    if (event === 'Stop') return { decision: 'block', reason: nudge };
    return { hookSpecificOutput: { hookEventName: event, additionalContext: nudge } };
  },
};