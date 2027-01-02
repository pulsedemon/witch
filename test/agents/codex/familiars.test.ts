import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { FileHandle } from 'node:fs/promises';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test, vi } from 'vitest';
import { JsonRpc } from '../../../src/agents/codex/json-rpc.js';
import { familiarMarker } from '../../../src/agents/familiar-report.js';
import { running } from '../../../src/agents/shutdown.js';
import type { AgentEvent } from '../../../src/agents/types.js';
import { updateBackgroundActivity } from '../../../src/core/background-activity.js';
import { taskActivity } from '../../../src/core/coordination/coordination-state.js';
import { reviewDirectory } from '../../../src/core/review/review-files.js';
import { stopCommands, turnFrame } from '../../fixtures/codex-adapter.js';
import {
  reportedFixture,
  stageReviewReceipt,
} from '../../fixtures/codex-familiar-report.js';
import { scratch } from '../../fixtures/scratch.js';
import { settled, unlessAborted, within } from '../../fixtures/within.js';

vi.mock('../../../src/core/review/review-files.js', { spy: true });

const cleanupNotices = (events: AgentEvent[]) =>
  events.flatMap((event) =>
    event.type === 'notice' && /could not confirm cleanup/.test(event.text)
      ? [event.text]
      : [],
  );

const listRequests = async (cwd: string) =>
  (await readdir(cwd)).filter((name) => /^list-\d+\.json$/.test(name));

async function terminateRequests(cwd: string): Promise<unknown[]> {
  const text = await readFile(join(cwd, 'terminated.jsonl'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';

      throw error;
    },
  );

  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

test('the read-only Codex fixture interrupts the requested turn and respects the brew gate', async () => {
  const cli = fileURLToPath(
    new URL('../../fixtures/codex.mjs', import.meta.url),
  );

  const params = { threadId: 'native-thread', turnId: 'turn-2' };

  for (const mode of ['brews', '']) {
    const cwd = await scratch('witch-codex-interrupt-');

    const args = [
      cli,
      mode,
      'sandbox_mode="read-only"',
      'approval_policy="never"',
    ];

    const rpc = new JsonRpc(
      spawn(process.execPath, args, { cwd, stdio: 'pipe' }),
    );

    const completed = Promise.withResolvers<unknown>();

    rpc.onMessage = (frame) => {
      if (frame.method === 'turn/completed') completed.resolve(frame.params);
    };

    try {
      const interrupt = rpc.request('turn/interrupt', params);
      const acknowledged = settled(interrupt);
      const ended = settled(completed.promise);

      if (mode === 'brews') {
        // the next reply proves the fixture has read the interrupt.
        await within(rpc.request('model/list', {}), 3000, 'the model list');
        const record = await readFile(join(cwd, 'interrupt.json'), 'utf8');
        assert.deepEqual(JSON.parse(record).params, params);
        assert.equal(acknowledged(), false);
        assert.equal(ended(), false);
        await writeMarker(cwd, 'allow-interrupt');
      }

      await within(interrupt, 3000, 'the interrupt reply');

      assert.partialDeepStrictEqual(
        await within(completed.promise, 3000, 'the interrupted turn'),
        {
          threadId: params.threadId,
          turn: { id: params.turnId, status: 'interrupted' },
        },
      );
    } finally {
      await rpc.close();
    }
  }
});

test('a missing familiar cleanup acknowledgment cannot hold Codex close open', async ({
  signal,
}) => {
  const f = await reportedFixture();

  try {
    await f.emit(f.started, f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');
    await f.list(1, f.own);
    await writeFile(join(f.cwd, 'hold-termination'), '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const watchdog = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    const closing = f.session.close({ deadline: performance.now() + 3200 });

    const requested = await Promise.race([
      f.written('terminated.jsonl', watchdog),
      closing,
    ]);

    assert.ok(requested, 'Codex closed before requesting termination');
    await vi.advanceTimersByTimeAsync(200);
    await unlessAborted(closing, watchdog);
    assert.equal(f.session.closed, true);
    assert.ok(f.child.exitCode !== null || f.child.signalCode !== null);
    assert.equal(f.familiarEvents().at(-1)!.status, 'stopped');

    assert.equal(
      f.events.filter(
        (event) =>
          event.type === 'notice' && /did not stop in time/.test(event.text),
      ).length,
      1,
    );
  } finally {
    try {
      if (running(f.child)) {
        f.child.kill('SIGKILL');

        if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(200);
      }

      await unlessAborted(f.session.close(), AbortSignal.timeout(2500));
    } finally {
      vi.useRealTimers();
    }
  }
});

test('a split registration marker and a live native handle are both required before familiar progress can be reported', async () => {
  const f = await reportedFixture();

  try {
    assert.equal((await f.register()).kind, 'familiar-pending');

    await f.emit({
      method: 'item/started',
      params: { ...f.params, item: f.item },
    });

    await f.received((e) => e.type === 'tool' && e.id === f.item.id);
    assert.equal((await f.register()).kind, 'familiar-pending');
    assert.deepEqual(f.familiarEvents(), []);
    await f.emit(f.output(f.marker.slice(0, 29)), f.output(f.marker.slice(29)));
    assert.equal((await f.register()).kind, 'familiar-registered');
    assert.equal(f.familiarEvents().length, 1);
    const start = f.familiarEvents()[0]!;
    await f.emit(f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');
    assert.deepEqual(f.familiarEvents(), [start]);
    assert.equal(start.name, 'plan review');
    assert.equal(start.runtime, 'claude');
    assert.equal(start.model, undefined);

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 0,
        progress: {
          status: 'running',
          model: 'claude-opus-5-5',
          tools: 2,
          activity: 'Read plan',
        },
      },
      Date.now() + 5000,
    );

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 0,
        progress: { status: 'completed', tools: 99 },
      },
      Date.now() + 5000,
    );

    assert.equal(f.familiarEvents().length, 2);
    assert.equal(f.familiarEvents().at(-1)!.tools, 2);
    assert.equal(start.model, undefined);

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 1,
        progress: {
          status: 'completed',
          model: 'claude-opus-5-5',
          tools: 2,
          report: 'Verified review.',
        },
      },
      Date.now() + 5000,
    );

    await assert.rejects(
      f.session.familiar!.report(
        {
          kind: 'familiar-update',
          run: f.run,
          sequence: 2,
          progress: { status: 'running' },
        },
        Date.now() + 5000,
      ),
      /already ended/,
    );

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'completed', exitCode: 0 },
      },
    });

    assert.equal(f.familiarEvents().at(-1)!.report, 'Verified review.');
    assert.equal(f.familiarEvents().length, 3);
  } finally {
    await f.session.close();
  }
});

