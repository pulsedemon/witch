import assert from 'node:assert/strict';
import processes, { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, promises as files, readFileSync } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import timers, { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import type { FamiliarAction } from '../../../src/agents/familiar-report.js';
import {
  NativeStop,
  NativeStopTimeout,
  stopDeadline,
} from '../../../src/agents/shutdown.js';
import { SessionCoordination } from '../../../src/core/coordination/coordination.js';
import { reviewerCommand } from '../../../src/core/review/review.js';
import { Reviewers } from '../../../src/core/review/reviewers.js';
import type { Reviewer } from '../../../src/core/review/reviewers.js';
import { callControl } from '../../../src/persistence/control.js';
import { quote } from '../../../src/shell.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { compiledCli } from '../../fixtures/compiled-cli.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { unitFixture } from '../../fixtures/coordinator.js';
import { followUps } from '../../fixtures/plan-review-launch.js';
import { releaseClaude } from '../../fixtures/claude-familiar.js';
import { scratch } from '../../fixtures/scratch.js';
import { testWait } from '../../fixtures/probe-clock.js';
import {
  onChange,
  settled,
  unlessAborted,
  until,
  within,
  written,
} from '../../fixtures/within.js';

const origin = { conversation: 'fixture', activation: randomUUID() };

/** a coordinator whose familiar mailbox asks its reviewers first, with `claude` and `codex` fixtures as its native executables. */
async function setup(register: Parameters<typeof orderedCleanup>[0]) {
  const { start } = await unitCoordinationFixture(
    orderedCleanup(register),
    undefined,
    { cliEntry: await compiledCli(), nativeProcesses: false },
  );

  const session = await start();
  const { coordinator, coordination, a } = session;
  coordination.ownFamiliars.reviewers = coordinator.reviewers;
  const root = await scratch('witch-reviewers-');
  const bin = join(root, 'bin');
  await mkdir(bin);

  await copyFile(
    fileURLToPath(new URL('../../fixtures/claude-task.mjs', import.meta.url)),
    join(bin, 'claude'),
  );

  await chmod(join(bin, 'claude'), 0o700);

  await writeFile(
    join(bin, 'codex'),
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('../../fixtures/codex.mjs', import.meta.url)))} "$@"\n`,
    { mode: 0o700 },
  );

  const prefix = coordination.commandPrefixes().familiar;

  /** a reviewer that runs in its own directory, so its fixture's `launched.json` names its native pid. */
  const reviewer = async (
    name: string,
    runtime: 'claude' | 'codex' = 'claude',
    mode = 'success',
    model = runtime === 'claude' ? 'claude-response' : 'model-a',
  ): Promise<Reviewer & { directory: string }> => {
    const directory = join(root, name);
    await mkdir(directory);
    await writeFile(join(directory, 'brief.md'), 'Review plan.md.\n');
    const route = { runtime, model, reason: 'test' };

    const command = reviewerCommand({
      prefix,
      route,
      name,
      reportFile: join(directory, 'report.md'),
      briefFile: join(directory, 'brief.md'),
    });

    return {
      name,
      directory,
      route,
      reportFile: join(directory, 'report.md'),
      command: `cd ${quote(directory)} && WITCH_CLAUDE_EXECUTABLE=${quote(join(bin, 'claude'))} WITCH_CODEX_EXECUTABLE=${quote(join(bin, 'codex'))} WITCH_FAMILIAR_FIXTURE=${mode} ${command}`,
    };
  };

  return { coordinator, coordination, a, root, reviewer };
}

async function nativePid(directory: string, signal: AbortSignal) {
  const launched = join(directory, 'launched.json');
  await writeFile(launched, '', { flag: 'a' });
  let text = '';

  const ready = async () => {
    text = await readFile(launched, 'utf8');

    return text.endsWith('\n');
  };

  await written(launched, ready, signal);

  return (JSON.parse(text) as { pid: number }).pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;

    throw error;
  }
}

async function killIfPresent(pid: number) {
  const deadline = performance.now() + 1000;

  for (;;) {
    try {
      process.kill(pid, 'SIGKILL');

      return;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;

      if (code === 'ESRCH') return;

      if (pid >= 0 || code !== 'EPERM' || performance.now() >= deadline)
        throw error;
    }

    await setImmediate();
  }
}

test('the coordinator tracks each reviewer by its own process group', async () => {
  const { coordinator, project, tracked } = await unitFixture();

  const reviewers = ['first', 'second'].map((name) => ({
    name,
    command: `ps -o pgid= -p $$ > ${name}.report`,
    reportFile: join(project, `${name}.report`),
  }));

  try {
    const start = tracked.length;

    const results = await coordinator.reviewers.run({
      cwd: project,
      reviewers,
      signal: new AbortController().signal,
    });

    assert.deepEqual(
      results.map(({ code }) => code),
      [0, 0],
    );

    const groups = results.map(({ report }) => Number(report));
    assert.notEqual(groups[0], groups[1]);
    assert.deepEqual(tracked.slice(start), groups);
  } finally {
    await coordinator.close();
  }
});

test('a Witch-launched reviewer registers, reports and exits', async (t) => {
  const open = SessionCoordination.open;

  using openWithBrackets = vi
    .spyOn(SessionCoordination, 'open')
    .mockImplementationOnce((store, memory, directory, ...options) =>
      open(store, memory, `${directory}[0]`, ...options),
    );

  const { coordinator, coordination, root, reviewer } = await setup(
    t.onTestFinished,
  );

  expect(openWithBrackets).toHaveBeenCalledOnce();
  const one = await reviewer('review-a1-1-claude-0');
  await using run = runWithCleanup(coordinator.reviewers, root, [one]);
  const [result] = await within(run.running, 30_000, 'the reviewer');
  assert.equal(result!.code, 0);
  assert.equal(result!.status, 'completed');
  assert.equal(result!.model, 'claude-response');
  assert.equal(result!.report, 'Full review.\n'.repeat(7000));

  const { argv } = JSON.parse(
    await readFile(join(one.directory, 'launched.json'), 'utf8'),
  );

  const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
  const directory = coordination.familiarBinding().directory;
  const control = dirname(await realpath(directory));

  const escaped = ['\\', '*', '?', '[', ']'].reduce(
    (path, character) => path.replaceAll(character, `\\${character}`),
    control,
  );

  assert.deepEqual(settings.permissions.deny, [
    `Read(/${escaped})`,
    `Read(/${escaped}/**)`,
  ]);

  const entry = coordinator.snapshot.subagents.find(
    ({ name }) => name === one.name,
  );

  assert.equal(entry?.status, 'completed');

  for (const title of ['Familiar started', 'Familiar completed'])
    assert.equal(
      coordinator.snapshot.items.filter(
        (row) =>
          row.kind === 'tool' &&
          row.title?.startsWith(`${title}  ${one.name}  `),
      ).length,
      1,
    );
});

test('an unexpected name falls through to the live session', async (t) => {
  const { coordination, a } = await setup(t.onTestFinished);
  const forwarded: [FamiliarAction, number][] = [];

  a.sessions.at(-1)!.session.familiar = {
    report: async (action, deadline) => {
      forwarded.push([action, deadline]);

      return { kind: 'familiar-registered' };
    },
  };

  const action: FamiliarAction = {
    kind: 'familiar-register',
    run: randomUUID(),
    name: 'not-a-reviewer',
    runtime: 'claude',
  };

  const deadline = Date.now() + 5000;

  const outcome = await callControl(
    coordination.familiarBinding(),
    action,
    deadline,
  );

  assert.equal(outcome.kind, 'familiar-registered');
  assert.deepEqual(forwarded, [[action, deadline]]);
});

test('a familiar request fails the reviewer', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const asking = await reviewer('review-a1-1-codex-0', 'codex');

  const [result] = await within(
    coordinator.reviewers.run({
      cwd: root,
      reviewers: [asking],
      signal: new AbortController().signal,
    }),
    30_000,
    'the asking reviewer',
  );

  assert.notEqual(result!.code, 0);
  assert.equal(result!.status, 'failed');
  assert.match(result!.report, /reviewer cannot request input/);
});

test('a Witch-launched Codex reviewer refuses a writable native policy before dispatch', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const routed = await reviewer('review-policy-codex', 'codex');
  vi.stubEnv('WITCH_CODEX_FAMILIAR_FIXTURE', 'writable-review');

  try {
    const [result] = await coordinator.reviewers.run({
      cwd: root,
      reviewers: [routed],
      signal: new AbortController().signal,
    });

    assert.notEqual(result!.code, 0);
    assert.equal(result!.status, 'failed');
    assert.match(result!.report, /did not grant read-only permissions/);

    await assert.rejects(access(join(routed.directory, 'prompt.json')), {
      code: 'ENOENT',
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('a Witch-launched Codex reviewer reports the model that finished its answer', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const routed = await reviewer('model-review', 'codex', 'success', 'other');
  vi.stubEnv('WITCH_CODEX_FAMILIAR_FIXTURE', 'review-model-after-answer');

  try {
    const [result] = await coordinator.reviewers.run({
      cwd: root,
      reviewers: [routed],
      signal: new AbortController().signal,
    });

    assert.equal(result!.code, 0);
    assert.equal(result!.status, 'completed');
    assert.equal(result!.report, 'Reviewed.');
    assert.equal(result!.model, 'model-a');

    const entry = coordinator.snapshot.subagents.find(
      ({ name }) => name === routed.name,
    );

    assert.equal(entry?.model, 'model-a');
    assert.equal(entry?.effort, 'low');
  } finally {
    vi.unstubAllEnvs();
  }
});

async function useCodexReviewMode(directory: string, mode: string) {
  await writeFile(join(directory, 'review-mode'), mode);
  vi.stubEnv('WITCH_CODEX_FAMILIAR_FIXTURE', 'plan-review');
}

for (const [runtime, fault, reason] of [
  ['codex', 'bad-final', /could not read Codex’s completed agent message/],
  ['codex', 'question', /reviewer cannot request input/],
  [
    'codex',
    'missing-profile',
    /did not confirm the required read-only review profile/,
  ],
  ['claude', 'claude-unreported-model', /ran on an unreported model/],
  ['claude', 'claude-denied', /Permission denied:/],
  ['claude', 'claude-started-turn', /final review turn returned a result/],
] as const)
  test(`a Witch-launched ${runtime} reviewer refuses ${fault}`, async (t) => {
    const { coordinator, root, reviewer } = await setup(t.onTestFinished);
    const routed = await reviewer(`review-${fault}`, runtime, fault);
    await writeFile(join(routed.directory, 'review-reply.txt'), 'Reviewed.');

    if (runtime === 'codex') await useCodexReviewMode(routed.directory, fault);

    try {
      const [result] = await coordinator.reviewers.run({
        cwd: root,
        reviewers: [routed],
        signal: new AbortController().signal,
      });

      assert.notEqual(result!.code, 0);
      assert.equal(result!.status, 'failed');
      assert.match(result!.report, reason);
    } finally {
      vi.unstubAllEnvs();
    }
  });

test.for([
  { runtime: 'claude', matches: true },
  { runtime: 'claude', matches: false },
  { runtime: 'codex', matches: true },
  { runtime: 'codex', matches: false },
] as const)(
  'a $runtime reviewer resends only on the routed model (model matches: $matches)',
  async ({ runtime, matches }, t) => {
    const { coordinator, root, reviewer } = await setup(t.onTestFinished);

    const routed = await reviewer(
      `review-drifted-${runtime}`,
      runtime,
      'success',
      matches ? undefined : 'different-model',
    );

    const block = (finding: object) =>
      ['```json', JSON.stringify({ findings: [finding] }), '```'].join('\n');

    const valid = block({
      file: 'plan.md',
      line: 1,
      blocking: true,
      summary: 'what is wrong',
      correction: 'the minimal fix',
    });

    const invalid = `Full review.\n${block({ file: 'plan.md', line: 1, blocking: true, issue: 'what is wrong', suggestion: 'the minimal fix' })}`;
    await writeFile(join(routed.directory, 'review-reply.txt'), invalid);
    await writeFile(join(routed.directory, 'review-resend.txt'), valid);

    if (runtime === 'codex') await useCodexReviewMode(routed.directory, 'ok');

    try {
      const [result] = await coordinator.reviewers.run({
        cwd: root,
        reviewers: [routed],
        targets: ['plan.md'],
        signal: new AbortController().signal,
      });

      assert.equal(result!.code, 0);
      assert.equal(result!.status, 'completed');
      assert.equal(result!.report, matches ? valid : invalid);
      const requests = await followUps(runtime, routed.directory);
      assert.equal(requests.length, Number(matches));

      if (matches) assert.match(requests[0]!, /findings\.0\.summary/);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test('a reviewer that cannot spawn ends the run with its launch error', async () => {
  const root = await scratch('witch-reviewers-');

  const [result] = await within(
    new Reviewers(() => {}).run({
      cwd: join(root, 'missing'),
      reviewers: [
        { name: 'r', command: 'true', reportFile: join(root, 'report.md') },
      ],
      signal: new AbortController().signal,
    }),
    5000,
    'the failed spawn',
  );

  assert.equal(result!.code, null);
  assert.match(result!.diagnostics ?? '', /spawn \/bin\/sh ENOENT/);
});

test('late updates never reopen a finished reviewer', async () => {
  const events: string[] = [];

  const reviewers = new Reviewers(({ subagent }) =>
    events.push(subagent.status),
  );

  await using review = runWithCleanup(reviewers, '/', [
    { name: 'r', command: 'sleep 5', reportFile: '/x' },
  ]);

  const run = randomUUID();

  assert.throws(
    () =>
      reviewers.report(
        {
          kind: 'familiar-register',
          run,
          name: 'r',
          runtime: 'claude',
          planReview: true,
        },
        origin,
      ),
    /cannot register as a plan reviewer/,
  );

  assert.deepEqual(
    reviewers.report(
      { kind: 'familiar-register', run, name: 'r', runtime: 'claude' },
      origin,
    ),
    { kind: 'familiar-registered', readOnlyReview: true },
  );

  const update = (sequence: number, status: 'running' | 'completed') =>
    reviewers.report(
      { kind: 'familiar-update', run, sequence, progress: { status } },
      origin,
    );

  assert.deepEqual(update(1, 'completed'), { kind: 'familiar-updated' });
  assert.deepEqual(update(0, 'running'), { kind: 'familiar-updated' });
  assert.throws(() => update(2, 'running'), /already ended/);
  assert.deepEqual(events, ['running', 'completed']);
  review.controller.abort();
  await review.running;
});

test('a repeated registration from the same binding is acknowledged again and published once', async () => {
  const events: string[] = [];

  const reviewers = new Reviewers(({ subagent }) =>
    events.push(`${subagent.run} ${subagent.status}`),
  );

  await using review = runWithCleanup(reviewers, '/', [
    { name: 'r', command: 'sleep 5', reportFile: '/x' },
  ]);

  const run = randomUUID();

  const register = (id: string, binding = origin) =>
    reviewers.report(
      { kind: 'familiar-register', run: id, name: 'r', runtime: 'claude' },
      binding,
    );

  assert.deepEqual(register(run), {
    kind: 'familiar-registered',
    readOnlyReview: true,
  });

  assert.deepEqual(register(run), {
    kind: 'familiar-registered',
    readOnlyReview: true,
  });

  const other = randomUUID();
  assert.throws(() => register(other), /already registered/);

  for (const binding of [
    { ...origin, conversation: 'another conversation' },
    { ...origin, activation: randomUUID() },
  ])
    assert.throws(() => register(run, binding), /already registered/);

  assert.deepEqual(events, [`${run} running`]);
  assert.ok(reviewers.owns(`claude-familiar/${run}`));
  assert.ok(!reviewers.owns(`codex-familiar/${run}`));
  assert.ok(!reviewers.owns(`claude-familiar/${other}`));
  review.controller.abort();
  await review.running;
  assert.ok(!reviewers.owns(`claude-familiar/${run}`));
});

test("a command's stderr and a report read error come back as its diagnostics", async () => {
  const root = await scratch('witch-reviewers-');

  const [result] = await new Reviewers(() => {}).run({
    cwd: root,
    reviewers: [
      {
        name: 'r',
        command: 'echo first >&2; echo cannot open report >&2; exit 3',
        reportFile: join(root, 'report.md'),
      },
    ],
    signal: new AbortController().signal,
  });

  assert.deepEqual(result, {
    code: 3,
    diagnostics: `first\ncannot open report\nENOENT: no such file or directory, open '${join(root, 'report.md')}'`,
    report: '',
  });
});

test('an abort releases a stalled report read', async () => {
  const root = await scratch('witch-reviewers-');
  const reportFile = join(root, 'report.md');
  const controller = new AbortController();
  const actual = files.readFile;
  const reading = Promise.withResolvers<void>();

  const spy = vi.spyOn(files, 'readFile').mockImplementation(((
    path: string,
    ...rest: never[]
  ) => {
    if (path !== reportFile) return actual(path, ...rest);

    reading.resolve();

    return new Promise(() => {});
  }) as never);

  syncBuiltinESMExports();

  try {
    const running = new Reviewers(() => {}).run({
      cwd: root,
      reviewers: [{ name: 'r', command: 'echo found > report.md', reportFile }],
      signal: controller.signal,
    });

    await within(reading.promise, 5000, 'the report read');
    controller.abort();

    assert.deepEqual(await within(running, 3000, 'the run'), [
      { code: 0, report: '' },
    ]);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
});

test('an aborted signal spawns nothing', async () => {
  const controller = new AbortController();
  controller.abort();
  const spawn = vi.spyOn(processes, 'spawn');
  syncBuiltinESMExports();

  try {
    const results = await new Reviewers(() => {}).run({
      cwd: '/',
      reviewers: [{ name: 'r', command: 'true', reportFile: '/dev/null' }],
      signal: controller.signal,
    });

    assert.deepEqual(results, [{ code: null, report: '' }]);
    assert.equal(spawn.mock.calls.length, 0);
  } finally {
    spawn.mockRestore();
    syncBuiltinESMExports();
  }
});

test('cleanup waits while macOS answers EPERM for an exiting group', async () => {
  const kill = process.kill.bind(process);
  const sent: (string | number | undefined)[] = [];
  let probes = 0;

  const refuse = (code: string) =>
    Object.assign(new Error(`kill ${code}`), { code });

  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      if (pid >= 0) return kill(pid, signal);

      sent.push(signal);

      if (signal !== 0) throw refuse('EPERM');

      throw refuse(++probes <= 3 ? 'EPERM' : 'ESRCH');
    });

  try {
    const [result] = await new Reviewers(() => {}).run({
      cwd: '/',
      reviewers: [{ name: 'r', command: 'true', reportFile: '/dev/null' }],
      signal: new AbortController().signal,
    });

    assert.equal(result!.code, 0);
    assert.deepEqual(sent, ['SIGKILL', 0, 0, 0, 0]);
  } finally {
    spy.mockRestore();
  }
});

async function assertStopTimeout(running: Promise<unknown>, ms: number) {
  const ended = settled(running);
  await vi.advanceTimersByTimeAsync(ms - 1);
  assert.equal(ended(), false);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(ended(), true);
  await assert.rejects(running, NativeStopTimeout);
}

function registerClaude(reviewers: Reviewers, name: string) {
  reviewers.report(
    { kind: 'familiar-register', run: randomUUID(), name, runtime: 'claude' },
    origin,
  );
}

test('a reviewer that outlives the stop deadline ends the run at the deadline', async () => {
  const kill = process.kill.bind(process);
  const groups = new Set<number>();

  // group signals never arrive, as for a wrapper that survives them
  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      if (pid >= 0) return kill(pid, signal);

      groups.add(-pid);

      return true;
    });

  try {
    const controller = new AbortController();
    const events: string[] = [];

    const reviewers = new Reviewers(({ subagent }) =>
      events.push(subagent.status),
    );

    const running = reviewers.run({
      cwd: '/',
      reviewers: [
        { name: 'r', command: 'exec sleep 30', reportFile: '/dev/null' },
      ],
      signal: controller.signal,
    });

    registerClaude(reviewers, 'r');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    controller.abort(new NativeStop({ deadline: performance.now() + 1500 }));
    await assertStopTimeout(running, 1500);
    assert.deepEqual(events, ['running', 'stopped']);
  } finally {
    vi.useRealTimers();
    spy.mockRestore();

    for (const group of groups) await killIfPresent(-group);
  }
});

test('an aborted reviewer behind a shell redirect gets its SIGTERM grace', async () => {
  const root = await scratch('witch-reviewers-');
  const signalled = join(root, 'signalled');
  const received = async () => (await readFile(signalled, 'utf8')) === 'yes';
  await writeFile(signalled, '');
  await writeFile(join(root, 'brief'), '');

  await writeFile(
    join(root, 'handler.mjs'),
    `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => writeFileSync('signalled', 'yes'));
process.on('SIGUSR1', () => {
  writeFileSync('stopped', 'yes');
  process.exit(0);
});
writeFileSync('launched.json', JSON.stringify({ pid: process.pid }) + '\\n');
setInterval(() => {}, 1000);
`,
  );

  const controller = new AbortController();
  const spawned = vi.spyOn(processes, 'spawn');
  syncBuiltinESMExports();

  const running = new Reviewers(() => {}).run({
    cwd: root,
    reviewers: [
      {
        name: 'r',
        // the trailing exit keeps the shell from exec'ing the redirected command
        command: `${quote(process.execPath)} handler.mjs < brief; exit $?`,
        reportFile: join(root, 'report.md'),
      },
    ],
    signal: controller.signal,
  });

  const shell = spawned.mock.results[0]!.value as ChildProcess;
  const exited = once(shell, 'exit');
  spawned.mockRestore();
  syncBuiltinESMExports();
  let pid: number | undefined;
  const completed = settled(running);

  try {
    const deadline = AbortSignal.timeout(5000);
    pid = await nativePid(root, deadline);
    assert.ok(pid > 0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    controller.abort();
    await unlessAborted(exited, deadline);
    await written(signalled, received, deadline);
    process.kill(pid, 'SIGUSR1');
    await unlessAborted(running, deadline);
    assert.equal(await readFile(join(root, 'stopped'), 'utf8'), 'yes');
  } finally {
    vi.useRealTimers();

    if (!completed()) {
      controller.abort();

      if (shell.pid && alive(shell.pid)) await killIfPresent(-shell.pid);
      else if (pid) await killIfPresent(pid);

      await running;
    }
  }
});

test('an abort after the commands exit ends cleanup at its own deadline and stops probing', async (t) => {
  const kill = process.kill.bind(process);
  const sent: (string | number | undefined)[] = [];
  const probing = Promise.withResolvers<void>();

  // the group outlives every signal, as for a member stuck in the kernel
  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      if (pid >= 0) return kill(pid, signal);

      sent.push(signal);

      if (signal === 0) probing.resolve();

      return true;
    });

  const delay = timers.setTimeout;

  // the cleanup polls sleep through node:timers/promises, which fake timers don't reach
  const poll = vi
    .spyOn(timers, 'setTimeout')
    .mockImplementation((...args) =>
      args.length === 1 && args[0] === 25
        ? new Promise((resolve) => setTimeout(resolve, 25))
        : delay(...args),
    );

  syncBuiltinESMExports();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    const controller = new AbortController();

    const running = new Reviewers(() => {}).run({
      cwd: '/',
      reviewers: [{ name: 'r', command: 'true', reportFile: '/dev/null' }],
      signal: controller.signal,
    });

    await unlessAborted(probing.promise, t.signal);
    controller.abort(new NativeStop({ deadline: performance.now() + 500 }));
    await assertStopTimeout(running, 500);
    const probes = sent.length;
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(sent.length, probes);
  } finally {
    vi.useRealTimers();
    poll.mockRestore();
    syncBuiltinESMExports();
    spy.mockRestore();
  }
});

test('retaining a registered reviewer stops its unregistered sibling', async () => {
  const groups: number[] = [];

  const reviewers = new Reviewers(
    () => {},
    (group) => groups.push(group),
  );

  const controller = new AbortController();

  const running = reviewers.run({
    cwd: '/',
    reviewers: ['admitted', 'unregistered'].map((name) => ({
      name,
      command: 'exec sleep 60',
      reportFile: '/dev/null',
    })),
    signal: controller.signal,
  });

  try {
    registerClaude(reviewers, 'admitted');
    assert.equal(reviewers.retain(origin.conversation), true);
    await until('unregistered sibling exits', () => !alive(groups[1]!));
    assert.ok(alive(groups[0]!));
  } finally {
    controller.abort();
    await running;
  }
});

test('a wrapper already in cleanup reports a missed retirement deadline while its retained sibling is alive', async () => {
  const groups: number[] = [];

  const reviewers = new Reviewers(
    () => {},
    (group) => groups.push(group),
  );

  const names = ['admitted', 'unregistered'] as const;
  const controller = new AbortController();
  const cleaning = Promise.withResolvers<void>();
  let failure: string | undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  const running = reviewers.run({
    cwd: '/',
    reviewers: names.map((name) => ({
      name,
      command: name === 'admitted' ? 'exec sleep 60' : 'true',
      reportFile: '/dev/null',
    })),
    signal: controller.signal,
    settled: (index, result) => {
      if (index === 1) failure = result.diagnostics;
    },
  });

  const kill = process.kill.bind(process);

  const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== -groups[1]!) return kill(pid, signal);

    if (signal === 'SIGKILL') cleaning.resolve();

    return true;
  });

  try {
    registerClaude(reviewers, 'admitted');
    await unlessAborted(cleaning.promise, AbortSignal.timeout(5000));
    const normalDeadline = stopDeadline();
    await vi.advanceTimersByTimeAsync(normalDeadline - performance.now() - 1);
    assert.ok(reviewers.retain(origin.conversation, normalDeadline + 2));
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(failure, undefined);
    await vi.advanceTimersByTimeAsync(2);
    assert.match(failure ?? '', /Native agent shutdown timed out/);
    assert.ok(alive(groups[0]!));
  } finally {
    vi.useRealTimers();
    spy.mockRestore();
    controller.abort(new NativeStop({ deadline: performance.now() + 1000 }));
    await running;
  }

  assert.equal(alive(groups[1]!), false);
});

function runWithCleanup(review: Reviewers, cwd: string, reviewers: Reviewer[]) {
  const controller = new AbortController();
  const running = review.run({ cwd, reviewers, signal: controller.signal });
  const done = running.catch(() => {});

  return {
    controller,
    running,
    async [Symbol.asyncDispose]() {
      controller.abort();
      await done;
    },
  };
}

test('abort stops every reviewer', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const first = await reviewer('first', 'claude', 'gated');
  const second = await reviewer('second', 'claude', 'gated');

  await using run = runWithCleanup(coordinator.reviewers, root, [
    first,
    second,
  ]);

  const pids = [
    await nativePid(first.directory, t.signal),
    await nativePid(second.directory, t.signal),
  ];

  run.controller.abort();
  const results = await testWait(run.running, 'the stop', 10_000);

  for (const result of results) assert.notEqual(result.code, 0);

  for (const pid of pids) assert.equal(alive(pid), false);

  assert.ok(
    !coordinator.snapshot.subagents.some(({ status }) => status === 'running'),
  );
});

const processGroup = (pid: number) =>
  execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
    encoding: 'utf8',
  }).trim();

test('abort stops a native reviewer that ignores SIGTERM', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const stubborn = await reviewer('stubborn', 'claude', 'ignore-term');
  await using run = runWithCleanup(coordinator.reviewers, root, [stubborn]);
  const kill = vi.spyOn(process, 'kill');
  let pid: number | undefined;
  let group: number | undefined;

  try {
    pid = await nativePid(stubborn.directory, t.signal);
    group = Number(processGroup(pid));

    await onChange(
      coordinator.subscribe,
      () =>
        coordinator.snapshot.subagents.some(
          ({ name, model }) =>
            name === stubborn.name && model === 'claude-observed',
        ),
      t.signal,
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

    run.controller.abort(
      new NativeStop({ deadline: performance.now() + 1500 }),
    );

    await vi.advanceTimersByTimeAsync(499);
    expect(kill).not.toHaveBeenCalledWith(-group, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledWith(-group, 'SIGKILL');
    await unlessAborted(run.running, t.signal);
    assert.equal(alive(pid), false);
  } finally {
    vi.useRealTimers();
    kill.mockRestore();

    if (group && pid && alive(pid)) await killIfPresent(-group);
  }
});

test('a killed reviewer gets a terminal event and no survivor', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const killed = await reviewer('killed', 'claude', 'gated');
  await using run = runWithCleanup(coordinator.reviewers, root, [killed]);
  const pid = await nativePid(killed.directory, t.signal);

  await onChange(
    coordinator.subscribe,
    () =>
      coordinator.snapshot.subagents.some(
        ({ name, status }) => name === killed.name && status === 'running',
      ),
    t.signal,
  );

  // the shell and the wrapper die outright, leaving the native CLI behind in their group
  for (const member of execFileSync('pgrep', ['-g', processGroup(pid)], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map(Number))
    if (member !== pid) process.kill(member, 'SIGKILL');

  const [result] = await within(run.running, 10_000, 'the killed reviewer');
  assert.equal(result!.status, 'failed');
  assert.match(result!.diagnostics ?? '', /^killed by SIGKILL$/m);
  assert.equal(alive(pid), false);

  assert.equal(
    coordinator.snapshot.subagents.find(({ name }) => name === killed.name)
      ?.status,
    'failed',
  );

  assert.ok(
    coordinator.snapshot.items.some(
      (item) =>
        item.title?.startsWith('Familiar failed') &&
        item.title.includes(killed.name),
    ),
  );
});

test("a native session closing leaves Witch's reviewers running", async (t) => {
  const { coordinator, a, root, reviewer } = await setup(t.onTestFinished);
  const held = await reviewer('held', 'claude', 'gated');
  await using run = runWithCleanup(coordinator.reviewers, root, [held]);
  await nativePid(held.directory, t.signal);

  const entry = () =>
    coordinator.snapshot.subagents.find(({ name }) => name === held.name);

  const running = () => entry()?.status === 'running';
  await onChange(coordinator.subscribe, running, t.signal);
  a.sessions[0]!.options.onEvent({ type: 'closed' });
  assert.equal(entry()?.status, 'running');
  await releaseClaude(held.directory, 'exit');
  const [result] = await within(run.running, 30_000, 'the held reviewer');
  assert.equal(result!.status, 'completed');
  assert.equal(entry()?.status, 'completed');

  const end = coordinator.snapshot.items.find(
    (item) =>
      item.title?.startsWith('Familiar completed') &&
      item.title.includes(held.name),
  );

  assert.equal(end?.text, 'Full review.\n'.repeat(7000));
});

const fifoFlags = constants.O_WRONLY | constants.O_NONBLOCK;

const releaseFifo = (path: string, text: string, deadline?: AbortSignal) =>
  until('the fifo reader', async () => {
    assert.ok(!deadline?.aborted, 'timed out waiting for the fifo reader');

    try {
      await writeFile(path, text, { flag: fifoFlags });

      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;

      return false;
    }
  });

test.for(['drain', 'abort', 'deadline'] as const)(
  'stderr held by a detached writer handles %s after the wrapper exits',
  async (mode) => {
    const root = await scratch('witch-reviewers-');
    const release = join(root, 'release');
    const ready = join(root, 'writer-pid');
    execFileSync('mkfifo', [release]);

    const writer =
      "process.stderr.write(require('node:fs').readFileSync(process.argv[1]))";

    const wrapper = `
      const child = require('node:child_process').spawn(
        process.execPath,
        ['-e', ${JSON.stringify(writer)}, ${JSON.stringify(release)}],
        { detached: true, stdio: ['ignore', 'ignore', 2] },
      );
      require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(child.pid));
      child.unref();
      process.exitCode = 3;
    `;

    const controller = new AbortController();
    const cleaned = Promise.withResolvers<void>();
    const kill = process.kill.bind(process);

    const signals = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) => {
        try {
          return kill(pid, signal);
        } catch (error) {
          if (pid < 0 && (error as NodeJS.ErrnoException).code === 'ESRCH')
            cleaned.resolve();

          throw error;
        }
      });

    if (mode === 'deadline')
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });

    const reportFile = join(root, 'report.md');

    const running = new Reviewers(() => {}).run({
      cwd: root,
      reviewers: [
        {
          name: 'r',
          command: `exec ${quote(process.execPath)} -e ${quote(wrapper)}`,
          reportFile,
        },
      ],
      signal: controller.signal,
    });

    let released = false;

    try {
      const deadline = AbortSignal.timeout(5000);
      await unlessAborted(cleaned.promise, deadline);

      if (mode === 'drain') {
        await releaseFifo(release, 'late\n', deadline);
        released = true;
      } else if (mode === 'abort') {
        controller.abort();
      } else {
        await vi.advanceTimersByTimeAsync(stopDeadline() - performance.now());
      }

      const [result] = await unlessAborted(running, deadline);
      const missing = `ENOENT: no such file or directory, open '${reportFile}'`;

      assert.deepEqual(result, {
        code: 3,
        ...(mode === 'drain' && { diagnostics: `late\n${missing}` }),
        ...(mode === 'deadline' && { diagnostics: missing }),
        report: '',
      });

      if (!released) assert.ok(kill(Number(await readFile(ready, 'utf8')), 0));
    } finally {
      vi.useRealTimers();
      signals.mockRestore();
      const pid = Number(await readFile(ready, 'utf8').catch(() => ''));

      if (!released && pid) await killIfPresent(pid);
    }
  },
);

/** while held, the first reviewer's group answers signals as if it still had a member. */
async function outlived({ held = false } = {}) {
  const root = await scratch('witch-reviewers-');
  const gate = join(root, 'gate');
  execFileSync('mkfifo', [gate]);
  const kill = process.kill.bind(process);
  const sent: [group: number, signal: string | number | undefined][] = [];

  const group = (file: string): number | undefined => {
    try {
      return Number(readFileSync(join(root, file), 'utf8')) || undefined;
    } catch {
      return undefined;
    }
  };

  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      if (pid >= 0) return kill(pid, signal);

      sent.push([-pid, signal]);

      // read on each call, since the first signal follows the wrapper's exit before this test can learn its pid
      return (held && -pid === group('first.pid')) || kill(pid, signal);
    });

  const controller = new AbortController();

  const running = new Reviewers(() => {}).run({
    cwd: root,
    reviewers: [
      {
        name: 'first',
        command: 'echo $$ > first.pid',
        reportFile: join(root, 'first.md'),
      },
      {
        name: 'slow',
        command: 'echo $$ > slow.pid; read _ < gate',
        reportFile: join(root, 'slow.md'),
      },
    ],
    signal: controller.signal,
  });

  const ended = settled(running);

  const close = async () => {
    vi.useRealTimers();
    held = false;
    await writeFile(gate, 'go\n', { flag: fifoFlags }).catch(() => {});
    controller.abort(new NativeStop({ deadline: performance.now() + 1000 }));
    await running.catch(() => {});
    spy.mockRestore();
  };

  try {
    await until('both reviewers to start', () =>
      Boolean(group('first.pid') && group('slow.pid')),
    );
  } catch (error) {
    await close();

    throw error;
  }

  return {
    running,
    first: group('first.pid')!,
    slow: group('slow.pid')!,
    sent,
    settled: ended,
    to: (target: number, mark = 0) =>
      sent
        .slice(mark)
        .filter(([named]) => named === target)
        .map(([, signal]) => signal),
    release: () => releaseFifo(gate, 'go\n'),
    stop: (deadline: number) =>
      controller.abort(
        new NativeStop({ deadline: performance.now() + deadline }),
      ),
    letGo: () => {
      held = false;
    },
    close,
  };
}

