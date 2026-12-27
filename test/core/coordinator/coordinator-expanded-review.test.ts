import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as files } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import {
  NativeStopTimeout,
  stopOptions,
} from '../../../src/agents/shutdown.js';
import * as checkoutGit from '../../../src/core/repository/checkout-git.js';
import * as repositoryCommand from '../../../src/core/repository/command.js';
import * as expandedReview from '../../../src/core/review/expanded-review.js';
import { retryable } from '../../../src/core/review/feedback-receipts.js';
import {
  readPublishedRefs,
  reviewCommitPushed,
} from '../../../src/core/review/github-reviews.js';
import { quote } from '../../../src/shell.js';
import { when } from '../../fixtures/coordinator.js';
import { git } from '../../fixtures/coordination.js';
import {
  blockedWriter,
  closeAtPreflight,
  isCleanupTimeout,
  receiptPath,
  reviewGit,
  stallHeadRead,
  record,
  reply,
  setup,
} from '../../fixtures/feedback-reviews.js';
import { claudeRoute, reviewedDigests } from '../../fixtures/review-harness.js';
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
  | 'unchanged discovery checkout'
  | 'declined on a CRLF checkout'
  | 'commit before discovery'
  | 'commit before verification'
  | 'working edit before verification'
  | 'remote moved'
  | 'missing screened base'
  | 'base moved before verification'
  | 'closed during expanded preflight'
  | 'closed after expanded preflight'
  | 'HEAD moved at dispatch'
  | 'base moved after verification'
  | 'base unavailable locally'
  | 'interrupted preflight'
  | 'interrupted Git preflight'
  | 'interrupted dispatch read'
  | 'interrupted context staging'
  | 'interrupted Git context staging'
  | 'interrupted context removal'
  | 'switch during context staging'
  | 'HEAD capture timed out'
  | 'successor HEAD unavailable'
  | 'replacement tip'
  | 'octopus merge'
  | 'renamed merge result omitted'
  | 'restored base deletion omitted'
  | 'stale retained review'
  | 'final correction adds a bad link'
  | 'commit during failed verification'
  | 'refusal'
  | 'unresolved'
  | 'conflicting reply';

