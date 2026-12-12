import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  openSync,
  promises as files,
  readFileSync,
  writeSync,
} from 'node:fs';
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
import { test, vi } from 'vitest';
import type { FamiliarAction } from '../../../src/agents/familiar-report.js';
import {
  NativeStop,
  NativeStopTimeout,
  stopDeadline,
} from '../../../src/agents/shutdown.js';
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
import { scratch } from '../../fixtures/scratch.js';
import { until, within } from '../../fixtures/within.js';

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
  coordination.ownFamiliars = coordinator.reviewers;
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
  );

  await chmod(join(bin, 'codex'), 0o700);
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

async function nativePid(directory: string): Promise<number> {
  const launched = join(directory, 'launched.json');
  let pid: number | undefined;

  await until(
    'the native reviewer to launch',
    // the fixture writes the file in place, so a poll can find it still empty
    async () => {
      try {
        pid = (JSON.parse(await readFile(launched, 'utf8')) as { pid: number })
          .pid;

        return true;
      } catch {
        return false;
      }
    },
    500,
  );

  return pid!;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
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

    assert.deepEqual(
      tracked.slice(start),
      results.map(({ report }) => Number(report)),
    );
  } finally {
    await coordinator.close();
  }
});

test('a Witch-launched reviewer registers, reports and exits', async (t) => {
  const { coordinator, coordination, root, reviewer } = await setup(
    t.onTestFinished,
  );

  const one = await reviewer('review-a1-1-claude-0');

  const [result] = await within(
    coordinator.reviewers.run({
      cwd: root,
      reviewers: [one],
      signal: new AbortController().signal,
    }),
    30_000,
    'the reviewer',
  );

  assert.equal(result!.code, 0);
  assert.equal(result!.status, 'completed');
  assert.equal(result!.model, 'claude-response');
  assert.equal(result!.report, 'Full review.\n'.repeat(7000));

  const { argv } = JSON.parse(
    await readFile(join(one.directory, 'launched.json'), 'utf8'),
  );

  const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);

  const control = dirname(
    await realpath(coordination.familiarBinding().directory),
  );

  assert.deepEqual(settings.permissions.deny, [
    `Read(/${control})`,
    `Read(/${control}/**)`,
  ]);

  const entry = coordinator.snapshot.subagents.find(
    ({ name }) => name === one.name,
  );

  assert.equal(entry?.status, 'completed');

  const rows = coordinator.snapshot.items.filter(
    (item) => item.kind === 'tool' && item.title?.includes(one.name),
  );

  assert.ok(rows.length >= 2, 'start and end rows');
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
  await writeFile(join(asking.directory, 'release'), '');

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
  const routed = await reviewer('review-model-codex', 'codex');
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

    // the reroute after the answer leaves the answer model's own effort
    const entry = coordinator.snapshot.subagents.find(
      ({ name }) => name === routed.name,
    );

    assert.equal(entry?.model, 'model-a');
    assert.equal(entry?.effort, 'low');
  } finally {
    vi.unstubAllEnvs();
  }
});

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
    await writeFile(join(routed.directory, 'review-mode'), fault);
    await writeFile(join(routed.directory, 'review-reply.txt'), 'Reviewed.');

    if (runtime === 'codex')
      vi.stubEnv('WITCH_CODEX_FAMILIAR_FIXTURE', 'plan-review');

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

    await writeFile(join(routed.directory, 'review-mode'), 'ok');
    const invalid = `Full review.\n${block({ file: 'plan.md', line: 1, blocking: true, issue: 'what is wrong', suggestion: 'the minimal fix' })}`;
    await writeFile(join(routed.directory, 'review-reply.txt'), invalid);
    await writeFile(join(routed.directory, 'review-resend.txt'), valid);

    if (runtime === 'codex')
      vi.stubEnv('WITCH_CODEX_FAMILIAR_FIXTURE', 'plan-review');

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

test('late updates never reopen a finished reviewer', () => {
  const events: string[] = [];

  const reviewers = new Reviewers(({ subagent }) =>
    events.push(subagent.status),
  );

  const controller = new AbortController();

  const running = reviewers.run({
    cwd: '/',
    reviewers: [{ name: 'r', command: 'sleep 5', reportFile: '/x' }],
    signal: controller.signal,
  });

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
  controller.abort();

  return running;
});