test('a reviewer that finished is not signalled when a later one exits', async () => {
  const run = await outlived();

  try {
    await until('the first reviewer to exit', () => !alive(run.first));
    const mark = run.sent.length;
    await run.release();
    await within(run.running, 3000, 'the run');
    assert.deepEqual(run.to(run.first, mark), []);
    assert.ok(run.to(run.slow, mark).includes('SIGKILL'));
  } finally {
    await run.close();
  }
});

test('an abort does not signal a reviewer that already finished', async () => {
  const run = await outlived();

  try {
    await until('the first reviewer to exit', () => !alive(run.first));
    const mark = run.sent.length;
    run.stop(3000);
    await within(run.running, 3000, 'the stopped run');
    assert.deepEqual(run.to(run.first, mark), []);
    assert.ok(run.to(run.slow, mark).includes('SIGTERM'));
  } finally {
    await run.close();
  }
});

test('a group that outlives its kill fails the run once the others exit', async () => {
  // only the deadline's timer, so the reviewers and this test's waits run in real time
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = await outlived({ held: true });

  try {
    await until("the held group's first probe", () =>
      run.to(run.first).includes(0),
    );

    vi.advanceTimersByTime(8000);
    vi.useRealTimers();
    await setImmediate();
    const mark = run.sent.length;
    assert.equal(run.settled(), false);
    await run.release();

    await assert.rejects(
      within(run.running, 3000, 'the failed run'),
      NativeStopTimeout,
    );

    assert.deepEqual(run.to(run.first, mark), []);
  } finally {
    await run.close();
  }
});

