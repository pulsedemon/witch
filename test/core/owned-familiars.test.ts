import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { onTestFinished, test, vi } from 'vitest';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import type { FamiliarCleanup } from '../../src/agents/familiar-process.js';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { FamiliarRun } from '../../src/agents/familiar-requests.js';
import { stopDeadline } from '../../src/agents/shutdown.js';
import type { BackgroundCommand, Subagent } from '../../src/agents/types.js';
import { groupOf, OwnedFamiliars } from '../../src/core/owned-familiars.js';
import type { OwnedFamiliarEvent } from '../../src/core/owned-familiars.js';
import type { ConversationRecord } from '../../src/core/state.js';
import * as processes from '../../src/persistence/process.js';
import { identifyProcess, runs } from '../../src/persistence/process.js';
import { detachedFamiliar } from '../fixtures/detached-familiar.js';
import { eventually, written } from '../fixtures/within.js';

vi.mock('node:timers/promises', { spy: true });

/**
 * a detached Claude familiar whose command a Claude session's registry carries, with the registry that owns it. with
 * `reporting` the session takes the wrapper's report of its native child and leaves the child's cleanup to the registry.
 */
async function owned({
  beside = '',
  listedFirst = false,
  reporting = false,
  mode = 'gated',
} = {}) {
  let acceptedChild: number | undefined;
  const record = {} as ConversationRecord;
  const published: OwnedFamiliarEvent[] = [];
  /** the runs whose end row Witch marked as a report it delivers. */
  const marked: string[] = [];
  const delivered: { record: ConversationRecord; text: string }[] = [];
  const failures: unknown[] = [];

  const tracked: {
    group: number;
    stopped: (signal: NodeJS.Signals) => void;
    exit: Promise<unknown>;
  }[] = [];

  const registry = new OwnedFamiliars(
    () => record,
    (event) => {
      published.push(event);

      return event.type === 'subagent'
        ? `row-${event.subagent.run}`
        : undefined;
    },
    (row, run, tool) => {
      assert.equal(row, `row-${run}`);
      // the Claude command did nothing but launch the run, so its tool call is the one whose row holds the output
      assert.equal(tool, beside ? undefined : 'toolu_launch');
      marked.push(run);
    },
    (group, stopped, exit) => void tracked.push({ group, stopped, exit }),
    async (record, name, report) =>
      void delivered.push({ record, text: `${name}: ${report}` }),
    (error) => failures.push(error),
  );

  let commands: ClaudeCommands | undefined;

  const started = () =>
    commands!.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      subtype: 'task_started',
      task_id: 'launch',
      task_type: 'local_bash',
      tool_use_id: 'toolu_launch',
      description: 'familiar',
      is_backgrounded: true,
    } as SDKMessage);

  let output = () => '';
  const listed: BackgroundCommand[] = [];

  // teardown runs in reverse. let the fixture stop its group, then join the watchers before the next test installs spies.
  onTestFinished(async () => {
    await Promise.all(tracked.map(({ exit }) => exit));
  });

  const f = await detachedFamiliar(mode, async (request) => {
    const action = request.action as FamiliarAction;

    if (!commands) {
      commands = new ClaudeCommands(
        {
          getTaskOutput: async () => ({ output: output() }),
          backgroundTasks: async () => true,
          stopTask: async () => {},
        },
        { ...f.binding, directory: '' },
        () => 'session',
        () => false,
        (event) => {
          if (event.type === 'command') listed.push(event.command);
        },
        {
          prefix: f.prefix,
          familiarOwner: registry,
          ...(reporting && {
            familiarCleanup: { watch() {} } as unknown as FamiliarCleanup,
          }),
        },
      );

      commands.receive({
        type: 'assistant',
        session_id: 'session',
        uuid: randomUUID(),
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_launch',
              name: 'Bash',
              input: {
                command: `cd ${f.root} && ${f.prefix} --familiar-detach --familiar-claude lifetime --report-file report.txt${beside}`,
              },
            },
          ],
        },
      } as SDKMessage);

      if (listedFirst)
        commands.receive({
          type: 'system',
          session_id: 'session',
          uuid: randomUUID(),
          subtype: 'background_tasks_changed',
          tasks: [
            {
              task_id: 'launch',
              task_type: 'local_bash',
              description: 'familiar',
            },
          ],
        } as SDKMessage);
      else started();
    }

    if (action.kind !== 'familiar-register') {
      const reply = registry.report(action, request, request.deadline);

      if (
        action.kind === 'familiar-process' &&
        reply?.kind === 'familiar-updated'
      )
        acceptedChild = action.child;

      if (reply) return reply;
    }

    return commands.report(action, request.deadline);
  });

  output = () => f.output().stdout;
  const { action, identity } = await f.registered();

  const rows = () =>
    published.flatMap((event) =>
      event.type === 'subagent'
        ? [
            {
              ...event.subagent,
              delivered: marked.includes(event.subagent.run!),
            },
          ]
        : [],
    );

  return {
    f,
    record,
    registry,
    acceptedChild: () => acceptedChild,
    commands: () => commands!,
    started,
    marked,
    action,
    identity,
    tracked,
    listed,
    delivered,
    failures,
    rows,
    /** the row once the run has registered and, with `status`, reached it. */
    row: async (
      signal: AbortSignal,
      status: Subagent['status'] = 'running',
    ) => {
      await eventually(
        signal,
        `a ${status} row`,
        () => rows().at(-1)?.status === status,
      );

      return rows().at(-1)!;
    },
    gone: (signal: AbortSignal) =>
      eventually(signal, 'runner exit', async () => !(await runs(identity))),
  };
}