test('a command listed after its familiar registered shows as that familiar, and stays hidden during its exit grace', async () => {
  const f = await reportedFixture();

  /** the familiars and brews the core counts for the events so far. */
  const activity = () => {
    let state: Parameters<typeof updateBackgroundActivity>[0] = {
      subagents: [],
      backgroundCommands: [],
      models: [],
    };

    for (const event of f.events)
      if (event.type === 'subagent' || event.type === 'command')
        state = {
          ...state,
          ...updateBackgroundActivity(state, event, f.cwd)?.state,
        };

    return taskActivity(state);
  };

  try {
    await f.emit(f.started, {
      method: 'turn/completed',
      params: {
        threadId: f.params.threadId,
        turn: { id: f.params.turnId, status: 'completed', error: null },
      },
    });

    await f.written('list-1.json');
    await f.emit(f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');

    await writeMarker(f.cwd, 'list-reply-1.json', {
      result: {
        data: [{ itemId: f.item.id, command: 'review' }],
        nextCursor: null,
      },
    });

    await f.written('list-replied-1');
    await f.session.models();

    assert.deepEqual(
      f.events.flatMap((e) =>
        e.type === 'command' ? [[e.command.status, e.command.familiars]] : [],
      ),
      [['running', [`claude-familiar/${f.run}`]]],
    );

    assert.deepEqual(activity(), { familiars: 1, brews: 0 });

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 0,
        progress: { status: 'running', tools: 4 },
      },
      Date.now() + 5000,
    );

    assert.equal(f.familiarEvents().at(-1)!.tools, 4);

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 1,
        progress: { status: 'completed' },
      },
      Date.now() + 5000,
    );

    assert.deepEqual(activity(), { familiars: 0, brews: 0 });
    await f.list(2);
  } finally {
    await f.session.close();
  }
});

test('stale markers and expired admission cannot register, and another command cannot reuse an admitted run', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(
      f.started,
      f.output(f.marker.replace(f.binding.activation, randomUUID())),
    );

    assert.equal((await f.register()).kind, 'familiar-pending');
    await f.emit(f.output(`${'x'.repeat(5000)}\n${f.marker}`));

    await assert.rejects(
      f.session.familiar!.report(
        {
          kind: 'familiar-register',
          run: f.run,
          name: 'plan review',
          runtime: 'claude',
        },
        Date.now() - 1,
      ),
      /expired/i,
    );

    assert.deepEqual(f.familiarEvents(), []);
    assert.equal((await f.register()).kind, 'familiar-registered');

    await f.emit(
      {
        method: 'item/started',
        params: {
          ...f.params,
          item: { ...f.item, id: 'another-command', processId: '43' },
        },
      },
      {
        method: 'item/commandExecution/outputDelta',
        params: { ...f.params, itemId: 'another-command', delta: f.marker },
      },
    );

    await assert.rejects(f.register(), /more than one command/);
    assert.equal(f.familiarEvents().length, 1);
    await f.list(1);
  } finally {
    await f.session.close();
  }

  await assert.rejects(f.register(), /session is closing/);
});

