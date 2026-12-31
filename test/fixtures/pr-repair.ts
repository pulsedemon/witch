import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi, type TestContext } from 'vitest';
import { watchConflicts } from '../../src/core/repository/pr-repair.js';
import type { Repository } from '../../src/core/repository/repository.js';
import { parsePullRequest } from '../../src/core/repository/pull-requests.js';
import type { PullRequest } from '../../src/core/repository/pull-requests.js';
import type { ConversationRecord } from '../../src/core/state.js';
import { orderedCleanup } from './cleanup.js';
import { notices, quiescent, when } from './coordinator.js';
import { git, unitCoordinationFixture } from './coordination.js';
import { identity } from './git.js';
import { record as savedRecord } from './feedback-reviews.js';
import {
  pullRequest as openPullRequest,
  repositoryRead,
  view,
} from './repository.js';

export const head = (n: number) => String(n).repeat(40);

export const repairPrefix =
  'Witch started this turn to repair the merge conflict';

export const checkPrefix =
  'Witch started this turn to repair the failed checks';

export const blockedPrefix =
  'Witch started this turn to repair the blocked merge';

export const job = (n: number) =>
  `https://github.com/o/r/actions/runs/1/job/${n}`;

/** a session that claims pull request #7 on `feat/x`, with a way to feed it repository reads. */
export async function setup(t: TestContext, name = 'A') {
  const register = orderedCleanup(t.onTestFinished);

  const f = await unitCoordinationFixture(register, async (references) => ({
    assigned: references,
  }));

  const x = await f.start(name);
  const c = x.coordinator;
  const cwd = c.snapshot.conversation!.cwd;
  await git('-C', cwd, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x');
  const project = (await f.memory.scopePaths(cwd)).project;

  const pullRequest = (fields: Partial<PullRequest> = {}) =>
    openPullRequest({ commit: head(1), mergeable: 'CONFLICTING', ...fields });

  /** a read of the pull request; a conflicting one carries its conflict, as `RepositoryWatch` publishes it. */
  const read = (
    fields: Partial<PullRequest> = {},
    kept?: PullRequest,
    baseTip = 'f00',
  ): Repository => {
    const current = pullRequest(fields);
    const conflict = current.mergeable === 'CONFLICTING' ? current : kept;

    return repositoryRead({
      commit: current.commit,
      pullRequest: current,
      pullRequestProject: project,
      ...(conflict ? { conflict: { pullRequest: conflict, baseTip } } : {}),
    });
  };

  const blockedRead = ({
    mergeStateStatus = 'BLOCKED',
    commit = head(1),
    base = 'main',
  } = {}) => {
    const { url, number, branch } = pullRequest();

    return read(
      parsePullRequest(
        view({
          number,
          url,
          state: 'OPEN',
          headRefName: branch,
          headRefOid: commit,
          baseRefName: base,
          mergeStateStatus,
          reviewDecision: '',
          isDraft: false,
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'verify',
              detailsUrl: job(1),
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
            },
          ],
        }),
      ),
    );
  };

  const observe = (
    repository: Repository,
    client: { coordinator: typeof c; coordination: typeof x.coordination } = x,
  ) => {
    client.coordination.updateRepository(repository);
    client.coordinator.conflict = repository.conflict;
    client.coordinator.repair.observe(repository);
  };

  const watch = (snapshot: Repository) => {
    const listeners = new Set<() => void>();

    const repository = {
      snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);

        return () => listeners.delete(listener);
      },
      refreshPullRequest: () => {},
      pullRequestReadAt: 0,
      readPullRequest: async () => {},
    };

    x.coordination.updateRepository(snapshot);

    return {
      stop: watchConflicts(repository, c),
      changed: () => {
        for (const listener of listeners) listener();
      },
    };
  };

  const restart = async (edits?: Partial<ConversationRecord>) => {
    const conversation = c.snapshot.conversation!.id;
    await c.close({ restart: true });

    if (edits) {
      const file = join(
        f.store.root,
        'conversations',
        conversation,
        'state.json',
      );

      const saved = JSON.parse(
        await readFile(file, 'utf8'),
      ) as ConversationRecord;

      await writeFile(file, JSON.stringify({ ...saved, ...edits }));
    }

    const reopened = await f.start(name, { conversation });
    reopened.coordinator.repair.setRefresh(async () => {});

    return reopened;
  };

  const losePullRequestBeforeInput = (repository: Repository, client = x) => {
    vi.spyOn(
      client.a.sessions.at(-1)!.session,
      'contextUsage',
    ).mockImplementationOnce(async () => {
      client.coordination.updateRepository({
        ...repository,
        pullRequest: undefined,
      });

      return undefined;
    });
  };

  c.repair.setRefresh(async () => {});
  await x.claim(pullRequest().url, 'repair task');
  let repairHead: string | undefined;

  /** admission reads the target before the review stub runs. only conflict repairs need a commit. */
  const requestReview = async (conflict = true) => {
    const target = join(cwd, 'plan.md');

    if (!existsSync(target)) await writeFile(target, 'Resolved.\n');

    if (!conflict) return x.coordination.requestReview!('plan.md');

    if (!repairHead) {
      await git('-C', cwd, 'add', 'plan.md');
      await git('-C', cwd, ...identity, 'commit', '-m', 'resolve');
      repairHead = (await git('-C', cwd, 'rev-parse', 'HEAD')).stdout.trim();
    }

    await x.coordination.requestReview!('plan.md', undefined, {
      repairHead,
      repairDigest: 'a'.repeat(64),
    });
  };

  const repairs = (agent = x.a) =>
    agent.inputs.filter(({ prompt }) => prompt.startsWith(repairPrefix));

  const afterAutomatic = (ready = () => true, coordinator = c) =>
    when(
      coordinator,
      () =>
        coordinator.snapshot.phase === 'idle' &&
        !coordinator.snapshot.automatic &&
        ready(),
    );

  /** waits until the coordinator has acted on every event so far. */
  const quiet = async (coordinator = c) => {
    const pending = coordinator as unknown as {
      task?: Promise<unknown>;
      delivery: { drained?: Promise<void> };
    };

    while (!(await quiescent(coordinator))) {
      await pending.task;
      await pending.delivery.drained;
    }
  };

  return {
    f,
    x,
    c,
    cwd,
    pullRequest,
    read,
    blockedRead,
    observe,
    watch,
    restart,
    losePullRequestBeforeInput,
    repairs,
    requestReview,
    idle: (coordinator = c) => afterAutomatic(undefined, coordinator),
    afterAutomatic,
    quiet,
    record: (client = x) => savedRecord(f, client),
    notices: (coordinator = c) => notices(coordinator),
  };
}

/** holds the next admission's ownership check until `release`, then runs the real one. */
export function gateOwnership(s: Awaited<ReturnType<typeof setup>>) {
  const reviews = s.x.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  vi.spyOn(reviews, 'owns').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await released.promise;

    return owns(...args);
  });

  return { entered: entered.promise, release: () => released.resolve() };
}

/** a mergeable read whose `verify` check failed, as `parsePullRequest` publishes it. */
export const failing = (
  s: Awaited<ReturnType<typeof setup>>,
  fields: Partial<PullRequest> = {},
) =>
  s.read({
    mergeable: 'MERGEABLE',
    checks: 'failing',
    failed: [{ name: 'verify', url: job(1) }],
    ...fields,
  });

export const checkRepairs = (s: Awaited<ReturnType<typeof setup>>) =>
  s.x.a.inputs.filter(({ prompt }) => prompt.startsWith(checkPrefix));
