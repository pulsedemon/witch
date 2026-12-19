import assert from 'node:assert/strict';
import { test, vi, type TestContext } from 'vitest';
import { transcriptLimit } from '../../src/core/handoff.js';
import { composer } from '../fixtures/composer.js';
import {
  setup,
  onConnection,
  vetoCommittedCompaction,
} from '../fixtures/coordinator-balancing.js';
import { settled } from '../fixtures/review-harness.js';
import { ENTER, settle } from '../fixtures/ui.js';

test('Escape at idle prevents a usage update from sending the deferred batch', async (t) => {
  const { h, permit } = await vetoCommittedCompaction(t);
  const { coordinator: c, codex } = h;
  assert.equal(c.snapshot.phase, 'idle');
  assert.equal(c.snapshot.queueOwned, true);
  const ui = composer(c);

  try {
    await settle();

    assert.ok(
      ui.text().includes('Waiting for included usage'),
      ui.text().slice(-500),
    );

    ui.stdin.write('\u001b[27u');
    await settle();
    permit(true);
    await settled(h);

    assert.deepEqual(
      codex.inputs.map((i) => i.prompt),
      [],
    );

    assert.ok(!c.snapshot.waitingForUsage);

    await ui.rendered(
      'both queued prompts returned',
      () => ui.text().includes('┃ Moved') && ui.text().includes('┃ Next'),
    );

    assert.deepEqual(c.snapshot.queue, []);
    ui.stdin.write(ENTER);
    await settle();
    await settled(h);

    assert.deepEqual(
      codex.inputs.map((i) => i.prompt),
      ['Moved\nNext'],
    );
  } finally {
    ui.unmount();
  }
});

async function missingQuestion(t: TestContext, after: boolean) {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  claude.reply = () => 'x'.repeat(transcriptLimit) + ' Deploy?';
  await c.send('Check staging');
  const id = c.snapshot.conversation!.id;
  c.draft(id, 'Unsent draft');
  let arranged = false;

  onConnection(codex, (session) => {
    if (arranged) return;

    arranged = true;
    const send = session.send.bind(session);

    vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, opts) => {
      assert.ok(await opts!.canStart!());
      opts!.onWrite!('context');
      const answer = 'Yes, proceed.';
      const command = '!pwd';
      await c.send(after ? command : answer);
      await c.send(after ? answer : command);

      if (!opts!.canDispatch!())
        return { status: 'interrupted', text: '', inputUnsent: true };

      return send(prompt, { ...opts, canStart: undefined, context: undefined });
    });
  });

  await c.send('Check files');
  await settled(h);
  await c.close();

  const { coordinator } = await h.f.start(
    'A',
    { conversation: id },
    [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
  );

  const { session, options } = codex.sessions.at(-1)!;
  options.onEvent({ type: 'usage', usage: session.usage });
  assert.equal(coordinator.snapshot.draft, 'Unsent draft');

  return { ...h, coordinator };
}

for (const after of [false, true])
  test(
    after
      ? 'a shell command and its preceding prompt run before a held approval is withdrawn'
      : 'editing a held approval keeps the earlier prompt and later shell command separate',
    async (t) => {
      const h = await missingQuestion(t, after);
      const { coordinator: c, codex } = h;
      assert.equal(codex.inputs.length, after ? 2 : 0);
      assert.deepEqual(codex.shells, after ? ['pwd'] : []);

      assert.deepEqual(
        c.snapshot.queue,
        after ? ['Yes, proceed.'] : ['Check files', 'Yes, proceed.', '!pwd'],
      );

      const ui = composer(c);

      try {
        await settle();
        assert.ok(ui.text().includes('┃ Yes, proceed.'), ui.text().slice(-680));
        ui.stdin.write(ENTER);
        await settle();
        assert.ok(c.snapshot.queue.includes('Yes, proceed.'));
        ui.stdin.write('\u0015');
        await settle();

        if (!after) ui.stdin.write('List the files');

        await settle();
        ui.stdin.write(ENTER);
        await settle();
        await settled(h);
        assert.deepEqual(c.snapshot.queue, []);
        assert.deepEqual(codex.shells, ['pwd']);

        assert.equal(
          codex.inputs[0]?.prompt,
          after ? 'Check files' : 'Check files\nList the files',
        );

        assert.equal(codex.inputs.length, 2);
        assert.equal(codex.steers.length, 0);
        assert.equal(c['files']!.record.draft, 'Unsent draft');
      } finally {
        ui.unmount();
      }
    },
  );