test('Witch owns a detached familiar from its registration, tracks its group as a job and leaves its report to its command', async ({
  signal,
}) => {
  const o = await owned();
  const row = await o.row(signal);
  assert.equal(o.registry.owns(row.id), true);
  assert.equal(o.registry.running, true);

  assert.deepEqual(
    o.tracked.map(({ group }) => group),
    [o.identity.pid],
  );

  await o.f.finish(signal);
  assert.equal(await o.f.closed(), 0, o.f.output().stderr);
  const ended = await o.row(signal, 'completed');
  assert.equal(ended.delivered, false);
  assert.match(ended.report ?? '', /Full review\./);
  await o.gone(signal);
  // its command has yet to hand the output to the session, so a switch could still have to deliver it
  assert.equal(o.registry.owns(row.id), true);
  await o.commands().stop();
  await eventually(signal, 'the run forgotten', () => !o.registry.owns(row.id));
  assert.deepEqual(o.delivered, []);
  assert.deepEqual(o.failures, []);
});

test('a released familiar outlives its session and Witch delivers its report to the conversation it ran in', async ({
  signal,
}) => {
  const o = await owned();
  const row = await o.row(signal);
  o.registry.release();
  assert.equal(o.registry.released(row.id), true);
  o.registry.take();
  await o.commands().stop();
  assert.equal(await runs(o.identity), true);
  assert.equal(o.rows().at(-1)!.status, 'running');
  await o.f.finish(signal);
  const ended = await o.row(signal, 'completed');
  assert.equal(ended.delivered, true);
  await eventually(signal, 'the report', () => o.delivered.length === 1);
  assert.equal(o.delivered[0]!.record, o.record);
  assert.match(o.delivered[0]!.text, /^lifetime: Full review\./);
  await o.gone(signal);
  assert.deepEqual(o.failures, []);
});

test.for([
  ['', true],
  [' & pnpm build', undefined],
] as const)(
  'a Claude command that launches a familiar with %j after it is a carrier: %s',
  async ([beside, carrier], { signal }) => {
    const o = await owned({ beside });
    const row = await o.row(signal);
    const command = o.listed.at(-1)!;
    assert.deepEqual(command.familiars, [row.id]);
    assert.equal(command.carrier, carrier);
  },
);

test('a familiar that finished before the switch left its session is delivered once Witch takes it', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  await o.f.finish(signal);
  const ended = await o.row(signal, 'completed');
  assert.equal(ended.delivered, false);
  o.registry.release();
  assert.equal(o.delivered.length, 0);
  o.registry.take();
  o.registry.take();
  o.registry.reclaim();
  assert.equal(o.delivered.length, 1);
  assert.match(o.delivered[0]!.text, /^lifetime: Full review\./);
});

test('a held familiar whose command ended while the source settled is still delivered once Witch takes it', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  o.registry.release();
  await o.f.finish(signal);
  await o.row(signal, 'completed');
  await o.commands().stop();
  // the run's processes are gone too, and the attempt that holds it can still take it
  await o.tracked[0]!.exit;
  assert.equal(o.delivered.length, 0);
  o.registry.take();
  assert.equal(o.delivered.length, 1);
  assert.equal(o.rows().at(-1)!.delivered, true);
});

