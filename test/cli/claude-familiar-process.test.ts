import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import type { ControlOutcome } from '../../src/persistence/control.js';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import {
  cliDeadlineHook,
  shortControlWindow,
} from '../fixtures/cli-deadline.js';
import { scratch } from '../fixtures/scratch.js';
import { eventually, until, within } from '../fixtures/within.js';

type Process = Extract<FamiliarAction, { kind: 'familiar-process' }>;

const shortWindow = ['--import', cliDeadlineHook('control-window')];

/** a host that offers process reports and answers each one with `answer`. */
const offering =
  (answer: (action: Process) => Promise<ControlOutcome> | ControlOutcome) =>
  async (request: { action: FamiliarAction | { kind: string } }) => {
    const { action } = request as { action: FamiliarAction };

    if (action.kind === 'familiar-register')
      return {
        kind: 'familiar-registered' as const,
        processReport: true as const,
      };

    if (action.kind === 'familiar-process') return answer(action);

    return { kind: 'familiar-updated' as const };
  };

const reports = (requests: { action: { kind: string } }[]) =>
  requests.flatMap(({ action }) =>
    action.kind === 'familiar-process' ? [action as Process] : [],
  );

const nativePid = async (root: string) =>
  Number(await readFile(join(root, 'started'), 'utf8'));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** the stand-in records its launch file once it has read its expected input frames or its input ends, prompt or not, so a complete record counts only with a prompt; a record still being written counts as sent, since the stand-in already has its input. */
const promptSent = (root: string) =>
  readFile(join(root, 'launched.json'), 'utf8').then(
    (text) => {
      try {
        return (JSON.parse(text) as { prompt?: unknown }).prompt !== undefined;
      } catch {
        return true;
      }
    },
    (error: unknown) => {
      // another failure, such as running out of descriptors, can't show the prompt is absent
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;

      throw error;
    },
  );

test('a Claude wrapper reports its own and its native child’s pids and sends the prompt only once Witch accepts them', async () => {
  let root = '';
  // whether the native child had its prompt at each poll, the accepting one included
  const sent: (boolean | undefined)[] = [];

  const f = await claudeFamiliar(
    'success',
    offering(async () => {
      sent.push(root ? await promptSent(root) : undefined);

      return sent.length < 3
        ? { kind: 'familiar-pending' }
        : { kind: 'familiar-updated' };
    }),
  );

  root = f.root;

  try {
    assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 0);
    const [report, ...repeats] = reports(f.requests);
    assert.ok(report);
    assert.equal(report.wrapper, f.child.pid);
    assert.equal(report.child, await nativePid(f.root));

    assert.ok(
      repeats.every(
        (r) => r.wrapper === report.wrapper && r.child === report.child,
      ),
    );

    assert.deepEqual(sent, [false, false, false]);
    assert.ok(await promptSent(f.root));
  } finally {
    await f.close();
  }
});

test(
  'a process report Witch keeps answering pending for longer than one control window still sends the prompt once accepted',
  {
    timeout: shortControlWindow + 30_000,
  },
  async () => {
    let first: number | undefined;

    const f = await claudeFamiliar(
      'success',
      offering(() => {
        first ??= performance.now();

        return performance.now() - first < shortControlWindow + 1000
          ? { kind: 'familiar-pending' }
          : { kind: 'familiar-updated' };
      }),
      undefined,
      [],
      { preload: shortWindow },
    );

    try {
      assert.equal(await f.closed, 0);
      assert.equal(f.updates().at(-1)?.progress.status, 'completed');
      assert.ok(await promptSent(f.root));
    } finally {
      await f.close();
    }
  },
);

/** a wrapper preload that holds each process report's inbox removal, logging each held path, whether its report's validation had already run and whether its window timer was already cleared (`_destroyed` is Node's own flag on a cleared timer), then ends the removal bound at once and moves `performance.now()` on by the bound, as if the wait had passed. */
async function stalledReportCleanup() {
  const root = await scratch('witch-stalled-cleanup-');
  const log = join(root, 'stalls.jsonl');
  const hook = join(root, 'stalled-cleanup.mjs');

  await writeFile(
    hook,
    `import { appendFileSync, promises, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
const rm = promises.rm;
const delay = timers.setTimeout;
const now = performance.now.bind(performance);
let skipped = 0;
let holding = false;
promises.rm = async (path, ...rest) => {
  let report = false;
  // only the published request; a failed publication's temporary file still gets cleaned up
  if (String(path).endsWith('.json'))
    try {
      report = JSON.parse(readFileSync(path, 'utf8')).action?.kind === 'familiar-process';
    } catch {}
  if (report) {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ path, validated: globalThis.reportValidated === true, cleared: globalThis.reportTimer?._destroyed === true }) + '\\n');
    globalThis.reportValidated = false;
    globalThis.reportTimer = undefined;
    holding = true;
    await new Promise(() => {});
  }
  return rm(path, ...rest);
};
// the removal bound is the control path's only unreferenced delay
timers.setTimeout = (ms, value, options) => {
  if (!holding || options?.ref !== false) return delay(ms, value, options);
  holding = false;
  return new Promise((resolve) => setImmediate(() => {
    skipped += ms;
    resolve(value);
  }));
};
performance.now = () => now() + skipped;
syncBuiltinESMExports();
`,
  );

  const stalls = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            path: string;
            validated: boolean;
            cleared: boolean;
          },
      );

  return { preload: ['--import', hook], stalls };
}

