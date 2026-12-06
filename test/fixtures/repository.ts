import type { Repository } from '../../src/core/repository/repository.js';
import type { PullRequest } from '../../src/core/repository/pull-requests.js';
import { projectKey } from '../../src/memory/memory.js';

/** the project of a checkout whose origin is GitHub's `owner/name`, as in `git@github.com:o/r.git`. */
export const githubProject = (repository: string) =>
  projectKey(`github.com/${repository}`);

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
