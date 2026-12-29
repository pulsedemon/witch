import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import type { FamiliarProgress } from '../../src/agents/familiar-report.js';
import { FamiliarRun } from '../../src/agents/familiar-requests.js';
import { parseCommand } from '../../src/cli/cli-control.js';
import { runCodexFamiliar } from '../../src/cli/cli-codex-familiar.js';
import { runClaudeFamiliar } from '../../src/cli/cli-familiar.js';
import { runOpencodeFamiliar } from '../../src/cli/cli-opencode-familiar.js';
import { createPlanReview } from '../../src/cli/plan-review.js';
import { structuredAnswer } from '../../src/core/review/review.js';
import { reviewDirectory } from '../../src/core/review/review-files.js';
import { errorMessage } from '../../src/errors.js';
import * as json from '../../src/persistence/json.js';
import { quote } from '../../src/shell.js';
import { cliDeadlineHook } from './cli-deadline.js';
import { compiledCli } from './compiled-cli.js';
import { reroute, settings } from './codex-native.js';
import { notifyOnPost, openFamiliarHost } from './familiar-host.js';
import { opencodeHome, studioHome } from './opencode-home.js';
import { reviewArgs } from './plan-review-args.js';
import type { Fault } from './plan-review-faults.js';
import { scratch } from './scratch.js';
import { hostPollHook, standInHost } from './stand-in-host.js';

export const draft = '# Review probe\n\nCheck exact bytes.\n';

export const planSha256 =
  '39b9102f8b41c703e0c017259f1c6096b6dc88ee9ead53eac4f39629647d6a65';

export const finding = {
  file: 'plan.md',
  line: 1,
  blocking: true,
  summary: 'Missing proof',
  correction: 'Add a check',
};

export const model = {
  claude: 'claude-response',
  codex: 'model-a',
  opencode: 'z-ai/glm-5.3-flash',
  local: 'qwen/qwen4-35b-a3b',
};

/** the prompts each runtime's stand-in received after the review prompt. */
export async function followUps(
  runtime: Runtime,
  checkout: string,
): Promise<string[]> {
  const lines = (name: string) =>
    readFile(join(checkout, name), 'utf8').then((text) =>
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );

  if (runtime === 'claude')
    return lines('resends.jsonl').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];

      throw error;
    });

  if (runtime === 'codex')
    return (await lines('prompts.jsonl'))
      .slice(1)
      .map((input: { text: string }[]) => input[0]!.text);

  return (await lines('opencode-requests.jsonl'))
    .filter(({ path }: { path: string }) => path.endsWith('/prompt'))
    .slice(1)
    .map(({ body }: { body: { text: string } }) => body.text);
}

/** the wrapper's last JSON line on stdout keeps the reviewer's scripted reply. */
export async function assertTerminalAnswer(stdout: string, checkout: string) {
  const terminal = stdout.split('\n').findLast((line) => line.startsWith('{'));

  assert.equal(
    JSON.parse(terminal!).answer,
    await readFile(join(checkout, 'review-reply.txt'), 'utf8'),
  );
}

export type Runtime = keyof typeof model;

async function stageInputs(
  root: string,
  draftFile: string,
  fault: Fault | undefined,
) {
  if (fault === 'fifo' || fault === 'existing-receipt' || fault === 'stale') {
    execFileSync('mkfifo', [draftFile]);
  } else if (fault === 'outside-draft') {
    const external = join(await scratch('witch-outside-review-'), 'plan.md');
    await writeFile(external, draft);
    await symlink(external, draftFile);
  } else {
    await writeFile(
      draftFile,
      fault === 'invalid-draft'
        ? Buffer.from([0xff])
        : fault === 'large'
          ? Buffer.alloc(2 * 1024 * 1024 + 1, 'A')
          : // a draft larger than the pipe buffer makes delivery fail when Claude closes its input
            fault === 'grow-on-read' || fault === 'claude-closed-input'
            ? Buffer.alloc(2 * 1024 * 1024, 'A')
            : draft,
    );
  }

  if (fault !== 'missing-brief' && fault !== 'existing-receipt')
    await writeFile(
      join(root, 'brief.md'),
      fault === 'invalid-brief'
        ? Buffer.from([0xff])
        : 'Use only the authorized files.\n',
    );

  if (fault === 'existing-receipt' || fault === 'receipt-conflict-and-reply')
    await writeFile(join(root, 'attempt.json'), 'Earlier receipt.');
}

