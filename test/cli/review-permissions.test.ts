import assert from 'node:assert/strict';
import { test } from 'vitest';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';

test('a registered Claude reviewer denies the checkout and separate Git directory literally', async () => {
  const f = await claudeFamiliar(
    'success',
    async ({ action }) =>
      action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', readOnlyReview: true }
        : { kind: 'familiar-updated' },
    undefined,
    ['--lean', '--review-deny', '/work[1]', '--review-deny', '/other/git'],
  );

  assert.equal(await f.closed, 0, f.output().stderr);
  const { argv } = await f.launch();
  const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!);

  assert.deepEqual(settings.permissions.deny, [
    `Read(/${f.root})`,
    `Read(/${f.root}/**)`,
    'Read(//work\\[1\\])',
    'Read(//work\\[1\\]/**)',
    'Read(//other/git)',
    'Read(//other/git/**)',
  ]);
});
