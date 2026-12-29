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

    const held = await session.shell(
      command,
      () => assert.fail('held command admitted'),
      () => false,
    );

    assert.equal(held.inputUnsent, true);
    assert.equal(held.status, 'interrupted');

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

for (const queued of ['context', 'prompt'])
  test(`a balanced steer waits for stdin and only the queued ${queued} comes back unread`, async () => {
    const { session, child, cwd } = await fixture(undefined, 'hold-initial');
    const attempts: string[] = [];

    try {
      const current = session.send('initial', {
        typed: true,
        canStart: async () => true,
        context: 'summary',
        onWrite: (kind) => attempts.push(kind),
      });

      const accepted = await session.steer('follower', {
        typed: true,
        onWrite: () => attempts.push('steer'),
      });

      assert.equal(accepted, true);
      assert.deepEqual(attempts, ['context', 'input', 'steer']);
      const frames = await child.inputs(3);

      assert.deepEqual(
        frames.map((frame) => frame.message.content),
        ['summary', 'initial', 'follower'],
      );

      const unread = [
        frames[queued === 'context' ? 0 : 1]!.uuid,
        frames[2]!.uuid,
      ];

      await writeFile(join(cwd, 'receipt.json'), JSON.stringify(unread));
      await session.interrupt();
      const outcome = await current;

      assert.equal(
        outcome.contextUnread,
        queued === 'context' ? true : undefined,
      );

      assert.equal(outcome.inputUnread, queued === 'prompt' ? true : undefined);
      assert.deepEqual(outcome.unread, ['follower']);
    } finally {
      await session.close();
    }
  });

test('a locally refused steer at native idle releases the completed turn', async () => {
  const f = await background();
  let accepted: Promise<boolean> | undefined;

  try {
    f.listen((event) => {
      if (event.type === 'running' && !event.running)
        accepted = f.session.steer('held', {
          onWrite() {
            throw new Refusal('held');
          },
        });
    });

    await f.emit(state('idle'));
    assert.equal(await accepted, false);
    await f.session.contextUsage();
    assert.equal(f.completions(), 1);
    assert.equal((await f.turn).status, 'completed');
    assert.equal((await f.inputs()).length, 1);
  } finally {
    await f.session.close();
  }
});

test('a prompt written while Claude closes cannot return as unsent with its shell record', async () => {
  const { session, cwd } = await fixture(undefined, 'hold-initial');

  try {
    assert.equal((await session.shell('printf alpha')).status, 'completed');
    const sending = session.send('request');
    await session.close();
    const outcome = await sending;
    const inputs = await jsonLines(join(cwd, 'inputs.jsonl'));
    assert.equal(inputs.length, 1);

    assert.match(
      JSON.stringify(inputs[0]),
      /<bash-stdout>alpha<\/bash-stdout>/,
    );

    assert.equal(outcome.inputUnsent, undefined);
    assert.equal(outcome.unreadContext, undefined);
  } finally {
    await session.close();
  }
});

for (const operation of ['send', 'compact'])
  test(`interrupting Claude before the queued ${operation} reaches stdin keeps the session usable`, async () => {
    const { session, child } = await fixture();
    const writes: string[] = [];
    const onWrite = (kind: string) => writes.push(kind);

    try {
      const pending =
        operation === 'compact'
          ? session.compact(undefined, onWrite)
          : session.send('request', {
              typed: true,
              context: 'summary',
              familiarReports: ['report'],
              onWrite,
            });

      await session.interrupt();
      const result = await pending;
      assert.equal(result.status, 'interrupted');
      assert.equal(result.inputUnsent, true);
      assert.deepEqual(writes, []);

      if (operation === 'send')
        assert.equal(result.familiarReportDelivery, 'unread');

      assert.equal(session.closed, false);
      assert.equal((await session.send('again')).status, 'completed');
      assert.equal((await child.inputs(1))[0]!.message.content, 'again');
    } finally {
      await session.close();
    }
  });

test('a canceled initial write takes back the steer and report queued behind it', async (t) => {
  const f = await background();
  t.onTestFinished(() => f.session.close());
  await f.emit(state('idle'));
  await f.turn;
  const sending = f.session.send('request', { onWrite() {} });
  const steer = f.session.steer('following');
  const report = f.session.steerReport!('worker result');
  await f.session.interrupt();
  const result = await sending;
  assert.equal(result.inputUnsent, true);
  assert.equal(await steer, true);
  assert.deepEqual(result.unread, ['following']);
  await f.session.contextUsage();
  assert.equal((await f.inputs()).length, 1);
  assert.equal(await report, 'unread');
});

