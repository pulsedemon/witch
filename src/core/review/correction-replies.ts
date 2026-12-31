import { createHash } from 'node:crypto';
import { z } from 'zod';
import { lastJsonBlock, type Finding, type Texts } from './review.js';

const declinesSchema = z.object({
  declined: z.array(
    z.object({
      blocker: z.number().int().positive(),
      reason: z.string().trim().min(1),
      cause: z.unknown().optional(),
    }),
  ),
});

const repairCorrectionSchema = declinesSchema.extend({
  fixed: z.array(z.number().int().positive()),
  // z.record drops __proto__, which can be a literal target path.
  screened: z.custom<Record<string, unknown>>(
    (value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value),
  ),
});

/** without a verification round every discovery blocker needs an explicit disposition. */
export function parseRepairCorrection(
  reply: string,
  blockers: readonly Finding[],
  before: Texts,
  after: Texts,
): Declined[] | { invalid: string } {
  const block = lastJsonBlock(reply, true);

  const correction =
    'json' in block
      ? repairCorrectionSchema.safeParse(block.json).data
      : undefined;

  if (!correction)
    return { invalid: 'the repair correction lacks a valid screening reply' };

  const { screened, fixed, declined } = correction;

  if (!matchesScreened(screened, before, after))
    return { invalid: 'the repair edits do not match a screened correction' };

  if (fixed.length && !Object.keys(screened).length)
    return { invalid: 'the repair reported a fix without editing a target' };

  if (fixed.length + declined.length !== blockers.length)
    return { invalid: 'the repair left a blocker unresolved' };

  return checkedReasons(blockers, declined, fixed);
}

/** every changed target has the digest of its current bytes, and nothing else has one. */
function matchesScreened(
  screened: Record<string, unknown>,
  before: Texts,
  after: Texts,
) {
  const edits = Object.entries(after).filter(
    ([file, text]) => before[file] !== text,
  );

  return (
    edits.length === Object.keys(screened).length &&
    edits.every(
      ([file, text]) =>
        Object.hasOwn(screened, file) &&
        screened[file] === createHash('sha256').update(text).digest('hex'),
    )
  );
}

const screenedSchema = repairCorrectionSchema.pick({ screened: true });

/** a feedback correction's screened digests must cover exactly the target bytes Witch read after it replied. */
export function checkScreenedCorrection(
  reply: string,
  before: Texts,
  after: Texts,
): string | undefined {
  const block = lastJsonBlock(reply, true);

  const parsed =
    'json' in block ? screenedSchema.safeParse(block.json).data : undefined;

  if (!parsed) return 'the review correction lacks screened target digests';

  if (!matchesScreened(parsed.screened, before, after))
    return 'the review correction edits do not match its screened digests';
}

const expansionSchema = declinesSchema.extend({
  expand: declinesSchema.shape.declined,
});

export function parseExpansion(
  reply: string,
  blockers: readonly Finding[],
): Declined[] | { invalid: string } {
  const block = lastJsonBlock(reply, true);

  if (
    !('json' in block) ||
    typeof block.json !== 'object' ||
    block.json === null ||
    !Object.hasOwn(block.json, 'expand')
  )
    return [];

  const parsed = expansionSchema.safeParse(block.json);

  if (!parsed.success)
    return { invalid: 'the review correction returned an invalid expansion' };

  const { expand, declined } = parsed.data;

  return checkedReasons(
    blockers,
    expand,
    declined.map(({ blocker }) => blocker),
  );
}

type Reasons = z.infer<typeof declinesSchema>['declined'];

function checkedReasons(
  blockers: readonly Finding[],
  reasons: Reasons,
  other: number[] = [],
): Declined[] | { invalid: string } {
  const ids = [...reasons.map(({ blocker }) => blocker), ...other];

  if (
    new Set(ids).size !== ids.length ||
    ids.some((id) => id > blockers.length)
  )
    return {
      invalid: 'the review correction named invalid or conflicting blockers',
    };

  return reasons.map(({ blocker, reason }) => ({
    finding: blockers[blocker - 1]!,
    reason,
  }));
}

/** a blocking finding a correction turn declined on one of `correctionPrompt`'s grounds, with its reason. */
export interface Declined {
  finding: Finding;
  reason: string;
  /** discovery's claim that neither the outgoing change nor a review edit caused or worsened the defect. */
  cause?: true;
}

/** the blockers, numbered from 1 as `correctionPrompt` lists them, that a correction turn's reply declines; none when its block is missing, invalid or doesn't end the reply. */
export function parseDeclines(
  reply: string,
  blockers: readonly Finding[],
  allowCause = false,
): Declined[] {
  const block = lastJsonBlock(reply, true);

  const result =
    'json' in block ? declinesSchema.safeParse(block.json) : undefined;

  const declined = new Map<number, Declined>();

  for (const { blocker, reason, cause } of result?.data?.declined ?? []) {
    const finding = blockers[blocker - 1];

    if (finding)
      declined.set(blocker, {
        finding,
        reason,
        ...(allowCause && cause === true && { cause }),
      });
  }

  return [...declined.values()];
}
