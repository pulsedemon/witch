import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import type {
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { controlWindow } from '../../src/persistence/control-window.js';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import {
  cliDeadlineHook,
  shortControlWindow,
} from '../fixtures/cli-deadline.js';
import { killRecorded } from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { unlessAborted, within, written } from '../fixtures/within.js';

type Process = Extract<FamiliarAction, { kind: 'familiar-process' }>;

/** a host that offers process reports and answers each one with `answer`. */
const offering =
  (
    answer: (
      request: ControlRequest,
    ) => Promise<ControlOutcome> | ControlOutcome,
  ) =>
  async (request: ControlRequest) => {
    const { action } = request;

    if (action.kind === 'familiar-register')
      return {
        kind: 'familiar-registered' as const,
        processReport: true as const,
      };

    if (action.kind === 'familiar-process') return answer(request);

    return { kind: 'familiar-updated' as const };
  };

const reports = (requests: { action: { kind: string } }[]) =>
  requests.flatMap(({ action }) =>
    action.kind === 'familiar-process' ? [action as Process] : [],
  );

const nativePid = async (root: string) =>
  Number(await readFile(join(root, 'started'), 'utf8'));

/**
 * a wrapper preload that appends, in the order the wrapper sees them, each `familiarTrace` event, a `stdin` entry for every
 * chunk written to the native child's input, whichever call site writes it, and `exited` once that child exits; `extra` adds
 * hook source with `trace` in scope and can replace `familiarTrace` to annotate events. `nativeChild` is the identity of the
 * child the wrapper actually spawned, recorded at the spawn, not the pid it reports.
 */
async function traced(extra = '') {
  const root = await scratch('witch-process-trace-');
  const log = join(root, 'trace');
  const native = join(root, 'native');
  const hook = join(root, 'trace.mjs');
  // `written` watches the file, so it exists before the wrapper starts
  await writeFile(log, '');

  await writeFile(
    hook,
    `import { appendFileSync, writeFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const trace = (event) => appendFileSync(${JSON.stringify(log)}, event + '\\n');
globalThis.familiarTrace = trace;
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  const { stdin } = child;
  if (stdin && String(args[0]).endsWith('/claude')) {
    // the identity Witch's own probe reads, while the child surely runs
    try {
      const started = childProcess
        .execFileSync('/bin/ps', ['-p', String(child.pid), '-o', 'lstart='], {
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: process.platform === 'linux' ? 'C.UTF-8' : undefined, LC_TIME: 'C', LC_NUMERIC: 'C', TZ: 'UTC' },
        })
        .trim();
      writeFileSync(${JSON.stringify(native)}, JSON.stringify({ pid: child.pid, started }));
    } catch {}
    child.once('exit', () => globalThis.familiarTrace('exited'));
    const write = stdin.write.bind(stdin);
    const end = stdin.end.bind(stdin);
    stdin.write = (chunk, ...rest) => {
      trace('stdin');
      return write(chunk, ...rest);
    };
    stdin.end = (chunk, ...rest) => {
      if (chunk != null && typeof chunk !== 'function') trace('stdin');
      return end(chunk, ...rest);
    };
  }
  return child;
};
syncBuiltinESMExports();
${extra}`,
  );

  const events = async () =>
    (await readFile(log, 'utf8')).split('\n').filter(Boolean);

  const nativeChild = () =>
    readFile(native, 'utf8').then(
      (text) => JSON.parse(text) as ProcessIdentity,
      (error: unknown) => {
        // the wrapper never spawned its child
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return undefined;

        throw error;
      },
    );

  return { preload: ['--import', hook], log, events, nativeChild };
}

/**
 * teardown Vitest awaits before the file's cleanup, even after a timeout: `release` frees whatever the host's handler waits on,
 * then the native child, if it survived, is killed and the wrapper and its host close.
 */
function cleanUp(
  f: { close: () => Promise<void> },
  {
    release,
    native,
  }: {
    release?: () => void;
    native?: () => Promise<ProcessIdentity | undefined>;
  } = {},
) {
  onTestFinished(async () => {
    release?.();

    try {
      await killRecorded(await native?.());
    } finally {
      await f.close();
    }
  });
}

/** whether every input to the native child followed the `accepting`th validated reply, which must be the last. */
const sentAfter = (events: string[], accepting: number) => {
  const validated = events.flatMap((event, index) =>
    event.startsWith('validated') ? [index] : [],
  );

  return (
    validated.length === accepting &&
    events.indexOf('stdin') > validated.at(-1)!
  );
};

/** the stand-in records its launch file once it has read its expected input frames or its input ends, prompt or not, so a record counts only with a prompt; read it after the wrapper exits, which waits for the stand-in to close. */
const promptSent = (root: string) =>
  readFile(join(root, 'launched.json'), 'utf8').then(
    (text) => (JSON.parse(text) as { prompt?: unknown }).prompt !== undefined,
    (error: unknown) => {
      // another failure, such as running out of descriptors, can't show the prompt is absent
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;

      throw error;
    },
  );

test('a Claude wrapper reports its own and its native child’s pids and sends the prompt only once Witch accepts them', async () => {
  const trace = await traced();
  let polls = 0;

  const f = await claudeFamiliar(
    'success',
    offering(() =>
      ++polls < 3 ? { kind: 'familiar-pending' } : { kind: 'familiar-updated' },
    ),
    undefined,
    [],
    {
      preload: [
        ...trace.preload,
        '--import',
        cliDeadlineHook('reply-validated'),
        '--import',
        cliDeadlineHook('pending-retry'),
      ],
    },
  );

  try {
    assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 0);
    const [report, ...repeats] = reports(f.requests);
    assert.ok(report);
    assert.equal(report.wrapper, f.child.pid);
    assert.equal(report.child, await nativePid(f.root));
    assert.equal(repeats.length, 2);

    assert.ok(
      repeats.every(
        (r) => r.wrapper === report.wrapper && r.child === report.child,
      ),
    );

    const events = await trace.events();
    assert.ok(sentAfter(events, 3), events.join(', '));
    assert.ok(await promptSent(f.root));
  } finally {
    await f.close();
  }
});

