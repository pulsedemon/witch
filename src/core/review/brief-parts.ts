import { join, resolve } from 'node:path';
import type { Routed } from '../runtime/routing.js';
import { brief, reviewerCommand } from './review.js';
import type { Reviewer } from './reviewers.js';

/** Codex refuses a prompt over this many characters. briefs are measured in UTF-8 bytes, which are never fewer. */
export const reviewerInputLimit = 1_048_576;

export function repairBrief(input: Parameters<typeof brief>[0]) {
  let size = Buffer.byteLength(input.conflict!.log);

  for (const [file, text] of Object.entries(input.texts)) {
    if (!input.staged?.includes(file)) size += Buffer.byteLength(text);

    if (size > reviewerInputLimit) return;
  }

  const parts = briefParts(input);

  if (Buffer.byteLength(parts[0]!) <= reviewerInputLimit) return parts;
}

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
 * the earlier requests' section never changes the split: it joins the briefs only when each still fits.
 */
export function briefParts(
  input: Parameters<typeof brief>[0],
  copied: readonly string[] = [],
  limit = reviewerInputLimit,
): string[] {
  const { earlier, ...bare } = input;
  const fits = (text: string) => Buffer.byteLength(text) <= limit;

  const pinned = Object.keys(input.texts).filter(
    (file) => !copied.includes(file),
  );

  const shown = (base: typeof input, part: readonly string[]) =>
    brief({ ...base, part: [...pinned, ...part] });

  const whole = brief(bare);
  let split: string[][] | undefined;

  if (!fits(whole) && copied.length) {
    const parts: string[][] = [[]];

    for (const file of copied) {
      const current = parts.at(-1)!;

      if (current.length && !fits(shown(bare, [...current, file])))
        parts.push([file]);
      else current.push(file);
    }

    if (parts.length > 1 && parts.every((part) => fits(shown(bare, part))))
      split = parts;
  }

  const build = (base: typeof input) =>
    split ? split.map((part) => shown(base, part)) : [brief(base)];

  const plain = split ? build(bare) : [whole];

  if (!earlier) return plain;

  const joined = build(input);

  return joined.every(fits) ? joined : plain;
}

/** each brief's file and its reviewers, one per route. brief k from 2 adds `-k` to those names; the first brief takes no suffix. */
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
