import assert from 'node:assert/strict';
import { test } from 'vitest';
import { transcriptContext } from '../../src/core/handoff.js';
import type { DisplayItem } from '../../src/core/state.js';

const row = (
  id: string,
  kind: DisplayItem['kind'],
  text: string,
  extra: Partial<DisplayItem> = {},
): DisplayItem => ({ id, kind, text, cwd: '/w', ...extra });

test.for(['Yes, proceed. Keep the check output.', 'Approved.'])(
  'a phase handoff keeps only the direction of an older reply to a hidden question (%s)',
  (reply) => {
    const rows = [
      row('q', 'assistant', 'Deploy to production?', { title: 'claude' }),
      row('hidden', 'tool', 'Reply yes to run staging checks.', {
        title: 'Edit',
        done: true,
        reportRun: 'report',
      }),
      row('reply', 'user', reply),
      row('task', 'user', 'Now migrate the store.'),
    ];

    const context = transcriptContext(
      rows,
      undefined,
      undefined,
      undefined,
      true,
      'task',
    );

    assert.equal(
      context.includes('User: Keep the check output.'),
      reply !== 'Approved.',
    );

    assert.ok(!context.includes('Approved.'));
    assert.ok(!context.includes('Yes, proceed'));
    assert.ok(context.includes('Now migrate the store.'));
  },
);

test('a phase handoff keeps a standalone prohibition after a hidden question', () => {
  const rows = [
    row('hidden', 'tool', 'Reply yes to run staging checks.', {
      title: 'Edit',
      done: true,
      reportRun: 'report',
    }),
    row('rule', 'user', 'No production changes.'),
    row('task', 'user', 'Now migrate the store.'),
  ];

  const context = transcriptContext(
    rows,
    undefined,
    undefined,
    undefined,
    true,
    'task',
  );

  assert.ok(context.includes('User: No production changes.'));
});