test('an abort still fails a run whose group outlived its kill, without signalling that group', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = await outlived({ held: true });

  try {
    await until("the held group's first probe", () =>
      run.to(run.first).includes(0),
    );

    vi.advanceTimersByTime(8000);
    vi.useRealTimers();
    await setImmediate();
    const mark = run.sent.length;
    run.stop(3000);

    await assert.rejects(
      within(run.running, 3000, 'the stopped run'),
      NativeStopTimeout,
    );

    assert.deepEqual(run.to(run.first, mark), []);
    assert.ok(run.to(run.slow, mark).includes('SIGTERM'));
  } finally {
    await run.close();
  }
});

test('a cleanup deadline that fires during a stop leaves the group to the stop', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = await outlived({ held: true });

  try {
    await until("the held group's first probe", () =>
      run.to(run.first).includes(0),
    );

    const mark = run.sent.length;
    // the stop's grace and the cleanup's deadline are both pending, and the cleanup's wait hasn't woken to the abort
    run.stop(1500);
    vi.advanceTimersByTime(8000);
    vi.useRealTimers();

    // probes after the escalation show the stop still watches the group
    await until("the stop's probes after its kill", () => {
      const signals = run.to(run.first, mark);

      return (
        signals.slice(signals.indexOf('SIGKILL')).filter((sent) => sent === 0)
          .length >= 2 && signals.includes('SIGKILL')
      );
    });

    assert.equal(run.settled(), false);
    run.letGo();
    await within(run.running, 3000, 'the stopped run');
  } finally {
    await run.close();
  }
});

