import type { TurnPurpose } from '../agents/types.js';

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
