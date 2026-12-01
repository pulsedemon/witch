import assert from 'node:assert/strict';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'vitest';
import { watchBuild } from '../../../src/core/repository/build-watch.js';
import { scratch } from '../../fixtures/scratch.js';
import { until } from '../../fixtures/within.js';

/** a build id file replaced by rename, as the build publishes it. */
async function published(id: string) {
  const directory = await scratch('build-watch-');
  const file = join(directory, 'build-id');

  const publish = async (next: string) => {
    await writeFile(`${file}.tmp`, `${next}\n`);
    await rename(`${file}.tmp`, file);
  };

  await publish(id);

  return { file, publish };
}

/** longer than several polls, so a change the watch should ignore has had its chance. */
const polls = () => delay(100);

test('a build published before the watch starts counts, so one finished during startup is announced', async () => {
  const { file, publish } = await published('loaded');
  await publish('newer');
  const watch = watchBuild(file, 'loaded', 10);

  try {
    await until('the badge', () => watch.snapshot);
  } finally {
    watch.close();
  }
});

test('a newer build notifies once, and rebuilding the loaded one clears it', async () => {
  const { file, publish } = await published('loaded');
  const watch = watchBuild(file, 'loaded', 10);
  let notified = 0;
  watch.subscribe(() => notified++);

  try {
    await polls();
    assert.equal(watch.snapshot, false);
    assert.equal(notified, 0);
    await publish('newer');
    await until('the badge', () => watch.snapshot);
    await polls();
    assert.equal(notified, 1);
    await publish('loaded');
    await until('the cleared badge', () => !watch.snapshot);
    assert.equal(notified, 2);
  } finally {
    watch.close();
  }
});

test('a missing build id keeps the badge, since a rebuild can remove dist before writing it again', async () => {
  const { file, publish } = await published('newer');
  const watch = watchBuild(file, 'loaded', 10);

  try {
    await until('the badge', () => watch.snapshot);
    await rm(file);
    await polls();
    assert.equal(watch.snapshot, true);
    await publish('loaded');
    await until('the cleared badge', () => !watch.snapshot);
  } finally {
    watch.close();
  }
});

test('a closed watch neither changes nor notifies, even for a read already under way', async () => {
  const { file } = await published('newer');
  const watch = watchBuild(file, 'loaded', 10);
  let notified = 0;
  watch.subscribe(() => notified++);
  // the first read starts synchronously and settles after this close
  watch.close();
  await polls();
  assert.equal(watch.snapshot, false);
  assert.equal(notified, 0);
});
