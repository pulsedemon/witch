import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fixture } from '../../fixtures/claude-adapter.js';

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
