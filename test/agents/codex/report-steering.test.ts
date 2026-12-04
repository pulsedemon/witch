import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'vitest';
import { close, fixture } from '../../fixtures/codex-adapter.js';
import { appears } from '../../fixtures/within.js';

test('a refused report is unread and a lost RPC reply stays unconfirmed', async () => {
  const { session, cwd } = await fixture();

  try {
    const turn = session.send('hold');
    await appears(join(cwd, 'prompt.json'));
    assert.equal(await session.steerReport!('accepted report'), 'consumed');
    assert.equal(await session.steerReport!('refused'), 'unread');

    assert.equal(
      await session.steerReport!('exit without steer reply'),
      'unconfirmed',
    );

    await turn;
  } finally {
    await close(session, cwd);
  }
});
