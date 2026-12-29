import type { FamiliarRuntime } from '../../src/agents/familiar-runtime.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import {
  FamiliarCleanup,
  familiarArgv,
  inspectFamiliarProcesses,
  stopOrphan,
} from '../../src/agents/familiar-process.js';
import type { ReportedProcesses } from '../../src/agents/familiar-process.js';
import { familiarMarker } from '../../src/agents/familiar-report.js';
import { FamiliarRun } from '../../src/agents/familiar-requests.js';
import type { AgentEvent } from '../../src/agents/types.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import type * as Process from '../../src/persistence/process.js';
import {
  identifyProcess,
  processArguments,
  ps,
  runs,
  runsBefore,
  terminateBefore,
} from '../../src/persistence/process.js';
import { quote } from '../../src/shell.js';
import { fixture } from '../fixtures/codex-adapter.js';
import { orphan } from '../fixtures/familiar-orphan.js';
import { countProbes } from '../fixtures/probes.js';
import { psEach } from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { eventually, until, within } from '../fixtures/within.js';

vi.mock('../../src/persistence/process.js', { spy: true });
vi.mock('../../src/agents/familiar-process.js', { spy: true });

const actual = await vi.importActual<typeof Process>(
  '../../src/persistence/process.js',
);

test('a Claude familiar argv must start with the session prefix, select Claude mode and keep the binding', () => {
  const prefix = '/bin/node /witch/cli.js';
  const base = ['/bin/node', '/witch/cli.js'];

  const accepts = (argv: string[], from = prefix) =>
    familiarArgv(argv, from, 'claude');

  assert.ok(accepts([...base, '--familiar-claude', 'review', '--', 'claude']));
  assert.ok(accepts([...base, '--lean', '--familiar-claude=review', '--']));

  // a plan review ends with its own options instead of a native command
  assert.ok(
    accepts([
      ...base,
      '--familiar-claude',
      'review',
      '--review-plan',
      'plan.md',
    ]),
  );

  assert.ok(
    accepts(
      [...base, '--familiar-claude', 'review'],
      `env WITCH_X=1 ${prefix}`,
    ),
  );

  assert.equal(
    accepts(['/bin/node', '/other/cli.js', '--familiar-claude', 'review']),
    false,
  );

  assert.equal(accepts([...base, '--familiar-codex', 'review', '--']), false);

  assert.equal(
    accepts([...base, '--familiar-claude', 'r', '--familiar-codex', 'r', '--']),
    false,
  );

  assert.equal(
    accepts([...base, '--familiar-claude', 'r', '--control-dir', '/x', '--']),
    false,
  );

  // taken as a value, the binding option would slip past the walk
  assert.equal(
    accepts([
      ...base,
      '--review-model',
      '--control-dir=/x',
      '--familiar-claude',
      'r',
    ]),
    false,
  );

  assert.equal(accepts([...base, 'stray', '--familiar-claude', 'r']), false);
  const bound = `env WITCH_CONTROL_PROTOCOL=2 /bin/node --import /tsx.mjs /witch/cli.ts --control-dir /c --control-conversation x --control-activation y`;
  const launch = ['/bin/node', '--import', '/tsx.mjs', '/witch/cli.ts'];
  const familiar = ['--familiar-claude', 'r', '--'];

  // a nested familiar copies the binding however its parent spells it
  assert.ok(
    accepts(
      [
        ...launch,
        '--control-dir=/c/',
        '--control-conversation=x',
        '--control-activation',
        'y',
        ...familiar,
      ],
      bound,
    ),
  );

  assert.equal(
    accepts(
      [
        ...launch,
        '--control-dir',
        '/other',
        '--control-conversation',
        'x',
        '--control-activation',
        'y',
        ...familiar,
      ],
      bound,
    ),
    false,
  );

  // Witch can't tell what a relative directory meant in the wrapper's cwd
  assert.equal(
    accepts(
      [
        ...launch,
        '--control-dir',
        'c',
        '--control-conversation',
        'x',
        '--control-activation',
        'y',
        ...familiar,
      ],
      bound,
    ),
    false,
  );

  assert.equal(
    accepts(
      [
        '/bin/node',
        '/witch/cli.ts',
        '--control-dir',
        '/c',
        '--control-conversation',
        'x',
        '--control-activation',
        'y',
        ...familiar,
      ],
      bound,
    ),
    false,
  );
});