test('an admitted file reviewer finishes on its original binding after a model switch', async (t) => {
  const { coordinator, coordination, root, reviewer } = await setup(
    t.onTestFinished,
  );

  const one = await reviewer(
    'surviving-file-review',
    'claude',
    'claude-effort-gated',
  );

  await writeFile(join(one.directory, 'review-reply.txt'), 'surviving report');
  const abort = new AbortController();

  const running = coordinator.reviewers.run({
    cwd: root,
    reviewers: [one],
    signal: abort.signal,
  });

  try {
    await nativePid(one.directory, t.signal);
    const source = coordinator.snapshot.native!.id;
    const original = coordination.familiarBinding();

    await within(
      coordinator.selectModel({ agent: 'b', id: 'b-model' }),
      10000,
      'model switch',
    );

    assert.equal(coordinator.snapshot.conversation?.agent, 'b');
    assert.notEqual(coordinator.snapshot.native?.id, source);
    const binding = coordination.familiarBinding();
    assert.notEqual(binding.activation, original.activation);

    const run = coordinator.snapshot.subagents.find(
      (row) => row.name === one.name,
    )!.run!;

    const rejected = await callControl(binding, {
      kind: 'familiar-update',
      run,
      sequence: 100,
      progress: { status: 'failed' },
    });

    assert.equal(rejected.kind, 'error');

    const retired = await callControl(original, {
      kind: 'familiar-register',
      name: 'another-reviewer',
      run: randomUUID(),
      runtime: 'claude',
    });

    assert.equal(retired.kind, 'error');
    assert.match(retired.message, /activation is no longer current/);
    await releaseClaude(one.directory, 'release');
    const [result] = await within(running, 10000, 'reviewer report');
    assert.equal(result!.code, 0);
    assert.equal(result!.status, 'completed');
    assert.equal(result!.report, 'surviving report');
  } finally {
    abort.abort();
    await running;
  }
});
