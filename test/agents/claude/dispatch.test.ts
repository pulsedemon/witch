import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fixture } from '../../fixtures/claude-adapter.js';
import { background, state } from '../../fixtures/claude-background.js';

test('a dispatch permission revoked during awaited setup leaves the input unwritten', async () => {
  const f = await background();
  let allowed = true;

  try {
    await f.emit(state('idle'));
    await f.turn;

    const outcome = await f.session.send('Continue', {
      familiarReports: async () => {
        allowed = false;

        return ['a familiar report'];
      },
      canDispatch: () => allowed,
    });

    assert.equal(outcome.status, 'interrupted');
    assert.equal(outcome.inputUnsent, true);
    assert.equal((await f.inputs()).length, 1);
  } finally {
    await f.session.close();
  }
});

test('a dispatch permission check that throws fails the turn unsent and frees the session', async () => {
  const { session } = await fixture();

  try {
    const refused = await session.send('Continue', {
      canDispatch: () => {
        throw new Error('ownership read failed');
      },
    });

    assert.equal(refused.status, 'failed');
    assert.equal(refused.error, 'ownership read failed');
    assert.equal(refused.inputUnsent, true);
    assert.equal((await session.send('think')).status, 'completed');
  } finally {
    await session.close();
  }
});