/** a Claude familiar wrapper that reports its child's pid on the child's first stdout write. */
async function wrapper(
  script = "console.log('ready'); setInterval(() => {}, 1000);",
) {
  const root = await scratch('witch-familiar-process-');
  const path = join(root, 'wrapper.mjs');

  await writeFile(
    path,
    `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', process.argv.at(-1)], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.once('data', () => console.log(child.pid));
// a fixture that fails setup stops both through this handler, never by a pid that may be reused
process.on('SIGTERM', () => { child.kill('SIGKILL'); process.exit(0); });
setInterval(() => {}, 1000);
`,
  );

  const launched = spawn(
    process.execPath,
    [path, '--familiar-claude', 'review', '--', script],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );

  let reported: ReportedProcesses;
  let child: ProcessIdentity;

  try {
    const [line] = (await within(
      once(launched.stdout, 'data'),
      5000,
      'the stand-in wrapper reporting its child',
    )) as [Buffer];

    reported = {
      wrapper: launched.pid!,
      child: Number(String(line).trim()),
    };

    const found = await identifyProcess(reported.child);

    if (!found) throw new Error('The stand-in wrapper’s child is gone.');

    child = found;
  } catch (error) {
    if (launched.kill('SIGTERM')) await once(launched, 'close');

    throw error;
  }

  return {
    prefix: [process.execPath, path].map(quote).join(' '),
    reported,
    child,
    lose: async () => {
      const exited = once(launched, 'exit');
      launched.kill('SIGKILL');
      await exited;
    },
    [Symbol.asyncDispose]: async () => {
      launched.kill('SIGKILL');

      // the test may already have stopped it, freeing its pid for reuse
      if (await runs(child)) process.kill(reported.child, 'SIGKILL');
    },
  };
}

test('Witch accepts a reported pair only when the child is the wrapper’s and the wrapper runs this session’s Claude familiar', async () => {
  await using w = await wrapper();

  assert.deepEqual(
    await inspectFamiliarProcesses(w.reported, w.prefix, 'claude'),
    {
      wrapper: await identifyProcess(w.reported.wrapper),
      child: w.child,
    },
  );

  await assert.rejects(
    inspectFamiliarProcesses(
      { ...w.reported, child: process.pid },
      w.prefix,
      'claude',
    ),
    /not the wrapper’s child/,
  );

  await assert.rejects(
    inspectFamiliarProcesses(
      w.reported,
      `${quote(process.execPath)} /other/cli.js`,
      'claude',
    ),
    /not a Claude familiar of this session/,
  );
});

/** a Claude session's background command carrying one familiar run, with process reports enabled for `prefix`. */
function claude(
  prefix: string,
  { relayed = false, signal }: { relayed?: boolean; signal: AbortSignal },
) {
  const binding = {
    directory: '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const events: AgentEvent[] = [];
  const notices: string[] = [];
  const cleanup = new FamiliarCleanup(() => notices.push(...cleanup.take()));

  const marker = familiarMarker({
    version: 1,
    conversation: binding.conversation,
    activation: binding.activation,
    run,
    ...(relayed && { relayed: true as const }),
  });

  const owner = new ClaudeCommands(
    {
      getTaskOutput: async () => ({ output: marker }),
      backgroundTasks: async () => true,
      stopTask: async () => {},
    },
    binding,
    () => 'session',
    (id) => id === 'parent',
    (event) => events.push(event),
    { prefix, familiarCleanup: cleanup },
  );

  const emit = (fields: object) =>
    owner.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      ...fields,
    } as SDKMessage);

  emit({
    subtype: 'task_started',
    task_id: 'review',
    run_id: '2',
    task_type: 'local_bash',
    parent_task_id: 'parent',
    tool_use_id: 'toolu_review',
    description: 'review',
    is_backgrounded: true,
  });

  const register = async (runtime: FamiliarRuntime = 'claude') => {
    let outcome;

    await eventually(signal, 'registration', async () => {
      outcome = await owner.report(
        { kind: 'familiar-register', run, name: 'review', runtime },
        Date.now() + 5000,
      );

      return outcome.kind === 'familiar-registered';
    });

    return outcome!;
  };

  const report = (processes: ReportedProcesses, deadline = Date.now() + 5000) =>
    owner.report({ kind: 'familiar-process', run, ...processes }, deadline);

  return {
    events,
    notices,
    cleanup,
    register,
    report,
    /** the carrier's native exit record. */
    complete: () =>
      emit({
        subtype: 'task_notification',
        task_id: 'review',
        run_id: '2',
        status: 'completed',
        summary: 'Background command "review" completed (exit code 0)',
      }),
  };
}