for (const first of ['familiar-updated', 'familiar-pending'] as const)
  test(`a process report whose ${first === 'familiar-updated' ? 'acceptance' : 'pending reply'} is validated just before the cutoff counts though its mailbox cleanup runs past it`, async () => {
    const { preload, stalls } = await stalledReportCleanup();
    let polls = 0;

    const f = await claudeFamiliar(
      'success',
      async (request) => {
        const { action } = request as { action: FamiliarAction };

        if (action.kind === 'familiar-register')
          return { kind: 'familiar-registered', processReport: true };

        if (action.kind !== 'familiar-process')
          return { kind: 'familiar-updated' };

        if (++polls > 1) return { kind: 'familiar-updated' };

        return { kind: first };
      },
      undefined,
      [],
      {
        // the cutoff falls just after validation, and the held cleanup runs past it
        preload: [
          ...preload,
          '--import',
          cliDeadlineHook('validated-cutoff'),
          // only a pending reply reaches the retry wait
          ...(first === 'familiar-pending'
            ? ['--import', cliDeadlineHook('pending-retry')]
            : []),
        ],
      },
    );

    try {
      assert.equal(await f.closed, 0, f.output().stderr);
      assert.equal(f.updates().at(-1)?.progress.status, 'completed');
      assert.ok(await promptSent(f.root));

      const report = f.requests.find(
        ({ action }) => action.kind === 'familiar-process',
      )!;

      const stall = (await stalls()).find(
        ({ path }) => basename(path) === `${report.id}.json`,
      );

      assert.ok(stall, 'the first poll held its cleanup');
      // a pending reply polls again; an accepted one doesn't
      assert.equal(polls, first === 'familiar-pending' ? 2 : 1);

      assert.ok(
        (await stalls()).every(({ validated }) => validated),
        'a removal was held before its report validated',
      );

      // otherwise the window timer could fire during the held cleanup
      assert.ok(
        (await stalls()).every(({ cleared }) => cleared),
        'a removal was held before validation cleared its window timer',
      );
    } finally {
      await f.close();
    }
  });

test(
  'a poll Witch leaves unanswered after a pending reply fails the familiar within its window, stops the native child and never sends the prompt',
  {
    timeout: shortControlWindow + 30_000,
  },
  async ({ signal }) => {
    let polls = 0;
    let stoppedAfter: number | undefined;

    const f = await claudeFamiliar(
      'success',
      offering(async ({ child }) => {
        if (++polls === 1) return { kind: 'familiar-pending' };

        // the host answers one request at a time, so this reply waits only until the wrapper has given up
        const silent = performance.now();

        await eventually(
          signal,
          'the native child stopped',
          () => !alive(child),
        );

        stoppedAfter = performance.now() - silent;

        return { kind: 'familiar-pending' };
      }),
      undefined,
      [],
      { preload: shortWindow },
    );

    try {
      assert.equal(await f.closed, 1);
      assert.ok(stoppedAfter! < shortControlWindow + 10_000);
      const terminal = f.updates().at(-1);
      assert.equal(terminal?.progress.status, 'failed');
      assert.match(terminal.progress.report ?? '', /did not accept it within/);
      assert.equal(await promptSent(f.root), false);
    } finally {
      await f.close();
    }
  },
);

test('a refused process report fails the familiar, stops its native child and never sends the prompt', async () => {
  const f = await claudeFamiliar(
    'success',
    offering(() => {
      throw new Error(
        'The reported native process is not the wrapper’s child.',
      );
    }),
  );

  try {
    assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 1);
    const terminal = f.updates().at(-1);
    assert.equal(terminal?.progress.status, 'failed');
    assert.match(terminal.progress.report ?? '', /process report/);
    assert.equal(await promptSent(f.root), false);
  } finally {
    await f.close();
  }
});

test('a wrapper stopped while its process report is still pending settles stopped and exits without sending the prompt', async () => {
  const f = await claudeFamiliar(
    'success',
    offering(() => ({ kind: 'familiar-pending' })),
  );

  try {
    await until(
      'a pending process report',
      () => reports(f.requests).length >= 2,
    );

    const started = performance.now();
    f.child.kill('SIGTERM');
    assert.equal(await within(f.closed, 15_000, 'wrapper exit'), 130);
    assert.ok(performance.now() - started < 15_000);
    assert.equal(f.updates().at(-1)?.progress.status, 'stopped');
    assert.equal(await promptSent(f.root), false);
  } finally {
    await f.close();
  }
});

test('a wrapper whose host offers no process reports sends none and dispatches its prompt as before', async () => {
  const f = await claudeFamiliar('success');

  try {
    assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 0);
    assert.deepEqual(reports(f.requests), []);
    assert.ok(await promptSent(f.root));
  } finally {
    await f.close();
  }
});