test('registration requires a live native process handle and cannot adopt an ended command', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(
      {
        method: 'item/started',
        params: { ...f.params, item: { ...f.item, processId: null } },
      },
      f.output(f.marker),
    );

    assert.equal((await f.register()).kind, 'familiar-pending');

    await writeMarker(f.cwd, 'list-reply-1.json', {
      result: { data: [], nextCursor: null },
    });

    await f.emit({
      method: 'item/completed',
      params: { ...f.params, item: { ...f.item, status: 'completed' } },
    });

    await assert.rejects(f.register(), /already ended/);
    assert.deepEqual(f.familiarEvents(), []);
  } finally {
    await f.session.close();
  }
});

test('a registration renamed after its command ended reports the ended command, as Claude does', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(f.started, f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');
    await f.list(1);

    await f.emit({
      method: 'item/completed',
      params: { ...f.params, item: { ...f.item, status: 'completed' } },
    });

    await assert.rejects(
      f.session.familiar!.report(
        {
          kind: 'familiar-register',
          run: f.run,
          name: 'another review',
          runtime: 'claude',
        },
        Date.now() + 5000,
      ),
      { message: 'The familiar command has already ended.' },
    );

    await f.session.close();
    assert.equal((await listRequests(f.cwd)).length, 1);
    assert.deepEqual(await terminateRequests(f.cwd), []);
  } finally {
    await f.session.close();
  }
});

test('an approval-first start resolves only its own native handle before admitting the familiar', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(
      {
        method: 'item/started',
        params: {
          ...f.params,
          item: { ...f.item, source: 'agent', processId: null },
        },
      },
      f.output(f.marker),
    );

    assert.equal((await f.register()).kind, 'familiar-pending');
    assert.deepEqual(f.familiarEvents(), []);

    await writeMarker(f.cwd, 'list-reply-1.json', {
      result: {
        data: [{ itemId: 'unrelated', processId: '99', command: 'other' }],
        nextCursor: 'second-page',
      },
    });

    await f.written('list-2.json');

    assert.deepEqual(
      JSON.parse(await readFile(join(f.cwd, 'list-2.json'), 'utf8')).params,
      { threadId: 'native-thread', cursor: 'second-page' },
    );

    await writeMarker(f.cwd, 'list-reply-2.json', {
      result: {
        data: [{ itemId: f.item.id, processId: '73', command: 'review' }],
        nextCursor: null,
      },
    });

    await f.written('list-replied-2');
    await f.session.models();
    assert.equal((await f.register()).kind, 'familiar-registered');
    await f.list(3, { ...f.own, processId: '73' });
    await f.session.close();

    assert.deepEqual(
      JSON.parse(
        (await readFile(join(f.cwd, 'terminated.jsonl'), 'utf8')).trim(),
      ),
      { threadId: 'native-thread', processId: '73' },
    );

    assert.deepEqual(cleanupNotices(f.events), []);
  } finally {
    await f.session.close();
  }
});

test('native handle discovery cannot register after the command ended while its list request was pending', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(
      {
        method: 'item/started',
        params: { ...f.params, item: { ...f.item, processId: null } },
      },
      f.output(f.marker),
    );

    assert.equal((await f.register()).kind, 'familiar-pending');
    await f.written('list-1.json');

    await f.emit({
      method: 'item/completed',
      params: { ...f.params, item: { ...f.item, status: 'failed' } },
    });

    await f.list(1, { ...f.own, processId: '73' });
    await f.written('list-replied-1');
    await f.session.models();
    await assert.rejects(f.register(), /already ended/);
    assert.deepEqual(f.familiarEvents(), []);
  } finally {
    await f.session.close();
  }
});

test('a late wrapper exit retains the originating turn interruption for its familiar and the native result for its brew', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(f.started, f.output(f.marker));
    await f.register();
    await f.emit(turnFrame(f.params.turnId, 'interrupted'));
    await f.list(1, f.own);
    await f.received((e) => e.type === 'command');

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'failed', exitCode: 130 },
      },
    });

    assert.equal(f.familiarEvents().at(-1)!.status, 'stopped');

    assert.deepEqual(
      f.events.flatMap((e) => (e.type === 'command' ? [e.command.status] : [])),
      ['running', 'failed'],
    );
  } finally {
    await f.session.close();
  }
});

test('closing a native connection reports stopped even when command completion arrives before cleanup acknowledgment', async () => {
  const f = await reportedFixture();
  let closing: Promise<void> | undefined;

  try {
    await f.emit(f.started, f.output(f.marker));
    await f.register();
    await f.list(1, f.own);
    await writeFile(join(f.cwd, 'hold-termination'), 'yes');
    closing = f.session.close();
    await f.written('terminated.jsonl');

    await f.emit({
      method: 'item/completed',
      params: { ...f.params, item: { ...f.item, status: 'failed' } },
    });

    assert.equal(f.familiarEvents().at(-1)!.status, 'stopped');
    await writeMarker(f.cwd, 'release-termination');
    await closing;
    assert.equal((await terminateRequests(f.cwd)).length, 1);
  } finally {
    await writeMarker(f.cwd, 'release-termination');
    await (closing ?? f.session.close());
  }
});

