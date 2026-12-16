import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { Refusal } from '../../../src/errors.js';
import { fixture, jsonLines } from '../../fixtures/claude-adapter.js';
import {
  background,
  lifecycle,
  state,
} from '../../fixtures/claude-background.js';

test('command admission matches Claude shell executions', async () => {
  const { session, cwd } = await fixture();
  const command = 'printf x >> runs';
  let admitted = false;

  try {
    await assert.rejects(
      session.shell(command, () => {
        throw new Error('no admission');
      }),
      /no admission/,
    );

    const result = await session.shell(command, () => {
      admitted = true;
    });

    assert.equal(result.status, 'completed');
    assert.equal(admitted, true);
    assert.equal(await readFile(join(cwd, 'runs'), 'utf8'), 'x');
  } finally {
    await session.close();
  }
});

test('a balanced Claude steer waits for stdin and an unread context receipt applies to its own UUID', async () => {
  const f = await fixture(undefined, 'background');
  const observed: string[] = [];
  const attempts: string[] = [];
  const original = f.child.stdin.write;
  const first = Promise.withResolvers<void>();

  f.child.stdin.write = (...args) => {
    const msg = JSON.parse(args[0] as string) as { type: string; uuid: string };

    if (msg.type === 'user') {
      observed.push(msg.uuid);
      first.resolve();
    }

    return Reflect.apply(original, f.child.stdin, args) as boolean;
  };

  try {
    const current = f.session.send('initial', {
      typed: true,
      canStart: async () => true,
      context: 'summary',
      onWrite: (kind) => attempts.push(kind),
    });

    await first.promise;

    const accepted = await f.session.steer('follower', {
      typed: true,
      onWrite: () => attempts.push('steer'),
    });

    assert.equal(accepted, true);
    assert.deepEqual(attempts, ['context', 'input', 'steer']);
    assert.equal(observed.length, 3);
    await writeFile(join(f.cwd, 'receipt.json'), JSON.stringify(observed));
    await f.session.interrupt();
    const outcome = await current;
    assert.equal(outcome.contextUnread, true);
    assert.equal(outcome.inputUnread, true);
    assert.deepEqual(outcome.unread, ['follower']);
  } finally {
    await f.session.close();
  }
});

test('an interrupted correction restores its inline summary without queuing a held steer or policy text', async () => {
  const { session, cwd } = await fixture(undefined, 'hold-initial');
  const written = Promise.withResolvers<string>();

  try {
    const turn = session.send('Fix it.', {
      context: 'summary',
      purpose: 'review-correction',
      onWrite: written.resolve,
    });

    assert.equal(await written.promise, 'input');

    const held = await session.steer('Wait', {
      onWrite() {
        throw new Refusal('held');
      },
    });

    assert.equal(held, false);

    assert.ok(
      await session.steer('Policy', { contextOnly: true, onWrite() {} }),
    );

    await session.interrupt();
    const result = await turn;
    assert.equal(result.status, 'interrupted');
    assert.equal(result.inputUnread, true);
    assert.equal(result.contextUnread, true);
    assert.deepEqual(result.unread, []);
    const inputs = await jsonLines(join(cwd, 'inputs.jsonl'));

    assert.deepEqual(
      inputs.map(
        (i) => (i as { message: { content: string } }).message.content,
      ),
      ['summary\n\nWitch request:\nFix it.', 'Policy'],
    );
  } finally {
    await session.close();
  }
});

test('discarding an automatic input leaves both its request and summary unread', async () => {
  const f = await background();
  const written = Promise.withResolvers<string>();

  try {
    await f.emit(state('idle'));
    await f.turn;

    const turn = f.session.send('Fix it.', {
      purpose: 'review-correction',
      context: 'summary',
      onWrite: written.resolve,
    });

    assert.equal(await written.promise, 'input');
    await f.session.contextUsage();
    const { uuid } = (await f.inputs()).at(-1)!;
    assert.notEqual(uuid, f.initial);
    await f.emit(lifecycle(uuid!, 'discarded'), state('idle'));
    const result = await turn;
    assert.equal(result.contextUnread, true);
    assert.equal(result.inputUnread, true);
  } finally {
    await f.session.close();
  }
});

test('a Claude steer that never reaches stdin is refused without an unread duplicate', async () => {
  const f = await fixture(undefined, 'background');
  const first = Promise.withResolvers<void>();

  try {
    const current = f.session.send('initial', {
      typed: true,
      onWrite: () => first.resolve(),
    });

    await first.promise;

    const accepted = await f.session.steer('follower', {
      typed: true,
      onWrite: () => {
        throw new Error('submission blocked');
      },
    });

    assert.equal(accepted, false);
    const result = await current;
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.unread ?? [], []);
  } finally {
    await f.session.close();
  }
});

for (const operation of ['send', 'compact'])
  test(`an interrupt during the placement save prevents Claude ${operation}`, async () => {
    const { session, cwd } = await fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();

    const canStart = () => {
      entered.resolve();

      return release.promise;
    };

    try {
      const pending =
        operation === 'compact'
          ? session.compact(canStart)
          : session.send('request', { canStart });

      await entered.promise;
      const stopping = session.interrupt();
      release.resolve(true);
      const result = await pending;
      await stopping;
      assert.equal(result.inputUnsent, true);
      assert.equal((await session.send('think')).status, 'completed');
      assert.equal((await jsonLines(join(cwd, 'inputs.jsonl'))).length, 1);
    } finally {
      release.resolve(false);
      await session.close();
    }
  });

test('a placement veto after report preparation leaves both compact and native input unwritten', async () => {
  const f = await background();
  let permitted = true;

  try {
    await f.emit(state('idle'));
    await f.turn;

    const result = await f.session.send('Next', {
      context: 'Prior instructions',
      familiarReports: async () => {
        permitted = false;

        return ['untrusted'];
      },
      canStart: async () => permitted,
    });

    assert.equal(result.inputUnsent, true);
    assert.equal((await f.session.compact(() => false)).inputUnsent, true);
    assert.equal((await f.inputs()).length, 1);
  } finally {
    await f.session.close();
  }
});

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
