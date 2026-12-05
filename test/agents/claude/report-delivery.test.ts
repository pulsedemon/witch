import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  background,
  lifecycle,
  result,
  state,
} from '../../fixtures/claude-background.js';
import { until, within } from '../../fixtures/within.js';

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

      await until(
        'report delivered to stdin',
        async () => (await f.inputs()).length === 2,
      );

      const uuid = (await f.inputs())[1]!.uuid!;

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
      await until('report input', async () => (await f.inputs()).length === 2);
      const uuid = (await f.inputs())[1]!.uuid!;
      await f.emit(lifecycle(uuid, disposition));
      f.child.kill();
      assert.equal(await within(receipt, 5000, 'report receipt'), 'unread');
    } finally {
      await f.session.close();
    }
  });
