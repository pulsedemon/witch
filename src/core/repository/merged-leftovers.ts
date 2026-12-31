import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { errorMessage } from '../../errors.js';
import { unlessGone } from '../../persistence/json.js';
import { holdBranchAbsence } from './branch-hold.js';
import { branchConfig, headGit } from './branch-refs.js';
import { branchHeld, gitIn } from './checkout-git.js';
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

const effectiveConfig = (git: Git, branch: string) =>
  branchConfig(
    gitIn(git.cwd, git.signal, undefined, git.env, {
      stdoutEncoding: 'latin1',
    }),
    branch,
    true,
  );

const localSection = (git: Git, branch: string, path: string) =>
  branchConfig(
    gitIn(git.cwd, git.signal, undefined, git.env, {
      stdoutEncoding: 'latin1',
    }),
    branch,
    false,
    path,
  );

const localBytes = (path: string, signal?: AbortSignal) =>
  unlessGone(readFile(path, { signal })).catch((error: unknown) => {
    signal?.throwIfAborted();

    throw error;
  });

async function previewRemoval(git: Git, branch: string, input?: Buffer) {
  const directory = await mkdtemp(join(tmpdir(), 'witch-config-'));

  try {
    const copy = join(directory, 'config');
    await writeFile(copy, input ?? '');
    const preview = headGit(gitIn(git.cwd, git.signal, 'C', git.env), branch);

    const removed = await preview(
      'config',
      '--file',
      copy,
      '--remove-section',
      `branch.${branch}`,
    ).then(
      () => true,
      (error: unknown) => {
        const { code, stderr } = error as { code?: number; stderr?: string };

        if (
          code === 128 &&
          stderr
            ?.split('\n')
            .includes(`fatal: no such section: branch.${branch}`)
        )
          return false;

        throw error;
      },
    );

    return { removed, section: await localSection(git, branch, copy) };
  } finally {
    await rm(directory, { recursive: true });
  }
}

async function removeConfig(
  git: Git,
  branch: string,
  before: string,
  progress: MergeCleanup,
) {
  const path = await git('rev-parse', '--git-path', 'config');
  const localPath = path.startsWith('/') ? path : `${git.cwd}/${path}`;
  const input = await localBytes(localPath, git.signal);
  const preview = await previewRemoval(git, branch, input);
  const inputSection = await localSection(git, branch, localPath);

  if (
    (await effectiveConfig(git, branch)) !== before ||
    (await localSection(git, branch, localPath)) !== inputSection
  )
    return false;

  let written = false;

  const observe = async (read: Git) => {
    const section = await effectiveConfig(read, branch);
    const local = await localSection(read, branch, localPath);
    const added = hasNewConfig(section, before);

    if (written) {
      if (!added && local === preview.section) return { removed: section };

      // keep only what the removal left, so a resume recognizes the replacement
      const left = configEntries(section).filter((entry) =>
        configEntries(before).includes(entry),
      );

      return {
        removed: left.map((entry) => `${entry}\0`).join(''),
        replaced: true,
      };
    }

    if (preview.removed && local === preview.section && !added)
      return { removed: section };

    if (section === before && local === inputSection) return 'unchanged';

    return 'unconfirmed';
  };

  const checkpoint = (section: string) => {
    progress.configAfterUnset = section;
    progress.unset = '';
    delete progress.configRetry;
  };

  const write = headGit(
    gitIn(git.cwd, git.signal, undefined, git.env, {
      killSignal: 'SIGTERM',
      killGraceMs: 250,
    }),
    branch,
  );

  try {
    const failure = await write(
      'config',
      '--remove-section',
      `branch.${branch}`,
    ).then(
      () => {
        written = true;
      },
      (error: unknown) => {
        if (git.signal?.aborted) throw error;

        return `config section branch.${branch} stayed: ${errorMessage(error).trim()}`;
      },
    );

    const result = await observe(git);

    if (typeof result === 'object') {
      checkpoint(result.removed);

      return 'replaced' in result ? 'replaced' : true;
    }

    if (failure && result === 'unchanged') {
      progress.unset = failure;
      delete progress.configRetry;

      return true;
    }

    return false;
  } catch (error) {
    if (!git.signal?.aborted) throw error;

    // a stop deadline can release the caller before the writer exits
    if (error !== git.signal.reason) {
      progress.unconfirmed = true;

      throw git.signal.reason;
    }

    const recovery = gitIn(
      git.cwd,
      AbortSignal.timeout(1000),
      undefined,
      git.env,
    );

    const result = await observe(recovery).catch(() => 'unconfirmed' as const);

    if (typeof result === 'object') checkpoint(result.removed);
    else if (result === 'unchanged') progress.configRetry = before;
    else progress.unconfirmed = true;

    throw git.signal.reason;
  }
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
    return removeBranchPlans(git, branch, progress, did);

  const unread = `${did}, but could not read its config`;

  const before = await effectiveConfig(git, branch).catch(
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

    const section = await effectiveConfig(held, branch).catch(stopped);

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

    if (
      section !== before ||
      (progress.configRetry !== undefined && progress.configRetry !== section)
    )
      return {
        text: `${did}, but its config changed, so its config and plans stayed.`,
        cleaned: false as const,
      };

    if (progress.unset === undefined && section !== '') {
      const result = await removeConfig(held, branch, section, progress).catch(
        stopped,
      );

      if (result !== true)
        return {
          text:
            result === 'replaced'
              ? `${did}. Removed its local config section, but its config changed, so its remaining config and plans stayed.`
              : `${did}, but its config changed, so its config and plans stayed.`,
          cleaned: false as const,
        };
    }

    return removeBranchPlans(held, branch, progress, did);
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

async function removeBranchPlans(
  git: Git,
  branch: string,
  progress: MergeCleanup,
  did: string,
): Promise<{ plans: string; kept: string }> {
  const { signal } = git;
  const unset = (progress.unset ??= '');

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
