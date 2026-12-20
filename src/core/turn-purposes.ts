import type { TurnPurpose, TurnResult } from '../agents/types.js';

/** the purpose each kind of turn reports to the native runtime. */
export const purposes = {
  turn: 'user',
  handoff: 'user',
  answer: 'peer-answer',
  review: 'pr-review',
  repair: 'pr-repair',
  merge: 'pr-merge',
  continuation: 'review-continuation',
  correction: 'review-correction',
} as const satisfies Record<string, TurnPurpose>;

export type TurnKind = keyof typeof purposes;

/** the result of a turn whose input never reached the native runtime. */
export function unsentInput(): TurnResult {
  return { status: 'interrupted', text: '', inputUnsent: true };
}