async function accept(
  signal: AbortSignal,
  report: (processes: ReportedProcesses) => Promise<{ kind: string }>,
  processes: ReportedProcesses,
) {
  assert.equal((await report(processes)).kind, 'familiar-pending');

  await eventually(
    signal,
    'the accepted process report',
    async () => (await report(processes)).kind === 'familiar-updated',
  );
}

/**
 * gives cleanup's liveness lookups, and with `stops` its wait for the exit, past the 5 s deadline machine load can outlast,
 * keeping the real lookups and signal.
 */
function patientCleanup(
  onTestFinished: TestContext['onTestFinished'],
  stops: boolean,
) {
  vi.mocked(runsBefore).mockImplementation((recorded) => actual.runs(recorded));

  if (stops)
    vi.mocked(terminateBefore).mockImplementation((recorded) =>
      actual.terminateBefore(recorded, performance.now() + 30_000),
    );

  onTestFinished(() => {
    vi.mocked(runsBefore).mockImplementation(actual.runsBefore);
    vi.mocked(terminateBefore).mockImplementation(actual.terminateBefore);
  });
}

/** fires the watch's next check on the fake clock and waits for its wrapper lookup to be acted on. */
async function checkWatch() {
  const lookups = vi.mocked(ps).mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  await vi.mocked(ps).mock.results[lookups]!.value;
  await setImmediate();
  // a stop would look again
  assert.equal(vi.mocked(ps).mock.calls.length, lookups + 1);
}

/** a lookup still running when the fake clock moves would hit its own deadline early, so the clock waits for the last one. */
async function advanceWatch() {
  const last = vi.mocked(ps).mock.results.at(-1)?.value as
    Promise<unknown> | undefined;

  await last?.catch(() => {});
  await vi.advanceTimersByTimeAsync(1000);
}

test('a wrapper lost while its carrier still runs has its accepted native child stopped', async ({
  signal,
  onTestFinished,
}) => {
  patientCleanup(onTestFinished, true);
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });
  const watch = vi.spyOn(f.cleanup, 'watch');

  assert.deepEqual(await f.register(), {
    kind: 'familiar-registered',
    managedApprovals: true,
    processReport: true,
  });

  await accept(signal, f.report, w.reported);
  assert.equal((await f.report(w.reported)).kind, 'familiar-updated');
  // a repeated report after acceptance watches the pair once
  assert.equal(watch.mock.calls.length, 1);

  await assert.rejects(
    f.report({ ...w.reported, child: w.reported.wrapper }),
    /different process pair/,
  );

  await w.lose();

  await eventually(
    signal,
    'the native child stopping',
    async () => !(await runs(w.child)),
  );

  assert.deepEqual(f.notices, []);
});

test('a wrapper lost after its command ended still has its native child stopped', async ({
  signal,
  onTestFinished,
}) => {
  patientCleanup(onTestFinished, true);
  await using w = await wrapper();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = claude(w.prefix, { signal });
  await f.register();
  await accept(signal, f.report, w.reported);
  f.complete();
  await checkWatch();
  assert.ok(await runs(w.child));
  await w.lose();

  await eventually(signal, 'the native child stopping', async () => {
    // once the stop is issued the 30 s fake deadline would only run down
    if (!vi.mocked(terminateBefore).mock.calls.length) await advanceWatch();

    return !(await runs(w.child));
  });
});

