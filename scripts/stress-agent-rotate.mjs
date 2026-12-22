#!/usr/bin/env node
/**
 * Order installed stress agents for a milestone attempt: non-limit agents first,
 * then optional rotation so M2 does not always retry the same order as M1.
 *
 * Usage: node stress-agent-rotate.mjs <repoDir> <comma-agents> [milestoneIndex]
 */
import { loadState } from '../src/state/state.ts';

const repoDir = process.argv[2];
const csv = process.argv[3] ?? '';
const offset = Math.max(0, Number.parseInt(process.argv[4] ?? '0', 10) || 0);
const installed = csv.split(',').map((s) => s.trim()).filter(Boolean);

function agentLooksLimited(agent, state) {
  if (!state) return false;
  const blob = [
    ...(state.negative_constraints ?? []),
    state.notes ?? '',
    ...(state.done ?? []),
  ].join('\n').toLowerCase();
  const a = agent.toLowerCase();
  if (!blob.includes(a)) return false;
  if (blob.includes(`${a} limit hit`)) return true;
  if (blob.includes(a) && (blob.includes('quota limit') || blob.includes('quota exceeded'))) return true;
  return false;
}

const ready = [];
const tired = [];
for (const a of installed) {
  (agentLooksLimited(a, loadState(repoDir)) ? tired : ready).push(a);
}
const ordered = [...ready, ...tired];
const n = ordered.length;
if (n === 0) {
  console.error('stress-agent-rotate: no agents');
  process.exit(1);
}
const rot = [...ordered.slice(offset % n), ...ordered.slice(0, offset % n)];
console.log(rot.join(','));