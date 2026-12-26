import { z } from 'zod';
import {
  claimReference,
  rankingLifetime,
  portableReference,
  referenceFormats,
} from '../core/coordination/coordination-state.js';
import type { Ledger } from './coordination.js';

/** a chooser's full-check ranking of a project's tasks: the references it gave, most important first. */
export const rankingSchema = z.object({
  project: z.string(),
  savedAt: z.number(),
  tasks: z.array(z.string()),
});

export type Ranking = z.infer<typeof rankingSchema>;

/** the recommended task, then each runner-up that names neither it nor a task already listed, in portable form. */
export function ranked(
  project: string,
  reference: string,
  recommended: readonly string[],
  runnersUp: readonly string[],
): string[] {
  const listed = new Set(recommended);

  return [
    portableReference(reference, project),
    ...runnersUp.flatMap((value) => {
      const task = claimReference(value, project);

      if (task === undefined)
        throw new Error(
          `--runner-up ${value.trim()}: use ${referenceFormats}.`,
        );

      if (listed.has(task)) return [];

      listed.add(task);

      return [portableReference(value, project)];
    }),
  ];
}

/**
 * keeps `tasks` as `project`'s ranking from `savedAt`, in place of the one before it, whose save time it keeps
 * so a list passed back can't outlive the full check that began it. a list without a runner-up keeps nothing:
 * runners-up say the chooser did a full check.
 */
export function keep(
  ledger: Ledger,
  project: string,
  savedAt: number,
  tasks: string[],
): void {
  if (tasks.length < 2) return;

  const previous = ledger.rankings?.find(
    (ranking) => ranking.project === project,
  );

  ledger.rankings = [
    ...(ledger.rankings ?? []).filter((ranking) => ranking !== previous),
    { project, savedAt: previous?.savedAt ?? savedAt, tasks },
  ];
}

/**
 * the rankings still offered at `now`, without the tasks work has started on. those stay out after their claim
 * is released, since a named task has no source to show it done; a released suggestion's task comes back.
 */
export function fresh(
  { claims, rankings = [] }: Ledger,
  now: number,
): Ranking[] {
  const started = new Set(
    claims.flatMap((claim) => (claim.suggestion ? [] : claim.references)),
  );

  return rankings.flatMap((ranking) => {
    const tasks = ranking.tasks.filter(
      (task) => !started.has(claimReference(task, ranking.project)!),
    );

    return now - ranking.savedAt < rankingLifetime && tasks.length
      ? [{ ...ranking, tasks }]
      : [];
  });
}

/** the tasks of `project`'s ranking that no claim holds. */
export function unclaimed(
  { claims, rankings }: Ledger,
  project: string,
): string[] {
  const held = new Set(claims.flatMap((claim) => claim.references));
  const ranking = rankings?.find((ranking) => ranking.project === project);

  return (ranking?.tasks ?? []).filter((task) => {
    const reference = claimReference(task, project);

    return reference !== undefined && !held.has(reference);
  });
}