test('a live wrapper keeps its own cleanup, so Witch leaves the accepted native child running', async ({
  signal,
}) => {
  await using w = await wrapper();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = claude(w.prefix, { signal });
  await f.register();
  await accept(signal, f.report, w.reported);
  f.complete();
  await checkWatch();
  assert.ok(await runs(w.child));
  await f.cleanup.join();
  assert.ok(await runs(w.child));
  assert.deepEqual(f.notices, []);
});

test('a native child that outlasts the cleanup deadline gets a notice and leaves the familiar’s status alone', async ({
  signal,
  onTestFinished,
}) => {
  patientCleanup(onTestFinished, false);
  vi.useFakeTimers({ toFake: ['performance'], shouldAdvanceTime: true });

  // the child ignores the SIGTERM, so the clock moves straight to the deadline after it is sent
  vi.mocked(terminateBefore).mockImplementation((recorded, deadline) => {
    const exited = actual.terminateBefore(recorded, deadline);
    vi.advanceTimersByTime(deadline - performance.now());

    return exited;
  });

  await using w = await wrapper(
    "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
  );

  const f = claude(w.prefix, { signal });
  await f.register();
  await accept(signal, f.report, w.reported);

  const rows = () =>
    f.events.flatMap((event) =>
      event.type === 'subagent' ? [event.subagent] : [],
    );

  const settled = rows().length;
  await w.lose();
  await until('the cleanup notice', () => f.notices.length > 0, 400);

  assert.deepEqual(f.notices, [
    `Witch could not confirm cleanup of review: its native process ${w.reported.child} was still running at the 5 s cleanup deadline`,
  ]);

  assert.equal(rows().length, settled);
});

test('an inspection that finishes after its requests stop leaves Witch nothing to watch', async ({
  signal,
}) => {
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });
  const watch = vi.spyOn(f.cleanup, 'watch');
  await f.register();
  assert.equal((await f.report(w.reported)).kind, 'familiar-pending');

  // the inspection itself accepts the pair; only the missing in-deadline poll keeps it from counting
  assert.deepEqual(
    await vi.mocked(inspectFamiliarProcesses).mock.results.at(-1)!.value,
    { wrapper: await identifyProcess(w.reported.wrapper), child: w.child },
  );

  await assert.rejects(f.report(w.reported, Date.now() - 1));
  assert.equal(watch.mock.calls.length, 0);
});

test('a process lookup slower than 5 s is still accepted within the control window', async ({
  signal,
}) => {
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });
  await f.register();
  const lookup = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });

  vi.mocked(ps).mockImplementationOnce(async (...args) => {
    await lookup.promise;

    return actual.ps(...args);
  });

  try {
    const deadline = Date.now() + 5000;
    const first = await f.report(w.reported, deadline);
    vi.advanceTimersByTime(5500);
    lookup.resolve();
    assert.equal(first.kind, 'familiar-pending');
    await assert.rejects(f.report(w.reported, deadline), /request expired/);
    await vi.mocked(inspectFamiliarProcesses).mock.results.at(-1)!.value;
    assert.equal((await f.report(w.reported)).kind, 'familiar-updated');
  } finally {
    await f.cleanup.join();
  }
});

/**
 * holds each of the inspection's lookups for `held` ms of fake time before it answers with the wrapper's real values,
 * killing it at the timeout it was given as `execFile` does.
 */