test('a familiar that outlives the stop of its closed conversation is refused its mailbox', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  // the deadline has passed, so the stop cannot confirm the exit
  await assert.rejects(o.registry.close(performance.now()), /has not stopped/);

  assert.throws(
    () =>
      o.registry.report(
        { kind: 'familiar-request-resolved', run: o.action.run, id: 'none' },
        o.f.binding,
        Date.now() + 5000,
      ),
    /conversation closed/,
  );

  assert.equal(
    o.registry.respond(`familiar/${o.action.run}/none`, { decision: 'accept' }),
    false,
  );
});

test("a process is stopped as the runner's only when the runner's row or one known to be the run's is in its group", () => {
  const runner = { pid: 10, started: 'Sun Dec 27 05:00:00 2026' };

  const row = (pid: number, pgid: number, started: string) => ({
    pid,
    pgid,
    started,
    ppid: 1,
    uid: 501,
    name: 'node',
    zombie: false,
    leadsSession: false,
  });

  const old = row(11, 10, 'Sun Dec 27 05:00:05 2026');
  const late = row(12, 10, 'Sun Dec 27 05:00:11 2026');
  const leader = row(10, 10, runner.started);

  const others = [
    row(13, 13, 'Sun Dec 27 05:00:05 2026'),
    { ...row(14, 10, 'Sun Dec 27 05:00:05 2026'), zombie: true },
  ];

  const left = (rows: ReturnType<typeof row>[], known: string[] = []) => {
    const { alive, members, verified } = groupOf(
      [...rows, ...others],
      runner,
      new Set(known),
    );

    return { alive, members: members.map(({ pid }) => pid), verified };
  };

  // the living runner vouches for everything in its group
  assert.deepEqual(left([leader, old, late]), {
    alive: true,
    members: [11, 12],
    verified: true,
  });

  // a runner its parent has yet to reap still holds the group's id
  assert.deepEqual(left([{ ...leader, zombie: true }, late]), {
    alive: false,
    members: [12],
    verified: true,
  });

  // a member seen beside the runner vouches for one it never saw
  assert.deepEqual(left([old, late], [`11 ${old.started}`]), {
    alive: false,
    members: [11, 12],
    verified: true,
  });

  assert.equal(left([late], [`12 ${old.started}`]).verified, false);

  // members nothing vouches for may belong to a group that took the id after its leader came and went
  assert.deepEqual(left([old, late]), {
    alive: false,
    members: [11, 12],
    verified: false,
  });

  // another process holds the runner's pid, so the run's group emptied
  assert.deepEqual(left([row(10, 10, 'Sun Dec 27 05:00:12 2026'), late]), {
    alive: false,
    members: [],
    verified: true,
  });

  assert.deepEqual(left([]), { alive: false, members: [], verified: false });
});

test('a Claude command listed before the start that names its tool call becomes a carrier once that start arrives', async ({
  signal,
}) => {
  const o = await owned({ listedFirst: true });
  const row = await o.row(signal);
  assert.deepEqual(o.listed.at(-1)!.familiars, [row.id]);
  assert.equal(o.listed.at(-1)!.carrier, undefined);
  o.started();
  assert.deepEqual(o.listed.at(-1)!.familiars, [row.id]);
  assert.equal(o.listed.at(-1)!.carrier, true);
});

test('a switch attempt that leaves the session connected gives its familiars back: the session reads the report and its end stops them', async ({
  signal,
}) => {
  const o = await owned();
  const row = await o.row(signal);
  o.registry.release();
  o.registry.release();
  o.registry.reclaim();
  // a replaced attempt ends while its replacement still holds the familiar
  assert.equal(o.registry.released(row.id), true);
  o.registry.reclaim();
  assert.equal(o.registry.released(row.id), false);
  await o.commands().stop();
  await o.gone(signal);
  assert.equal(o.rows().at(-1)!.status, 'stopped');
  assert.deepEqual(o.delivered, []);
});

test('a familiar that reports during a switch attempt that is given up leaves its report to its command', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  o.registry.release();
  await o.f.finish(signal);
  const ended = await o.row(signal, 'completed');
  assert.equal(ended.delivered, false);
  o.registry.reclaim();
  assert.deepEqual(o.delivered, []);
});