const probeFaults = new Set<Fault>([
  'unacknowledged-start',
  'send-deadline',
  'held-receipt-handle',
  'stop-at-check',
  'stop-at-publication',
  'lost-report',
  'lost-after-stage',
  'missing-draft-and-reply',
  'receipt-conflict-and-reply',
  'missing-draft-and-write',
  'claude-retry-save',
  'draft-after-save',
  'grow-on-read',
  'stalled-checkout',
  'stalled-final-check',
  'stalled-initial-check',
  'stalled-draft-check',
  'stalled-draft-check-native',
  'stalled-draft-check-late',
  'stalled-draft-check-unreplaced',
  'stalled-receipt-check',
  'stalled-mailbox',
  'stalled-mailbox-stop',
  'stalled-receipt-open',
  'stalled-draft-read',
  'stalled-brief-read',
  'stalled-verify',
]);

export async function launch(
  t: { onTestFinished: (cleanup: () => Promise<void>) => void },
  runtime: Runtime,
  fault?: Fault,
  studio?: { replaceOnRead: 1 | 2 | 3 } | { blockLock: true },
  scenario?: {
    brief?: string;
    rounds?: true;
    previous?: string;
    blockers?: string;
    answer?: object;
    resend?: object;
    tool?: object;
  },
) {
  // exercise single-quote escaping in the generated shell scripts.
  const root = await scratch("witch-plan-review-'");
  const checkout = await scratch('witch-review-checkout-');

  const cwd =
    fault === 'checkout-input' || fault === 'stalled-checkout'
      ? join(checkout, 'nested')
      : fault === 'outside-cwd-input'
        ? await scratch('witch-review-caller-')
        : checkout;

  if (studio) assert.equal(runtime, 'local');

  const blockLock = studio && 'blockLock' in studio;

  if (blockLock || fault?.startsWith('stalled-draft-check-'))
    execFileSync('mkfifo', [join(root, 'blocked')]);

  if (fault === 'checkout-input' || fault === 'stalled-checkout') {
    execFileSync('git', ['init', '--quiet', checkout]);
    await mkdir(cwd);
  }

  if (fault === 'stalled-checkout') {
    const pid = join(root, 'git-started');
    await writeFile(pid, '');

    await writeFile(
      join(root, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$$" > ${quote(pid)}\nexec /bin/sleep 1000\n`,
      { mode: 0o700 },
    );
  }

  const native = join(root, runtime);

  const fixture = (name: string) =>
    fileURLToPath(new URL(`./${name}`, import.meta.url));

  if (runtime === 'codex') {
    for (const name of [
      'codex.mjs',
      'codex-turns.mjs',
      'codex-permissions.mjs',
      'peer-answer.mjs',
      'native-markers.mjs',
    ])
      await copyFile(fixture(name), join(root, name));

    await writeFile(
      native,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(root, 'codex.mjs'))} "$@"\n`,
    );
  } else if (runtime === 'opencode' || runtime === 'local') {
    await copyFile(fixture('opencode.mjs'), join(root, 'opencode.mjs'));

    await writeFile(
      native,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(root, 'opencode.mjs'))} ${fault === 'host-lost' ? 'hang' : 'success'} "$@"\n`,
    );
  } else {
    await copyFile(fixture('claude-task.mjs'), native);
  }

  await chmod(native, 0o700);

  const draftFile = join(
    fault === 'outside-cwd-input'
      ? cwd
      : fault === 'checkout-input'
        ? checkout
        : fault === 'nested-draft'
          ? join(checkout, 'docs', 'plans')
          : fault === 'private-input'
            ? join(root, 'control')
            : root,
    'plan.md',
  );

  if (fault === 'private-input' || fault === 'nested-draft')
    await mkdir(dirname(draftFile), { recursive: true });

  await stageInputs(root, draftFile, fault);
  const previous = join(root, 'earlier.md');
  const blockers = join(root, 'blockers.json');

  if (scenario?.brief !== undefined)
    await writeFile(join(root, 'brief.md'), scenario.brief);

  if (scenario?.previous !== undefined)
    await writeFile(previous, scenario.previous);

  if (scenario?.blockers !== undefined)
    await writeFile(blockers, scenario.blockers);

  if (fault === 'hard-linked-input') {
    await mkdir(join(root, 'control'), { recursive: true });
    await link(draftFile, join(root, 'control', 'private.md'));
  }

  if (fault === 'empty-draft') await writeFile(draftFile, '');

  const probe = studio || (fault && probeFaults.has(fault));

  if (blockLock || fault === 'stalled-mailbox-stop')
    await writeFile(join(root, 'directory-check-stalled'), '');

  if (fault === 'stalled-draft-check-unreplaced')
    await writeFile(join(root, 'exit-ran'), '');

  if (fault === 'stop-at-check' || fault === 'stop-at-publication')
    await writeFile(join(root, 'stop-observed'), '');

  if (fault === 'edited' || fault === 'stopped')
    await writeFile(join(checkout, 'result-sent'), '');

  const deadline = fault?.startsWith('stalled-draft-check')
    ? 'draft-check'
    : fault === 'stalled-receipt-check' || fault === 'held-receipt-handle'
      ? 'receipt-check'
      : fault === 'send-deadline'
        ? 'send-deadline'
        : fault === 'claude-closed-input'
          ? 'closed-input'
          : undefined;

  if (fault === 'aliased-receipt')
    await symlink(checkout, join(root, 'receipt-link'));

  const receipt =
    fault === 'outside-receipt'
      ? join(checkout, 'attempt.json')
      : fault === 'aliased-receipt'
        ? join(root, 'receipt-link', 'attempt.json')
        : join(root, 'attempt.json');

  await writeFile(join(checkout, 'review-mode'), fault ?? 'ok');

  if (fault === 'settings-after-answer')
    await writeFile(
      join(checkout, 'frames.json'),
      JSON.stringify([
        reroute('native-thread', 'turn-1', 'model-a', 'later-model'),
        settings('native-thread', 'later-model', 'high'),
      ]),
    );

  const block = (findings: unknown[]) =>
    ['```json', JSON.stringify({ findings }), '```'].join('\n');

  if (fault?.startsWith('report-tool-')) {
    const server = (
      name: string,
      tools: string[],
      httpUrl?: string | null,
    ) => ({
      name,
      httpUrl: httpUrl === undefined && name === 'witch' ? 'findings' : httpUrl,
      environmentId: null,
      authStatus: 'unsupported',
      runtimeStatus: 'connected',
      resources: [],
      resourceTemplates: [],
      tools: Object.fromEntries(
        tools.map((tool) => [
          tool,
          { name: tool, inputSchema: { type: 'object' } },
        ]),
      ),
    });

    const listed =
      fault === 'report-tool-extra'
        ? [server('witch', ['report_findings', 'write'])]
        : fault === 'report-tool-wrong-endpoint'
          ? [server('witch', ['report_findings'], 'http://127.0.0.1:1/mcp')]
          : fault === 'report-tool-other-server'
            ? [
                server('witch', ['report_findings']),
                server('unreal', ['write']),
              ]
            : fault === 'report-tool-listed'
              ? [server('witch', ['report_findings'])]
              : fault === 'report-tool-collision'
                ? [
                    { ...server('witch', [], null), runtimeStatus: 'disabled' },
                    server('witch_2', ['report_findings'], 'findings'),
                  ]
                : [];

    await writeFile(
      join(checkout, 'answer-tools.json'),
      JSON.stringify(listed),
    );

    // a configured stdio server already holds the findings server's usual name
    if (fault === 'report-tool-collision')
      await writeFile(
        join(checkout, 'config.json'),
        JSON.stringify({ mcp_servers: { witch: { command: 'configured' } } }),
      );
  }

  const reportsByTool =
    fault === 'report-tool' ||
    fault === 'report-tool-retry' ||
    fault === 'report-tool-empty' ||
    fault === 'report-tool-listed' ||
    fault === 'report-tool-collision' ||
    fault === 'report-tool-lost-later' ||
    fault === 'report-tool-lost-duplicate';

  if (fault === 'report-tool-lost')
    await writeFile(join(checkout, 'review-tool-lost.txt'), '');

  // the second call is valid and recorded, but only the first reaches the reviewer
  if (fault === 'report-tool-lost-later')
    await writeFile(join(checkout, 'review-tool-lost.txt'), '1');

  // a different report B is acknowledged, then a resubmission of the first report A is recorded but its reply is lost
  if (fault === 'report-tool-lost-duplicate')
    await writeFile(join(checkout, 'review-tool-lost.txt'), '2');

  if (reportsByTool || fault === 'report-tool-lost')
    await writeFile(
      join(checkout, 'review-tool-calls.json'),
      JSON.stringify([
        ...(fault === 'report-tool-retry'
          ? [
              {
                findings: [
                  {
                    file: finding.file,
                    line: finding.line,
                    blocking: true,
                    summary: finding.summary,
                  },
                ],
              },
            ]
          : []),
        {
          findings: [
            fault === 'report-tool-lost'
              ? { ...finding, summary: 'from a call whose reply was lost' }
              : finding,
          ],
        },
        ...(fault === 'report-tool-lost-duplicate'
          ? [
              { findings: [{ ...finding, summary: 'a different report' }] },
              { findings: [finding] },
            ]
          : []),
        ...(fault === 'report-tool-lost-later'
          ? [
              {
                findings: [
                  { ...finding, summary: 'from a call whose reply was lost' },
                ],
              },
            ]
          : []),
      ]),
    );

  const replyText =
    fault === 'malformed' || fault === 'send-deadline'
      ? 'No structured findings.'
      : fault === 'empty-reply' || fault === 'report-tool-empty'
        ? ''
        : reportsByTool
          ? 'Full review. The findings went through the tool.'
          : // a denied first turn would otherwise get a resend request for these keys
            fault === 'drifted-keys' ||
              fault === 'claude-denied' ||
              fault === 'claude-failed-then-success'
            ? `Full review.\n${block([{ file: finding.file, line: finding.line, blocking: true, issue: finding.summary, evidence: 'plan.md:1', suggestion: finding.correction }])}`
            : [
                '```json',
                JSON.stringify({
                  findings:
                    fault === 'past-end'
                      ? [
                          { ...finding, line: 3 },
                          { ...finding, line: 4 },
                        ]
                      : fault === 'extra-key'
                        ? [finding, { field: 'x', ...finding, line: 2 }]
                        : [
                            fault === 'foreign-file'
                              ? {
                                  ...finding,
                                  file: 'docs/plans/probe.md',
                                  line: 999,
                                }
                              : fault === 'nested-draft'
                                ? { ...finding, file: draftFile }
                                : fault === 'whole-plan' ||
                                    fault === 'trailing-failure'
                                  ? { ...finding, line: 0 }
                                  : finding,
                          ],
                }),
                '```',
              ].join('\n');

  if (fault === 'drifted-keys' || fault === 'send-deadline')
    await writeFile(join(checkout, 'review-resend.txt'), block([finding]));

  if (fault === 'trailing-failure')
    await writeFile(
      join(checkout, 'review-resend.txt'),
      `${replyText}\nI still could not complete the review.`,
    );

  await writeFile(
    join(checkout, 'review-reply.txt'),
    fault === 'trailing-failure'
      ? `${replyText}\nI could not complete the review.`
      : replyText,
  );

  if (scenario?.answer)
    await writeFile(
      join(checkout, 'review-reply.txt'),
      structuredAnswer(JSON.stringify(scenario.answer)),
    );

  if (scenario?.resend)
    await writeFile(
      join(checkout, 'review-resend.txt'),
      structuredAnswer(JSON.stringify(scenario.resend)),
    );

  if (scenario?.tool)
    await writeFile(
      join(checkout, 'review-tool-calls.json'),
      JSON.stringify([scenario.tool]),
    );

  const activation = randomUUID();

  const control = join(
    root,
    fault === 'wrong-mailbox' ? 'other-control' : 'control',
    'familiars',
  );

  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const dropReply = Promise.withResolvers<void>();
  const forwarded: string[] = [];
  const updates: FamiliarProgress[] = [];
  let familiar: FamiliarRun | undefined;
  // its mailbox holds every update unanswered until the test kills it
  const witch = fault === 'host-lost' ? await standInHost() : undefined;

  const host = await openFamiliarHost(
    control,
    async (request) => {
      const { action } = request;

      if (action.kind === 'familiar-register') {
        if (fault === 'stale')
          return { kind: 'error', message: 'Stale activation' };

        const admitted = await reviewDirectory(checkout);

        const reviewScope = {
          cwd: admitted.path,
          identity:
            fault === 'stale-admission-identity'
              ? { ...admitted.identity, inode: '0' }
              : admitted.identity,
          scratch: fault === 'wrong-scratch' ? checkout : root,
          ...(scenario?.rounds && { rounds: scenario.rounds }),
        };

        familiar = new FamiliarRun(action, () => {}, undefined, reviewScope);
        const named = witch && { host: witch.pid };

        if (!action.planReview || fault === 'no-scope')
          return { kind: 'familiar-registered', ...named };

        return {
          kind: 'familiar-registered',
          reviewScope,
          ...named,
        };
      }

      await witch?.answer(request, true);

      if (action.kind !== 'familiar-update') {
        forwarded.push(action.kind);

        return { kind: 'error', message: 'Unexpected plan reviewer request' };
      }

      updates.push(action.progress);
      const completed = action.progress.status === 'completed';

      if (
        (fault === 'lost-report' && completed) ||
        ((fault === 'missing-draft-and-reply' ||
          fault === 'receipt-conflict-and-reply') &&
          action.progress.status === 'failed')
      ) {
        await writeFile(join(root, 'mail-timeout'), '');
        await dropReply.promise;

        return { kind: 'familiar-updated' };
      }

      if (
        ((fault === 'pending-report' ||
          fault === 'stop-at-check' ||
          fault === 'missing-draft-and-reply' ||
          fault === 'missing-draft-and-write') &&
          action.progress.activity === 'Checking plan review receipt') ||
        ((fault === 'stop-at-publication' ||
          fault === 'edit-at-publication' ||
          fault === 'receipt-at-publication' ||
          fault === 'draft-and-receipt-removed') &&
          completed)
      ) {
        pending.resolve();
        await release.promise;
      }

      const reply = familiar!.report(action);

      if (fault === 'lost-after-stage' && completed) {
        await writeFile(join(root, 'mail-timeout'), '');
        await dropReply.promise;
      }

      return reply;
    },
    () => {},
  );

  t.onTestFinished(() => {
    release.resolve();
    dropReply.resolve();
    witch?.release();

    return host.close();
  });

  const requested =
    fault === 'model'
      ? 'other-model'
      : fault === 'claude-empty-turn'
        ? 'claude-observed'
        : model[runtime];

  const claudeMode =
    fault === 'claude-empty-turn'
      ? 'review-empty-turn'
      : fault === 'edited' || fault === 'stopped' || fault === 'host-lost'
        ? 'gated'
        : (fault ?? 'success');

  const args = [
    '--control-dir',
    control,
    '--control-conversation',
    'parent',
    '--control-activation',
    activation,
    // the familiar prefix carries it for every runtime
    '--opencode-homes',
    await scratch('witch-opencode-homes-'),
    ...reviewArgs(runtime, requested).map((arg) =>
      arg === 'plan.md'
        ? draftFile
        : arg === 'attempt.json'
          ? receipt
          : arg === 'brief.md'
            ? join(root, arg)
            : arg,
    ),
    ...(scenario?.previous !== undefined
      ? ['--review-previous', previous]
      : []),
    ...(scenario?.blockers !== undefined
      ? ['--review-findings', blockers]
      : []),
  ];

  const env = {
    TMPDIR: fault === 'native-tmpdir' ? checkout : root,
    ...(runtime === 'opencode' && { HOME: await opencodeHome() }),
    ...(runtime === 'local' && {
      HOME: await studioHome(),
      WITCH_TEST_STUDIO: 'ready',
    }),
    ...(fault === 'stalled-checkout' && {
      PATH: `${root}:${process.env.PATH ?? ''}`,
    }),
    ...(probe && {
      WITCH_TEST_PLAN_REVIEW: JSON.stringify({
        fault: fault ?? 'success',
        ...studio,
        root,
        draftFile,
        checkout,
      }),
    }),
    [`WITCH_${runtime.toUpperCase()}_EXECUTABLE`]: native,
    WITCH_CODEX_FAMILIAR_FIXTURE: 'plan-review',
    WITCH_FAMILIAR_FIXTURE: claudeMode,
  };

  // every local case needs the child-only LM Studio preload, including ordinary fault cases.
  const child: Wrapper =
    runtime !== 'local' &&
    fault &&
    !probe &&
    !deadline &&
    fault !== 'reject-usage' &&
    fault !== 'stopped' &&
    fault !== 'host-lost'
      ? reviewInProcess(args, cwd, env)
      : (spawn(
          process.execPath,
          [
            '--import',
            cliDeadlineHook('inbox-posted'),
            ...(runtime === 'local'
              ? ['--import', fixture('lm-studio.mjs')]
              : []),
            ...(fault === 'reject-usage'
              ? ['--import', fixture('reject-usage.mjs')]
              : []),
            ...(probe ? ['--import', fixture('plan-review-probe.mjs')] : []),
            ...(deadline ? ['--import', cliDeadlineHook(deadline)] : []),
            ...(witch ? hostPollHook : []),
            await compiledCli(),
            ...args,
          ],
          {
            cwd,
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          },
        ) as Wrapper);

  let log = '';
  let stdout = '';
  let stderr = '';
  notifyOnPost(child, host);

  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (log += chunk.toString()));

  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));

  const end = async (code: number | null) => {
    familiar?.end(
      code === 0 ? 'completed' : code === 130 ? 'stopped' : 'failed',
    );

    await familiar?.pendingVerification;
  };

  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('close', (code) => {
      if (fault === 'hold-carrying-exit') return resolve(code);

      void end(code)
        .then(() => {
          if (code === 0) assert.equal(familiar?.subagent.status, 'completed');

          resolve(code);
        })
        .catch(reject);
    });
  });

  t.onTestFinished(async () => {
    if (child.exitCode === null) child.kill();

    await closed;
  });

  const outcome = async (code: number) => {
    assert.equal(await closed, code, log);

    return JSON.parse(await readFile(receipt, 'utf8'));
  };

  return {
    root,
    checkout,
    receipt,
    child,
    outcome,
    end,
    async output(code: number) {
      assert.equal(await closed, code, log);

      return log;
    },
    async errors(code: number) {
      assert.equal(await closed, code, log);

      return stderr;
    },
    stdout: () => stdout,
    forwarded,
    updates,
    reviewInputs: () => familiar?.subagent.reviewInputs,
    status: () => familiar?.subagent.status,
    pending: pending.promise,
    release: release.resolve,
    witch,
  };
}