async function heldLookups(
  onTestFinished: TestContext['onTestFinished'],
  w: Awaited<ReturnType<typeof wrapper>>,
  held: { table: number; argv: number; identity: number },
) {
  const { wrapper: pid, child } = w.reported;
  const rows = await psEach('pid=,ppid=,lstart=', [pid, child], actual.ps);
  const argv = await actual.processArguments([pid]);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });

  const after = <T>(ms: number, value: T, options?: { timeout?: number }) =>
    new Promise<T>((resolve, reject) => {
      const kill = setTimeout(
        () => reject(new Error('Command killed')),
        options?.timeout ?? 0,
      );

      setTimeout(() => {
        clearTimeout(kill);
        resolve(value);
      }, ms);
    });

  // only the inspection's lookups are held, since the fixture's disposal reads the same processes through other formats
  vi.mocked(ps).mockImplementation((format, pids, options) =>
    format === 'pid=,ppid=,lstart='
      ? after(
          held.table,
          rows.filter((row) =>
            pids?.includes(Number(row.trim().split(/\s+/)[0])),
          ),
          options,
        )
      : actual.ps(format, pids, options),
  );

  vi.mocked(processArguments).mockImplementation((pids, options) =>
    pids.includes(pid)
      ? after(held.argv, argv, options)
      : actual.processArguments(pids, options),
  );

  vi.mocked(runs).mockImplementation((recorded, options) =>
    recorded.pid === pid
      ? after(held.identity, true, options)
      : actual.runs(recorded, options),
  );

  // restoreAllMocks leaves an automock's implementation in place
  onTestFinished(() => {
    vi.mocked(ps).mockImplementation(actual.ps);
    vi.mocked(processArguments).mockImplementation(actual.processArguments);
    vi.mocked(runs).mockImplementation(actual.runs);
  });
}

test('the inspection reads the wrapper and its child one pid per ps call, since a read of several waits on every process', async () => {
  await using w = await wrapper();
  const expected = await identifyProcess(w.reported.wrapper);

  assert.deepEqual(
    await countProbes(() =>
      inspectFamiliarProcesses(w.reported, w.prefix, 'claude'),
    ),
    {
      value: { wrapper: expected, child: w.child },
      // one ps each for the wrapper and the child, and one to recheck the wrapper
      ps: 3,
      kernel: 0,
      perl: process.platform === 'linux' ? 0 : 1,
      git: 0,
      sh: 0,
    },
  );
});

test('lookups that each answer within the control window are accepted even when together they outlast it', async ({
  onTestFinished,
}) => {
  await using w = await wrapper();
  const expected = await identifyProcess(w.reported.wrapper);

  await heldLookups(onTestFinished, w, {
    table: 20_000,
    argv: 20_000,
    identity: 20_000,
  });

  const inspection = inspectFamiliarProcesses(w.reported, w.prefix, 'claude');
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(await inspection, { wrapper: expected, child: w.child });
});

for (const [lookup, held] of [
  ['reading the process table', { table: 30_500, argv: 0, identity: 0 }],
  ["reading the wrapper's arguments", { table: 0, argv: 30_500, identity: 0 }],
  [
    "rechecking the wrapper's identity",
    { table: 0, argv: 0, identity: 30_500 },
  ],
] as const)
  test(`a lookup that outlasts its own control window refuses the report and names it: ${lookup}`, async ({
    onTestFinished,
  }) => {
    await using w = await wrapper();
    await heldLookups(onTestFinished, w, held);

    const refused = assert.rejects(
      inspectFamiliarProcesses(w.reported, w.prefix, 'claude'),
      { message: `The familiar process inspection timed out ${lookup}.` },
    );

    await vi.advanceTimersByTimeAsync(31_000);
    await refused;
  });

test('a Codex familiar is offered no process report and has one refused', async ({
  signal,
}) => {
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });

  assert.deepEqual(await f.register('codex'), {
    kind: 'familiar-registered',
    managedApprovals: true,
  });

  await assert.rejects(f.report(w.reported), /takes no process report/);
});

test('an opencode familiar is offered a process report for its server', async ({
  signal,
}) => {
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });

  assert.deepEqual(await f.register('opencode'), {
    kind: 'familiar-registered',
    managedApprovals: true,
    processReport: true,
  });
});