for (const [status, exitCode] of [
  ['completed', 0],
  ['failed', 1],
] as const)
  test(`an ordinary familiar command that exited ${exitCode} leaves its native terminal for the parent to read`, async () => {
    const f = await reportedFixture();

    try {
      await f.emit(f.started, f.output(f.marker));
      assert.equal((await f.register()).kind, 'familiar-registered');

      if (status === 'completed')
        await f.session.familiar!.report(
          {
            kind: 'familiar-update',
            run: f.run,
            sequence: 0,
            progress: { status },
          },
          Date.now() + 5000,
        );

      await f.emit({
        method: 'item/completed',
        params: { ...f.params, item: { ...f.item, status, exitCode } },
      });

      // a model read follows any cleanup request the completion sent, so the fixture has recorded it
      await f.session.models();
      assert.deepEqual(await listRequests(f.cwd), []);
      assert.deepEqual(await terminateRequests(f.cwd), []);
      assert.equal(f.familiarEvents().at(-1)!.status, status);
      await f.session.close();
      assert.deepEqual(await listRequests(f.cwd), []);
      assert.deepEqual(await terminateRequests(f.cwd), []);
    } finally {
      await f.session.close();
    }
  });

// a later record arrives in the same chunk, during receipt verification, after confirmation or after stop
for (const [status, commandStatus, exitCode, later] of [
  ['completed', 'completed', 0, ''],
  ['failed', 'failed', 0, ''],
  ['failed', 'failed', 1, ''],
  ['failed', 'completed', null, ''],
  ['failed', 'completed', 0, 'conflicting'],
  ['completed', 'completed', 0, 'repeated'],
  ['failed', 'completed', 0, 'confirmed then conflicting'],
  ['failed', 'completed', 0, 'stopped then conflicting'],
  ['failed', 'completed', 0, 'restarted then conflicting'],
] as const)
  test(`a familiar command with native status ${commandStatus} and exit ${exitCode}${later && ` then ${later}`} leaves a terminal result`, async () => {
    const root = await scratch('witch-review-exit-');
    const f = await reportedFixture(root);

    try {
      await f.emit(f.started, f.output(f.marker));

      assert.equal(
        (await f.register('claude', true)).kind,
        'familiar-registered',
      );

      const { report } = await stageReviewReceipt(f, root);
      const latest = () => f.familiarEvents().at(-1)!;
      assert.equal(latest().status, 'running');
      const other = { ...f.item, id: 'other-command' };

      const completed = (
        status: string,
        exitCode: number | null,
        item = f.item,
        params = {},
      ) => ({
        method: 'item/completed',
        params: { ...f.params, ...params, item: { ...item, status, exitCode } },
      });

      await f.emit(
        { method: 'item/started', params: { ...f.params, item: other } },
        completed('completed', 0, other),
      );

      assert.equal(latest().status, 'running');

      for (const turnId of ['another-turn', undefined]) {
        await f.emit(completed('completed', 0, f.item, { turnId }));
        assert.equal(latest().status, 'running');
      }

      if (exitCode === null) await f.list(1);

      await f.emit(
        completed(commandStatus, exitCode),
        ...(later === 'conflicting' ? [completed('failed', 1)] : []),
        ...(later === 'repeated' ? [completed('completed', 0)] : []),
      );

      // a model read follows any cleanup request the completion sent, so the fixture has recorded it
      await f.session.models();

      assert.equal(
        (await listRequests(f.cwd)).length,
        exitCode === null ? 1 : 0,
      );

      assert.deepEqual(await terminateRequests(f.cwd), []);

      if (later.endsWith('then conflicting')) {
        await f.received(() => latest().status === 'completed');

        if (later.startsWith('stopped')) stopCommands(f.session);

        const restart = later.startsWith('restarted') ? [f.started] : [];
        await f.emit(...restart, completed('failed', 1));
      }

      await f.received(() => latest().status === status);

      assert.equal(
        latest().report,
        status === 'completed'
          ? report
          : later
            ? 'Codex reported a conflicting exit for the plan review command: status failed, exit code 1.'
            : exitCode === 1
              ? 'The plan review command exited with code 1.'
              : 'Codex did not confirm a successful zero exit for the plan review command.',
      );

      await f.session.close();

      assert.equal(
        (await listRequests(f.cwd)).length,
        exitCode === null ? 1 : 0,
      );

      assert.deepEqual(await terminateRequests(f.cwd), []);
    } finally {
      await f.session.close();
    }
  });

