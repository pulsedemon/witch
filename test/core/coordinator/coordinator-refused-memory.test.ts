import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  exhaustion,
  continuation,
} from '../../fixtures/coordinator-exhaustion.js';
import { harness } from '../../fixtures/review-harness.js';
import { coordinationFixture } from '../../fixtures/coordination.js';
import { passThrough } from '../../fixtures/git.js';
import { until } from '../../fixtures/within.js';

for (const cause of [
  'native background activity',
  'finished brew',
  'reported brew',
  'unread input',
  'mixed memory',
] as const)
  test(`${cause} leaves notes pending on a refused user turn`, async () => {
    const { coordinator, claude } = await exhaustion();

    try {
      const { session, options } = claude.sessions.at(-1)!;

      if (cause === 'native background activity')
        Object.defineProperty(session, 'backgroundActive', { value: true });

      if (cause === 'reported brew')
        options.onEvent({
          type: 'command',
          command: {
            id: 'earlier',
            status: 'running',
            description: 'background write',
          },
        });

      vi.spyOn(session, 'send').mockImplementationOnce(async () => {
        const command = { id: 'transient', description: 'write' };

        if (cause === 'finished brew')
          options.onEvent({
            type: 'command',
            command: { ...command, status: 'running' },
          });

        await writeFile(
          join(options.memoryDirectories[1]!, 'later.md'),
          'unowned',
        );

        if (cause === 'finished brew')
          options.onEvent({
            type: 'command',
            command: { ...command, status: 'completed' },
          });

        return {
          status: 'failed',
          text: '',
          exhausted: true,
          ...(cause === 'unread input' && { inputUnread: true }),
          ...(cause === 'mixed memory' && { mixedMemory: true }),
        };
      });

      await coordinator.send('first');
      assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
      assert.match(coordinator.snapshot.recovery!.diff, /unowned/);
    } finally {
      await coordinator.close();
    }
  });

test('a snapshot failure retains the refused turn as the unfinished task', async () => {
  const { coordinator, claude, store, hook } = await exhaustion();

  try {
    await coordinator.send('Earlier success');
    const id = coordinator.snapshot.conversation!.id;

    const record = async () =>
      (await store.records()).records.find((entry) => entry.id === id)!;

    const previous = (await record()).lastTurn!.id;
    claude.exhaust = (prompt) => prompt === 'remember-port';

    hook.current = async (args, run) => {
      if (args[0] === 'write-tree') {
        hook.current = passThrough;

        throw new Error('capture failed');
      }

      return run();
    };

    await coordinator.send('remember-port');
    assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
    assert.match(coordinator.snapshot.error ?? '', /capture failed/);
    const last = (await record()).lastTurn!;
    assert.equal(last.status, 'failed');
    assert.notEqual(last.id, previous);
  } finally {
    await coordinator.close();
  }
});

for (const mode of ['manual', 'background'] as const)
  test(`a ${mode} handoff held by a source-disconnect write resumes its destination`, async () => {
    const { coordinator, claude, codex } = await exhaustion();

    try {
      await coordinator.send('first');
      const { session, options } = claude.sessions.at(-1)!;
      const close = session.close.bind(session);

      vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
        await writeFile(join(options.memoryDirectories[1]!, 'late.md'), 'late');
        await close(stop);
      });

      if (mode === 'manual')
        await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
      else {
        options.onEvent({ type: 'running', running: true });
        options.onEvent({ type: 'exhausted' });
        options.onEvent({ type: 'running', running: false });
      }

      await until(
        'late memory recovery',
        () => coordinator.snapshot.phase === 'recovery',
      );

      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      assert.equal(codex.inputs.length, 0);
      await coordinator.send('Queued during recovery');
      await coordinator.recoverMemory('accept');

      await until(
        'resumed switch',
        () =>
          coordinator.snapshot.phase === 'idle' &&
          coordinator.snapshot.conversation!.agent === 'codex' &&
          codex.inputs.at(-1)?.prompt === 'Queued during recovery',
      );

      assert.equal(
        claude.inputs.filter((input) =>
          input.prompt.includes('handoff summary'),
        ).length,
        mode === 'manual' ? 1 : 0,
      );

      assert.ok(
        !claude.inputs.some(
          (input) => input.prompt === 'Queued during recovery',
        ),
      );

      assert.deepEqual(
        codex.inputs.map((input) => input.prompt),
        mode === 'manual'
          ? ['Queued during recovery']
          : [continuation, 'Queued during recovery'],
      );
    } finally {
      await coordinator.close();
    }
  });

for (const dirty of [true, false])
  test(`Escape during the post-disconnect memory read cancels destination launch (dirty: ${dirty})`, async () => {
    const { coordinator, claude, codex, hook } = await exhaustion();
    const source = claude.sessions.at(-1)!.session;

    try {
      await coordinator.send('first');

      if (dirty) {
        const close = source.close.bind(source);

        vi.spyOn(source, 'close').mockImplementationOnce(async (stop) => {
          await writeFile(
            join(
              claude.sessions.at(-1)!.options.memoryDirectories[1]!,
              'late.md',
            ),
            'late',
          );

          await close(stop);
        });
      }

      let stopped = false;

      hook.current = async (args, run) => {
        if (!stopped && source.closed && args.includes('status')) {
          stopped = true;
          await coordinator.interrupt();
        }

        return run();
      };

      await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });

      if (dirty) {
        assert.equal(coordinator.snapshot.phase, 'recovery');
        await coordinator.recoverMemory('accept');
      }

      assert.equal(stopped, true);
      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      assert.equal(codex.sessions.length, 0);
      assert.equal(coordinator.snapshot.phase, 'idle');
    } finally {
      await coordinator.close();
    }
  });

test('a file-review handoff keeps its continuation through a late memory decision', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);
  const held = Promise.withResolvers<void>();
  h.state.hold = held.promise;
  const reviewing = h.coordinator.review('plan.md');

  try {
    await until('review dispatched', () => h.rounds.length === 1);
    const { session, options } = h.claude.sessions.at(-1)!;
    const close = session.close.bind(session);

    vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
      await writeFile(join(options.memoryDirectories[1]!, 'late.md'), 'late');
      await close(stop);
    });

    const switching = h.coordinator.selectModel({
      agent: 'codex',
      id: 'codex-model',
    });

    await until(
      'held review switch',
      () => h.coordinator.snapshot.phase === 'recovery',
    );

    assert.equal(h.codex.inputs.length, 0);
    await h.coordinator.recoverMemory('accept');
    await switching;
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
    assert.equal(h.codex.inputs.length, 1);
    assert.match(h.codex.inputs[0]!.prompt, /Do not restart the review loop/);
  } finally {
    held.resolve();
    await reviewing;
  }
});