test('a checkout refusal at queue consumption leaves the prompt and its follower unsent', async (t) => {
  const f = await background();
  t.onTestFinished(() => f.session.close());
  await f.emit(state('idle'));
  await f.turn;
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();

  const sending = f.session.send('repair', {
    beforeInput: () => {
      checking.resolve();

      return release.promise;
    },
  });

  await checking.promise;
  const following = f.session.steer('following');
  release.resolve(false);
  const result = await sending;
  assert.equal(result.inputUnsent, true);
  assert.equal(await following, true);
  assert.deepEqual(result.unread, ['following']);
  assert.equal((await f.inputs()).length, 1);
});

test('Escape interrupts the context while the typed prompt waits for its final check', async (t) => {
  const { session, cwd } = await fixture(undefined, 'hold-initial');
  t.onTestFinished(() => session.close());
  const checking = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  const writes: string[] = [];

  const sending = session.send('request', {
    typed: true,
    context: 'summary',
    beforeInput: () => {
      checking.resolve();

      return gate.promise;
    },
    onWrite: (kind) => {
      writes.push(kind);
    },
  });

  try {
    await checking.promise;
    const follower = session.steer('following');
    await session.interrupt();
    const result = await sending;
    assert.deepEqual(writes, ['context']);
    assert.equal(result.inputUnsent, true);
    assert.equal(result.contextUnread, true);
    assert.equal(await follower, true);
    assert.deepEqual(result.unread, ['following']);

    assert.equal(
      await readFile(join(cwd, 'interrupts.log'), 'utf8'),
      'interrupt\n',
    );
  } finally {
    gate.resolve(false);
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

for (const queued of [true, false])
  test(`interrupting between Claude frames recovers the context only on confirmed cancellation (${queued})`, async (t) => {
    const { session, cwd } = await fixture(undefined, 'hold-initial');
    t.onTestFinished(() => session.close());
    await session.shell('printf alpha');

    if (!queued) await writeFile(join(cwd, 'receipt.json'), '[]');

    const written = Promise.withResolvers<void>();
    const writes: string[] = [];

    const sending = session.send('request', {
      typed: true,
      context: 'summary',
      familiarReports: ['report'],
      onWrite(kind) {
        writes.push(kind);
        written.resolve();
      },
    });

    const follower = session.steer('following');
    await written.promise;
    await session.interrupt();
    const result = await sending;
    assert.equal(result.inputUnsent, true);
    assert.equal(await follower, true);
    assert.deepEqual(result.unread, ['following']);
    assert.deepEqual(writes, ['context']);
    assert.equal(result.contextUnread, queued ? true : undefined);

    assert.equal(
      result.familiarReportDelivery,
      queued ? 'unread' : 'unconfirmed',
    );

    assert.deepEqual(
      result.unreadContext,
      queued
        ? [
            '<bash-input>printf alpha</bash-input>\n<bash-stdout>alpha</bash-stdout><bash-stderr></bash-stderr>',
          ]
        : undefined,
    );

    assert.equal(
      await readFile(join(cwd, 'interrupts.log'), 'utf8'),
      'interrupt\n',
    );

    assert.equal((await jsonLines(join(cwd, 'inputs.jsonl'))).length, 1);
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

test('a prompt Claude starts after the receipt is not replayed and cancelled steers return once in submission order', async (t) => {
  const f = await background();
  t.onTestFinished(() => f.session.close());
  const first = await f.steer('first');
  const survivor = await f.steer('already running');
  const last = await f.steer('last');

  await writeFile(
    join(f.cwd, 'receipt.json'),
    JSON.stringify({
      still_queued: [survivor],
      cancelled: [last, first],
    }),
  );

  let output = '';

  f.child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });

  await f.session.interrupt();
  const result = await f.turn;
  await f.child.finished;

  const frames = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

  const receipt = frames.findIndex((frame) =>
    frame.response?.response?.still_queued?.includes(survivor),
  );

  assert.ok(receipt >= 0);

  assert.ok(
    frames
      .slice(receipt + 1)
      .some(
        (frame) =>
          frame.type === 'command_lifecycle' &&
          frame.command_uuid === survivor &&
          frame.state === 'started',
      ),
  );

  assert.match(result.error!, /Queued input consumption could not be verified/);
  assert.deepEqual(result.unread, ['first', 'last']);
  assert.equal(f.session.closed, true);
});