test('the Codex carrying-command exit code survives a wrapper failure', async () => {
  const root = await scratch('witch-review-exit-');
  const f = await reportedFixture(root);

  try {
    await f.emit(f.started, f.output(f.marker));

    assert.equal(
      (await f.register('claude', true)).kind,
      'familiar-registered',
    );

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 0,
        progress: {
          status: 'failed',
          report: 'The wrapper refused the review.',
        },
      },
      Date.now() + 5000,
    );

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'failed', exitCode: 7 },
      },
    });

    const result = f.familiarEvents().at(-1)!;
    assert.equal(result.status, 'failed');

    assert.equal(
      result.report,
      'The wrapper refused the review.\nThe plan review command exited with code 7.',
    );
  } finally {
    await f.session.close();
  }
});

test.each(['normal', 'deadline', 'restart', 'interrupt', 'expiry'])(
  'a confirmed Codex exit settles its receipt before connection closure (%s)',
  async (mode) => {
    const timeout = mode !== 'normal';
    const root = await scratch('witch-review-shutdown-');
    const f = await reportedFixture(root);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();

    try {
      await f.emit(f.started, f.output(f.marker));

      assert.equal(
        (await f.register('claude', true)).kind,
        'familiar-registered',
      );

      const { report, prototype } = await stageReviewReceipt(f, root);
      const original = prototype.read;

      const native = await vi.importActual<{
        reviewDirectory: typeof reviewDirectory;
      }>('../../../src/core/review/review-files.js');

      const lookup = vi
        .mocked(reviewDirectory)
        .mockImplementationOnce(async (...args) => {
          const scope = await native.reviewDirectory(...args);

          return {
            ...scope,
            async verify() {
              await scope.verify();
              drained.resolve();
            },
          };
        });

      const read = vi
        .spyOn(prototype, 'read')
        .mockImplementationOnce(async function (
          this: FileHandle,
          ...args: Parameters<FileHandle['read']>
        ) {
          reading.resolve();
          await release.promise;

          return (await Reflect.apply(original, this, args)) as Awaited<
            ReturnType<FileHandle['read']>
          >;
        });

      try {
        // the verification budget starts at completion, so its clock is fake from there
        if (mode === 'expiry')
          vi.useFakeTimers({
            toFake: ['setTimeout', 'clearTimeout', 'performance'],
            shouldAdvanceTime: true,
          });

        await f.emit({
          method: 'item/completed',
          params: {
            ...f.params,
            item: { ...f.item, status: 'completed', exitCode: 0 },
          },
        });

        await within(reading.promise, 1500, 'host receipt read');
        assert.equal(f.familiarEvents().at(-1)!.status, 'running');

        assert.equal(
          f.events.some(({ type }) => type === 'closed'),
          false,
        );

        if (mode === 'interrupt') {
          const turn = f.session.send('Wait in this turn');
          await f.written('turn-1.json');
          await f.session.interrupt({ deadline: performance.now() + 1200 });
          assert.equal((await turn).status, 'interrupted');
        } else {
          const closed = once(f.child, 'close');
          assert.equal(f.child.kill(), true);
          await closed;
          assert.equal(f.familiarEvents().at(-1)!.status, 'running');

          assert.equal(
            f.events.some(({ type }) => type === 'closed'),
            false,
          );

          if (timeout && mode !== 'expiry')
            await within(
              f.session.close({
                deadline: performance.now() + 300,
                restart: mode === 'restart',
              }),
              1500,
              'bounded native closure',
            );
          else if (!timeout) release.resolve();
        }

        if (mode === 'expiry') {
          await vi.advanceTimersByTimeAsync(8000);
          vi.useRealTimers();
        }

        await f.received(({ type }) => type === 'closed');

        const terminal = f.events.findIndex(
          (event) =>
            event.type === 'subagent' &&
            (timeout
              ? event.subagent.status === 'failed' &&
                event.subagent.report?.includes(
                  mode === 'expiry'
                    ? 'receipt verification timed out'
                    : 'before the plan review receipt could be verified',
                )
              : event.subagent.status === 'completed' &&
                event.subagent.report === report),
        );

        const closure = f.events.findIndex(({ type }) => type === 'closed');
        assert.ok(terminal >= 0 && terminal < closure);

        if (timeout) {
          release.resolve();

          await within(
            drained.promise,
            1500,
            'late verification finished its checkout check',
          );

          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(f.familiarEvents().at(-1)!.status, 'failed');
        }
      } finally {
        release.resolve();
        read.mockRestore();
        lookup.mockReset();
      }
    } finally {
      await f.session.close();
    }
  },
);

