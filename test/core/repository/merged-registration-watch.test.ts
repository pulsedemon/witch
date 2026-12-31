import { PullRequestWork } from '../../../src/core/coordination/pull-request-work.js';
import {
  pullRequestIdentity,
  type PullRequest,
} from '../../../src/core/repository/pull-requests.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'vitest';
import { watchUpstream } from '../../../src/core/repository/branch-upstream.js';
import * as commands from '../../../src/core/repository/command.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import {
  lockUpstreamObservation,
  upstreamObservation,
  upstreamUnseen,
  UpstreamObservations,
} from '../../../src/core/repository/upstream-observation.js';
import { callControl } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  serveControlRequests,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { notices, when } from '../../fixtures/coordinator.js';
import { git, identity } from '../../fixtures/git.js';
import {
  branches,
  freshMerged,
  merge,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { view } from '../../fixtures/repository.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

const gitAt = (checkout: string, date: string, ...args: string[]) =>
  commands.runCommand('git', [...identity, ...args], {
    cwd: checkout,
    timeout: 10_000,
    env: { ...process.env, GIT_COMMITTER_DATE: date },
  });

const observedRequest = (url: string, nodeId: string): PullRequest => ({
  url,
  nodeId,
  number: Number(url.split('/').at(-1)),
  state: 'OPEN',
  branch: 'feat/fast',
  base: 'main',
  commit: 'published',
});

test('an observation follows the PR ID through a rename and stays separate from a reused URL', () => {
  const original = observedRequest('https://github.com/o/r/pull/7', 'original');
  const renamed = { ...original, url: 'https://github.com/o/new-name/pull/7' };
  const replacement = { ...original, nodeId: 'replacement' };

  assert.equal(
    upstreamObservation('/git', original),
    upstreamObservation('/git', renamed),
  );

  assert.notEqual(
    upstreamObservation('/git', original),
    upstreamObservation('/git', replacement),
  );
});

test('a busy observation retries after tracking is removed and before the observer closes', async (t) => {
  const { checkout } = await freshMerged({}, [], false, true);
  const head = await git(checkout, 'rev-parse', 'HEAD');

  const request = {
    ...observedRequest('https://github.com/o/r/pull/7', 'PR_7'),
    branch: 'feat/x',
  };

  const common = await git(
    checkout,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  const marker = upstreamObservation(common, request)!;
  const held = await lockUpstreamObservation(marker);
  assert.ok(held);

  const watch = new RepositoryWatch(checkout, async (command, args, options) =>
    command === 'gh'
      ? {
          stdout: view({
            id: request.nodeId,
            number: request.number,
            url: request.url,
            state: request.state,
            headRefName: request.branch,
            headRefOid: head,
            baseRefName: request.base,
            statusCheckRollup: [],
          }),
        }
      : commands.runCommand(command, args, options),
  );

  t.onTestFinished(() => watch.close());

  try {
    await watch.readPullRequest();
    assert.equal(watch.snapshot?.upstream, 'origin/main');
    assert.equal(watch.upstreamObserved(pullRequestIdentity(request)!), true);
    assert.equal(existsSync(marker), false);
    assert.equal(upstreamUnseen(marker), false);
    await git(checkout, 'branch', '--unset-upstream');
    await watch.readPullRequest();
    assert.equal(existsSync(marker), false);
  } finally {
    await held.close();
  }

  watch.close();
  assert.deepEqual(await watch.finishUpstreamObservations(), []);
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(marker + '.pending'), false);
});

test.for([
  { label: 'a merge before the unset', removed: false, replacement: false },
  { label: 'a merge after the unset', removed: true, replacement: false },
  { label: 'a replacement after the unset', removed: true, replacement: true },
])(
  'confirms tracking for $label only with the sampled PR identity',
  async ({ removed, replacement }) => {
    const { checkout } = await freshMerged();

    const common = await git(
      checkout,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );

    const request = observedRequest(
      'https://github.com/o/r/pull/7',
      'original',
    );

    const status = {
      branch: request.branch,
      commit: 'local-ahead',
      ahead: 1,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      conflicts: 0,
    };

    const observation = new UpstreamObservations(checkout, commands.runCommand);

    await observation.sample(
      { ...status, upstream: 'origin/main' },
      1,
      request,
    );

    if (removed) await observation.sample(status, 2, request);

    const fresh = replacement
      ? { ...request, nodeId: 'replacement' }
      : { ...request, state: 'MERGED' as const };

    await observation.record(fresh, 2, status);
    assert.equal(existsSync(upstreamObservation(common, fresh)!), !replacement);

    assert.equal(
      existsSync(upstreamObservation(common, request)!),
      !replacement,
    );
  },
);

test('registering the same PR identity through a second URL preserves the first timestamp', () => {
  const work = new PullRequestWork(
    () => undefined,
    async () => {},
  );

  const original = observedRequest('https://github.com/o/r/pull/7', 'original');
  const renamed = { ...original, url: 'https://github.com/o/name/pull/7' };
  work.witness('conversation', pullRequestIdentity(original)!, 1000);
  work.witness('conversation', pullRequestIdentity(renamed)!, 2000);

  assert.equal(
    work.registeredAt('conversation', pullRequestIdentity(renamed)!),
    1000,
  );
});

test.for(['expired', 'released'])(
  'the opener of a pr with %s ownership survives intervening work and a restart',
  async (kind, t) => {
    serveControlRequests();
    const f = await unitCoordinationFixture(t.onTestFinished);
    const initial = await f.start();
    const binding = await initial.binding();
    const { conversation } = binding;
    const reference = 'https://github.com/acme/app/pull/39';

    const resolver = async (url: string) =>
      observedRequest(url, url.split('/').at(-1)!);

    const registeredIdentity = pullRequestIdentity(await resolver(reference))!;
    initial.coordination.work.readOpenedPullRequest = resolver;

    const registration = {
      kind: 'claim',
      openedPr: true,
      input: { reference, summary: 'open the pr' },
    } as const;

    const opened = await callControl(binding, registration);

    if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

    assert.ok(
      initial.coordination.work.registeredAt(conversation, registeredIdentity),
    );

    if (kind === 'released') {
      const result = await callControl(binding, {
        kind: 'release',
        claim: opened.claim.id,
      });

      assert.equal(result.kind, 'released');
    }

    await initial.coordinator.close();
    const intervening = await f.start('A', { conversation });

    const work = await intervening.claim(
      kind === 'released' ? reference : 'task:other',
    );

    assert.equal(work.kind, 'claimed');
    await intervening.coordinator.close();
    const current = await f.start('A', { conversation });
    const control = await current.binding();
    const reads: string[] = [];

    current.coordination.work.readOpenedPullRequest = async (url) => {
      reads.push(url);

      return resolver(url);
    };

    const repeated = await callControl(control, registration);
    assert.equal(repeated.kind, 'claimed');
    assert.deepEqual(reads, []);

    assert.equal(
      current.coordination.work.registeredAt(conversation, registeredIdentity),
      undefined,
    );

    const fresh = 'https://github.com/acme/app/pull/40';

    const other = await callControl(control, {
      ...registration,
      input: { reference: fresh, summary: 'open another pr' },
      withClaim: reference,
    });

    assert.equal(other.kind, 'claimed');
    assert.deepEqual(reads, [fresh]);

    assert.ok(
      current.coordination.work.registeredAt(
        conversation,
        pullRequestIdentity(await resolver(fresh))!,
      ),
    );
  },
);

test.for([
  {
    outcome: 'switches to the base after release',
    linked: false,
    openedPr: true,
  },
  {
    outcome: 'detaches the linked checkout after release',
    linked: true,
    openedPr: true,
  },
  {
    outcome: 'keeps the branch after an ordinary claim',
    linked: false,
    openedPr: false,
  },
  {
    outcome: 'keeps the branch after an upstream seen before registration',
    linked: false,
    openedPr: true,
    trackedBefore: true,
  },
  {
    outcome: 'keeps the branch after an upstream seen after registration',
    linked: false,
    openedPr: true,
    trackedAfter: true,
  },
  {
    outcome: 'keeps the branch when a restart lost the registration',
    linked: false,
    openedPr: true,
    restart: true,
  },
  {
    outcome:
      'keeps the branch after another Witch with a different state directory saw tracking',
    linked: false,
    openedPr: true,
    observer: 'same checkout',
  },
  {
    outcome:
      'repairs tracking when another clone sharing its Witch state had tracking',
    linked: false,
    openedPr: true,
    observer: 'another clone',
  },
  {
    outcome:
      'records tracking against a replacement PR while the previous PR is cached',
    linked: false,
    openedPr: true,
    reusedUrl: true,
  },
  {
    outcome: 'holds the observation lock while the worker prepares config',
    linked: false,
    openedPr: true,
    duringWrite: true,
  },
])(
  'a pr merged before upstream setup $outcome',
  async (
    {
      linked,
      openedPr,
      trackedBefore,
      trackedAfter,
      restart,
      observer,
      duringWrite,
      reusedUrl,
    },
    t,
  ) => {
    const { root, checkout, origin, other } = await freshMerged(
      {},
      [],
      linked,
      true,
    );

    const branch = 'feat/fast';
    const pr = 'https://github.com/o/r/pull/7';

    await git(
      checkout,
      'remote',
      'set-url',
      'origin',
      'git@github.com:o/r.git',
    );

    await gitAt(
      checkout,
      '2000-01-01T00:00:00Z',
      'switch',
      '--no-track',
      '-c',
      branch,
      'origin/main',
    );

    if (linked) await git(checkout, 'branch', '--unset-upstream', 'main');

    await git(checkout, 'commit', '--allow-empty', '-m', 'fast');
    let head = await git(checkout, 'rev-parse', 'HEAD');
    await git(checkout, 'push', 'origin', `${head}:refs/heads/${branch}`);

    if (trackedBefore)
      await git(checkout, 'branch', `--set-upstream-to=origin/${branch}`);

    const f = await unitCoordinationFixture(t.onTestFinished);
    const directory = relative(f.root, checkout);
    const { coordinator, coordination, binding, a } = await f.start(directory);
    const gate = (a.gate = new TurnGate());
    const running = coordinator.send('open the pull request');
    t.onTestFinished(() => gate.open());
    await gate.entered;
    let state = 'OPEN';
    let nodeId = 'PR_7';

    const makeWatch = (cwd: string) =>
      new RepositoryWatch(cwd, async (command, args, options) => {
        if (command !== 'gh')
          return commands.runCommand(command, args, options);

        assert.deepEqual(args.slice(0, 2), ['pr', 'view']);

        for (const field of ['id', 'createdAt', 'headRepository'])
          assert.ok(args.at(-1)?.split(',').includes(field));

        return {
          stdout: view({
            id: nodeId,
            createdAt: '2002-01-01T00:00:00Z',
            headRepository: { id: 'R_1' },
            number: 7,
            url: pr,
            state,
            headRefName: branch,
            headRefOid: head,
            baseRefName: 'main',
            isCrossRepository: false,
            statusCheckRollup: [
              {
                __typename: 'CheckRun',
                name: 'ci',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
              },
            ],
          }),
        };
      });

    if (observer) {
      const separate = observer === 'another clone';
      const observingCheckout = separate ? join(root, 'observing') : checkout;

      const observingState = separate
        ? f
        : await unitCoordinationFixture(t.onTestFinished);

      if (separate) {
        await git(root, 'clone', origin, observingCheckout);
        await git(observingCheckout, 'switch', '--track', `origin/${branch}`);
      } else {
        await git(
          checkout,
          'commit',
          '--allow-empty',
          '-m',
          'ahead while tracking',
        );

        await git(checkout, 'branch', `--set-upstream-to=origin/${branch}`);
      }

      const observerClient = await observingState.start(
        relative(observingState.root, observingCheckout),
      );

      const common = await git(
        observingCheckout,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      );

      const marker = upstreamObservation(common, observedRequest(pr, 'PR_7'))!;
      const observing = makeWatch(observingCheckout);
      const stop = watchMerges(observing, observerClient.coordinator);
      t.onTestFinished(stop);
      t.onTestFinished(() => observing.close());
      let recordedBeforePublication = false;

      const unsubscribe = observing.subscribe(() => {
        if (observing.snapshot?.pullRequest?.state === 'OPEN')
          recordedBeforePublication = existsSync(marker);
      });

      await observing.readPullRequest();
      unsubscribe();
      assert.equal(observing.snapshot?.upstream, `origin/${branch}`);
      assert.equal(recordedBeforePublication, true);
      stop();
      observing.close();
      await observerClient.coordinator.close();

      if (!separate) {
        await git(checkout, 'branch', '--unset-upstream');
        head = await git(checkout, 'rev-parse', 'HEAD');
        await git(checkout, 'push', 'origin', `${head}:refs/heads/${branch}`);
      }
    }

    const watch = makeWatch(checkout);

    coordination.work.readOpenedPullRequest = (url, signal) =>
      watch.readOpenedPullRequest(url, signal);

    t.onTestFinished(() => watch.close());
    const stopMerges = watchMerges(watch, coordinator);
    const stopUpstream = watchUpstream(watch, coordinator, checkout);
    t.onTestFinished(stopMerges);
    t.onTestFinished(stopUpstream);
    await watch.readPullRequest();
    assert.equal(watch.snapshot?.pullRequest?.state, 'OPEN');

    if (trackedBefore) {
      assert.equal(watch.snapshot?.upstream, `origin/${branch}`);
      await git(checkout, 'branch', '--unset-upstream');
    }

    if (reusedUrl) {
      assert.equal(watch.snapshot?.pullRequest?.nodeId, 'PR_7');
      nodeId = 'replacement';
      await git(checkout, 'branch', `--set-upstream-to=origin/${branch}`);
      await watch.readPullRequest();
      await git(checkout, 'branch', '--unset-upstream');

      const common = await git(
        checkout,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      );

      assert.equal(
        existsSync(upstreamObservation(common, observedRequest(pr, nodeId))!),
        true,
      );

      assert.equal(
        existsSync(upstreamObservation(common, observedRequest(pr, 'PR_7'))!),
        false,
      );
    }

    const control = await binding();

    const claimed = await callControl(control, {
      kind: 'claim',
      openedPr,
      input: { reference: pr, summary: 'fast merge' },
    });

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    if (trackedAfter) {
      await git(checkout, 'branch', `--set-upstream-to=origin/${branch}`);
      await watch.readPullRequest();
      assert.equal(watch.snapshot?.upstream, `origin/${branch}`);
      await git(checkout, 'branch', '--unset-upstream');
    }

    await merge(other, branch);
    const base = await git(origin, 'rev-parse', 'main');

    const released = await callControl(control, {
      kind: 'release',
      claim: claimed.claim.id,
    });

    assert.equal(released.kind, 'released');
    const plan = join(checkout, 'docs/superpowers/plans/fast.md');
    await write(plan, `git switch -c ${branch}\n`);

    const keep =
      !openedPr ||
      trackedBefore ||
      trackedAfter ||
      restart ||
      observer === 'same checkout' ||
      reusedUrl;

    const reason = keep
      ? 'tracks no remote branch'
      : 'deleted branch feat/fast';

    const cleanup = () =>
      withGh(
        root,
        `case "$*" in
  *' -f head=refs/heads/${branch} '*) printf 'true\\nmain\\nfalse\\nabsent\\n' ;;
  *) exit 1 ;;
esac`,
        async () => {
          let active = coordinator;

          if (restart) {
            stopMerges();
            stopUpstream();
          }

          state = 'MERGED';
          await watch.readPullRequest();
          assert.equal(watch.snapshot?.pullRequest?.state, 'MERGED');

          assert.deepEqual(watch.snapshot?.pullRequest?.creation, {
            repositoryId: 'R_1',
            second: 1_009_843_200,
          });

          gate.open();
          await running;

          if (restart) {
            await coordinator.close();

            active = (
              await f.start(directory, { conversation: control.conversation })
            ).coordinator;

            t.onTestFinished(watchMerges(watch, active));
          }

          await when(
            active,
            () =>
              active.snapshot.phase === 'idle' &&
              notices(active).some(
                (text) => text.startsWith('#7 merged') && text.includes(reason),
              ),
          );
        },
      );

    if (duringWrite) {
      const common = await git(
        checkout,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      );

      const marker = upstreamObservation(common, observedRequest(pr, 'PR_7'))!;
      const tested = join(root, 'worker-holds-observation-lock');
      const lockPath = marker + '.lock';
      const fsExt = import.meta.resolve('fs-ext');

      await withGit(
        root,
        ['--file'],
        `if (args.includes(${JSON.stringify(`branch.${branch}.merge`)})) {
          const fs = require('node:fs');
          let fd;
          try {
            fd = fs.openSync(${JSON.stringify(lockPath)}, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
            (process.platform === 'darwin' ? 0x20 : 0));
            if (process.platform !== 'darwin') require(require('node:url').fileURLToPath(${JSON.stringify(fsExt)})).flockSync(fd, 'exnb');
            process.exit(2);
          } catch (error) {
            if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error;
            fs.writeFileSync(${JSON.stringify(tested)}, '');
          } finally { if (fd !== undefined) fs.closeSync(fd); }
        }`,
        cleanup,
      );

      assert.equal(existsSync(tested), true);
    } else await cleanup();

    if (keep) {
      assert.equal(await git(checkout, 'branch', '--show-current'), branch);
      assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
      assert.equal(await readFile(plan, 'utf8'), `git switch -c ${branch}\n`);

      await assert.rejects(git(checkout, 'rev-parse', '@{upstream}'), {
        code: 128,
      });

      return;
    }

    assert.equal(
      await git(checkout, 'branch', '--show-current'),
      linked ? '' : 'main',
    );

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), base);
    assert.equal(await exists(plan), false);

    await assert.rejects(
      git(checkout, 'config', '--get-regexp', '^branch\\.feat/fast\\.'),
      { code: 1 },
    );

    assert.deepEqual(await branches(checkout), ['feat/x', 'main']);
    assert.equal(await git(origin, 'rev-parse', 'main'), base);
    assert.deepEqual(await branches(origin), ['feat/x', 'main']);

    assert.equal(
      await git(checkout, 'rev-parse', '--abbrev-ref', 'feat/x@{upstream}'),
      'origin/main',
    );
  },
);
