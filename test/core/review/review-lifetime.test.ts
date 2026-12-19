import assert from 'node:assert/strict';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { ReviewInputError } from '../../../src/core/review/review-files.js';
import { ReviewLifetime } from '../../../src/core/review/review-lifetime.js';
import { scratch } from '../../fixtures/scratch.js';

test('a read holds the files its target names resolve to before it opens them, and a review with no target holds none', async () => {
  const cwd = await scratch('witch-review-lifetime-');
  const plan = join(cwd, 'plan.md');
  await writeFile(plan, 'plan\n');
  await symlink(plan, join(cwd, 'alias.md'));
  const lifetime = new ReviewLifetime();
  const files = ['alias.md', 'plan.md'];
  let during: unknown;

  const snapshot = await lifetime.reading(cwd, files, async () => {
    during = lifetime.held;

    return { canonical: { [plan]: 'plan\n' } };
  });

  assert.deepEqual(snapshot, { canonical: { [plan]: 'plan\n' } });
  assert.deepEqual(during, { names: files, paths: [plan] });
  assert.equal(lifetime.held, during);
  await lifetime.reading(cwd, [], async () => ({ canonical: {} }));
  assert.equal(lifetime.held, undefined);
});

test('a read that opened a file the hold does not cover fails', async () => {
  const cwd = await scratch('witch-review-lifetime-');
  const plan = join(cwd, 'plan.md');
  const other = join(cwd, 'other.md');
  await writeFile(plan, 'plan\n');
  const lifetime = new ReviewLifetime();

  await assert.rejects(
    lifetime.reading(cwd, ['plan.md'], async () => ({
      canonical: { [other]: 'other\n' },
    })),
    (error) =>
      error instanceof ReviewInputError &&
      error.message === 'A review target moved while it was read',
  );
});
