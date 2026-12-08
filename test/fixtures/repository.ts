import { setImmediate } from 'node:timers/promises';
import { vi } from 'vitest';
import type {
  Repository,
  RepositoryWatch,
} from '../../src/core/repository/repository.js';
import { until } from './within.js';
import type { PullRequest } from '../../src/core/repository/pull-requests.js';

/** open pull request #7 from `feat/x` into `main`; only an open one gets `checks`, as `parsePullRequest` reads it. */
export function pullRequest(fields: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    state: 'OPEN',
    branch: 'feat/x',
    commit: 'a1b2c3',
    base: 'main',
    ...((fields.state ?? 'OPEN') === 'OPEN' ? { checks: 'passing' } : {}),
    ...fields,
  };
}

/** a clean checkout of `feat/x` with nothing ahead, behind or changed. */
export function repositoryRead(fields: Partial<Repository> = {}): Repository {
  return {
    branch: 'feat/x',
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    conflicts: 0,
    untracked: 0,
    ...fields,
  };
}

/** `gh pr view --json` output for pull request #4 from `feat/x` into `develop`, before `fields`. */
export const view = (fields: object) =>
  JSON.stringify({
    number: 4,
    url: 'https://x.test/4',
    headRefName: 'feat/x',
    headRefOid: 'a1b2c3',
    baseRefName: 'develop',
    mergeable: 'MERGEABLE',
    mergedAt: null,
    ...fields,
  });

export const firstRead = (watch: RepositoryWatch) =>
  until('the first read', () => watch.pullRequestReadAt !== undefined);

/** advances the fake clock 5 s and waits for the pull request read it starts to finish; `pullRequestReadAt` moves in the same step that publishes it. */
export async function advanceRead(watch: RepositoryWatch) {
  const before = watch.pullRequestReadAt;
  await vi.advanceTimersByTimeAsync(5000);

  await until(
    'the pull request read',
    () => watch.pullRequestReadAt !== before,
  );
}

/** advances the fake clock and lets the continuations it started run, for a tick that should read nothing. */
export async function advanceIdle(ms = 5000) {
  await vi.advanceTimersByTimeAsync(ms);
  await setImmediate();
}
