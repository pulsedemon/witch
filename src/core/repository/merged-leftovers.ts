import { realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { errorMessage } from '../../errors.js';
import { holdBranchAbsence } from './branch-hold.js';
import { branchConfig, headGit } from './branch-refs.js';
import { branchHeld } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import {
  heldBranch,
  keepBranch,
  keepReplacement,
  RetryHeadLookup,
} from './head-retention.js';
import type { MergeCleanup } from './merged.js';
import { removePlans } from './merged-plans.js';
import type { PullRequest } from './pull-requests.js';

export const list = (items: string[]) =>
  items.length > 1
    ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
    : items[0]!;

const named = (paths: string[]) =>
  `${paths.length > 1 ? 'plans' : 'plan'} ${list(paths.map((path) => basename(path)))}`;

function configEntries(section: string): string[] {
  const fields = section.split('\0');
  const entries: string[] = [];

  for (let i = 0; i + 1 < fields.length; i += 2)
    entries.push(`${fields[i]}\0${fields[i + 1]}`);

  return entries;
}

function hasNewConfig(section: string, baseline: string): boolean {
  const expected = configEntries(baseline);
  let next = 0;

  return configEntries(section).some((entry) => {
    const index = expected.indexOf(entry, next);
    next = index + 1;

    return index < 0;
  });
}

async function survivingConfig(git: Git, section: string): Promise<string> {
  const local = await realpath(
    resolve(git.cwd, await git('rev-parse', '--git-path', 'config')),
  );

  const survivors: string[] = [];

  for (const entry of configEntries(section)) {
    const origin = entry.slice(0, entry.indexOf('\0'));

    if (
      origin.startsWith('file:') &&
      (await realpath(resolve(git.cwd, origin.slice(5)))) === local
    )
      continue;

    survivors.push(entry + '\0');
  }

  return survivors.join('');
}

/** cancellation identity keeps interrupted cleanup resumable. */
export const failing =
  (did: string, signal?: AbortSignal) =>
  (error: unknown): never => {
    if (error === signal?.reason || error instanceof RetryHeadLookup)
      throw error;

    throw new Error(`${did}: ${errorMessage(error).trim()}`, { cause: error });
  };

/**
 * removes the merged branch's config section and its plans while Git keeps the branch from being created. returns the
 * plans it removed, named, and what stayed with the reason, or why all of it stays. `did` opens its failures and the
 * changed-config text.
 */
export async function removeLeftovers(
  git: Git,
  pullRequest: PullRequest,
  progress: MergeCleanup,
  did: string,
): Promise<{ plans: string; kept: string } | { text: string; cleaned: false }> {
  const { branch } = pullRequest;

  if (progress.unset !== undefined && progress.plans?.done)
    return removeConfigAndPlans(git, branch, progress, did, false);

  const unread = `${did}, but could not read its config`;

  const before = await branchConfig(git, branch, true).catch(
    failing(unread, git.signal),
  );

  // the work's own failures already say what it did
  let failed: unknown;

  const leftovers = async (held: Git) => {
    const stopped = failing(unread, held.signal);

    const kept = await keepReplacement(held, pullRequest, progress).catch(
      stopped,
    );

    if (kept) return kept;

    const unlisted = failing(
      `${did}, but could not read its worktrees`,
      held.signal,
    );

    if (await branchHeld(headGit(held, branch), branch).catch(unlisted))
      return heldBranch(pullRequest, progress);

    const section = await branchConfig(held, branch, true).catch(stopped);

    if (
      progress.unset === '' &&
      hasNewConfig(section, progress.configAfterUnset ?? '')
    ) {
      const removed = progress.plans?.removed ?? [];

      return {
        text: removed.length
          ? `${did}; removed ${named(removed)}, but its config was replaced, so its config and remaining plans stayed.`
          : `${did}, but its config was replaced, so its config and plans stayed.`,
        cleaned: false as const,
      };
    }

    // config Git doesn't lock can still change after this read
    if (section !== before)
      return {
        text: `${did}, but its config changed, so its config and plans stayed.`,
        cleaned: false as const,
      };

    if (progress.unset === undefined)
      progress.configAfterUnset = section
        ? await survivingConfig(held, section).catch(stopped)
        : '';

    return removeConfigAndPlans(held, branch, progress, did, section !== '');
  };

  const outcome = await holdBranchAbsence(git, branch, (held) =>
    leftovers(held).catch((error: unknown) => {
      failed = error;

      throw error;
    }),
  ).catch((error: unknown) => {
    if (error === failed) throw error;

    return failing(
      `${did}, but its config and plans couldn't be held`,
      git.signal,
    )(error);
  });

  return outcome === 'present'
    ? keepBranch(pullRequest, `${branch} was recreated`, progress)
    : outcome;
}

async function removeConfigAndPlans(
  git: Git,
  branch: string,
  progress: MergeCleanup,
  did: string,
  configured: boolean,
): Promise<{ plans: string; kept: string }> {
  const { signal } = git;
  const hasConfig = progress.unset === undefined && configured;

  const unset = (progress.unset ??= hasConfig
    ? await headGit(git, branch)(
        'config',
        '--remove-section',
        `branch.${branch}`,
      ).then(
        () => '',
        (error: unknown) => {
          if (error === signal?.reason) throw error;

          return `config section branch.${branch} stayed: ${errorMessage(error).trim()}`;
        },
      )
    : '');

  const { removed, stayed, mentioned, reason, unlisted } = await removePlans(
    git,
    branch,
    (progress.plans ??= {
      removed: [],
      stayed: [],
      mentioned: [],
      ledgers: [],
    }),
    signal,
  ).catch(
    failing(
      `${did}${unset && ` (${unset})`}, but could not locate its plans`,
      signal,
    ),
  );

  return {
    plans: removed.length ? named(removed) : '',
    kept: [
      unset,
      reason && `${named(stayed)} stayed: ${reason}`,
      mentioned.length &&
        `${named(mentioned)} stayed: not recognized as for ${branch} alone`,
      unlisted && `plans stayed: ${unlisted}`,
    ]
      .filter(Boolean)
      .join(' and '),
  };
}