test('a relayed marker cannot register a plan review under the outer command', async () => {
  const f = await reportedFixture();

  try {
    const marker = familiarMarker({
      version: 1,
      conversation: f.binding.conversation,
      activation: f.binding.activation,
      run: f.run,
      relayed: true,
    });

    await f.emit(f.started, f.output(marker));

    await assert.rejects(
      f.register('claude', true),
      /directly from the owning Witch session/,
    );

    assert.deepEqual(f.familiarEvents(), []);
    assert.equal((await f.register('claude')).kind, 'familiar-registered');

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'completed', exitCode: 0 },
      },
    });
  } finally {
    await f.session.close();
  }
});

test('a familiar whose process id codex reassigned is not terminated', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(f.started, f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');

    // 42 now belongs to another command and the familiar's item lists another id; no row holds both
    await f.list(
      1,
      { ...f.own, processId: '73' },
      { itemId: 'unrelated', processId: '42', command: 'other' },
    );

    // Codex reports -1 when it never observed the exit, as on its exec-server failure path
    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'failed', exitCode: -1 },
      },
    });

    assert.equal(f.familiarEvents().at(-1)!.status, 'failed');
    // close shares the completion's cleanup, so its list read and any terminate have settled
    await f.session.close();
    assert.equal((await listRequests(f.cwd)).length, 1);
    assert.deepEqual(await terminateRequests(f.cwd), []);
    assert.deepEqual(cleanupNotices(f.events), []);
  } finally {
    await f.session.close();
  }
});

test('a failed list read leaves the familiar unterminated and reports cleanup', async () => {
  const f = await reportedFixture();

  try {
    await f.emit(f.started, f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');

    await writeMarker(f.cwd, 'list-reply-1.json', {
      error: { code: -32603, message: 'list failed' },
    });

    await f.session.close();
    assert.deepEqual(await terminateRequests(f.cwd), []);

    assert.deepEqual(cleanupNotices(f.events), [
      'Witch could not confirm cleanup of plan review: list failed',
    ]);
  } finally {
    await f.session.close();
  }
});

for (const review of [false, true])
  test(`a familiar command that exits 0 while close is cleaning it up keeps the cleanup notice${review ? ', and a runtime switch keeps its review receipt' : ''}`, async () => {
    const root = review ? await scratch('witch-review-exit-') : undefined;
    const f = await reportedFixture(root);
    let closing: Promise<void> | undefined;

    try {
      await f.emit(f.started, f.output(f.marker));
      f.session.commands!.switching = () => false;

      assert.equal(
        (await f.register('claude', review)).kind,
        'familiar-registered',
      );

      const staged = root && (await stageReviewReceipt(f, root));
      await f.list(1, f.own);
      await writeFile(join(f.cwd, 'terminal-gone'), '');
      await writeFile(join(f.cwd, 'hold-termination'), '');
      closing = f.session.close();
      await f.written('terminated.jsonl');

      await f.emit({
        method: 'item/completed',
        params: {
          ...f.params,
          item: { ...f.item, status: 'completed', exitCode: 0 },
        },
      });

      await writeMarker(f.cwd, 'release-termination');
      await closing;
      assert.equal((await terminateRequests(f.cwd)).length, 1);

      assert.deepEqual(cleanupNotices(f.events), [
        'Witch could not confirm cleanup of plan review: The native terminal was not found; check remaining jobs.',
      ]);

      if (staged)
        assert.equal(f.familiarEvents().at(-1)!.report, staged.report);
    } finally {
      await writeMarker(f.cwd, 'release-termination');
      await (closing ?? f.session.close());
    }
  });

for (const review of [false, true])
  test(`an unlisted command ${review ? 'carrying a running plan reviewer lets a runtime switch through' : 'holds a runtime switch after its ordinary familiar reports'}`, async () => {
    const root = review ? await scratch('witch-review-exit-') : undefined;
    const f = await reportedFixture(root);

    try {
      await f.emit(f.started, f.output(f.marker));
      await f.register('claude', review);

      if (!review)
        await f.session.familiar!.report(
          {
            kind: 'familiar-update',
            run: f.run,
            sequence: 0,
            progress: { status: 'completed', report: 'done' },
          },
          Date.now() + 5000,
        );

      assert.equal(f.session.switchBlocked, !review);
    } finally {
      await f.session.close();
    }
  });

for (const end of ['exit', 'close', 'slow receipt'] as const)
  test(`a runtime switch keeps a stopped plan reviewer until ${end === 'exit' ? 'its zero exit' : end === 'close' ? 'the stream closes' : 'the shutdown deadline'}`, async () => {
    const root = await scratch('witch-review-exit-');
    const f = await reportedFixture(root);
    const latest = () => f.familiarEvents().at(-1)!;
    const release = Promise.withResolvers<void>();

    const exited = () =>
      f.emit({
        method: 'item/completed',
        params: {
          ...f.params,
          item: { ...f.item, status: 'completed', exitCode: 0 },
        },
      });

    try {
      await f.emit(f.started, f.output(f.marker));
      await f.register('claude', true);
      const { report, prototype } = await stageReviewReceipt(f, root);
      const commands = f.session.commands!;
      commands.switching = () => false;
      stopCommands(f.session);
      assert.equal(latest().status, 'running');

      if (end === 'exit') {
        await exited();
        await f.received(() => latest().status === 'completed');
        assert.equal(latest().report, report);
      } else if (end === 'close') {
        await f.session.close();
        assert.equal(latest().status, 'stopped');
      } else {
        const original = prototype.read;
        const reading = Promise.withResolvers<void>();

        vi.spyOn(prototype, 'read').mockImplementationOnce(async function (
          this: FileHandle,
          ...args: Parameters<FileHandle['read']>
        ) {
          reading.resolve();
          await release.promise;

          return (await Reflect.apply(original, this, args)) as Awaited<
            ReturnType<FileHandle['read']>
          >;
        });

        await exited();
        await within(reading.promise, 3000, 'receipt read');
        const deadline = performance.now() + 50;

        assert.equal(
          await within(
            commands.closeStream({ close: async () => false }, { deadline }),
            3000,
            'bounded settlement',
          ),
          true,
        );

        assert.notEqual(latest().status, 'completed');
      }
    } finally {
      release.resolve();
      await f.session.close();
    }
  });

test('a listed brew that exits while close is listing it keeps its native result, and its record is left for the parent to read', async () => {
  const f = await reportedFixture();
  let closing: Promise<void> | undefined;

  try {
    await f.emit(f.started, f.output(f.marker), turnFrame(f.params.turnId));
    assert.equal((await f.register()).kind, 'familiar-registered');
    await f.list(1, f.own);
    await f.received((e) => e.type === 'command');
    closing = f.session.close();
    await f.written('list-2.json');

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'completed', exitCode: 0 },
      },
    });

    // the list still shows the record it read before the exit was published
    await f.list(2, f.own);
    await closing;
    assert.deepEqual(await terminateRequests(f.cwd), []);

    assert.deepEqual(
      f.events.flatMap((e) => (e.type === 'command' ? [e.command.status] : [])),
      ['running', 'completed'],
    );
  } finally {
    await f.list(1, f.own);
    await f.list(2, f.own);
    await (closing ?? f.session.close());
  }
});