test('a process report Witch keeps answering pending for longer than one control window still sends the prompt once accepted', async () => {
  // each wait between polls moves the wrapper's clocks on by a whole shortened window and fires the timers and promise timers
  // that come due, so the later replies validate past the first poll's cutoff, mailbox deadline and any window timer still
  // armed; each jump stays below the gap the wrapper reports as a suspension
  const trace = await traced(`import timers from 'node:timers/promises';
const now = performance.now.bind(performance);
const wall = Date.now;
const arm = globalThis.setTimeout;
const cancel = globalThis.clearTimeout;
const wait = timers.setTimeout;
// each pending timer's virtual due time and how to fire it early
const armed = new Map();
let skipped = 0;
performance.now = () => now() + skipped;
Date.now = () => wall() + skipped;
globalThis.setTimeout = (callback, ms = 0, ...args) => {
  const timer = arm(() => {
    armed.delete(timer);
    callback(...args);
  }, ms);
  armed.set(timer, {
    due: performance.now() + ms,
    fire: () => {
      cancel(timer);
      callback(...args);
    },
  });
  return timer;
};
globalThis.clearTimeout = (timer) => {
  armed.delete(timer);
  cancel(timer);
};
// the real wait keeps its own abort and ref behavior; firing early abandons it
timers.setTimeout = (ms = 0, value, options) =>
  new Promise((resolve, reject) => {
    const early = new AbortController();
    const key = {};
    const signal = options?.signal ? AbortSignal.any([options.signal, early.signal]) : early.signal;
    armed.set(key, {
      due: performance.now() + ms,
      fire: () => {
        // a wait its caller already aborted rejects through the real one
        if (options?.signal?.aborted) return;
        early.abort();
        resolve(value);
      },
    });
    wait(ms, value, { ...options, signal })
      .then(resolve, (error) => {
        if (!early.signal.aborted) reject(error);
      })
      .finally(() => armed.delete(key));
  });
syncBuiltinESMExports();
// the wrapper's clock at each validated reply
globalThis.familiarTrace = (event) =>
  trace(event === 'validated' ? \`validated \${performance.now()}\` : event);
globalThis.windowRetry = () => {
  skipped += ${shortControlWindow};
  for (const [key, { due, fire }] of armed)
    if (due <= performance.now()) {
      armed.delete(key);
      fire();
    }
  return new Promise((resolve) => setImmediate(resolve));
};
`);

  let polls = 0;

  const f = await claudeFamiliar(
    'success',
    offering(() =>
      ++polls < 3 ? { kind: 'familiar-pending' } : { kind: 'familiar-updated' },
    ),
    undefined,
    [],
    {
      preload: [
        ...trace.preload,
        '--import',
        cliDeadlineHook('reply-validated'),
        '--import',
        cliDeadlineHook('window-retry'),
        '--import',
        cliDeadlineHook('control-window'),
      ],
    },
  );

  try {
    assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 0);
    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'completed');
    assert.doesNotMatch(progress.report ?? '', /suspended/);
    const events = await trace.events();
    assert.ok(sentAfter(events, 3), events.join(', '));

    const [first, , accepted] = events.flatMap((event) =>
      event.startsWith('validated ') ? [Number(event.split(' ')[1])] : [],
    );

    assert.ok(accepted! - first! > shortControlWindow, events.join(', '));
    assert.ok(await promptSent(f.root));
  } finally {
    await f.close();
  }
});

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

  // no held cleanup leaves no log
  const stalls = async () =>
    (
      await readFile(log, 'utf8').catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';

        throw error;
      })
    )
      .split('\n')
      .filter(Boolean)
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
  test(`a process report whose ${first === 'familiar-updated' ? 'acceptance' : 'pending reply'} is validated just before the cutoff counts though its mailbox cleanup runs past it`, async ({
    signal,
  }) => {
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

    cleanUp(f);
    // the runner's timeout aborts the wait, and `cleanUp` then closes the fixture
    assert.equal(await unlessAborted(f.closed, signal), 0, f.output().stderr);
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
  });

