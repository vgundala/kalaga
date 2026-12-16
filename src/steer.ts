// FEAT-014 — the handoff approval question.
//
// The taker is *supposed* to plow through with what `.kala/state.yaml` says.
// That is the right default. What was missing is the moment where the user can
// say "not that — do this instead". So at a handoff seam Kalaga shows the
// recorded next step and asks, with an answer space wider than Yes/No:
//
//   Enter / y   → proceed with the recorded next step
//   <any text>  → that text IS the alternate direction; it becomes next_step
//   q / n       → stay put, launch nothing
//
// It is a question, not a gate. Nothing is ever refused for want of an answer:
// off-TTY (scripts, CI, pipes) the prompt is skipped entirely and the taker
// launches with whatever the state says. Only an explicit `q`/`n` declines.
//
// Kalaga records the user's words; it never invents a direction.
import { sanitizeHandoffField } from './prompt.ts';

export const STEER_MAX = 300;   // cap for a user-typed alternate direction
export const STEER_PROMPT =
  'proceed?  [Enter = yes · type an alternate direction · q = stay]';

export interface SteerResult {
  /** True when the user explicitly declined the launch. */
  stay: boolean;
  /** The user's alternate direction, null when they approved as-is. */
  alternate: string | null;
}

/** Pure answer decoder — unit-tested. Anything that is not a decline is a
 *  proceed; text is an alternate direction. */
export function interpretSteer(raw: string): SteerResult {
  const t = raw.trim();
  const n = t.toLowerCase();
  if (n === 'q' || n === 'e' || n === 'n' || n === 'no' || n === 'exit') return { stay: true, alternate: null };
  if (t === '' || n === 'y' || n === 'yes') return { stay: false, alternate: null };
  return { stay: false, alternate: sanitizeHandoffField(t, STEER_MAX) };
}

/** The question as rendered lines. Shows what is being approved. Pure. */
export function steerLines(nextStep: string, owner: string | null): string[] {
  const who = owner ? ` (recorded by ${owner})` : '';
  return [
    `  approve the next step${who}:`,
    `  ${sanitizeHandoffField(nextStep, 200)}`,
    `  ${STEER_PROMPT} `,
  ];
}

export interface SteerInput {
  nextStep: string;
  owner: string | null;
  isTTY: boolean;
  /** Line reader, injected so tests need no terminal. */
  ask?: () => Promise<string>;
  write?: (s: string) => void;
}

/** Ask. Off-TTY returns "proceed as recorded" without reading anything. */
export async function askSteer(input: SteerInput): Promise<SteerResult> {
  if (!input.isTTY || !input.ask) return { stay: false, alternate: null };
  const write = input.write ?? ((s: string) => process.stderr.write(s));
  write(steerLines(input.nextStep, input.owner).join('\n') + '\n');
  return interpretSteer(await input.ask());
}

/** Is there a recorded direction worth asking about? A blank or placeholder
 *  next step is not — asking "proceed?" about "ask the user what to do" is noise. */
export function hasSteerableStep(nextStep: string | undefined | null): boolean {
  const t = (nextStep ?? '').trim();
  return t.length > 0 && !/^read the repo, then ask the user what to do$/i.test(t);
}