test('a listed brew names every familiar it launched, reports its own exit once and leaves an unrelated background command visible', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = await reportedFixture();
  const earlier = randomUUID();
  const startedAt = Date.now();
  const unlisted = { description: f.item.command };

  const review = {
    id: 'native-thread/review-command',
    description: 'review',
    startedAt,
    unlisted,
  };

  const server = {
    id: 'native-thread/unrelated',
    description: 'server',
    startedAt,
    unlisted,
  };

  const later = `claude-familiar/${f.run}`;

  const hosting = {
    ...review,
    familiars: [`codex-familiar/${earlier}`, later],
  };

  try {
    await f.emit(
      f.started,
      {
        method: 'item/started',
        params: {
          ...f.params,
          item: { ...f.item, id: 'unrelated', processId: '99' },
        },
      },
      turnFrame(f.params.turnId),
    );

    await f.list(1, f.own, {
      itemId: 'unrelated',
      processId: '99',
      command: 'server',
    });

    await f.received(
      () => f.events.filter((e) => e.type === 'command').length === 2,
    );

    await f.emit(f.output(`${f.marker.replace(f.run, earlier)}${f.marker}`));
    // the later marker registers first, and the earlier one is still named once it registers
    await f.register();

    await f.session.familiar!.report(
      {
        kind: 'familiar-register',
        run: earlier,
        name: 'earlier review',
        runtime: 'codex',
      },
      Date.now() + 5000,
    );

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'completed', exitCode: 0 },
      },
    });

    await f.session.close();

    assert.deepEqual(
      f.events.flatMap((e) => (e.type === 'command' ? [e.command] : [])),
      [
        { ...review, status: 'running' },
        { ...server, status: 'running' },
        { ...review, status: 'running', familiars: [later] },
        { ...hosting, status: 'running' },
        { ...hosting, status: 'completed' },
        { ...server, status: 'stopped' },
      ],
    );
  } finally {
    await f.session.close();
  }
});

test('one native command registers each familiar whose marker appears in its output', async () => {
  const f = await reportedFixture();
  const second = randomUUID();

  try {
    await f.emit(f.started, f.output(f.marker));
    assert.equal((await f.register()).kind, 'familiar-registered');

    await f.emit(
      f.output(
        `WITCH_FAMILIAR ${JSON.stringify({ version: 1, conversation: f.binding.conversation, activation: f.binding.activation, run: second })}\n${f.marker}`,
      ),
    );

    assert.equal(
      (
        await f.session.familiar!.report(
          {
            kind: 'familiar-register',
            run: second,
            name: 'second review',
            runtime: 'codex',
          },
          Date.now() + 5000,
        )
      ).kind,
      'familiar-registered',
    );

    await f.list(1, f.own);

    // a -1 whose record Codex still lists, as when its exec-server stream closes first
    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'failed', exitCode: -1 },
      },
    });

    await f.written('terminated.jsonl');
    await f.session.close();

    assert.deepEqual(await terminateRequests(f.cwd), [
      { threadId: 'native-thread', processId: '42' },
    ]);

    assert.deepEqual(
      f.familiarEvents().map(({ name, status }) => [name, status]),
      [
        ['plan review', 'running'],
        ['second review', 'running'],
        ['plan review', 'failed'],
        ['second review', 'failed'],
      ],
    );
  } finally {
    await f.session.close();
  }
});