test('a poll Witch leaves unanswered after a pending reply fails the familiar within its window, stops the native child and never sends the prompt', async ({
  signal,
}) => {
  // each poll's window is a numbered token that expires only on SIGUSR2; an expired token is spent, as a fired timer is
  const trace = await traced(`const cancel = globalThis.clearTimeout;
const tokens = new WeakSet();
let armed = 0;
let latest;
globalThis.processWindow = (expire, ms) => {
  latest = { window: ++armed, expire, spent: false };
  tokens.add(latest);
  trace(\`window \${latest.window} armed \${ms}\`);
  return latest;
};
globalThis.clearTimeout = (handle) => {
  if (!tokens.has(handle)) return cancel(handle);
  if (handle.spent) return;
  handle.spent = true;
  trace(\`window \${handle.window} cleared\`);
};
process.on('SIGUSR2', () => {
  if (!latest || latest.spent) return;
  latest.spent = true;
  trace(\`window \${latest.window} expired\`);
  latest.expire();
});
// the refusal and the native child's exit carry their wall-clock times, for comparison with the mailbox deadline, and their
// monotonic times, for the time between them
globalThis.familiarTrace = (event) =>
  trace(event === 'refused' || event === 'exited' ? \`\${event} \${Date.now()} \${performance.now()}\` : event);
`);

  let polls = 0;
  // the unanswered request's mailbox deadline, past which the wrapper would give up without its window
  const unanswered = Promise.withResolvers<number>();
  const answer = Promise.withResolvers<void>();

  const f = await claudeFamiliar(
    // stays alive without its input, so only the wrapper's stop ends it
    'claude-closed-input',
    offering(async ({ deadline }) => {
      if (++polls === 1) return { kind: 'familiar-pending' };

      unanswered.resolve(deadline);
      // the host answers one request at a time, so the test holds this reply until the wrapper has given up
      await answer.promise;

      return { kind: 'familiar-pending' };
    }),
    undefined,
    [],
    {
      preload: [
        ...trace.preload,
        '--import',
        cliDeadlineHook('process-window'),
        '--import',
        cliDeadlineHook('pending-retry'),
        '--import',
        cliDeadlineHook('report-refused'),
      ],
    },
  );

  const watching = new AbortController();

  cleanUp(f, {
    release: () => {
      watching.abort();
      answer.resolve();
    },
    native: trace.nativeChild,
  });

  const deadline = await unlessAborted(
    Promise.race([
      unanswered.promise,
      f.closed.then((code) =>
        assert.fail(
          `the wrapper exited with ${code} before its second poll\n${f.output().stderr}`,
        ),
      ),
    ]),
    signal,
  );

  // the fixture's own handle, not the pid under test
  f.child.kill('SIGUSR2');

  const watched = await Promise.race([
    written(
      trace.log,
      async () =>
        (await trace.events()).some((event) => event.startsWith('exited')),
      AbortSignal.any([signal, watching.signal]),
    ),
    f.closed.then(() => false),
  ]);

  // a closure that wins the race can still follow an exit the trace already holds
  const stopped =
    watched ||
    (await trace.events()).some((event) => event.startsWith('exited'));

  assert.ok(stopped, 'the wrapper exited before its native child');
  answer.resolve();
  assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 1);
  const events = await trace.events();

  const at = (name: string, clock: 'wall' | 'monotonic') =>
    Number(
      events.find((event) => event.startsWith(`${name} `))?.split(' ')[
        clock === 'wall' ? 1 : 2
      ],
    );

  assert.deepEqual(
    events.map((event) =>
      event.replace(/^(refused|exited) [\d.]+ [\d.]+$/, '$1'),
    ),
    [
      `window 1 armed ${controlWindow}`,
      'window 1 cleared',
      `window 2 armed ${controlWindow}`,
      'window 2 expired',
      'refused',
      'exited',
    ],
  );

  // the injected expiry, not the mailbox deadline, refused the report, and the native child stopped soon after
  assert.ok(at('refused', 'wall') < deadline, events.join(', '));

  assert.ok(
    at('exited', 'monotonic') - at('refused', 'monotonic') < controlWindow / 2,
    events.join(', '),
  );

  const terminal = f.updates().at(-1);
  assert.equal(terminal?.progress.status, 'failed');
  assert.match(terminal.progress.report ?? '', /did not accept it within/);
});

