import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import {
  NativeStopTimeout,
  stopOptions,
} from '../../../src/agents/shutdown.js';
import * as expandedReview from '../../../src/core/review/expanded-review.js';
import { retryable } from '../../../src/core/review/feedback-receipts.js';
import {
  readGitHubReviews,
  reviewCommitPushed,
} from '../../../src/core/review/github-reviews.js';
import { parseExpansion } from '../../../src/core/review/review.js';
import { quote } from '../../../src/shell.js';
import { when } from '../../fixtures/coordinator.js';
import { git } from '../../fixtures/coordination.js';
import { record, reply, setup } from '../../fixtures/feedback-reviews.js';
import { claudeRoute } from '../../fixtures/review-harness.js';
import { scratch } from '../../fixtures/scratch.js';

const followUp = 'Continue the task that requested /review,';
const ref = 'refs/heads/feat/reviews';

const fenced = (value: unknown) =>
  `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

const correction = fenced({
  declined: [],
  expand: [{ blocker: 1, reason: 'test/check.ts also needs the new value' }],
}).replace('"expand"', '"\\u0065xpand"');

type Fault =
  | 'missing initial commit'
  | 'working edit before discovery'
  | 'commit before discovery'
  | 'commit before verification'
  | 'working edit before verification'
  | 'remote moved'
  | 'base moved after verification'
  | 'base unavailable locally'
  | 'interrupted preflight'
  | 'interrupted Git preflight'
  | 'HEAD capture timed out'
  | 'replacement tip'
  | 'octopus merge'
  | 'refusal'
  | 'unresolved'
  | 'conflicting reply';

async function expanding(
  t: TestContext,
  {
    fault,
    deletions = false,
    earlyReceipt = false,
    subdirectory = '',
  }: {
    fault?: Fault;
    deletions?: boolean;
    earlyReceipt?: boolean;
    subdirectory?: string;
  } = {},
) {
  const x = await setup(t, subdirectory);
  const root = join(x.f.root, 'A');
  const behavior = join(subdirectory, 'behavior.ts');
  const remote = await scratch('expanded-remote-');
  await git('init', '--bare', remote);
  const at = (...args: string[]) => git('-C', root, ...args);

  const published = async () =>
    (await git('--git-dir', remote, 'rev-parse', ref)).stdout.trim();

  vi.mocked(reviewCommitPushed).mockImplementation(
    async (pr, commit) =>
      pr.commit === commit && (await published()) === commit,
  );

  const commit = async (message: string, ...paths: string[]) => {
    if (paths.length) await at('add', '--', ...paths);

    await at('commit', '-m', message);

    return (await at('rev-parse', 'HEAD')).stdout.trim();
  };

  const write = (path: string, value: string) =>
    writeFile(join(root, path), value);

  const save = () =>
    record(x.f, x.a).then((state) => state.copilotReviews![0]!);

  const request = (paths: string) => x.a.coordination.requestReview!(paths);
  await mkdir(join(root, 'test'));
  await write(behavior, 'export const limit = 1;\n');
  await write('test/check.ts', 'export const expected = 1;\n');

  if (subdirectory) await write('upstream.ts', 'export const oldBase = 3;\n');

  const initial = await commit(
    'base',
    behavior,
    'test/check.ts',
    ...(subdirectory ? ['upstream.ts'] : []),
  );

  await at('push', remote, initial + ':' + ref);

  const publishFixtureHead = (head: string) => {
    x.source.pullRequest.commit = head;

    const repository = {
      ...x.repository,
      pullRequest: { ...x.source.pullRequest },
    };

    x.a.coordination.updateRepository(repository);
    x.c.feedback.updateRepository(repository);
  };

  publishFixtureHead(initial);
  x.source.baseCommit = initial;

  if (subdirectory) {
    await at('switch', '-c', 'published-base');
    await at('rm', 'upstream.ts');
    await write('main-only.ts', 'export const fromBase = 4;\n');
    x.source.baseCommit = await commit('published base change', 'main-only.ts');
    await at('switch', 'feat/reviews');
    await write('upstream.ts', 'export const oldBase = 30;\n');
    await commit('edit inherited file', 'upstream.ts');
    await write('upstream.ts', 'export const oldBase = 3;\n');
    await commit('restore inherited file', 'upstream.ts');
    await at('merge', '--no-ff', '--no-edit', 'published-base');
  }

  let phase = 0;
  let prepared = '';
  let receipt = '';
  let batchId = '';
  let blocked = '';
  const preflight = Promise.withResolvers<AbortSignal>();
  const gitCleanup = Promise.withResolvers<never>();
  const launch = x.c.reviewers.run.bind(x.c.reviewers);
  x.a.coordination.ownFamiliars = x.c.reviewers;

  x.a.coordination.router = async () => ({
    kind: 'route',
    routes: [claudeRoute],
  });

  x.c.reviewers.run = async (input) => {
    const { reviewers, targets, verificationBlockers } = input;
    const first = ++phase === 1;
    const state = await save();
    batchId ||= state.batch!.id;
    assert.equal(state.batch!.id, batchId);
    assert.ok(state.items.every((item) => item.status === 'attempted'));
    assert.equal(await published(), initial);
    const reviewer = reviewers[0]!;

    const brief = await readFile(
      /< '([^']+)'$/.exec(reviewer.command)![1]!,
      'utf8',
    );

    if (first) {
      assert.deepEqual(targets, ['behavior.ts']);

      return [
        {
          code: 0,
          status: 'completed',
          model: claudeRoute.model,
          report: fenced({
            findings: [
              {
                file: 'behavior.ts',
                line: 1,
                blocking: true,
                summary: 'the old behavior and its checker disagree',
                correction: 'update the checker together with the behavior',
              },
            ],
          }),
        },
      ];
    }

    assert.deepEqual(targets, [
      behavior,
      'test/check.ts',
      ...(subdirectory ? ['upstream.ts'] : []),
    ]);

    assert.equal(verificationBlockers, 1);
    assert.match(brief, /update the checker together with the behavior/);

    const result = fenced({
      findings: [],
      verdicts: [
        {
          blocker: 1,
          verdict: fault === 'unresolved' ? 'blocking' : 'resolved',
          evidence:
            fault === 'unresolved'
              ? 'the checker still disagrees'
              : 'both paths agree',
        },
      ],
    });

    if (fault === 'refusal')
      return [{ code: 1, status: 'failed', report: 'reviewer refused' }];

    if (deletions) {
      assert.match(brief, /deleted by the outgoing commits/);
      assert.match(brief, /^-export const limit = 2;/m);
      assert.match(brief, /^-export const expected = 1;/m);
      assert.doesNotMatch(brief, /The targets are unchanged/);
      const binding = x.a.coordination.familiarBinding();

      const script = `
        import assert from 'node:assert/strict';
        import { randomUUID } from 'node:crypto';
        import { writeFile } from 'node:fs/promises';
        import { callControl } from ${JSON.stringify(new URL('../../../src/persistence/control.ts', import.meta.url).href)};
        const run = randomUUID();
        const binding = ${JSON.stringify(binding)};
        const response = await callControl(binding, {
          kind: 'familiar-register', run, name: ${JSON.stringify(reviewer.name)}, runtime: 'claude',
        });
        assert.equal(response.kind, 'familiar-registered');
        assert.deepEqual(response.reviewTargets, ['behavior.ts', 'test/check.ts']);
        assert.equal(response.verificationBlockers, 1);
        await writeFile(${JSON.stringify(reviewer.reportFile)}, ${JSON.stringify(result)});
        await callControl(binding, {
          kind: 'familiar-update', run, sequence: 1,
          progress: {status: 'completed', model: ${JSON.stringify(claudeRoute.model)}},
        });
      `;

      return launch({
        ...input,
        reviewers: [
          {
            ...reviewer,
            command: `${quote(process.execPath)} --import ${quote(import.meta.resolve('tsx'))} --input-type=module -e ${quote(script)}`,
          },
        ],
      });
    }

    assert.match(brief, /export const limit = 2;/);
    assert.match(brief, /export const expected = 2;/);

    if (subdirectory) assert.match(brief, /^-export const oldBase = 3;/m);

    if (fault === 'base moved after verification')
      x.source.baseCommit = prepared;

    if (fault === 'interrupted preflight')
      vi.mocked(readGitHubReviews).mockImplementationOnce(
        async (_pr, _cwd, signal) => {
          assert.ok(signal);
          const stopped = Promise.withResolvers<never>();

          signal.addEventListener(
            'abort',
            () => stopped.reject(signal.reason),
            { once: true },
          );

          preflight.resolve(signal);

          return stopped.promise;
        },
      );

    if (fault === 'interrupted Git preflight') {
      const unsubscribe = x.c.subscribe(() => {
        if (!x.c.snapshot.items.at(-1)?.text.startsWith('Review finished:'))
          return;

        unsubscribe();

        vi.spyOn(expandedReview, 'reviewTip').mockImplementationOnce(
          async (_cwd, signal) => {
            assert.ok(signal);
            preflight.resolve(signal);

            return gitCleanup.promise;
          },
        );
      });

      t.onTestFinished(unsubscribe);
    }

    return [
      {
        code: 0,
        status: 'completed',
        model: claudeRoute.model,
        report: result,
      },
    ];
  };

  const writeBlocked = async (
    reason: string,
    result?: string,
    retry = false,
  ) => {
    const { batch } = await save();
    assert.ok(batch);

    await writeFile(
      result ?? batch.result,
      JSON.stringify({
        batch: batch.id,
        items: batch.items.map(({ id, version }) => ({
          id,
          version,
          disposition: 'blocked',
          reason,
          retry,
        })),
      }),
    );
  };

  x.a.a.refuseSteer = true;

  x.a.a.reply = (prompt) => {
    if (!prompt.includes('outside these targets')) return;

    return fault === 'conflicting reply'
      ? fenced({
          declined: [{ blocker: 1, reason: 'declined' }],
          expand: [{ blocker: 1, reason: 'outside target' }],
        })
      : correction;
  };

  x.a.a.onSend = async (prompt) => {
    if (
      prompt.startsWith('Witch started this turn to handle review feedback')
    ) {
      await write(behavior, 'export const limit = 2;\n');
      prepared = await commit('feedback fix', behavior);

      if (fault === 'replacement tip') {
        await write(behavior, 'export const limit = 3;\n');
        const substitute = await commit('replacement tree', behavior);
        await at('update-ref', ref, prepared);
        await at('replace', prepared, substitute);
      }

      if (fault === 'missing initial commit') {
        await at('symbolic-ref', 'HEAD', 'refs/heads/unborn');
        await request('behavior.ts');
        await at('symbolic-ref', 'HEAD', ref);

        return;
      }

      await request('behavior.ts');

      if (
        fault === 'commit before discovery' ||
        fault === 'working edit before discovery'
      )
        void x.c.send('queued edit');
    } else if (prompt === 'queued edit') {
      await write(behavior, 'export const limit = 3;\n');

      if (
        fault !== 'working edit before discovery' &&
        fault !== 'working edit before verification'
      )
        await commit('unrelated queued work', behavior);
    } else if (
      prompt.includes('Witch requires expanded verification for this batch')
    ) {
      if (deletions) {
        await at('rm', behavior, 'test/check.ts');
        prepared = await commit('remove obsolete behavior');
      } else if (subdirectory) {
        await at('switch', '-c', 'side-fix');
        await write('test/check.ts', 'export const expected = 2;\n');
        await commit('expand feedback fix', 'test/check.ts');

        await at(
          'update-ref',
          `refs/remotes/origin/${x.source.pullRequest.base}`,
          'side-fix',
        );

        await at('switch', 'feat/reviews');
        await at('merge', '--no-ff', '--no-edit', 'side-fix');
        prepared = (await at('rev-parse', 'HEAD')).stdout.trim();
      } else if (fault === 'octopus merge') {
        const output = async (...args: string[]) =>
          (await at(...args)).stdout.trim();

        const baseTree = await output('rev-parse', `${initial}^{tree}`);

        const sideA = await output(
          'commit-tree',
          baseTree,
          '-p',
          initial,
          '-m',
          'first side',
        );

        const sideB = await output(
          'commit-tree',
          baseTree,
          '-p',
          initial,
          '-m',
          'second side',
        );

        await write('test/check.ts', 'export const expected = 2;\n');
        await at('add', 'test/check.ts');
        const tree = await output('write-tree');

        prepared = await output(
          'commit-tree',
          tree,
          '-p',
          prepared,
          '-p',
          sideA,
          '-p',
          sideB,
          '-m',
          'merge edits',
        );

        await at('update-ref', ref, prepared);
      } else {
        await write('test/check.ts', 'export const expected = 2;\n');
        prepared = await commit('expand feedback fix', 'test/check.ts');
      }

      const priorResult = (await save()).batch!.result;

      if (fault === 'HEAD capture timed out') {
        const entered = Promise.withResolvers<void>();
        const head = Promise.withResolvers<string>();
        const deadline = new AbortController();

        const timeout = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValueOnce(deadline.signal);

        const tip = vi
          .spyOn(expandedReview, 'reviewTip')
          .mockImplementationOnce(async () => {
            entered.resolve();

            return head.promise;
          });

        try {
          const refused = assert.rejects(
            async () => request(`${behavior} test/check.ts`),
            {
              name: 'TimeoutError',
            },
          );

          await entered.promise;
          assert.equal((await save()).batch!.result, priorResult);

          deadline.abort(
            new DOMException('HEAD capture timed out', 'TimeoutError'),
          );

          await refused;

          await writeBlocked(
            'the HEAD capture timed out and can be retried',
            priorResult,
            true,
          );
        } finally {
          head.resolve(prepared);
          timeout.mockRestore();
          tip.mockRestore();
        }

        return;
      }

      await request(deletions ? '' : `${behavior} test/check.ts`);

      if (earlyReceipt) {
        assert.notEqual((await save()).batch!.result, priorResult);

        await writeBlocked(
          'the early result cannot settle the batch',
          priorResult,
        );
      }

      if (
        fault === 'commit before verification' ||
        fault === 'working edit before verification'
      )
        void x.c.send('queued edit');

      if (fault === 'remote moved') publishFixtureHead(prepared);

      if (fault === 'base unavailable locally')
        x.source.baseCommit = 'c'.repeat(40);
    } else if (prompt.includes('Witch settled expanded verification')) {
      assert.equal(fault, undefined);
      assert.equal(phase, 2);
      assert.match(prompt, new RegExp(prepared));
      assert.equal(await published(), initial);
      await at('merge-base', '--is-ancestor', initial, prepared);

      await at(
        'push',
        `--force-with-lease=${ref}:${initial}`,
        remote,
        prepared + ':' + ref,
      );

      await reply(x.f, x.a, x.source, prepared);
      receipt = prepared;
    } else if (prompt.startsWith(followUp)) {
      blocked = x.a.a.inputs.at(-1)?.familiarReports?.join('\n') ?? '';
      await writeBlocked(blocked || 'review stopped');
    }
  };

  await x.observe();

  if (fault === 'interrupted preflight') {
    const signal = await preflight.promise;
    await x.c.interrupt();
    assert.equal(signal.aborted, true);
  }

  if (fault === 'interrupted Git preflight') {
    const signal = await preflight.promise;
    const deadline = performance.now();

    try {
      await x.c.interrupt({ deadline });
      assert.equal(stopOptions(signal)?.deadline, deadline);
    } finally {
      gitCleanup.reject(new NativeStopTimeout());
    }
  }

  const finished = (text: string) =>
    /(?:2 handled, 0 pending, 0 blocked|0 handled, 0 pending, 2 blocked)/.test(
      text,
    );

  await when(x.c, () => x.c.snapshot.items.some((item) => finished(item.text)));

  assert.equal(
    (await save()).items.every(
      ({ status }) => status === (fault ? 'blocked' : 'handled'),
    ),
    true,
    blocked ||
      x.c.snapshot.items.filter(({ text }) => finished(text)).at(-1)?.text,
  );

  if (fault === 'base moved after verification')
    blocked =
      x.c.snapshot.items.find(({ text }) =>
        text.includes('the published base changed after verification'),
      )?.text ?? '';

  return {
    initial,
    prepared,
    receipt,
    blocked,
    phase,
    published,
    remote,
    state: await save(),
  };
}

test('an expanded review holds its batch and verifies a merged fix outside the conversation directory', async (t) => {
  const run = await expanding(t, { earlyReceipt: true, subdirectory: 'src' });
  assert.equal(run.receipt, run.prepared);
  assert.equal(await run.published(), run.prepared);

  assert.equal(
    (await git('--git-dir', run.remote, 'show', ref + ':src/behavior.ts'))
      .stdout,
    'export const limit = 2;\n',
  );

  assert.equal(
    (await git('--git-dir', run.remote, 'show', ref + ':test/check.ts')).stdout,
    'export const expected = 2;\n',
  );
});

test('deletion-only verification registers a reviewer without live review targets', async (t) => {
  const run = await expanding(t, { deletions: true });
  assert.equal(run.receipt, run.prepared);
  assert.equal(await run.published(), run.prepared);

  assert.equal(
    (await git('--git-dir', run.remote, 'ls-tree', '-r', ref)).stdout,
    '',
  );
});

test('interrupting the expanded verification preflight stops the GitHub read and withholds the push', async (t) => {
  const run = await expanding(t, { fault: 'interrupted preflight' });
  assert.equal(run.phase, 2);
  assert.equal(run.receipt, '');
  assert.equal(await run.published(), run.initial);
});

test('the expanded verification Git preflight receives the shared stop deadline', async (t) => {
  const run = await expanding(t, { fault: 'interrupted Git preflight' });
  assert.equal(run.phase, 2);
  assert.equal(run.receipt, '');
  assert.equal(await run.published(), run.initial);
});

test('a HEAD capture timeout preserves the expansion turn receipt and retry flag', async (t) => {
  const run = await expanding(t, { fault: 'HEAD capture timed out' });
  assert.equal(run.phase, 1);

  assert.ok(
    run.state.items.every(
      (item) =>
        retryable(item) &&
        item.reason === 'the HEAD capture timed out and can be retried',
    ),
  );

  assert.equal(await run.published(), run.initial);
});

test('a feedback review with an expired control deadline never queues', async (t) => {
  const x = await setup(t);

  x.a.a.onSend = async (prompt) => {
    if (!prompt.startsWith('Witch started this turn to handle review feedback'))
      return;

    assert.throws(
      () => x.a.coordination.requestReview!('plan.md', Date.now()),
      /control request ran out of time/,
    );

    await reply(x.f, x.a, x.source);
  };

  await x.observe();
  await x.handled();

  assert.ok(
    !x.c.snapshot.items.some(({ text }) => text.includes('Pending: /review')),
  );
});

test.for([
  ['missing initial commit', 0, /could not capture the prepared commit/],
  ['working edit before discovery', 0, /reviewed bytes do not match/],
  ['replacement tip', 0, /reviewed bytes do not match/],
  ['commit before discovery', 0, /prepared review commit changed/],
  ['commit before verification', 1, /prepared review commit changed/],
  ['working edit before verification', 1, /reviewed bytes do not match/],
  ['remote moved', 1, /published pull request head changed/],
  [
    'base unavailable locally',
    1,
    /published base commit c{40} is unavailable locally/,
  ],
  [
    'base moved after verification',
    2,
    /published base changed after verification/,
  ],
  ['octopus merge', 1, /outgoing merge with more than two parents/],
  ['refusal', 2, /reviewer refused/],
  ['unresolved', 2, /unresolved or new blockers/],
  ['conflicting reply', 1, /invalid or conflicting blockers/],
] as const)(
  '%s keeps the feedback push blocked',
  async ([fault, passes, reason], t) => {
    const run = await expanding(t, { fault });
    assert.equal(run.phase, passes);
    assert.match(run.blocked, reason);
    assert.equal(run.receipt, '');
    assert.equal(await run.published(), run.initial);
  },
);

test('expansion selection uses the final parsed object rather than a quotation', () => {
  assert.deepEqual(
    parseExpansion(
      'The field `"expand": []` is empty.\n' + fenced({ declined: [] }),
      [],
    ),
    [],
  );
});
