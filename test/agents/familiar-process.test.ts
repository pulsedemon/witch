import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import {
  claudeFamiliarArgv,
  inspectFamiliarProcesses,
  stopOrphan,
} from '../../src/agents/familiar-process.js';
import type { ReportedProcesses } from '../../src/agents/familiar-process.js';
import { familiarMarker } from '../../src/agents/familiar-report.js';
import type { AgentEvent } from '../../src/agents/types.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import { writeJson } from '../../src/persistence/json.js';
import type * as Process from '../../src/persistence/process.js';
import {
  identifyProcess,
  ps,
  runs,
  runsBefore,
  terminateBefore,
} from '../../src/persistence/process.js';
import { quote } from '../../src/shell.js';
import { fixture } from '../fixtures/codex-adapter.js';
import { scratch } from '../fixtures/scratch.js';
import { eventually, until } from '../fixtures/within.js';

vi.mock('../../src/persistence/process.js', { spy: true });
vi.mock('../../src/agents/familiar-process.js', { spy: true });

const actual = await vi.importActual<typeof Process>(
  '../../src/persistence/process.js',
);

test('a Claude familiar argv must start with the session prefix, select Claude mode and keep the binding', () => {
  const prefix = '/bin/node /witch/cli.js';
  const base = ['/bin/node', '/witch/cli.js'];

  const accepts = (argv: string[], from = prefix) =>
    claudeFamiliarArgv(argv, from);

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
});

/** a stand-in wrapper whose argv selects Claude familiar mode and whose child runs `script` once it prints. */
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

  const [line] = (await once(launched.stdout, 'data')) as [Buffer];

  const reported: ReportedProcesses = {
    wrapper: launched.pid!,
    child: Number(String(line).trim()),
  };

  let child: ProcessIdentity;

  try {
    const found = await identifyProcess(reported.child);

    if (!found) throw new Error('The stand-in wrapper’s child is gone.');

    child = found;
  } catch (error) {
    launched.kill('SIGTERM');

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

  assert.deepEqual(await inspectFamiliarProcesses(w.reported, w.prefix), {
    wrapper: await identifyProcess(w.reported.wrapper),
    child: w.child,
  });

  await assert.rejects(
    inspectFamiliarProcesses({ ...w.reported, child: process.pid }, w.prefix),
    /not the wrapper’s child/,
  );

  await assert.rejects(
    inspectFamiliarProcesses(
      w.reported,
      `${quote(process.execPath)} /other/cli.js`,
    ),
    /not a Claude familiar of this session/,
  );
});

