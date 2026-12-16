import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  background,
  lifecycle,
  result,
  state,
} from '../../fixtures/claude-background.js';
import { settled, within } from '../../fixtures/within.js';

for (const [disposition, expected] of [
  ['refused', 'unread'],
  ['discarded', 'unread'],
  ['cancelled', 'unconfirmed'],
  ['exit before acknowledgement', 'unconfirmed'],
  ['exit after start', 'consumed'],
  ['named in failed result', 'consumed'],
] as const) {
  test(`Claude reports initial input ${disposition} as ${expected}`, async () => {
    const f = await background();

    try {
      await f.emit(state('idle'));
      await f.turn;

      const sending = f.session.send('Read the report.', {
        familiarReports: ['a familiar report'],
      });

      const uuid = (await f.child.inputs(2))[1]!.uuid!;

      switch (disposition) {
        case 'exit after start':
          await f.emit(lifecycle(uuid, 'started'));
          f.child.kill();

          break;

        case 'exit before acknowledgement':
          f.child.kill();

          break;

        case 'named in failed result':
          await f.emit(
            {
              ...result('Failed.', [uuid]),
              subtype: 'error_during_execution',
              is_error: true,
              errors: ['Fixture failure.'],
            },
            state('idle'),
          );

          break;

        default:
          await f.emit(lifecycle(uuid, disposition), state('idle'));
      }

      const outcome = await sending;
      assert.equal(outcome.status, 'failed');
      assert.equal(outcome.familiarReportDelivery, expected);
    } finally {
      await f.session.close();
    }
  });
}

for (const disposition of ['discarded', 'refused'] as const)
  test(`a ${disposition} Claude report stays unread when the stream ends before idle`, async () => {
    const f = await background();

    try {
      const receipt = f.session.steerReport!('unread report');
      const uuid = (await f.child.inputs(2))[1]!.uuid!;
      await f.emit(lifecycle(uuid, disposition));
      f.child.kill();
      assert.equal(await within(receipt, 5000, 'report receipt'), 'unread');
    } finally {
      await f.session.close();
    }
  });

test('a file review receipt waits for native consumption and returns discarded input only after idle', async () => {
  const f = await background();

  try {
    const text = 'First report.';
    const first = f.session.steerReport!(text);
    const read = settled(first);
    const input = (await f.child.inputs(2))[1]!;
    assert.ok(Array.isArray(input.message.content));

    assert.deepEqual(input.message.content[0], {
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: text },
    });

    assert.ok(
      input.message.content.every(
        (block) => block.type !== 'text' || !block.text.includes(text),
      ),
    );

    assert.equal(input.client_composed, true);
    const uuid = input.uuid!;
    await f.emit(lifecycle(uuid, 'queued'));
    assert.equal(read(), false);
    await f.emit(lifecycle(uuid, 'started'));
    assert.equal(await first, 'consumed');
    const second = f.session.steerReport!('second report');
    const discarded = settled(second);
    const next = (await f.child.inputs(3))[2]!.uuid!;
    await f.emit(lifecycle(next, 'discarded'));
    assert.equal(discarded(), false);
    await f.emit(result('Finished.', [f.initial, uuid]));
    assert.equal(discarded(), false);
    await f.emit(state('idle'));
    assert.equal(await second, 'unread');
  } finally {
    await f.session.close();
  }
});
