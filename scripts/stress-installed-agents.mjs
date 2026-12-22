#!/usr/bin/env node
/**
 * LedgerLite stress roster: installed agents on PATH in stress priority order.
 * Requires at least 3 of agy, claude, grok, codex, pi.
 */
import { agentFor, isInstalled } from '../src/config.ts';

const STRESS_ORDER = ['agy', 'claude', 'grok', 'codex', 'pi'];

const installed = STRESS_ORDER.filter((key) => {
  try {
    return isInstalled(agentFor(key));
  } catch {
    return false;
  }
});

if (installed.length < 3) {
  console.error(
    `ledgerlite stress needs at least 3 agents on PATH from [${STRESS_ORDER.join(', ')}]; found: ${installed.join(', ') || 'none'}`,
  );
  process.exit(1);
}

console.log(installed.join(','));