async function expanding(
  t: TestContext,
  {
    fault,
    deletions = false,
    earlyReceipt = false,
    subdirectory = fault === 'final correction adds a bad link' ? 'src' : '',
    editGuide = fault === 'final correction adds a bad link',
    switchRuntime = false,
  }: {
    fault?: Fault;
    deletions?: boolean;
    earlyReceipt?: boolean;
    subdirectory?: string;
    editGuide?: boolean;
    switchRuntime?: boolean;
  } = {},
) {
  const x = await setup(t, subdirectory);
  const root = join(x.f.root, 'A');
  const behavior = join(subdirectory, 'behavior.ts');
  const outgoingPatch = `diff --git a/${behavior} b/${behavior}\n@@ -1 +1 @@\n-export const limit = 1;\n+export const limit = 2;\n`;
  const remote = await scratch('expanded-remote-');
  await git('init', '--bare', remote);

  const at = async (...args: string[]) =>
    (await git('-C', root, ...args)).stdout.trim();

  if (deletions) await at('config', 'log.showSignature', 'true');

  const published = async () =>
    (await git('--git-dir', remote, 'rev-parse', ref)).stdout.trim();

  vi.mocked(reviewCommitPushed).mockImplementation(
    async (pr, commit) =>
      pr.commit === commit && (await published()) === commit,
  );

  const commit = async (message: string, ...paths: string[]) => {
    if (paths.length) await at('add', '--', ...paths);

    await at('commit', '-m', message);

    return at('rev-parse', 'HEAD');
  };

  const write = (path: string, value: string) =>
    writeFile(join(root, path), value);

  const save = () =>
    record(x.f, x.a).then((state) => state.copilotReviews![0]!);

  const discover = () =>
    x.a.coordination.requestReview!('behavior.ts', undefined, {
      outgoingPatch,
    });

  await mkdir(join(root, 'test'));
  await write(behavior, 'export const limit = 1;\n');
  await write('test/check.ts', 'export const expected = 1;\n');

  if (deletions) await write('constructor', 'legacy\n');

  if (fault === 'restored base deletion omitted')
    await write('legacy.ts', 'export const legacy = true;\n');

  const guideCheckout = '[guide](absent.md)\r\n';

  const guideFinal = editGuide
    ? `${guideCheckout}${fault === 'final correction adds a bad link' ? '[broken](new-absent.md)' : 'Use the inspector.'}\r\n`
    : guideCheckout;

  const correctedCheck = 'export const expectedLimit = 2;\n';

  const crlf =
    fault === 'unchanged discovery checkout' ||
    fault === 'declined on a CRLF checkout';

  if (crlf) await write('.gitattributes', 'behavior.ts text eol=crlf\n');

  if (subdirectory) {
    await write('.gitattributes', 'guide.md text eol=crlf\n');
    await write('upstream.ts', 'export const oldBase = 3;\n');
  }

  const initial = await commit(
    'base',
    behavior,
    'test/check.ts',
    ...(deletions ? ['constructor'] : []),
    ...(fault === 'restored base deletion omitted' ? ['legacy.ts'] : []),
    ...(subdirectory ? ['.gitattributes', 'upstream.ts'] : []),
    ...(crlf ? ['.gitattributes'] : []),
  );

  await at('push', remote, initial + ':' + ref);

  const advanceBase = (message: string) =>
    at('commit-tree', `${initial}^{tree}`, '-p', initial, '-m', message);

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

  if (
    fault === 'renamed merge result omitted' ||
    fault === 'restored base deletion omitted'
  ) {
    await at('switch', '-c', 'published-base');

    if (fault === 'renamed merge result omitted')
      await at('mv', behavior, 'renamed.ts');
    else await at('rm', 'legacy.ts');

    x.source.baseCommit = await commit('change the published base file');
    await at('switch', 'feat/reviews');
  }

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
  let priorResult = '';
  let batchId = '';
  let blocked = '';
  const preflight = Promise.withResolvers<AbortSignal>();
  const gitCleanup = Promise.withResolvers<never>();
  const contextPaused = Promise.withResolvers<string>();
  const releaseContext = Promise.withResolvers<void>();
  const contextRemoved = Promise.withResolvers<void>();
  const verificationStarted = Promise.withResolvers<void>();
  const releaseVerification = Promise.withResolvers<void>();

  if (
    fault === 'interrupted context staging' ||
    fault === 'interrupted context removal' ||
    fault === 'switch during context staging' ||
    fault === 'interrupted Git context staging'
  ) {
    const stage = expandedReview.stageCommit;
    const remove = files.rm;
    t.onTestFinished(() => releaseContext.resolve());

    const staging = vi
      .spyOn(expandedReview, 'stageCommit')
      .mockImplementation(async (...args) => {
        if (phase === 0) return stage(...args);

        staging.mockRestore();
        const directory = args[2];

        const removal = vi
          .spyOn(files, 'rm')
          .mockImplementation(async (path, options) => {
            if (path !== directory) return remove(path, options);

            if (fault === 'interrupted context removal') {
              contextPaused.resolve(directory);
              await releaseContext.promise;
            }

            await remove(path, options);
            contextRemoved.resolve();
            removal.mockRestore();
            syncBuiltinESMExports();
          });

        syncBuiltinESMExports();

        if (fault === 'interrupted Git context staging') {
          const stream = repositoryCommand.streamCommand;

          vi.spyOn(repositoryCommand, 'streamCommand').mockImplementationOnce(
            (...input) => {
              const started = stream(...input);
              preflight.resolve(input[2].signal);

              return { ...started, finished: gitCleanup.promise };
            },
          );
        }

        if (
          fault === 'interrupted context staging' ||
          fault === 'switch during context staging'
        ) {
          contextPaused.resolve(directory);
          await releaseContext.promise;
          await mkdir(directory);
        } else await stage(...args);
      });
  }

  const launch = x.c.reviewers.run.bind(x.c.reviewers);
  x.a.coordination.ownFamiliars.reviewers = x.c.reviewers;

  x.a.coordination.router = async () => ({
    kind: 'route',
    routes: [claudeRoute],
  });

  const completed = (report: object | string) => ({
    code: 0,
    status: 'completed' as const,
    model: claudeRoute.model,
    report: typeof report === 'string' ? report : fenced(report),
  });

  x.c.reviewers.run = async (input) => {
    const { cwd, reviewers, targets, verificationBlockers } = input;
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
      assert.ok(brief.includes(outgoingPatch));

      assert.match(
        brief,
        /Judging cause includes checking whether changes in the patch outside the targets break interactions[\s\S]*use line 0 of the first target/,
      );

      const finding = {
        file: 'behavior.ts',
        line: 1,
        blocking: true,
        summary: 'the old behavior and its checker disagree',
        correction: 'update the checker together with the behavior',
      };

      return [completed({ findings: [finding] })];
    }

    if (fault === 'declined on a CRLF checkout') {
      // discovery read the committed LF blob, and the checkout holds the same text as CRLF
      assert.match(brief, /The targets are unchanged\./);
      // unexpanded verification in a feedback batch reads a copy of the checkout, not the prepared commit
      assert.notEqual(cwd, await files.realpath(x.cwd));
      assert.equal(existsSync(join(cwd, '.git')), false);

      assert.equal(
        await readFile(join(cwd, 'behavior.ts'), 'utf8'),
        await readFile(join(root, 'behavior.ts'), 'utf8'),
      );

      const verdict = { blocker: 1, verdict: 'blocking', evidence: 'unfixed' };

      return [completed({ findings: [], verdicts: [verdict] })];
    }

    assert.deepEqual(
      targets,
      deletions
        ? [behavior, 'constructor', 'test/check.ts']
        : [
            behavior,
            'test/check.ts',
            ...(subdirectory ? ['guide.md', 'upstream.ts'] : []),
          ],
    );

    assert.equal(verificationBlockers, 1);
    assert.match(brief, /update the checker together with the behavior/);
    assert.ok(!brief.includes(outgoingPatch));

    assert.match(
      brief,
      /Mark a finding blocking only when the text would mislead or act wrongly\./,
    );

    const result = fenced({
      findings: subdirectory
        ? [
            {
              file: 'test/check.ts',
              line: 1,
              blocking: false,
              summary: 'The exported name omits what the value measures.',
              correction: 'Rename the export to expectedLimit.',
            },
            ...(editGuide
              ? [
                  {
                    file: 'guide.md',
                    line: 1,
                    blocking: false,
                    summary: 'The guide omits how to inspect the result.',
                    correction: 'Add the instruction to use the inspector.',
                  },
                ]
              : []),
          ]
        : [],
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

    if (fault === 'stale retained review') {
      const outcome = completed(result);
      vi.spyOn(x.c.reviewers, 'retain').mockReturnValueOnce(true);
      verificationStarted.resolve();
      await releaseVerification.promise;
      input.settled?.(0, outcome);

      return [outcome];
    }

    if (fault === 'commit during failed verification')
      await at('commit', '--allow-empty', '-m', 'advance during verification');

    if (fault === 'refusal' || fault === 'commit during failed verification')
      return [{ code: 1, status: 'failed', report: 'reviewer refused' }];

    if (deletions) {
      assert.equal(x.a.a.sessions.at(-1)!.options.reviewHold!(), undefined);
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
        assert.deepEqual(response.reviewTargets, ['behavior.ts', 'constructor', 'test/check.ts']);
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

    if (subdirectory) {
      assert.match(brief, /^-export const oldBase = 3;/m);

      assert.equal(
        await readFile(join(root, 'main-only.ts'), 'utf8'),
        'uncommitted\n',
      );

      assert.equal(
        await readFile(join(cwd, 'main-only.ts'), 'utf8'),
        'export const fromBase = 4;\n',
      );

      assert.match(brief, /guide\.md:1: link target absent\.md does not exist/);
    }

    if (
      fault === 'closed during expanded preflight' ||
      fault === 'closed after expanded preflight'
    )
      closeAtPreflight(x, fault === 'closed after expanded preflight');

    if (fault === 'HEAD moved at dispatch') {
      const check = expandedReview.checkExpandedReviewBinding;

      vi.spyOn(
        expandedReview,
        'checkExpandedReviewBinding',
      ).mockImplementationOnce(async (...args) => {
        const lost = await check(...args);
        assert.equal(lost, undefined);
        await at('commit', '--allow-empty', '-m', 'advance after preflight');

        return lost;
      });
    }

    if (fault === 'base moved after verification')
      x.source.baseCommit = prepared;

    if (fault === 'interrupted preflight')
      vi.mocked(readPublishedRefs).mockImplementationOnce(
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

    if (fault === 'interrupted dispatch read') {
      const read = expandedReview.checkReviewTip;

      vi.spyOn(expandedReview, 'checkReviewTip').mockImplementationOnce(
        (...args) => {
          stallHeadRead(preflight, gitCleanup.promise);

          return read(...args);
        },
      );
    }

    if (fault === 'interrupted Git preflight') {
      const unsubscribe = x.c.subscribe(() => {
        if (!x.c.snapshot.items.at(-1)?.text.startsWith('Review finished:'))
          return;

        unsubscribe();
        stallHeadRead(preflight, gitCleanup.promise);
      });

      t.onTestFinished(unsubscribe);
    }

    return [completed(result)];
  };

  const writeBlocked = blockedWriter(save);
  x.a.a.refuseSteer = true;

  x.a.a.reply = (prompt) => {
    if (!prompt.includes('outside these targets')) return;

    if (fault === 'unchanged discovery checkout')
      return fenced({ declined: [] });

    if (fault === 'declined on a CRLF checkout')
      return fenced({
        declined: [{ blocker: 1, reason: 'declined' }],
        screened: {},
      });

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

      if (crlf) await write(behavior, 'export const limit = 2;\r\n');

      if (fault === 'replacement tip') {
        await write(behavior, 'export const limit = 3;\n');
        const substitute = await commit('replacement tree', behavior);
        await at('update-ref', ref, prepared);
        await at('replace', prepared, substitute);
      }

      if (fault === 'missing initial commit') {
        await at('symbolic-ref', 'HEAD', 'refs/heads/unborn');
        await discover();
        await at('symbolic-ref', 'HEAD', ref);

        return;
      }

      await discover();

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
      assert.match(
        prompt,
        /GitHub GraphQL.*bound pull request's baseRef\.target\.oid\. Use that exact ID for coverage and secret screening.*--expanded-base/,
      );

      assert.match(prompt, /paths changed from each merge base/);

      assert.match(
        prompt,
        /union contains deletions and no paths still present/,
      );

      priorResult = receiptPath(prompt);

      if (fault === 'base unavailable locally')
        x.source.baseCommit = 'c'.repeat(40);

      const request = (paths: string) =>
        x.a.coordination.requestReview!(paths, undefined, {
          expandedBase: x.source.baseCommit,
          outgoingPatch,
        });

      if (deletions) {
        await at('rm', behavior, 'constructor', 'test/check.ts');
        prepared = await commit('remove obsolete behavior');
      } else if (subdirectory) {
        await at('switch', '-c', 'side-fix');
        await write('test/check.ts', 'export const expected = 2;\n');
        await write('guide.md', '[guide](absent.md)\n');
        await commit('expand feedback fix', 'test/check.ts', 'guide.md');

        await at(
          'update-ref',
          `refs/remotes/origin/${x.source.pullRequest.base}`,
          'side-fix',
        );

        await at('switch', 'feat/reviews');
        await at('merge', '--no-ff', '--no-edit', 'side-fix');
        prepared = await at('rev-parse', 'HEAD');
        await write('guide.md', guideCheckout);
        await write('main-only.ts', 'uncommitted\n');
      } else if (fault === 'renamed merge result omitted') {
        await at('merge', '--no-ff', '--no-edit', 'published-base');
        prepared = await at('rev-parse', 'HEAD');

        assert.equal(
          await readFile(join(root, 'renamed.ts'), 'utf8'),
          'export const limit = 2;\n',
        );

        await request('');

        return;
      } else if (fault === 'restored base deletion omitted') {
        await write('test/check.ts', 'export const expected = 2;\n');
        const parent = await commit('expand feedback fix', 'test/check.ts');
        const tree = await at('rev-parse', `${parent}^{tree}`);

        prepared = await at(
          'commit-tree',
          tree,
          '-p',
          parent,
          '-p',
          x.source.baseCommit!,
          '-m',
          'keep the outgoing tree',
        );

        await at('update-ref', ref, prepared);
      } else if (fault === 'octopus merge') {
        const sideA = await advanceBase('first side');
        const sideB = await advanceBase('second side');
        await write('test/check.ts', 'export const expected = 2;\n');
        await at('add', 'test/check.ts');
        const tree = await at('write-tree');

        prepared = await at(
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

      if (fault === 'missing screened base') {
        assert.throws(
          () => x.a.coordination.requestReview!(`${behavior} test/check.ts`),
          /requires --expanded-base/,
        );

        assert.equal((await save()).batch!.result, priorResult);
        await writeBlocked(fault, priorResult, true);

        return;
      }

      if (fault === 'successor HEAD unavailable') {
        await at('symbolic-ref', 'HEAD', 'refs/heads/unborn');

        try {
          await assert.rejects(
            async () => request(`${behavior} test/check.ts`),
            /rev-parse/,
          );
        } finally {
          await at('symbolic-ref', 'HEAD', ref);
        }

        assert.equal((await save()).batch!.result, priorResult);
        await writeBlocked('successor HEAD unavailable', priorResult, true);

        return;
      }

      if (fault === 'HEAD capture timed out') {
        const entered = Promise.withResolvers<void>();
        const head = Promise.withResolvers<string>();
        const deadline = new AbortController();

        const timeout = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValueOnce(deadline.signal);

        const tip = vi.spyOn(checkoutGit, 'gitIn').mockImplementationOnce(
          reviewGit(async () => {
            entered.resolve();

            return head.promise;
          }),
        );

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

      await request(
        deletions
          ? ''
          : `${behavior} test/check.ts${subdirectory ? ' guide.md' : ''}`,
      );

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

      if (fault === 'base moved before verification') {
        // the same files still qualify, and both base commits exist locally
        x.source.baseCommit = await advanceBase('advance base');
        vi.spyOn(repositoryCommand, 'streamCommand');
      }
    } else if (
      prompt.startsWith('Witch review:') &&
      x.a.a.inputs
        .at(-1)
        ?.familiarReports?.some((report) =>
          report.includes('Rename the export to expectedLimit.'),
        )
    ) {
      assert.match(prompt, /relative to the checkout root/);
      await write('test/check.ts', correctedCheck);

      if (editGuide) await write('guide.md', guideFinal);
    } else if (prompt.includes('Witch settled expanded verification')) {
      assert.equal(fault, undefined);
      assert.equal(phase, 2);
      assert.match(prompt, new RegExp(prepared));

      if (deletions) assert.doesNotMatch(prompt, /Reviewed target SHA-256/);

      if (subdirectory) {
        assert.match(
          x.a.a.inputs.at(-1)?.familiarReports?.join('\n') ?? '',
          /guide\.md:1: link target absent\.md does not exist/,
        );

        const digests = JSON.parse(
          /Checked target SHA-256 digests by checkout-relative path: (\{[^\n]+\})/.exec(
            prompt,
          )?.[1] ?? '{}',
        );

        const digest = (text: string) =>
          createHash('sha256').update(text).digest('hex');

        assert.equal(digests['guide.md'], digest(guideFinal));
        assert.equal(digests['test/check.ts'], digest(correctedCheck));

        prepared = await commit(
          'clarify the expectation name',
          'test/check.ts',
          ...(editGuide ? ['guide.md'] : []),
        );
      }

      assert.equal(await published(), initial);

      assert.match(
        prompt,
        /GIT_GRAFT_FILE=\/dev\/null git --no-replace-objects merge-base --is-ancestor/,
      );

      await at('merge-base', '--is-ancestor', initial, prepared);

      await at(
        'push',
        `--force-with-lease=${ref}:${initial}`,
        remote,
        prepared + ':' + ref,
      );

      await reply(
        x.f,
        x.a,
        x.source,
        prepared,
        receiptPath(prompt, priorResult),
      );

      receipt = prepared;
    } else if (prompt.startsWith(followUp)) {
      if (fault === 'missing initial commit')
        assert.match(prompt, /Witch could not verify the prepared commit/);

      if (fault === 'final correction adds a bad link')
        assert.doesNotMatch(prompt, /SHA-256 digests/);

      blocked = x.a.a.inputs.at(-1)?.familiarReports?.join('\n') ?? '';
      await writeBlocked(blocked || 'review stopped');
    }
  };

  await x.observe();

  if (fault === 'stale retained review') {
    await verificationStarted.promise;

    try {
      await x.c.interrupt();

      await at(
        'commit',
        '--allow-empty',
        '-m',
        'advance HEAD after the review',
      );
    } finally {
      releaseVerification.resolve();
    }

    await when(x.c, () =>
      x.c.snapshot.items.some(({ text }) =>
        text.includes('File review received from'),
      ),
    );

    await x.c.send('continue after stale review');
    await x.c.send('continue again');

    // send returns once the prompt is admitted; under load both prompts queue behind the discard's drain and run as one turn
    await when(x.c, () =>
      x.a.a.inputs.some(({ prompt }) => /^continue again$/m.test(prompt)),
    );

    assert.equal(
      x.c.snapshot.items.filter(({ text }) =>
        /prepared commit could not be verified.*report .*review-/.test(text),
      ).length,
      1,
    );
  }

  if (fault === 'interrupted preflight') {
    const signal = await preflight.promise;
    await x.c.interrupt();
    assert.equal(signal.aborted, true);
  }

  if (
    fault === 'interrupted dispatch read' ||
    fault === 'interrupted Git preflight' ||
    fault === 'interrupted Git context staging'
  ) {
    const signal = await preflight.promise;
    const deadline = performance.now();
    const aborted = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => aborted.resolve(), { once: true });

    const stopping = assert.rejects(
      switchRuntime
        ? x.c.selectModel({ agent: 'b', id: 'b-model' })
        : x.c.interrupt({ deadline }),
      isCleanupTimeout,
    );

    try {
      await aborted.promise;
      const stoppingAt = stopOptions(signal)?.deadline;

      if (switchRuntime) assert.ok(stoppingAt && stoppingAt >= deadline);
      else assert.equal(stoppingAt, deadline);
    } finally {
      gitCleanup.reject(new NativeStopTimeout());
    }

    await stopping;
    assert.equal(x.c.snapshot.conversation?.agent, 'a');

    if (fault === 'interrupted Git context staging')
      await contextRemoved.promise;
  }

  if (
    fault === 'interrupted context staging' ||
    fault === 'interrupted context removal' ||
    fault === 'switch during context staging'
  ) {
    const directory = await contextPaused.promise;

    try {
      if (fault === 'switch during context staging') {
        await x.c.selectModel({ agent: 'b', id: 'b-model' });
        assert.equal(x.c.snapshot.conversation?.agent, 'b');
      } else await x.c.interrupt();
    } finally {
      releaseContext.resolve();
    }

    await contextRemoved.promise;
    await assert.rejects(files.stat(directory), { code: 'ENOENT' });
  }

  const finished = (text: string) =>
    /(?:2 handled, 0 pending, 0 blocked|0 handled, 0 pending, 2 blocked)/.test(
      text,
    );

  await when(x.c, () => x.c.snapshot.items.some((item) => finished(item.text)));

  if (fault === 'base moved before verification')
    assert.deepEqual(
      vi
        .mocked(repositoryCommand.streamCommand)
        .mock.calls.filter(
          ([command, args]) => command === 'git' && args.includes('--patch'),
        ),
      [],
    );

  assert.equal(
    (await save()).items.every(
      ({ status }) => status === (fault ? 'blocked' : 'handled'),
    ),
    true,
    blocked ||
      x.c.snapshot.items.filter(({ text }) => finished(text)).at(-1)?.text,
  );

  if (!blocked)
    blocked =
      x.c.snapshot.items.findLast(
        ({ text }) =>
          text.includes('before its continuation:') ||
          text.includes('its review handling was revoked'),
      )?.text ?? '';

  if (fault === 'final correction adds a bad link') {
    assert.doesNotMatch(blocked, /settled: round 2/);

    assert.ok(
      x.c.snapshot.items.some(({ text }) =>
        text.includes(
          'Review stopped: the final correction introduced a mechanical failure at guide.md:2',
        ),
      ),
    );
  }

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

test.for([false, true])(
  'an expanded review verifies a merged fix and preserves its CRLF check with guide correction %s',
  async (editGuide, t) => {
    const run = await expanding(t, {
      earlyReceipt: true,
      subdirectory: 'src',
      editGuide,
    });

    assert.equal(run.receipt, run.prepared);
    assert.equal(await run.published(), run.prepared);

    const show = async (path: string) =>
      (await git('--git-dir', run.remote, 'show', ref + ':' + path)).stdout;

    assert.equal(await show('src/behavior.ts'), 'export const limit = 2;\n');

    assert.equal(
      await show('test/check.ts'),
      'export const expectedLimit = 2;\n',
    );

    assert.equal(
      await show('guide.md'),
      editGuide
        ? '[guide](absent.md)\nUse the inspector.\n'
        : '[guide](absent.md)\n',
    );
  },
);

test('deletion-only verification registers a reviewer even with Git signature logging enabled', async (t) => {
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

test.for([
  ['interrupted Git preflight', false, 2],
  ['interrupted dispatch read', false, 2],
  ['interrupted Git context staging', false, 1],
  ['interrupted Git context staging', true, 1],
] as const)(
  '%s reports a Git cleanup timeout (runtime switch %s)',
  async ([fault, switchRuntime, phase], t) => {
    const run = await expanding(t, { fault, switchRuntime });
    assert.equal(run.phase, phase);
    assert.equal(run.receipt, '');
    assert.equal(await run.published(), run.initial);
  },
);

test('a retained expanded review with stale HEAD is discarded without blocking later prompts', async (t) => {
  const run = await expanding(t, { fault: 'stale retained review' });
  assert.equal(run.phase, 2);
  assert.equal(await run.published(), run.initial);
});

test.for([
  ['interrupted context staging', 1],
  ['interrupted context removal', 2],
  ['switch during context staging', 1],
] as const)(
  '%s releases the stop and removes the context once the filesystem returns',
  async ([fault, phase], t) => {
    const run = await expanding(t, { fault });
    assert.equal(run.phase, phase);
    assert.equal(run.receipt, '');
    assert.equal(await run.published(), run.initial);
  },
);

test.for([
  ['missing screened base', 'missing screened base'],
  ['HEAD capture timed out', 'the HEAD capture timed out and can be retried'],
  ['successor HEAD unavailable', 'successor HEAD unavailable'],
] as const)(
  '%s refuses admission and preserves the receipt and retry flag',
  async ([fault, reason], t) => {
    const run = await expanding(t, { fault });
    const { items } = run.state;
    assert.equal(run.phase, 1);
    assert.ok(items.every((item) => retryable(item) && item.reason === reason));
    assert.equal(await run.published(), run.initial);
  },
);

test.for(['an expired deadline', 'an unexpected expanded base'])(
  'a feedback review with %s never queues',
  async (fault, t) => {
    const x = await setup(t);

    x.a.a.onSend = async (prompt) => {
      if (
        !prompt.startsWith('Witch started this turn to handle review feedback')
      )
        return;

      if (fault === 'an expired deadline')
        assert.throws(
          () => x.a.coordination.requestReview!('plan.md', Date.now()),
          /control request ran out of time/,
        );
      else
        assert.throws(
          () =>
            x.a.coordination.requestReview!('plan.md', undefined, {
              expandedBase: 'b'.repeat(40),
            }),
          /Only expanded feedback verification/,
        );

      await reply(x.f, x.a, x.source);
    };

    await x.observe();
    await x.handled();

    assert.ok(
      !x.c.snapshot.items.some(({ text }) => text.includes('Pending: /review')),
    );
  },
);

test.for([
  ['missing initial commit', 0, /could not capture the prepared commit/],
  ['working edit before discovery', 0, /reviewed bytes do not match/],
  ['unchanged discovery checkout', 1, /blockers were not applied/],
  ['declined on a CRLF checkout', 2, /unresolved or new blockers/],
  ['replacement tip', 0, /reviewed bytes do not match/],
  ['commit before discovery', 0, /prepared review commit changed/],
  ['commit before verification', 1, /prepared review commit changed/],
  ['working edit before verification', 1, /reviewed bytes do not match/],
  ['HEAD moved at dispatch', 2, /prepared review commit changed/],
  ['remote moved', 1, /published pull request head changed/],
  [
    'base moved before verification',
    1,
    /published base changed after screening/,
  ],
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
  ['closed during expanded preflight', 2, /its review handling was revoked/],
  ['closed after expanded preflight', 2, /its review handling was revoked/],
  ['octopus merge', 1, /outgoing merge with more than two parents/],
  [
    'renamed merge result omitted',
    1,
    /successor review must cover exactly the changed paths/,
  ],
  [
    'restored base deletion omitted',
    1,
    /successor review must cover exactly the changed paths/,
  ],
  ['commit during failed verification', 2, /prepared review commit changed/],
  ['refusal', 2, /reviewer refused/],
  [
    'final correction adds a bad link',
    2,
    /mechanical failure at guide\.md:2: link target new-absent\.md does not exist/,
  ],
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

test('committed discovery uses the prepared context and reports mechanical failures with conversation-relative paths', async (t) => {
  const x = await setup(t, 'src');
  const root = join(x.cwd, '..');
  const context = join(root, 'dependency.ts');
  const plan = 'src/plan.md';
  const staging = join(x.f.root, 'staging-0');
  const canonical = await scratch('canonical-review-staging-');
  await files.rmdir(staging);
  await files.symlink(canonical, staging);
  await writeFile(join(root, '.gitattributes'), `${plan} text eol=crlf\n`);
  await writeFile(context, 'committed\n');
  await writeFile(join(x.cwd, 'plan.md'), '[missing](absent.md)\n');
  await git('-C', root, 'add', '.gitattributes', 'dependency.ts', plan);
  await git('-C', root, 'commit', '-m', 'prepare feedback');
  await writeFile(join(x.cwd, 'plan.md'), '[missing](absent.md)\r\n');

  x.a.coordination.router = async () => ({
    kind: 'route',
    routes: [claudeRoute],
  });

  const launch = x.c.reviewers.run.bind(x.c.reviewers);
  x.a.coordination.ownFamiliars.reviewers = x.c.reviewers;

  x.c.reviewers.run = async (input) => {
    const { cwd, targets, reviewers } = input;
    assert.deepEqual(targets, ['plan.md']);
    assert.ok(cwd.startsWith(`${await files.realpath(canonical)}/`));
    assert.equal(await readFile(context, 'utf8'), 'working tree only\n');

    assert.equal(
      await readFile(join(cwd, 'dependency.ts'), 'utf8'),
      'committed\n',
    );

    const brief = await readFile(
      /< '([^']+)'$/.exec(reviewers[0]!.command)![1]!,
      'utf8',
    );

    assert.match(brief, /target paths are relative to "src"/);
    assert.match(brief, /\[missing\]\(absent\.md\)\n/);
    const reviewer = reviewers[0]!;
    const binding = x.a.coordination.familiarBinding();

    const script = `
      import assert from 'node:assert/strict';
      import { randomUUID } from 'node:crypto';
      import { writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { callControl } from ${JSON.stringify(new URL('../../../src/persistence/control.ts', import.meta.url).href)};
      import { findingsResend } from ${JSON.stringify(new URL('../../../src/core/review/review.ts', import.meta.url).href)};
      const run = randomUUID();
      const binding = ${JSON.stringify(binding)};
      const response = await callControl(binding, { kind: 'familiar-register', run, name: ${JSON.stringify(reviewer.name)}, runtime: 'claude' });
      assert.equal(response.kind, 'familiar-registered');
      assert.equal(response.reviewCitationDirectory, join(process.cwd(), 'src'));
      const model = ${JSON.stringify(claudeRoute.model)};
      const finding = (file) => '\\x60\\x60\\x60json\\n' + JSON.stringify({ findings: [{ file, line: 1, blocking: false, summary: 'evidence', correction: 'fix it' }] }) + '\\n\\x60\\x60\\x60';
      const resend = findingsResend(response.reviewTargets, response.reviewCitationDirectory, model);
      assert.equal(resend(model, finding(join(process.cwd(), 'src', 'plan.md'))), undefined);
      assert.ok(resend(model, finding(join(process.cwd(), 'plan.md'))));
      await writeFile(${JSON.stringify(reviewer.reportFile)}, ${JSON.stringify(fenced({ findings: [] }))});
      await callControl(binding, { kind: 'familiar-update', run, sequence: 1, progress: { status: 'completed', model } });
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
  };

  x.a.a.onSend = async (prompt) => {
    if (
      prompt.startsWith('Witch started this turn to handle review feedback')
    ) {
      await x.a.coordination.requestReview!('plan.md');
      await writeFile(context, 'working tree only\n');
    } else if (prompt.startsWith(followUp)) {
      assert.deepEqual(reviewedDigests(prompt, 'commit'), {
        'src/plan.md':
          '6e8ebdd4b7b5bd2926b7a5db92e0ed5ad983ec64f386cc3729d3a9b47ddbee2b',
      });

      assert.match(
        x.a.a.inputs.at(-1)?.familiarReports?.join('\n') ?? '',
        /plan\.md:1: link target absent\.md does not exist/,
      );

      await reply(x.f, x.a, x.source);
    }
  };

  await x.observe();
  await x.handled();
});

function makeTree(cwd: string, entries: Buffer) {
  const made = spawnSync('git', ['-C', cwd, 'mktree', '-z'], {
    input: entries,
    encoding: 'utf8',
  });

  assert.equal(made.status, 0, made.stderr);

  return made.stdout.trim();
}

test('a CRLF checkout does not match an LF commit for a path marked -text', async (t) => {
  const { cwd } = await setup(t);
  const file = join(cwd, 'example.md');
  await writeFile(join(cwd, '.gitattributes'), 'example.md -text\n');
  await writeFile(file, 'committed\n');
  await git('-C', cwd, 'add', '.gitattributes', 'example.md');
  await git('-C', cwd, 'commit', '-m', 'prepare literal bytes');
  const tip = (await git('-C', cwd, 'rev-parse', 'HEAD')).stdout.trim();
  const edited = 'committed\r\n';
  await writeFile(file, edited);

  await assert.rejects(
    expandedReview.checkCommittedTexts(
      cwd,
      tip,
      { 'example.md': edited },
      new AbortController().signal,
    ),
    /reviewed bytes do not match the prepared commit: example.md/,
  );
});

test.for(['gitlink', 'invalid UTF-8'] as const)(
  'expanded coverage refuses a changed %s even when another file is reviewed',
  async (kind, t) => {
    const { cwd, source } = await setup(t);

    const run = async (...args: string[]) =>
      (await git('-C', cwd, ...args)).stdout.trim();

    const base = await run('rev-parse', 'HEAD');
    source.baseCommit = source.pullRequest.commit = base;
    await writeFile(join(cwd, 'value.ts'), 'first\n');
    await run('add', 'value.ts');
    await run('commit', '-m', 'first fix');
    const prepared = await run('rev-parse', 'HEAD');
    const entry = Buffer.from(await run('ls-tree', '-z', prepared));
    const blob = await run('rev-parse', `${prepared}:value.ts`);
    await run('config', 'diff.ignoreSubmodules', 'all');

    const extra =
      kind === 'gitlink'
        ? Buffer.from(`160000 commit ${base}\tcomponent\0`)
        : Buffer.concat([
            Buffer.from(`100644 blob ${blob}\tinvalid-`),
            Buffer.from([0xff, 0]),
          ]);

    const tree = makeTree(cwd, Buffer.concat([entry, extra]));

    const tip = await run(
      'commit-tree',
      tree,
      '-p',
      prepared,
      '-m',
      'expanded fix',
    );

    await run('update-ref', ref, tip);

    await assert.rejects(
      expandedReview.expandedTargets(
        cwd,
        source.pullRequest,
        { tip: prepared, base },
        tip,
        ['value.ts'],
        new AbortController().signal,
      ),
      kind === 'gitlink'
        ? /changed submodule: component/
        : /Git path is not valid UTF-8/,
    );
  },
);

test('committed context streams a tree larger than the command buffer and preserves binary blobs', async (t) => {
  const { cwd } = await setup(t);

  const run = async (...args: string[]) =>
    (await git('-C', cwd, ...args)).stdout.trim();

  const binary = Buffer.alloc(256 * 1024, 0xff);
  binary[70_000] = 0;
  binary[140_000] = 10;
  await writeFile(join(cwd, 'binary'), binary);
  const oid = await run('hash-object', '-w', 'binary');

  const entries = Buffer.from(
    `100644 blob ${oid}\tbinary\0` +
      `100755 blob ${oid}\trun\0` +
      Array.from(
        { length: 5500 },
        (_, index) => `120000 blob ${oid}\t${'link-'.repeat(30)}${index}\0`,
      ).join(''),
  );

  assert.ok(entries.length > 1024 * 1024);
  const tree = makeTree(cwd, entries);
  const tip = await run('commit-tree', tree, '-p', 'HEAD', '-m', 'large tree');
  const stage = join(await scratch('review-tree-'), 'commit');

  await expandedReview.stageCommit(
    cwd,
    tip,
    stage,
    new AbortController().signal,
    { kind: 'committed review context' },
  );

  assert.deepEqual(await files.readdir(stage), ['binary', 'run']);
  assert.deepEqual(await readFile(join(stage, 'binary')), binary);
  assert.equal((await files.stat(join(stage, 'run'))).mode & 0o777, 0o500);
});