/** a Claude session's background command carrying one familiar run, with process reports enabled for `prefix`. */
function claude(
  prefix: string,
  {
    closing = () => false,
    relayed = false,
    signal,
  }: { closing?: () => boolean; relayed?: boolean; signal: AbortSignal },
) {
  const binding = {
    directory: '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const events: AgentEvent[] = [];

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
    { prefix, closing },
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

  const register = async (runtime: 'claude' | 'codex' = 'claude') => {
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

const cleanupNotices = (events: AgentEvent[]) =>
  events.flatMap((event) =>
    event.type === 'notice' && /could not confirm cleanup/.test(event.text)
      ? [event.text]
      : [],
  );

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

test('a Claude carrier settling after its wrapper is lost stops the accepted native child', async ({
  signal,
  onTestFinished,
}) => {
  patientCleanup(onTestFinished, true);
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });

  assert.deepEqual(await f.register(), {
    kind: 'familiar-registered',
    processReport: true,
  });

  await accept(signal, f.report, w.reported);
  assert.equal((await f.report(w.reported)).kind, 'familiar-updated');

  await assert.rejects(
    f.report({ ...w.reported, child: w.reported.wrapper }),
    /different process pair/,
  );

  await w.lose();
  assert.ok(await runs(w.child));
  f.complete();

  await eventually(
    signal,
    'the native child stopping',
    async () => !(await runs(w.child)),
  );

  assert.deepEqual(cleanupNotices(f.events), []);
});

for (const [name, live, closing] of [
  ['a live wrapper keeps its own cleanup', true, false],
  ['a closing session leaves cleanup to shutdown', false, true],
] as const)
  test(`${name}, so Witch leaves the accepted native child running`, async ({
    signal,
  }) => {
    await using w = await wrapper();
    const f = claude(w.prefix, { closing: () => closing, signal });
    await f.register();
    await accept(signal, f.report, w.reported);

    if (!live) await w.lose();

    f.complete();
    await delay(1000);
    assert.ok(await runs(w.child));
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
  await w.lose();

  const rows = () =>
    f.events.flatMap((event) =>
      event.type === 'subagent' ? [event.subagent] : [],
    );

  f.complete();
  const settled = rows().length;

  await until(
    'the cleanup notice',
    () => cleanupNotices(f.events).length > 0,
    400,
  );

  assert.deepEqual(cleanupNotices(f.events), [
    `Witch could not confirm cleanup of review: its native process ${w.reported.child} was still running at the 5 s cleanup deadline`,
  ]);

  assert.equal(rows().length, settled);
});

test('an inspection that finishes after its requests stop leaves Witch nothing to stop', async ({
  signal,
}) => {
  await using w = await wrapper();
  const f = claude(w.prefix, { signal });
  await f.register();
  assert.equal((await f.report(w.reported)).kind, 'familiar-pending');

  // the inspection itself accepts the pair; only the missing in-deadline poll keeps it from counting
  assert.deepEqual(
    await vi.mocked(inspectFamiliarProcesses).mock.results.at(-1)!.value,
    { wrapper: await identifyProcess(w.reported.wrapper), child: w.child },
  );

  await assert.rejects(f.report(w.reported, Date.now() - 1));
  await w.lose();
  const stops = vi.mocked(stopOrphan).mock.calls.length;
  f.complete();

  // the familiar's end and the carrier's cleanup decision settle together
  await eventually(signal, 'the settled familiar', () =>
    f.events.some(
      (event) =>
        event.type === 'subagent' && event.subagent.status !== 'running',
    ),
  );

  assert.equal(vi.mocked(stopOrphan).mock.calls.length, stops);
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

  const deadline = Date.now() + 5000;
  const first = await f.report(w.reported, deadline);
  vi.advanceTimersByTime(5500);
  lookup.resolve();
  assert.equal(first.kind, 'familiar-pending');
  await assert.rejects(f.report(w.reported, deadline), /request expired/);

  await eventually(
    signal,
    'the accepted process report',
    async () => (await f.report(w.reported)).kind === 'familiar-updated',
  );
});

for (const [name, runtime, relayed] of [
  ['a Codex familiar', 'codex', false],
  ['a relayed Claude familiar', 'claude', true],
] as const)
  test(`${name} is offered no process report and has one refused`, async ({
    signal,
  }) => {
    await using w = await wrapper();
    const f = claude(w.prefix, { relayed, signal });

    assert.deepEqual(await f.register(runtime), {
      kind: 'familiar-registered',
    });

    await assert.rejects(f.report(w.reported), /takes no process report/);
  });

// with no recorded exit, the fixture never answers the terminal collection's list read, which must not hold the stop back
for (const exitCode of [0, null] as const)
  test(`a Codex carrier ending with exit ${exitCode} stops the accepted native child once its wrapper is lost`, async ({
    signal,
    onTestFinished,
  }) => {
    patientCleanup(onTestFinished, true);
    await using w = await wrapper();
    const events: AgentEvent[] = [];

    const binding = {
      directory: '/control/familiars',
      conversation: 'conversation',
      activation: randomUUID(),
    };

    const { session, cwd } = await fixture((event) => events.push(event), {
      mode: 'brews',
      familiarBinding: binding,
      commandPrefixes: { control: 'witch', familiar: w.prefix },
    });

    try {
      let sequence = 0;

      const emit = async (...messages: unknown[]) => {
        const text = `process fixture barrier ${++sequence}`;

        await writeJson(join(cwd, `events-${sequence}.json`), [
          ...messages,
          {
            method: 'error',
            params: { error: { message: text }, willRetry: true },
          },
        ]);

        await eventually(signal, text, () =>
          events.some(
            (event) => event.type === 'notice' && event.text === text,
          ),
        );
      };

      const run = randomUUID();
      const params = { threadId: 'native-thread', turnId: 'reported-turn' };

      const item = {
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
      };

      await emit(
        { method: 'item/started', params: { ...params, item } },
        {
          method: 'item/commandExecution/outputDelta',
          params: {
            ...params,
            itemId: item.id,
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
        { kind: 'familiar-registered', processReport: true },
      );

      await accept(
        signal,
        (processes) => report({ kind: 'familiar-process', ...processes }),
        w.reported,
      );

      await w.lose();

      await emit({
        method: 'item/completed',
        params: {
          ...params,
          item: { ...item, status: 'completed', exitCode },
        },
      });

      await eventually(
        signal,
        'the native child stopping',
        async () => !(await runs(w.child)),
      );
    } finally {
      // the unanswered list read would hold a default close for its whole cooperative budget
      await session.close({ deadline: performance.now() + 3500 });
    }
  });

for (const [stalled, answers] of [
  ['wrapper', [undefined]],
  ['child', [false, undefined]],
] as const)
  test(`a ${stalled} lookup that misses the cleanup deadline leaves the stop unconfirmed`, async () => {
    for (const answer of answers)
      vi.mocked(runsBefore).mockResolvedValueOnce(answer);

    assert.deepEqual(
      await stopOrphan(
        {
          wrapper: { pid: 1, started: 'wrapper' },
          child: { pid: 2, started: 'child' },
        },
        () => false,
      ),
      'its process lookup did not answer before the 5 s cleanup deadline',
    );
  });
