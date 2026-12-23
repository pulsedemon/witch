import { join, resolve } from 'node:path';
import type { Routed } from '../runtime/routing.js';
import { brief, reviewerCommand } from './review.js';
import type { Reviewer } from './reviewers.js';

/** Codex refuses a prompt over this many characters. briefs are measured in UTF-8 bytes, which are never fewer. */
export const reviewerInputLimit = 1_048_576;

/** the targets a working-tree copy staged from `listing` holds at their listed paths. a name that resolves elsewhere, as through a symbolic link, has no file there. */
export function copiedTargets(
  root: string,
  cwd: string,
  listing: ReadonlyMap<string, string>,
  resolved: ReadonlyMap<string, string>,
): string[] {
  const copied = new Set(
    Array.from(listing.keys(), (path) => resolve(root, path)),
  );

  return Array.from(resolved)
    .filter(([name, path]) => path === resolve(cwd, name) && copied.has(path))
    .map(([name]) => name);
}

/**
 * a round's briefs: the one brief when it fits or no split does, else several that each fit.
 * each copied target is inline in one brief and read from its file in the others. every other target is inline in all.
 */
export function briefParts(
  input: Parameters<typeof brief>[0],
  copied: readonly string[],
  limit = reviewerInputLimit,
): string[] {
  const whole = brief(input);
  const fits = (text: string) => Buffer.byteLength(text) <= limit;

  if (fits(whole) || !copied.length) return [whole];

  const pinned = Object.keys(input.texts).filter(
    (file) => !copied.includes(file),
  );

  const shown = (part: readonly string[]) =>
    brief({ ...input, part: [...pinned, ...part] });

  const parts: string[][] = [[]];

  for (const file of copied) {
    const current = parts.at(-1)!;

    if (current.length && !fits(shown([...current, file]))) parts.push([file]);
    else current.push(file);
  }

  const briefs = parts.map(shown);

  return briefs.length > 1 && briefs.every(fits) ? briefs : [whole];
}

/** each brief's file and its reviewers, one per route. brief k from 2 adds `-k` to those names, so an unsplit round keeps the old ones. */
export function briefReviewers(
  briefs: number,
  routes: readonly Routed[],
  {
    directory,
    round,
    run,
    prefix,
    denied,
  }: {
    directory: string;
    round: number;
    run: string;
    prefix: string;
    denied?: readonly string[];
  },
): { briefFile: string; reviewers: (Reviewer & { route: Routed })[] }[] {
  return Array.from({ length: briefs }, (_, part) => {
    const suffix = part ? `-${part + 1}` : '';
    const briefFile = join(directory, `round-${round}-brief${suffix}.md`);

    return {
      briefFile,
      reviewers: routes.map((route) => {
        const name = `review-${run}-${round}-${route.runtime}${suffix}`;
        const reportFile = join(directory, `${name}.md`);

        return {
          name,
          route,
          reportFile,
          command: reviewerCommand({
            prefix,
            route,
            name,
            reportFile,
            briefFile,
            denied,
          }),
        };
      }),
    };
  });
}
