import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  close,
  controlledFixture,
  turnFrame,
} from '../../fixtures/codex-adapter.js';
import { exists, settled, within } from '../../fixtures/within.js';

test('a refused Codex report is unread and an ambiguous reply stays unconfirmed', async () => {
  const { session, cwd, written, emit, reply, events } =
    await controlledFixture();

  try {
    const turn = session.send('hold');
    await written('turn-1.json');
    await emit();
    assert.equal(await session.steerReport!('owner@example.test'), 'unread');
    assert.equal(await session.steerReport!('cost $20'), 'unread');
    assert.equal(await session.steerReport!('accepted report'), 'consumed');

    const { params } = JSON.parse(
      await readFile(join(cwd, 'steer.json'), 'utf8'),
    );

    assert.deepEqual(Object.values(params.additionalContext), [
      { kind: 'untrusted', value: 'accepted report' },
    ]);

    assert.ok(!JSON.stringify(params.input).includes('accepted report'));
    assert.equal(await session.steerReport!('refused'), 'unread');
    const internalError = session.steerReport!('deferred report');

    await reply(
      1,
      { error: { code: -32603, message: 'Internal error' } },
      'steer',
    );

    assert.equal(await internalError, 'unconfirmed');

    assert.ok(
      events.some(
        (event) =>
          event.type === 'notice' && event.text.includes('Internal error'),
      ),
    );

    assert.equal(
      await session.steerReport!('exit without steer reply'),
      'unconfirmed',
    );

    await turn;
  } finally {
    await close(session, cwd);
  }
});

test('Codex leaves a report unread while turn start is unacknowledged', async () => {
  const { session, cwd, written, emit } = await controlledFixture();

  try {
    await writeFile(join(cwd, 'hold-start'), '');
    const turn = session.send('hold');
    const prompt = join(cwd, 'prompt.json');
    await written('prompt.json');
    const { id } = JSON.parse(await readFile(prompt, 'utf8')) as { id: number };
    await emit(turnFrame('older', 'inProgress'));

    assert.equal(
      await within(
        session.steerReport!('early report'),
        2000,
        'report receipt',
      ),
      'unread',
    );

    await emit(
      {
        id,
        result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } },
      },
      turnFrame(),
    );

    await turn;
    assert.equal(await exists(join(cwd, 'steer.json')), false);
  } finally {
    await close(session, cwd);
  }
});

for (const kind of ['report', 'prompt', 'tracked prompt'])
  test(`an unacknowledged Codex ${kind} expires after its turn ends without replay`, async () => {
    const { session, cwd, written, emit, reply, events } =
      await controlledFixture();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      const turn = session.send('hold');
      await written('turn-1.json');
      await emit();

      const receipt =
        kind === 'report'
          ? session.steerReport!('deferred report')
          : session.steer(
              'deferred report',
              kind === 'tracked prompt' ? { onWrite() {} } : {},
            );

      const confirmed = settled(receipt);
      await written('steer-1.json');
      await emit(turnFrame());
      assert.equal((await turn).status, 'completed');
      assert.equal(confirmed(), false);
      await vi.advanceTimersByTimeAsync(10_000);
      assert.equal(confirmed(), true);
      assert.equal(await receipt, kind === 'report' ? 'unconfirmed' : true);

      assert.ok(
        events.some(
          (event) =>
            event.type === 'notice' &&
            event.text.includes('did not acknowledge'),
        ),
      );

      await reply(1, { result: { turnId: 'turn-1' } }, 'steer');
      assert.equal(session.closed, false);
    } finally {
      vi.useRealTimers();
      await close(session, cwd);
    }
  });
