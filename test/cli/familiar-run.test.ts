import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  callFamiliar,
  closeReport,
  FamiliarReports,
  finishFamiliar,
  registerFamiliar,
  saveCheckpoint,
  settlePlanReview,
} from '../../src/cli/familiar-run.js';
import type { PlanReview } from '../../src/cli/plan-review.js';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import { controlWindow } from '../../src/persistence/control-window.js';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import { serveControlRequests } from '../fixtures/coordination.js';
import { scratch } from '../fixtures/scratch.js';
import { standInHost } from '../fixtures/stand-in-host.js';

vi.mock(import('../../src/persistence/control.js'), async (original) => {
  const actual = await original();

  return { ...actual, callControl: vi.fn(actual.callControl) };
});

test('held progress waits for release, and a terminal report still goes out while held', async () => {
  serveControlRequests();
  const directory = join(await scratch('witch-familiar-reports-'), 'control');
  const statuses: string[] = [];
  const received = Promise.withResolvers<void>();

  const host = await ControlHost.open(
    directory,
    async ({ action }) => {
      statuses.push(
        (action as { progress: { status: string } }).progress.status,
      );

      received.resolve();

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  try {
    const reports = new FamiliarReports(
      { directory, conversation: 'conversation', activation: randomUUID() },
      randomUUID(),
      () => {},
    );

    reports.hold();
    reports.push({ status: 'running', tools: 1 });
    assert.equal(vi.mocked(callControl).mock.calls.length, 0);
    assert.deepEqual(statuses, []);
    reports.release();
    await received.promise;
    reports.hold();
    reports.push({ status: 'running', tools: 2 });
    await reports.finish({ status: 'completed', tools: 2, report: 'Done.' });
    assert.deepEqual(statuses, ['running', 'completed']);
  } finally {
    await host.close();
  }
});

for (const failure of [undefined, 'opencode failed.'])
  test(`a reporting failure the wrapper didn't record is named in the saved report even when the answer quotes it, with ${failure ? 'an earlier' : 'no'} native failure`, async () => {
    serveControlRequests();
    const root = await scratch('witch-familiar-settlement-');
    const directory = join(root, 'control');

    const host = await ControlHost.open(
      directory,
      async () => ({ kind: 'error', message: 'refused' }),
      () => {},
    );

    const reportFile = join(root, 'report.txt');
    const file = await open(reportFile, 'w');
    const answer = 'The log ends: Familiar reporting failed: refused';
    const printed = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    try {
      const code = await finishFamiliar({
        file,
        review: undefined,
        reportFile,
        terminal: failure
          ? { status: 'failed', tools: 1, report: `${answer}\n\n${failure}` }
          : { status: 'completed', tools: 1, report: answer },
        answer,
        stopped: () => false,
        failure,
        reports: new FamiliarReports(
          { directory, conversation: 'conversation', activation: randomUUID() },
          randomUUID(),
          () => {},
        ),
      });

      assert.equal(code, 1);

      assert.equal(
        await readFile(reportFile, 'utf8'),
        [answer, failure, 'Familiar reporting failed: refused']
          .filter(Boolean)
          .join('\n\n'),
      );
    } finally {
      printed.mockRestore();
      await file.close();
      await host.close();
    }
  });

test('Claude prints both failures when saving the report stalls and Witch rejects the update', async ({
  onTestFinished,
}) => {
  const hook = join(await scratch('witch-stalled-report-'), 'stall.mjs');

  await files.writeFile(
    hook,
    `import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
const open = files.open;
files.open = async (...args) => {
  const file = await open(...args);
  if (args[0] === join(process.cwd(), 'report.txt'))
    file.write = () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      queueMicrotask(() => {
        mock.timers.runAll();
        mock.timers.reset();
      });
      return new Promise(() => {});
    };
  return file;
};
syncBuiltinESMExports();
`,
  );

  const f = await claudeFamiliar(
    'success',
    async ({ action }) => {
      if (action.kind === 'familiar-register')
        return { kind: 'familiar-registered' };

      if (
        action.kind === 'familiar-update' &&
        action.progress.status !== 'running'
      )
        return { kind: 'error', message: 'publish error' };

      return { kind: 'familiar-updated' };
    },
    undefined,
    [],
    { preload: ['--import', hook] },
  );

  onTestFinished(f.close);
  assert.equal(await f.closed, 1, f.output().stderr);
  const { stdout } = f.output();

  assert.match(
    stdout,
    /Saving the final report timed out\.\s+Familiar reporting failed: publish error/,
  );

  assert.doesNotMatch(stdout, /Saved report:/);
});

/** `FamiliarReports.watch` adds process-wide stream error listeners; returns a function that removes the ones added since. */
function keepStreamListeners() {
  const streams = [process.stdout, process.stderr];
  const before = streams.map((stream) => stream.listeners('error'));

  return () =>
    streams.forEach((stream, i) => {
      for (const listener of stream.listeners('error'))
        if (!before[i]!.includes(listener))
          stream.off('error', listener as (error: Error) => void);
    });
}

test('a terminal report Witch acknowledged stands when the host exit is detected after its reply validates', async () => {
  serveControlRequests();
  const directory = join(await scratch('witch-familiar-reports-'), 'control');
  const witch = await standInHost();
  await witch.kill();

  const host = await ControlHost.open(
    directory,
    async () => ({ kind: 'familiar-updated' }),
    () => {},
  );

  const failures: Error[] = [];
  const restoreListeners = keepStreamListeners();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  const { callControl: actual } = await vi.importActual<{
    callControl: typeof callControl;
  }>('../../src/persistence/control.js');

  // the host check runs once the reply passes validation, before the cleanup that precedes callControl's return
  vi.mocked(callControl).mockImplementationOnce(
    (binding, action, deadline, signal, arbitrated, validated, bounded) =>
      actual(
        binding,
        action,
        deadline,
        signal,
        arbitrated,
        () => {
          validated?.();
          vi.advanceTimersByTime(1000);
        },
        bounded,
      ),
  );

  try {
    const reports = new FamiliarReports(
      { directory, conversation: 'conversation', activation: randomUUID() },
      randomUUID(),
      (error) => failures.push(error),
    );

    reports.watch(witch.pid);
    await reports.finish({ status: 'completed', tools: 1, report: 'Done.' });
    assert.deepEqual(failures, []);
    assert.equal(reports.error, undefined);

    // the host loss did register, failing the next exchange
    await assert.rejects(
      reports.whileHostRuns(() => new Promise(() => {})),
      /Witch exited/,
    );
  } finally {
    restoreListeners();
    vi.useRealTimers();
    await host.close();
  }
});

test("a lost host fails reporting once, and its error outlasts the abandoned update's own failure", async ({
  signal,
}) => {
  serveControlRequests();
  const directory = join(await scratch('witch-familiar-reports-'), 'control');
  const witch = await standInHost();

  const host = await ControlHost.open(
    directory,
    async (request) => {
      await witch.answer(request, true);

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  const failures: Error[] = [];
  const restoreListeners = keepStreamListeners();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  try {
    const reports = new FamiliarReports(
      { directory, conversation: 'conversation', activation: randomUUID() },
      randomUUID(),
      (error) => failures.push(error),
    );

    reports.watch(witch.pid);
    reports.push({ status: 'running', tools: 1 });
    await witch.held('familiar-update', signal);
    await witch.kill();
    vi.advanceTimersByTime(1000);

    await assert.rejects(
      reports.finish({ status: 'completed', tools: 1, report: 'Done.' }),
      /Witch exited/,
    );

    assert.deepEqual(failures, [reports.error]);
    assert.match(reports.error!.message, /Witch exited/);
  } finally {
    restoreListeners();
    vi.useRealTimers();
    witch.release();
    await host.close();
  }
});

async function stallReply() {
  const directory = await scratch('witch-reply-');
  await mkdir(join(directory, 'inbox'));
  await mkdir(join(directory, 'replies'));
  const reading = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

  vi.spyOn(files, 'readFile').mockImplementation((...args) => {
    if (!String(args[0]).startsWith(join(directory, 'replies')))
      return readFile(...args);

    reading.resolve();

    return new Promise<never>(() => {});
  });

  return {
    binding: { directory, conversation: 'owner', activation: randomUUID() },
    reading: reading.promise,
  };
}

for (const cause of ['stop', 'deadline'] as const)
  test(`a registration waiting on a stalled mailbox read ends on ${cause}`, async () => {
    const { binding, reading } = await stallReply();
    const handlers = new Set(process.listeners('SIGTERM'));
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    let stopped = false;

    const result = registerFamiliar(
      binding,
      randomUUID(),
      'sample',
      'codex',
      () => stopped,
    ).catch((error: unknown) => error);

    await reading;

    if (cause === 'stop') {
      stopped = true;

      for (const listener of process.listeners('SIGTERM'))
        if (!handlers.has(listener)) listener('SIGTERM');

      await vi.advanceTimersByTimeAsync(0);
    } else await vi.advanceTimersByTimeAsync(controlWindow);

    const error = await Promise.race([result, Promise.resolve('waiting')]);
    assert.ok(error instanceof Error, String(error));

    assert.equal(
      error.message,
      stopped
        ? 'Familiar stopped before launch.'
        : 'Familiar registration timed out.',
    );

    assert.deepEqual(new Set(process.listeners('SIGTERM')), handlers);
  });

for (const phase of ['registered', 'pending', 'stop'] as const)
  test(`registration keeps its ${phase} outcome when mailbox cleanup crosses the deadline`, async () => {
    const handlers = new Set(process.listeners('SIGTERM'));
    const cleaning = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const control = vi.mocked(callControl);
    control.mockClear();

    control.mockImplementationOnce(
      async (_binding, _action, _deadline, _signal, _arbitrated, validated) => {
        validated?.();
        cleaning.resolve();
        await release.promise;

        return {
          id: randomUUID(),
          kind:
            phase === 'pending' ? 'familiar-pending' : 'familiar-registered',
        };
      },
    );

    const registration = registerFamiliar(
      { directory: '/unused', conversation: 'owner', activation: randomUUID() },
      randomUUID(),
      'sample',
      'codex',
      () => false,
    ).then(
      (reply) => reply.kind,
      (error: Error) => error.message,
    );

    await cleaning.promise;
    await vi.advanceTimersByTimeAsync(controlWindow);

    try {
      if (phase === 'stop') {
        for (const listener of process.listeners('SIGTERM'))
          if (!handlers.has(listener)) listener('SIGTERM');
      } else release.resolve();

      await vi.advanceTimersByTimeAsync(0);

      assert.equal(
        await Promise.race([registration, Promise.resolve('waiting')]),
        {
          registered: 'familiar-registered',
          pending: 'Familiar registration timed out.',
          stop: 'Familiar stopped before launch.',
        }[phase],
      );

      assert.equal(control.mock.calls.length, 1);
      assert.deepEqual(new Set(process.listeners('SIGTERM')), handlers);
    } finally {
      release.resolve();
    }
  });

test('a stalled progress read yields to the terminal report at its deadline', async () => {
  const { binding, reading } = await stallReply();
  const run = randomUUID();
  const reports = new FamiliarReports(binding, run, assert.fail);
  reports.push({ status: 'running' });
  await reading;
  const terminal = { status: 'completed' as const, report: 'Done.' };
  const control = vi.mocked(callControl);
  control.mockResolvedValueOnce({ kind: 'familiar-updated', id: randomUUID() });
  const finished = reports.finish(terminal);
  await vi.advanceTimersByTimeAsync(controlWindow);

  assert.equal(
    await Promise.race([finished, Promise.resolve('waiting')]),
    undefined,
  );

  assert.deepEqual(control.mock.calls.at(-1)![1], {
    kind: 'familiar-update',
    run,
    sequence: 1,
    progress: terminal,
  });
});

test('a stalled completion read expires once even when the wall clock moves back', async () => {
  const { binding, reading } = await stallReply();
  const failed = vi.fn();
  const reports = new FamiliarReports(binding, randomUUID(), failed);

  const result = reports
    .finish({ status: 'completed', report: 'Done.' })
    .catch((error: unknown) => error);

  await reading;
  await vi.advanceTimersByTimeAsync(3 * controlWindow - 1);
  assert.equal(failed.mock.calls.length, 0);
  vi.setSystemTime(Date.now() - 1000);
  await vi.advanceTimersByTimeAsync(1);
  const error = await Promise.race([result, Promise.resolve('waiting')]);
  assert.ok(error instanceof Error, String(error));
  assert.match(error.message, /did not reply before the deadline/);
  assert.deepEqual(failed.mock.calls, [[error]]);
});

test('request resolution expires even when the acknowledgement read never settles', async () => {
  const { binding, reading } = await stallReply();

  const result = callFamiliar(binding, {
    kind: 'familiar-request-resolved',
    run: randomUUID(),
    id: 'approval',
  }).catch((error: unknown) => error);

  await reading;
  await vi.advanceTimersByTimeAsync(controlWindow);
  const error = await Promise.race([result, Promise.resolve('waiting')]);
  assert.ok(error instanceof Error, String(error));
  assert.match(error.message, /did not reply before the deadline/);
});

test('a stopped checkpoint cannot block terminal reporting or race a second write', async (t) => {
  const root = await scratch('witch-checkpoint-');
  const reportFile = join(root, 'report.txt');
  const file = await open(reportFile, 'wx');
  t.onTestFinished(() => file.close());
  const stop = new AbortController();
  const syncing = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  vi.spyOn(file, 'sync').mockImplementationOnce(() => {
    syncing.resolve();

    return new Promise<never>(() => {});
  });

  const writing = saveCheckpoint(file, 'partial', stop.signal).catch(
    (error: unknown) => error,
  );

  await syncing.promise;
  stop.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  const error = await Promise.race([writing, Promise.resolve('waiting')]);
  assert.ok(error instanceof Error, String(error));
  assert.match(error.message, /checkpoint did not finish/);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  const reports = new FamiliarReports(
    { directory: root, conversation: 'owner', activation: randomUUID() },
    randomUUID(),
    () => {},
  );

  const publish = vi.spyOn(reports, 'finish').mockResolvedValue();

  const terminal = {
    status: 'stopped' as const,
    tools: 0,
    report: error.message,
  };

  const code = await finishFamiliar({
    file,
    reportFile,
    review: undefined,
    terminal,
    answer: '',
    stopped: () => true,
    failure: error.message,
    reports,
  });

  assert.equal(code, 130);
  assert.deepEqual(publish.mock.calls, [[terminal]]);
  assert.deepEqual(output.mock.calls, [[error.message + '\n']]);
  assert.equal(await readFile(reportFile, 'utf8'), 'partial');
});

for (const status of ['completed', 'stopped', 'failed'] as const)
  test(`a stalled final sync still publishes a ${status} familiar's outcome without a saved path`, async (t) => {
    const directory = await scratch('witch-terminal-');
    const reportFile = join(directory, 'report.txt');
    const file = await open(reportFile, 'wx');
    t.onTestFinished(() => file.close());
    const syncing = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const write = vi.spyOn(file, 'write');

    vi.spyOn(file, 'sync').mockImplementationOnce(() => {
      syncing.resolve();

      return new Promise<never>(() => {});
    });

    const reports = new FamiliarReports(
      { directory, conversation: 'owner', activation: randomUUID() },
      randomUUID(),
      () => {},
    );

    const publish = vi.spyOn(reports, 'finish').mockResolvedValue();

    const finishing = finishFamiliar({
      file,
      reportFile,
      review: undefined,
      terminal: { status, report: 'Original.', tools: 1 },
      answer: 'Answer.',
      stopped: () => status === 'stopped',
      failure: undefined,
      reports,
    });

    await syncing.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    const code = await Promise.race([finishing, Promise.resolve('waiting')]);
    assert.equal(code, status === 'stopped' ? 130 : 1);
    assert.equal(write.mock.calls.length, 1);
    const report = 'Original.\n\nSaving the final report timed out.';

    assert.deepEqual(publish.mock.calls, [
      [
        {
          status: status === 'stopped' ? 'stopped' : 'failed',
          report,
          tools: 1,
        },
      ],
    ]);

    assert.deepEqual(output.mock.calls, [[report + '\n']]);
  });

test('a stalled receipt sync cannot hold a stopped plan review open', async () => {
  const review = {
    finish: (progress: { status: string; report?: string }) => ({
      ...progress,
      report: JSON.stringify({ status: progress.status }),
    }),
    verifyReceipt: async () => {},
  } as unknown as PlanReview;

  let writes = 0;

  const file = {
    write: async (_: Buffer, __: number, length: number) => {
      writes += 1;

      return { bytesWritten: length };
    },
    truncate: async () => {},
    sync: () => new Promise<never>(() => {}),
  } as unknown as FileHandle;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    const settling = settlePlanReview(
      file,
      review,
      { status: 'failed', report: 'Native failure.', tools: 0 },
      '',
      () => true,
    ).then(
      () => 'resolved',
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(60_000);
    const settled = await Promise.race([settling, Promise.resolve('pending')]);
    assert.ok(settled instanceof Error, String(settled));
    assert.match(settled.message, /Could not save the plan review receipt/);
    // a later write, even by a retried settlement, could interleave with the stalled one
    assert.equal(writes, 1);

    await assert.rejects(
      settlePlanReview(
        file,
        review,
        { status: 'failed', tools: 0 },
        '',
        () => true,
      ),
      /still pending/,
    );

    assert.equal(writes, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('a close held by a stalled operation cannot hold the wrapper open', async () => {
  const file = {
    close: () => new Promise<never>(() => {}),
  } as unknown as FileHandle;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    let closed = false;
    void closeReport(file).then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(closed, true);
  } finally {
    vi.useRealTimers();
  }
});
