import assert from 'node:assert/strict';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { ProcessIdentity } from '../../src/core/state.js';
import type {
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { identifyProcess, runs } from '../../src/persistence/process.js';
import { quote } from '../../src/shell.js';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import { launch } from '../fixtures/plan-review-launch.js';
import { killRecorded } from '../fixtures/processes.js';
import {
  hostLossBound,
  hostPollHook,
  standInHost,
} from '../fixtures/stand-in-host.js';
import { testWait } from '../fixtures/probe-clock.js';
import { exists, within, written } from '../fixtures/within.js';

/** the prompt stays open on stdin, or the host holds the selected update unanswered. */
async function heldClaude(hold: 'prompt' | 'running' | 'stopped') {
  const host = await standInHost();
  const openStdin = hold === 'prompt';

  const f = await claudeFamiliar(
    openStdin ? 'success' : 'gated',
    async (request: ControlRequest): Promise<ControlOutcome> => {
      await host.answer(
        request,
        request.action.kind === 'familiar-update' &&
          request.action.progress.status === hold,
      );

      return request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', host: host.pid }
        : { kind: 'familiar-updated' };
    },
    undefined,
    [],
    { preload: hostPollHook, openStdin },
  );

  let claude: ProcessIdentity | undefined;

  return {
    host,
    f,
    report: () => readFile(join(f.root, 'report.txt'), 'utf8'),
    running: async () => {
      await f.ready();
      claude = await identifyProcess((await f.launch()).pid);
      assert.ok(claude);

      return claude;
    },
    /** kills the host, triggers the wrapper's host check and returns the wrapper's exit code. */
    lose: async () => {
      await host.kill();
      f.child.kill('SIGUSR2');

      return within(f.closed, hostLossBound, 'wrapper exit after host loss');
    },
    close: async () => {
      host.release();
      await killRecorded(claude).finally(() => f.close());
    },
  };
}

test('a Claude familiar whose Witch exits stops Claude and exits with the reason, though its report goes unanswered', async ({
  signal,
}) => {
  const run = await heldClaude('running');

  try {
    const claude = await run.running();
    await run.host.held('familiar-update', signal);
    assert.equal(await run.lose(), 1);
    assert.match(await run.report(), /Witch exited/);
    assert.equal(await runs(claude), false);
  } finally {
    await run.close();
  }
});

test('a stopped Claude familiar whose stop report waits on a mailbox exits once its Witch is gone', async ({
  signal,
}) => {
  const run = await heldClaude('stopped');

  try {
    const claude = await run.running();
    run.f.child.kill('SIGTERM');
    await run.host.held('familiar-update', signal);
    assert.equal(run.f.updates().at(-1)!.progress.status, 'stopped');
    assert.equal(await runs(claude), false);
    assert.equal(await run.lose(), 130);
  } finally {
    await run.close();
  }
});

test('a Claude familiar whose Witch exits while it reads its prompt stops reading and exits with the reason', async ({
  signal,
}) => {
  const run = await heldClaude('prompt');

  try {
    const watched = join(run.f.root, 'host-watched');
    await writeFile(watched, '', { flag: 'a' });

    await written(
      watched,
      async () => (await readFile(watched, 'utf8')) === 'ready',
      signal,
    );

    assert.equal(await run.lose(), 1);
    assert.match(await run.report(), /Witch exited/);
    assert.equal(await exists(join(run.f.root, 'started')), false);
  } finally {
    await run.close();
  }
});

test("a watched Claude familiar whose stderr reader closes keeps draining Claude's stderr, so Claude finishes", async () => {
  const f = await claudeFamiliar(
    'success',
    async (request) =>
      request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', host: process.pid }
        : { kind: 'familiar-updated' },
    undefined,
    [],
    { openStdin: true },
  );

  try {
    // the wrapper launches Claude only once stdin ends, so this stand-in floods a full pipe buffer to stderr first
    const claude = join(f.root, 'bin/claude');
    const task = join(f.root, 'bin/claude-task.mjs');
    await rename(claude, task);

    await writeFile(
      claude,
      `#!/bin/sh\nhead -c 262144 /dev/zero >&2\nexec ${quote(process.execPath)} ${quote(task)} "$@"\n`,
    );

    await chmod(claude, 0o700);
    f.child.stderr.destroy();
    f.child.stdin.end();
    assert.equal(await testWait(f.closed, 'wrapper exit', 20_000), 0);
  } finally {
    await f.close();
  }
});

for (const runtime of ['claude', 'opencode'] as const)
  test(`the ${runtime} plan reviewer stops its native run and reports that Witch exited`, async (t) => {
    const review = await launch(t, runtime, 'host-lost');
    const witch = review.witch!;

    const started = join(
      review.checkout,
      runtime === 'claude' ? 'started' : 'opencode-launch.json',
    );

    // the held first update carries the review digests, sent before the native run starts
    await witch.held('familiar-update', t.signal);
    // a macOS directory watch can miss the pid write while the watch starts up.
    await writeFile(started, '', { flag: 'a' });

    const read = async () => {
      const text = await readFile(started, 'utf8');

      try {
        return runtime === 'claude'
          ? Number(text) || undefined
          : (JSON.parse(text) as { pid: number }).pid;
      } catch {
        return undefined;
      }
    };

    await written(started, async () => !!(await read()), t.signal);
    const pid = (await read())!;
    const native = await identifyProcess(pid);
    assert.ok(native);

    try {
      await witch.kill();
      review.child.kill('SIGUSR2');

      const receipt = await within(
        review.outcome(1),
        hostLossBound,
        'plan reviewer exit after host loss',
      );

      assert.equal(receipt.status, 'failed');
      assert.match(receipt.reason, /Witch exited/);
      assert.equal(await runs(native), false);
    } finally {
      await killRecorded(native);
    }
  });