test('an opencode familiar argv selects opencode mode', () => {
  const argv = ['/bin/node', '/witch/cli.js', '--familiar-opencode', 'r', '--'];
  assert.ok(familiarArgv(argv, '/bin/node /witch/cli.js', 'opencode'));
  assert.equal(familiarArgv(argv, '/bin/node /witch/cli.js', 'claude'), false);
});

test('a relayed Claude familiar whose wrapper is lost while the outer command runs has its native child stopped', async ({
  signal,
  onTestFinished,
}) => {
  patientCleanup(onTestFinished, true);
  await using w = await wrapper();
  const f = claude(w.prefix, { relayed: true, signal });

  assert.deepEqual(await f.register(), {
    kind: 'familiar-registered',
    managedApprovals: true,
    processReport: true,
  });

  await accept(signal, f.report, w.reported);
  await w.lose();

  await eventually(
    signal,
    'the native child stopping',
    async () => !(await runs(w.child)),
  );
});

test('a Claude familiar under a Codex session has its native child stopped once its wrapper is lost', async ({
  signal,
  onTestFinished,
}) => {
  patientCleanup(onTestFinished, true);
  await using w = await wrapper();

  const binding = {
    directory: '/control/familiars',
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const { session, cwd, emit } = await fixture(undefined, {
    mode: 'brews',
    familiarBinding: binding,
    commandPrefixes: { control: 'witch', familiar: w.prefix },
    familiarCleanup: new FamiliarCleanup(() => {}),
  });

  try {
    const run = randomUUID();
    const params = { threadId: 'native-thread', turnId: 'reported-turn' };

    await emit(
      {
        method: 'item/started',
        params: {
          ...params,
          item: {
            id: 'review-command',
            type: 'commandExecution',
            processId: '42',
            command: 'review',
            cwd,
            source: 'unifiedExecStartup',
            status: 'inProgress',
            commandActions: [],
            aggregatedOutput: null,
            exitCode: null,
            durationMs: null,
          },
        },
      },
      {
        method: 'item/commandExecution/outputDelta',
        params: {
          ...params,
          itemId: 'review-command',
          delta: familiarMarker({
            version: 1,
            conversation: binding.conversation,
            activation: binding.activation,
            run,
          }),
        },
      },
    );

    const report = (action: object) =>
      session.familiar!.report(
        { run, ...action } as Parameters<
          NonNullable<typeof session.familiar>['report']
        >[0],
        Date.now() + 5000,
      );

    assert.deepEqual(
      await report({
        kind: 'familiar-register',
        name: 'review',
        runtime: 'claude',
      }),
      {
        kind: 'familiar-registered',
        managedApprovals: true,
        processReport: true,
      },
    );

    await accept(
      signal,
      (processes) => report({ kind: 'familiar-process', ...processes }),
      w.reported,
    );

    await w.lose();

    await eventually(
      signal,
      'the native child stopping',
      async () => !(await runs(w.child)),
    );
  } finally {
    // the command never exits, so its list read would hold a default close for its whole cooperative budget
    await session.close({ deadline: performance.now() + 3500 });
  }
});

test('a wrapper that exited without being reaped counts as gone', async () => {
  // `exec` leaves sleep as the parent, which never reaps the child. it exits only after the exec, since dash reaps a child that exits sooner
  const parent = spawn(
    '/bin/sh',
    ['-c', 'exec 3<&0; sh -c "read _ <&3" & echo $!; exec sleep 30'],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );

  try {
    const [line] = (await once(parent.stdout, 'data')) as [Buffer];
    const pid = Number(String(line).trim());

    await until('the shell replaced by sleep', async () =>
      /sleep$/.test((await ps('comm=', [parent.pid!]))[0]?.trim() ?? ''),
    );

    parent.stdin.end('\n');

    await until('the unreaped wrapper', async () =>
      /^Z/.test((await ps('stat=', [pid]))[0]?.trim() ?? ''),
    );

    await using o = await orphan();
    const wrapper = (await identifyProcess(pid))!;
    assert.equal(await stopOrphan({ wrapper, child: o.child }), undefined);
    assert.equal(await runs(o.child), false);
  } finally {
    parent.kill('SIGKILL');
  }
});

test('shutdown’s join waits for a stop already running and for a wrapper it finds gone', async ({
  signal,
  onTestFinished,
}) => {
  await using started = await orphan();
  await using found = await orphan();
  const notices: string[] = [];
  const cleanup = new FamiliarCleanup(() => notices.push(...cleanup.take()));
  const signalled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  vi.mocked(terminateBefore).mockImplementationOnce(
    async (recorded, deadline) => {
      signalled.resolve();
      await release.promise;

      return actual.terminateBefore(recorded, deadline);
    },
  );

  onTestFinished(() => release.resolve());
  cleanup.watch('started', started.processes);
  await within(signalled.promise, 5000, 'the first stop');
  cleanup.watch('found', found.processes);
  let joined = false;
  const stops = vi.mocked(terminateBefore).mock.calls.length;
  const joining = cleanup.join().then(() => (joined = true));

  await eventually(
    signal,
    'the found wrapper’s stop',
    () => vi.mocked(terminateBefore).mock.calls.length > stops,
  );

  await vi.mocked(terminateBefore).mock.results[stops]!.value;
  await setImmediate();
  assert.equal(joined, false);
  release.resolve();
  await joining;
  assert.equal(await runs(started.child), false);
  assert.equal(await runs(found.child), false);
  assert.deepEqual(notices, []);
});

test('shutdown’s join reports a stop it could not confirm by its deadline, and nothing after', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['performance'], shouldAdvanceTime: true });

  vi.mocked(terminateBefore).mockImplementation((recorded, deadline) => {
    const exited = actual.terminateBefore(recorded, deadline);
    vi.advanceTimersByTime(deadline - performance.now());

    return exited;
  });

  onTestFinished(() => {
    vi.mocked(terminateBefore).mockImplementation(actual.terminateBefore);
  });

  await using o = await orphan(
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
  );

  const notices: string[] = [];
  const cleanup = new FamiliarCleanup(() => notices.push(...cleanup.take()));
  cleanup.watch('stubborn', o.processes);
  await cleanup.join();

  assert.deepEqual(notices, [
    `Witch could not confirm cleanup of stubborn: its native process ${o.child.pid} was still running at the 5 s cleanup deadline`,
  ]);

  // a watch registered once the join began is never started
  const timers = vi.spyOn(globalThis, 'setTimeout');
  cleanup.watch('late', o.processes);
  assert.equal(timers.mock.calls.length, 0);
  assert.equal(notices.length, 1);
  assert.ok(await runs(o.child));
});