test('a refused process report fails the familiar, stops its native child and never sends the prompt', async () => {
  const trace = await traced();

  const f = await claudeFamiliar(
    // stays alive without its input, so only the wrapper's stop ends it
    'claude-closed-input',
    offering(() => {
      throw new Error(
        'The reported native process is not the wrapper’s child.',
      );
    }),
    undefined,
    [],
    { preload: trace.preload },
  );

  cleanUp(f, { native: trace.nativeChild });
  assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 1);
  const terminal = f.updates().at(-1);
  assert.equal(terminal?.progress.status, 'failed');

  assert.match(
    terminal.progress.report ?? '',
    /process report: The reported native process is not the wrapper’s child\./,
  );

  assert.deepEqual(await trace.events(), ['exited']);
});

test('a wrapper stopped while its process report is still pending settles stopped and exits without sending the prompt', async ({
  signal,
}) => {
  const trace = await traced();

  const f = await claudeFamiliar(
    // stays alive without its input, so only the wrapper's stop ends it
    'claude-closed-input',
    offering(() => ({ kind: 'familiar-pending' })),
    undefined,
    [],
    {
      preload: [...trace.preload, '--import', cliDeadlineHook('pending-retry')],
    },
  );

  const watching = new AbortController();
  cleanUp(f, { release: () => watching.abort(), native: trace.nativeChild });

  await Promise.race([
    f.received(
      () => reports(f.requests).length >= 2,
      AbortSignal.any([signal, watching.signal]),
    ),
    f.closed.then((code) =>
      assert.fail(
        `the wrapper exited with ${code} before its second poll\n${f.output().stderr}`,
      ),
    ),
  ]);

  f.child.kill('SIGTERM');
  assert.equal(await within(f.closed, 15_000, 'wrapper exit'), 130);
  assert.equal(f.updates().at(-1)?.progress.status, 'stopped');
  assert.deepEqual(await trace.events(), ['exited']);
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