test('a repeated registration from the same binding is acknowledged again and published once', async () => {
  const events: string[] = [];

  const reviewers = new Reviewers(({ subagent }) =>
    events.push(`${subagent.run} ${subagent.status}`),
  );

  const controller = new AbortController();

  const running = reviewers.run({
    cwd: '/',
    reviewers: [{ name: 'r', command: 'sleep 5', reportFile: '/x' }],
    signal: controller.signal,
  });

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

  assert.throws(
    () => register(run, { ...origin, conversation: 'another conversation' }),
    /already registered/,
  );

  assert.deepEqual(events, [`${run} running`]);
  assert.ok(reviewers.owns(`claude-familiar/${run}`));
  assert.ok(!reviewers.owns(`codex-familiar/${run}`));
  assert.ok(!reviewers.owns(`claude-familiar/${other}`));
  controller.abort();
  await running;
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
  let reading = false;

  const spy = vi.spyOn(files, 'readFile').mockImplementation(((
    path: string,
    ...rest: never[]
  ) => {
    if (path !== reportFile) return actual(path, ...rest);

    reading = true;

    return new Promise(() => {});
  }) as never);

  syncBuiltinESMExports();

  try {
    const running = new Reviewers(() => {}).run({
      cwd: root,
      reviewers: [{ name: 'r', command: 'echo found > report.md', reportFile }],
      signal: controller.signal,
    });

    await until('the report read', () => reading, 5000);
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
  const root = await scratch('witch-reviewers-');
  const controller = new AbortController();
  controller.abort();

  const results = await new Reviewers(() => {}).run({
    cwd: root,
    reviewers: [
      {
        name: 'r',
        command: 'touch started',
        reportFile: join(root, 'report.md'),
      },
    ],
    signal: controller.signal,
  });

  assert.deepEqual(results, [{ code: null, report: '' }]);
  await assert.rejects(readFile(join(root, 'started')), { code: 'ENOENT' });
});

test('cleanup waits while macOS answers EPERM for an exiting group', async () => {
  const root = await scratch('witch-reviewers-');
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
      cwd: root,
      reviewers: [
        {
          name: 'r',
          command: 'true',
          reportFile: join(root, 'report.md'),
        },
      ],
      signal: new AbortController().signal,
    });

    assert.equal(result!.code, 0);
    assert.deepEqual(sent, ['SIGKILL', 0, 0, 0, 0]);
  } finally {
    spy.mockRestore();
  }
});

test('a reviewer that outlives the stop deadline ends the run at the deadline', async () => {
  const root = await scratch('witch-reviewers-');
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
      cwd: root,
      reviewers: [
        {
          name: 'r',
          command: 'exec sleep 30',
          reportFile: join(root, 'report.md'),
        },
      ],
      signal: controller.signal,
    });

    reviewers.report(
      {
        kind: 'familiar-register',
        run: randomUUID(),
        name: 'r',
        runtime: 'claude',
      },
      origin,
    );

    controller.abort(new NativeStop({ deadline: performance.now() + 1500 }));

    await assert.rejects(
      within(running, 3000, 'the missed stop'),
      NativeStopTimeout,
    );

    assert.deepEqual(events, ['running', 'stopped']);
  } finally {
    spy.mockRestore();

    for (const group of groups) kill(-group, 'SIGKILL');
  }
});

test('an aborted reviewer behind a shell redirect gets its SIGTERM grace', async () => {
  const root = await scratch('witch-reviewers-');
  await writeFile(join(root, 'brief'), '');

  await writeFile(
    join(root, 'handler.mjs'),
    `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => {
  writeFileSync('stopped', 'yes');
  process.exit(0);
}, 200));
writeFileSync('ready', 'yes');
setInterval(() => {}, 1000);
`,
  );

  const controller = new AbortController();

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

  await until('the handler', async () =>
    readFile(join(root, 'ready'), 'utf8').then(
      () => true,
      () => false,
    ),
  );

  controller.abort();
  await within(running, 5000, 'the stop');
  assert.equal(await readFile(join(root, 'stopped'), 'utf8'), 'yes');
});

