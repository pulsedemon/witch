import assert from 'node:assert/strict';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type {
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { quote } from '../../src/shell.js';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import { launch } from '../fixtures/plan-review-launch.js';
import {
  gone,
  hostLossBound,
  hostPollHook,
  standInHost,
} from '../fixtures/stand-in-host.js';
import { eventually, exists, within } from '../fixtures/within.js';

/** a Claude familiar registered with a stand-in host whose mailbox holds every progress update unanswered. */
async function heldClaude(mode: string, openStdin = false) {
  const host = await standInHost();

  const f = await claudeFamiliar(
    mode,
    async (request: ControlRequest): Promise<ControlOutcome> => {
      await host.answer(request, request.action.kind === 'familiar-update');

      return request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', host: host.pid }
        : { kind: 'familiar-updated' };
    },
    undefined,
    [],
    { preload: hostPollHook, openStdin },
  );

  let claude: number | undefined;

  return {
    host,
    f,
    report: () => readFile(join(f.root, 'report.txt'), 'utf8'),
    /** Claude's pid once it runs gated, its first progress update unanswered. */
    running: async (signal: AbortSignal) => {
      await f.ready();
      claude = (await f.launch()).pid;
      await host.held('familiar-update', signal);

      return claude;
    },
    /** kills the host and runs the wrapper's host check, then the wrapper's exit code. */
    lose: async () => {
      await host.kill();
      f.child.kill('SIGUSR2');

      return within(f.closed, hostLossBound, 'wrapper exit after host loss');
    },
    close: async () => {
      host.release();

      if (claude !== undefined && !gone(claude))
        process.kill(claude, 'SIGKILL');

      await f.close();
    },
  };
}

test('a Claude familiar whose Witch exits stops Claude and exits with the reason, though its report goes unanswered', async ({
  signal,
}) => {
  const run = await heldClaude('gated');

  try {
    const claude = await run.running(signal);
    assert.equal(await run.lose(), 1);
    assert.match(await run.report(), /Witch exited/);
    assert.ok(gone(claude));
  } finally {
    await run.close();
  }
});

test('a stopped Claude familiar whose stop report waits on a mailbox exits once its Witch is gone', async ({
  signal,
}) => {
  const run = await heldClaude('gated');

  try {
    const claude = await run.running(signal);
    run.f.child.kill('SIGTERM');
    await eventually(signal, 'Claude stopped', () => gone(claude));
    assert.equal(await run.lose(), 130);
  } finally {
    await run.close();
  }
});

test('a Claude familiar whose Witch exits while it reads its prompt stops reading and exits with the reason', async ({
  signal,
}) => {
  const run = await heldClaude('success', true);

  try {
    await eventually(signal, 'the host watch', () =>
      exists(join(run.f.root, 'host-watched')),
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
    assert.equal(await within(f.closed, 20_000, 'wrapper exit'), 0);
  } finally {
    await f.close();
  }
});

for (const runtime of ['claude', 'opencode'] as const)
  test(`a ${runtime} plan reviewer whose Witch exits stops its native run and records the reason`, async (t) => {
    const review = await launch(t, runtime, 'host-lost');
    const witch = review.witch!;

    const started = join(
      review.checkout,
      runtime === 'claude' ? 'started' : 'opencode-launch.json',
    );

    await eventually(t.signal, 'the native run', () => exists(started));
    await witch.held('familiar-update', t.signal);
    const text = await readFile(started, 'utf8');

    const native =
      runtime === 'claude'
        ? Number(text)
        : (JSON.parse(text) as { pid: number }).pid;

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
      assert.ok(gone(native));
    } finally {
      if (!gone(native)) process.kill(native, 'SIGKILL');
    }
  });
