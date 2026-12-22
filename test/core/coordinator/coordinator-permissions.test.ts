import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SessionInfo } from '../../../src/agents/types.js';
import { notices, unitFixture } from '../../fixtures/coordinator.js';

const warning = /does not run with the settings Witch asks for/;

/** `permissions` is what the launch's session reports. */
const connected = (permissions?: SessionInfo['permissions']) =>
  unitFixture(undefined, (a) => {
    a.permissions = permissions;
  });

test('a conversation session is asked for automatic review, and one under it posts no notice', async () => {
  const f = await connected({ inForce: true, access: [], restrictions: [] });

  try {
    await f.coordinator.send('first');
    assert.equal(f.a.sessions.at(-1)!.options.autoReview, true);

    assert.deepEqual(
      notices(f.coordinator).filter((text) => warning.test(text)),
      [],
    );

    assert.equal(f.coordinator.snapshot.native?.permissions?.inForce, true);
  } finally {
    await f.coordinator.close();
  }
});

test('a session that kept its native settings says why once per connect, and still runs', async () => {
  const f = await connected({
    inForce: false,
    access: [],
    // a session can differ from what Witch asked and still have the runtime's reviewer, which the notice names
    reviewer: 'Codex reviews requests.',
    restrictions: ['First reason.', 'Second reason.'],
  });

  try {
    await f.coordinator.send('first');
    await f.coordinator.send('second');
    assert.equal(f.a.inputs.length, 2);

    const posted = f.coordinator.snapshot.items.filter(
      (item) => item.kind === 'notice' && warning.test(item.text),
    );

    assert.equal(posted.length, 1);

    assert.match(
      posted[0]!.text,
      /^\S.* does not run with the settings Witch asks for automatic review\. Codex reviews requests\. First reason\. Second reason\. \/permissions shows what is in force\.$/,
    );

    assert.equal(posted[0]!.kind === 'notice' && posted[0]!.warning, true);
  } finally {
    await f.coordinator.close();
  }
});

test('a session that reports no permission state posts no notice', async () => {
  const f = await connected();

  try {
    await f.coordinator.send('first');

    assert.deepEqual(
      notices(f.coordinator).filter((text) => warning.test(text)),
      [],
    );
  } finally {
    await f.coordinator.close();
  }
});