test('a familiar whose command ended during a switch attempt is stopped when the attempt is given up', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  o.registry.release();
  await o.commands().stop();
  assert.equal(await runs(o.identity), true);
  o.registry.reclaim();
  await o.gone(signal);
  await o.row(signal, 'stopped');
});

test('a stop finds an unreported child after the runner was reaped before the first group observation', async ({
  signal,
}) => {
  const observe = Promise.withResolvers<void>();
  const table = processes.processTable;

  vi.spyOn(processes, 'processTable').mockImplementationOnce(
    async (options) => {
      await observe.promise;

      return table(options);
    },
  );

  // this child stays alive after its reader dies and ignores TERM
  const o = await owned({ mode: 'claude-closes-input-on-stop' });
  onTestFinished(() => observe.resolve());
  const started = join(o.f.root, 'started');
  await writeFile(started, '', { flag: 'a' });
  const pid = async () => Number(await readFile(started, 'utf8'));
  await written(started, async () => !!(await pid()), signal);
  const child = await identifyProcess(await pid());
  assert.ok(child);
  assert.equal(o.acceptedChild(), undefined);
  process.kill(o.identity.pid, 'SIGKILL');
  await o.f.exited();

  await eventually(
    signal,
    'runner reaped',
    async () => !(await table()).some(({ pid }) => pid === o.identity.pid),
  );

  assert.equal(await runs(child), true);
  const aliveAtRelease = o.tracked[0]!.exit.then(() => runs(child));
  const closing = o.registry.close(stopDeadline());
  observe.resolve();
  await closing;
  assert.equal(await aliveAtRelease, false);
  assert.equal(o.rows().at(-1)?.status, 'stopped');
});

for (const failure of ['reject', 'timeout'] as const)
  test(`one command end stops the runner after a lookup ${failure}`, async ({
    signal,
  }) => {
    const o = await owned();
    await o.row(signal);
    const lookup = vi.spyOn(processes, 'runsBefore');

    if (failure === 'reject')
      lookup.mockRejectedValueOnce(new Error('lookup failed'));
    else lookup.mockResolvedValueOnce(undefined);

    const kill = vi.spyOn(process, 'kill');
    await o.commands().stop();
    await o.tracked[0]!.exit;
    assert.deepEqual(lookup.mock.calls[0]?.[0], o.identity);

    assert.deepEqual(
      kill.mock.calls.filter(([pid]) => pid === o.identity.pid),
      [[o.identity.pid, 'SIGTERM']],
    );

    assert.equal(await runs(o.identity), false);
    assert.equal(o.rows().at(-1)?.status, 'stopped');
    assert.deepEqual(o.failures, []);
  });

/** hold the group observation open so only runner lookups and signals can affect the stop. */
function stoppingRunner() {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });

  vi.mocked(delay).mockImplementation(
    (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  );

  const table = Promise.withResolvers<processes.ProcessRow[]>();
  vi.spyOn(processes, 'processTable').mockReturnValue(table.promise);
  const lookup = vi.spyOn(processes, 'runsBefore').mockResolvedValue(true);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const runner = { pid: 424242, started: 'Sun Dec 27 05:00:12 2026' };

  const run = new FamiliarRun(
    {
      kind: 'familiar-register',
      run: randomUUID(),
      name: 'check',
      runtime: 'claude',
    },
    () => {},
  );

  const registry = new OwnedFamiliars(
    () => ({}) as ConversationRecord,
    () => undefined,
    () => {},
    (_, __, exit) => {
      onTestFinished(async () => {
        vi.mocked(delay).mockReset();
        table.resolve([]);
        await exit;
      });
    },
    async () => {},
    (error) => {
      throw error;
    },
  );

  registry.own(run, runner, {
    conversation: 'conversation',
    activation: randomUUID(),
  });

  return { registry, lookup, kill, runner };
}

test('lookup retries leave the runner its grace from SIGTERM', async () => {
  const { registry, lookup, kill, runner } = stoppingRunner();

  const timeout = async () => {
    await delay(1000);

    return undefined;
  };

  lookup.mockImplementationOnce(timeout).mockImplementationOnce(timeout);

  const closed = assert.rejects(
    registry.close(stopDeadline()),
    /has not stopped/,
  );

  await vi.advanceTimersByTimeAsync(4000);
  assert.deepEqual(kill.mock.calls, [[runner.pid, 'SIGTERM']]);
  await vi.advanceTimersByTimeAsync(200);
  assert.deepEqual(kill.mock.calls.at(-1), [-runner.pid, 'SIGKILL']);
  await vi.runAllTimersAsync();
  await closed;
});