async function childFamiliar() {
  const f = await reportedFixture();
  onTestFinished(() => f.session.close());
  const threadId = 'child-thread';
  const params = { ...f.params, threadId };

  await f.emit(
    turnFrame(params.turnId, 'inProgress', threadId),
    { method: 'item/started', params: { ...params, item: f.item } },
    f.output(f.marker, threadId),
  );

  assert.equal((await f.register()).kind, 'familiar-registered');

  return {
    ...f,
    fail: (exitCode: number) =>
      f.emit({
        method: 'item/completed',
        params: {
          ...params,
          item: { ...f.item, status: 'failed', exitCode },
        },
      }),
    unload: () =>
      f.emit({
        method: 'thread/status/changed',
        params: { threadId, status: { type: 'notLoaded' } },
      }),
  };
}

test('known child-thread command deltas can register a nested reviewer without projecting its output into the main transcript', async () => {
  const f = await childFamiliar();
  assert.equal(f.familiarEvents()[0]!.parent, 'child-thread');

  assert.equal(
    f.events.some((e) => e.type === 'tool' && e.id === f.item.id),
    false,
  );

  await f.fail(137);
  await f.received(() => f.familiarEvents().at(-1)?.status === 'failed');
  assert.equal(f.familiarEvents()[0]!.status, 'running');
});

test('a child unload stops its familiar but keeps the final report and skips terminal lookup at close', async () => {
  const f = await childFamiliar();
  await f.unload();
  assert.equal(f.familiarEvents().at(-1)?.status, 'stopped');

  await f.session.familiar!.report(
    {
      kind: 'familiar-update',
      run: f.run,
      sequence: 0,
      progress: { status: 'completed', report: 'done' },
    },
    Date.now() + 5000,
  );

  assert.equal(f.familiarEvents().at(-1)?.report, 'done');
  await f.list(1);
  await f.session.close();
  assert.deepEqual(await listRequests(f.cwd), []);
});

test('a buffered -1 exit after child unload cannot revive a terminal during close', async () => {
  const f = await childFamiliar();
  const closing = f.session.close();
  await f.written('list-1.json');
  await f.unload();
  await f.fail(-1);
  await f.list(1, f.own);
  await closing;
  assert.deepEqual(await terminateRequests(f.cwd), []);
  assert.equal(f.familiarEvents().at(-1)?.status, 'stopped');
});

test("a Codex session's Codex familiar forwards its requests, which an answer or the familiar's end resolves", async () => {
  const f = await reportedFixture();

  const request = (id: string) => ({
    id,
    kind: 'approval' as const,
    title: 'Create a file',
    detail: 'touch ok.txt',
  });

  const report = (
    action:
      | { kind: 'familiar-request'; request: ReturnType<typeof request> }
      | { kind: 'familiar-request-poll'; id: string },
  ) => f.session.familiar!.report({ ...action, run: f.run }, Date.now() + 5000);

  try {
    await f.emit(f.started, f.output(f.marker));
    assert.equal((await f.register('codex')).kind, 'familiar-registered');
    assert.equal(f.familiarEvents()[0]!.id, `codex-familiar/${f.run}`);
    assert.equal(f.familiarEvents()[0]!.runtime, 'codex');

    assert.deepEqual(
      await report({ kind: 'familiar-request', request: request('first') }),
      { kind: 'familiar-request-pending' },
    );

    const shown = `familiar/${f.run}/first`;

    assert.ok(
      f.events.some(
        (event) => event.type === 'request' && event.request.id === shown,
      ),
    );

    f.session.respond(shown, { decision: 'accept' });

    assert.deepEqual(
      await report({ kind: 'familiar-request-poll', id: 'first' }),
      {
        kind: 'familiar-response',
        response: { decision: 'accept' },
      },
    );

    await report({ kind: 'familiar-request', request: request('second') });

    await f.emit({
      method: 'item/completed',
      params: {
        ...f.params,
        item: { ...f.item, status: 'completed', exitCode: 0 },
      },
    });

    await f.received(
      (event) =>
        event.type === 'request-resolved' &&
        event.id === `familiar/${f.run}/second`,
    );
  } finally {
    await f.session.close();
  }
});