test('an abort after the commands exit ends cleanup at its own deadline and stops probing', async () => {
  const root = await scratch('witch-reviewers-');
  const kill = process.kill.bind(process);
  const sent: (string | number | undefined)[] = [];

  // the group outlives every signal, as for a member stuck in the kernel
  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      if (pid >= 0) return kill(pid, signal);

      sent.push(signal);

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

  try {
    const controller = new AbortController();

    const running = new Reviewers(() => {}).run({
      cwd: root,
      reviewers: [
        { name: 'r', command: 'true', reportFile: join(root, 'report.md') },
      ],
      signal: controller.signal,
    });

    await until('the cleanup wait', () => sent.includes(0));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    controller.abort(new NativeStop({ deadline: performance.now() + 500 }));
    const missed = assert.rejects(running, NativeStopTimeout);
    // each poll probes once more as it wakes past the deadline
    await vi.advanceTimersByTimeAsync(1000);
    await missed;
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
    reviewers.report(
      {
        kind: 'familiar-register',
        run: randomUUID(),
        name: 'admitted',
        runtime: 'claude',
      },
      origin,
    );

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
    reviewers.report(
      {
        kind: 'familiar-register',
        run: randomUUID(),
        name: 'admitted',
        runtime: 'claude',
      },
      origin,
    );

    await cleaning.promise;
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

test('abort stops every reviewer', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const first = await reviewer('review-a1-1-claude-0', 'claude', 'gated');
  const second = await reviewer('review-a1-1-claude-1', 'claude', 'gated');
  const controller = new AbortController();

  const running = coordinator.reviewers.run({
    cwd: root,
    reviewers: [first, second],
    signal: controller.signal,
  });

  const pids = [
    await nativePid(first.directory),
    await nativePid(second.directory),
  ];

  controller.abort();
  const results = await within(running, 10_000, 'the stop');

  for (const result of results) assert.notEqual(result.code, 0);

  for (const pid of pids) assert.equal(alive(pid), false);

  assert.ok(
    !coordinator.snapshot.subagents.some(({ status }) => status === 'running'),
  );
});

test('abort stops a native reviewer that ignores SIGTERM', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);

  const stubborn = await reviewer(
    'review-a1-1-claude-0',
    'claude',
    'ignore-term',
  );

  const controller = new AbortController();

  const running = coordinator.reviewers.run({
    cwd: root,
    reviewers: [stubborn],
    signal: controller.signal,
  });

  const pid = await nativePid(stubborn.directory);
  const deadline = performance.now() + 1500;
  controller.abort(new NativeStop({ deadline }));
  await within(running, 3000, 'the deadline stop');
  assert.equal(alive(pid), false);
});

test('a killed reviewer gets a terminal event and no survivor', async (t) => {
  const { coordinator, root, reviewer } = await setup(t.onTestFinished);
  const killed = await reviewer('review-a1-1-claude-0', 'claude', 'gated');

  const running = coordinator.reviewers.run({
    cwd: root,
    reviewers: [killed],
    signal: new AbortController().signal,
  });

  const pid = await nativePid(killed.directory);

  await until(
    'registration',
    () =>
      coordinator.snapshot.subagents.some(
        ({ name, status }) => name === killed.name && status === 'running',
      ),
    500,
  );

  const group = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
    encoding: 'utf8',
  }).trim();

  // the shell and the wrapper die outright, leaving the native CLI behind in their group
  for (const member of execFileSync('pgrep', ['-g', group], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map(Number))
    if (member !== pid) process.kill(member, 'SIGKILL');

  const [result] = await within(running, 10_000, 'the killed reviewer');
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
  const held = await reviewer('review-a1-1-claude-0', 'claude', 'gated');

  const running = coordinator.reviewers.run({
    cwd: root,
    reviewers: [held],
    signal: new AbortController().signal,
  });

  await nativePid(held.directory);

  const entry = () =>
    coordinator.snapshot.subagents.find(({ name }) => name === held.name);

  await until('registration', () => entry()?.status === 'running', 500);
  a.sessions[0]!.options.onEvent({ type: 'closed' });
  assert.equal(entry()?.status, 'running');
  await writeFile(join(held.directory, 'exit'), '');
  const [result] = await within(running, 30_000, 'the held reviewer');
  assert.equal(result!.status, 'completed');
  assert.equal(entry()?.status, 'completed');

  const end = coordinator.snapshot.items.find(
    (item) =>
      item.title?.startsWith('Familiar completed') &&
      item.title.includes(held.name),
  );

  assert.equal(end?.text, 'Full review.\n'.repeat(7000));
});

/** a writer that leaves the reviewer's group, so the kill after the exit can't reach it, and runs `after` once its shell is gone. */
const detached = (ready: string, after: string) =>
  `perl -MPOSIX -e 'setsid; open my $f, ">", $ARGV[0]; print $f $$; close $f; select undef, undef, undef, 0.05 while kill 0, $ARGV[1]; ${after}' ${quote(ready)} $$ & until [ -s ${quote(ready)} ]; do sleep 0.05; done; exit 3`;

/** tells when a signal to the run's reviewer group first answers ESRCH, which is right before the run waits on stderr. */
function watchCleanup() {
  const kill = process.kill.bind(process);
  let done = false;

  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      try {
        return kill(pid, signal);
      } catch (error) {
        if (pid < 0 && (error as NodeJS.ErrnoException).code === 'ESRCH')
          done = true;

        throw error;
      }
    });

  return { done: () => done, restore: () => spy.mockRestore() };
}