test('a runner exiting between lookup and SIGTERM leaves no signal error on a group timeout', async () => {
  const { registry, kill } = stoppingRunner();

  kill.mockImplementationOnce(() => {
    throw Object.assign(new Error('runner gone'), { code: 'ESRCH' });
  });

  const closed = assert.rejects(
    registry.close(performance.now()),
    /has not stopped/,
  );

  await vi.advanceTimersByTimeAsync(0);
  await closed;
  assert.equal(kill.mock.calls.length, 1);
});

test('a confirmed runner exit clears the failed lookup from a group timeout', async () => {
  const { registry, lookup } = stoppingRunner();

  lookup
    .mockRejectedValueOnce(new Error('lookup failed'))
    .mockResolvedValueOnce(false);

  const closed = assert.rejects(
    registry.close(stopDeadline()),
    /has not stopped/,
  );

  await vi.runAllTimersAsync();
  await closed;
  assert.equal(lookup.mock.calls.length, 2);
});

test('a runner killed as soon as Witch accepted its native child takes the child with it before the job is let go', async ({
  signal,
}) => {
  const o = await owned({ reporting: true });
  await o.row(signal);
  await eventually(signal, 'the accepted child', () => !!o.acceptedChild());
  const child = await identifyProcess(o.acceptedChild()!);
  assert.ok(child);
  let released = false;
  void o.tracked[0]!.exit.then(() => (released = true));
  process.kill(o.identity.pid, 'SIGKILL');
  await o.row(signal, 'failed');
  assert.equal(await runs(child), false);
  await eventually(signal, 'the job let go', () => released);
});

test('a familiar whose session ends before a release is stopped with it', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  await o.commands().stop();
  await o.gone(signal);
  assert.equal(o.rows().at(-1)!.status, 'stopped');
  assert.deepEqual(o.delivered, []);
});

test('closing the conversation stops a released familiar and delivers nothing', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);
  o.registry.release();
  await o.registry.close(stopDeadline());
  await o.gone(signal);
  assert.equal(o.rows().at(-1)!.status, 'stopped');
  assert.deepEqual(o.delivered, []);
});

for (const stopped of [false, true])
  test(`a released familiar whose runner is killed ${stopped ? 'by a job stop is stopped' : 'fails, and Witch delivers why'}`, async ({
    signal,
  }) => {
    const o = await owned();
    await o.row(signal);
    o.registry.release();
    o.registry.take();

    if (stopped) o.tracked[0]!.stopped('SIGKILL');

    process.kill(-o.identity.pid, 'SIGKILL');
    const ended = await o.row(signal, stopped ? 'stopped' : 'failed');

    assert.deepEqual(
      o.delivered.map(({ text }) => text),
      stopped
        ? []
        : [
            "lifetime: The familiar failed.\nThe familiar's runner exited without reporting.",
          ],
    );

    // only a row with a report is marked as one Witch delivers
    assert.equal(ended.delivered, !stopped);
  });

test('an owned familiar answers only under the binding it registered with', async ({
  signal,
}) => {
  const o = await owned();
  await o.row(signal);

  const resolved = {
    kind: 'familiar-request-resolved' as const,
    run: o.action.run,
    id: 'none',
  };

  const deadline = Date.now() + 5000;

  assert.deepEqual(o.registry.report(resolved, o.f.binding, deadline), {
    kind: 'familiar-updated',
  });

  assert.throws(
    () =>
      o.registry.report(
        resolved,
        { ...o.f.binding, activation: randomUUID() },
        deadline,
      ),
    /belongs to another activation/,
  );

  assert.equal(
    o.registry.report(
      { ...resolved, run: randomUUID() },
      o.f.binding,
      deadline,
    ),
    undefined,
  );

  // an expired request gets an error, and its report is not applied
  assert.throws(() =>
    o.registry.report(
      {
        kind: 'familiar-update',
        run: o.action.run,
        sequence: 1_000_000,
        progress: { status: 'completed', report: 'late' },
      },
      o.f.binding,
      Date.now() - 1,
    ),
  );

  assert.equal(o.rows().at(-1)!.status, 'running');
});