/** the part of the wrapper process the cases read: its output, exit and stop. */
interface Wrapper extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  exitCode: number | null;
  kill(signal?: NodeJS.Signals): boolean;
}

/**
 * runs the wrapper's review in this worker, as `src/cli.ts` does after parsing, for cases whose regression is in the
 * review rather than its process. the native fixture is still spawned; cwd, env and stdout follow the run and are restored.
 */
function reviewInProcess(
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Wrapper {
  const handlers = new Set(process.listeners('SIGTERM'));

  const wrapper = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    // the runner's own stop handlers, without signalling the worker's
    kill: () => {
      for (const stop of process.listeners('SIGTERM'))
        if (!handlers.has(stop)) stop('SIGTERM');

      return true;
    },
  });

  const restoredEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );

  const restoredCwd = process.cwd();
  const { write: stdout } = process.stdout;
  const { write: stderr } = process.stderr;
  Object.assign(process.env, env);
  process.chdir(cwd);

  process.stdout.write = (chunk: string | Uint8Array) =>
    wrapper.stdout.write(chunk);

  process.stderr.write = (chunk: string | Uint8Array) =>
    wrapper.stderr.write(chunk);

  const run = async () => {
    const {
      runtime,
      binding,
      name,
      reportFile,
      args: native,
      lean,
      review,
      opencodeHomes,
    } = parseCommand(args).familiar!;

    // never let an in-process fixture reach the developer's LM Studio server.
    assert.ok(
      runtime !== 'local',
      'Local plan reviews need the LM Studio preload.',
    );

    const runners = {
      claude: runClaudeFamiliar,
      codex: runCodexFamiliar,
      opencode: runOpencodeFamiliar,
    };

    // only the compiled CLI loads the inbox-posted hook
    const inbox = join(binding.directory, 'inbox');
    const write = json.writeJson;

    const publish = vi
      .spyOn(json, 'writeJson')
      .mockImplementation(async (...args) => {
        await write(...args);

        if (dirname(args[0]) === inbox) wrapper.emit('message', 'posted');
      });

    try {
      return await runners[runtime](
        binding,
        name,
        reportFile,
        native,
        lean,
        review && createPlanReview(runtime, review, binding.directory),
        opencodeHomes,
      );
    } finally {
      publish.mockRestore();
    }
  };

  void run()
    .catch((error: unknown) => {
      process.stderr.write(`witch: ${errorMessage(error)}\n`);

      return 1;
    })
    .then((code) => {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
      process.chdir(restoredCwd);

      for (const [key, value] of Object.entries(restoredEnv))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;

      wrapper.exitCode = code;
      wrapper.stdout.end();
      wrapper.stderr.end();
      // after the streams' last data events, as a process's close comes after its output
      setImmediate(() => wrapper.emit('close', code));
    });

  return wrapper;
}