test('stderr written after a command exits still reaches its diagnostics', async () => {
  const root = await scratch('witch-reviewers-');

  const [result] = await new Reviewers(() => {}).run({
    cwd: root,
    reviewers: [
      {
        name: 'r',
        command: detached(
          join(root, 'ready'),
          'select undef, undef, undef, 0.3; print STDERR "late\\n"',
        ),
        reportFile: join(root, 'report.md'),
      },
    ],
    signal: new AbortController().signal,
  });

  assert.deepEqual(result, {
    code: 3,
    diagnostics: `late\nENOENT: no such file or directory, open '${join(root, 'report.md')}'`,
    report: '',
  });
});

test('a stop ends the wait for stderr a descendant holds open', async () => {
  const root = await scratch('witch-reviewers-');
  const ready = join(root, 'ready');
  const controller = new AbortController();
  const cleanup = watchCleanup();

  try {
    const running = new Reviewers(() => {}).run({
      cwd: root,
      reviewers: [
        {
          name: 'r',
          command: detached(ready, 'select undef, undef, undef, 6'),
          reportFile: join(root, 'report.md'),
        },
      ],
      signal: controller.signal,
    });

    let ended = false;

    void running.then(
      () => (ended = true),
      () => {},
    );

    await until("the group's cleanup", cleanup.done);
    assert.equal(ended, false);
    controller.abort(new NativeStop({ deadline: performance.now() + 500 }));
    await within(running, 2000, 'the stopped run');
  } finally {
    cleanup.restore();
    const writer = Number(await readFile(ready, 'utf8').catch(() => ''));

    if (writer) process.kill(writer, 'SIGKILL');
  }
});

test('the wait for stderr a descendant holds open ends at its deadline', async () => {
  const root = await scratch('witch-reviewers-');
  const ready = join(root, 'ready');
  const cleanup = watchCleanup();
  // only the deadline's timer, so the reviewer and this test's waits run in real time
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const running = new Reviewers(() => {}).run({
      cwd: root,
      reviewers: [
        {
          name: 'r',
          command: detached(ready, 'select undef, undef, undef, 6'),
          reportFile: join(root, 'report.md'),
        },
      ],
      signal: new AbortController().signal,
    });

    await until("the group's cleanup", cleanup.done);
    vi.advanceTimersByTime(8000);
    vi.useRealTimers();
    const [result] = await within(running, 2000, 'the run past its deadline');

    assert.deepEqual(result, {
      code: 3,
      diagnostics: `ENOENT: no such file or directory, open '${join(root, 'report.md')}'`,
      report: '',
    });

    // the writer still holds stderr open
    assert.ok(process.kill(Number(await readFile(ready, 'utf8')), 0));
  } finally {
    vi.useRealTimers();
    cleanup.restore();
    const writer = Number(await readFile(ready, 'utf8').catch(() => ''));

    if (writer) process.kill(writer, 'SIGKILL');
  }
});

/**
 * a reviewer that exits at once beside one that waits on a fifo, with every group signal recorded. while `held`, the
 * first reviewer's group answers every signal as if it still had a member.
 */
async function outlived({ held = false } = {}) {
  const root = await scratch('witch-reviewers-');
  const gate = join(root, 'gate');
  execFileSync('mkfifo', [gate]);
  const kill = process.kill.bind(process);
  const sent: [group: number, signal: string | number | undefined][] = [];
  let settled = false;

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

  void running.then(
    () => (settled = true),
    () => (settled = true),
  );

  await until('both reviewers to start', () =>
    Boolean(group('first.pid') && group('slow.pid')),
  );

  const first = group('first.pid')!;
  const slow = group('slow.pid')!;

  return {
    running,
    first,
    slow,
    sent,
    settled: () => settled,
    /** the signals sent to a group from `mark` on. */
    to: (target: number, mark = 0) =>
      sent
        .slice(mark)
        .filter(([named]) => named === target)
        .map(([, signal]) => signal),
    release: () => writeFile(gate, 'go\n'),
    stop: (deadline: number) =>
      controller.abort(
        new NativeStop({ deadline: performance.now() + deadline }),
      ),
    letGo: () => {
      held = false;
    },
    async close() {
      vi.useRealTimers();
      held = false;

      // releases the slow reviewer only while it still reads the fifo, which a failed test can leave it doing
      try {
        const writer = openSync(
          gate,
          constants.O_WRONLY | constants.O_NONBLOCK,
        );

        writeSync(writer, 'go\n');
        closeSync(writer);
      } catch {
        // no reader is left
      }

      controller.abort(new NativeStop({ deadline: performance.now() + 1000 }));
      await running.catch(() => {});
      spy.mockRestore();
    },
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
    await nativePid(one.directory);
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
    await writeFile(join(one.directory, 'release'), '');
    const [result] = await within(running, 10000, 'reviewer report');
    assert.equal(result!.code, 0);
    assert.equal(result!.status, 'completed');
    assert.equal(result!.report, 'surviving report');
  } finally {
    abort.abort();
    await running;
  }
});