for (const [stalled, answers] of [
  ['wrapper', []],
  ['child', [undefined]],
] as const)
  test(`a ${stalled} lookup that misses the cleanup deadline leaves the stop unconfirmed`, async () => {
    // the wrapper's lookup never answers, or answers that it is gone
    if (stalled === 'wrapper')
      vi.mocked(ps).mockImplementationOnce(() => new Promise(() => {}));
    else vi.mocked(ps).mockResolvedValueOnce([]);

    for (const answer of answers)
      vi.mocked(runsBefore).mockResolvedValueOnce(answer);

    assert.deepEqual(
      await stopOrphan(
        {
          wrapper: { pid: 1, started: 'wrapper' },
          child: { pid: 2, started: 'child' },
        },
        performance.now() + 100,
      ),
      'its process lookup did not answer before the 5 s cleanup deadline',
    );
  });

test('a run Witch owns takes a process report whatever its runtime, since its group outlives its wrapper', () => {
  const run = new FamiliarRun(
    {
      kind: 'familiar-register',
      run: randomUUID(),
      name: 'review',
      runtime: 'codex',
    },
    () => {},
    undefined,
    undefined,
    { prefix: 'witch', cleanup: new FamiliarCleanup(() => {}) },
  );

  assert.equal(run.takesProcessReport, false);
  run.owner = { released: false, commandEnded() {}, native() {} };
  assert.equal(run.takesProcessReport, true);
});
