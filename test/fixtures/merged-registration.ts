import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  cleanUpMerge,
  type MergeCleanup,
} from '../../src/core/repository/merged.js';
import { git } from './git.js';
import {
  answeringHead,
  answeringOpenPulls,
  baseTrackingMerge,
  idle,
  merge,
  pullRequest,
  withGh,
  write,
} from './merged.js';

/** record registration in the next reflog second even if Git and the fixture run within one second. */
export const opened = (): MergeCleanup => ({ openedAt: Date.now() + 1000 });

export const request = (tip: string, number = 7) => ({
  ...pullRequest(tip),
  number,
  url: 'https://github.test/o/r/pull/' + number,
  nodeId: 'PR_' + number,
});

/** a merged feat/x checked out with no upstream settings and a plan for it. */
export async function registered(mode?: 'untracked base' | 'retained head') {
  const retained = mode === 'retained head';
  const state = await baseTrackingMerge();
  const { checkout, other, origin } = state;
  await git(checkout, 'branch', '--unset-upstream');

  if (mode === 'untracked base')
    await git(checkout, 'branch', '--unset-upstream', 'main');

  await merge(other, 'feat/x', retained);
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');

  const gh = retained
    ? answeringOpenPulls(origin, { 'feat/x': 'echo 0' })
    : answeringHead(origin);

  return { ...state, plan, gh };
}

export type Registered = Awaited<ReturnType<typeof registered>>;

export const attempt = (
  { root, checkout, tip, gh }: Registered,
  progress: MergeCleanup,
  signal?: AbortSignal,
) =>
  withGh(root, gh, () =>
    cleanUpMerge(checkout, request(tip), idle, { progress, signal }),
  );

export async function deferAfterWrite(
  { root, checkout, tip, gh }: Registered,
  pr = request(tip),
) {
  const progress = opened();
  const busy = async () => progress.upstreamWritten?.state === 'published';

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, pr, busy, { progress }),
  );

  assert.equal(result, 'retry');

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');

  return progress;
}
