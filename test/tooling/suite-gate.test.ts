import assert from 'node:assert/strict';
import { chmod, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { scratch } from '../fixtures/scratch.js';
import { acquireGate } from '../fixtures/suite-gate.js';

const unexpectedWait = async () => assert.fail('expected a free gate');

for (const symlinked of [false, true])
  test(`a later run ${symlinked ? 'through a symlink ' : ''}cannot take a free gate ahead of a sleeping waiter`, async ({
    onTestFinished,
  }) => {
    const directory = await scratch('suite-gate-');
    const file = join(directory, 'gate');
    const holder = await acquireGate(file, unexpectedWait);
    const later = symlinked ? join(directory, 'link') : file;

    if (symlinked) await symlink(file, later);

    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();

    const first = acquireGate(file, () => {
      queued.resolve();

      return resume.promise;
    });

    // the holder goes first, or a resumed waiter would retry the held gate without pause
    onTestFinished(async () => {
      await holder.close();
      resume.resolve();

      await first.then(
        (gate) => gate.close(),
        () => {},
      );
    });

    await Promise.race([
      queued.promise,
      first.then(() => assert.fail('the first waiter took a held gate')),
    ]);

    await holder.close();
    let waited = false;

    const second = await acquireGate(later, async () => {
      assert.equal(waited, false);
      waited = true;
      resume.resolve();
      await (await first).close();
    });

    await second.close();
    assert.equal(waited, true);
  });

test('an interrupted waiter does not block the next run', async () => {
  const file = join(await scratch('suite-gate-'), 'gate');
  const holder = await acquireGate(file, unexpectedWait);

  await assert.rejects(
    acquireGate(file, async () => {
      throw new Error('interrupted');
    }),
    /interrupted/,
  );

  await holder.close();
  const next = await acquireGate(file, unexpectedWait);
  await next.close();
});

test('an existing gate opens in a directory the run cannot write to', async ({
  onTestFinished,
}) => {
  const directory = await scratch('suite-gate-');
  const file = join(directory, 'gate');
  await writeFile(file, '', { mode: 0o600 });
  await chmod(directory, 0o500);
  onTestFinished(() => chmod(directory, 0o700));
  const gate = await acquireGate(file, unexpectedWait);
  await gate.close();
});

test('a ticket left read-only by a masked umask blocks no later run', async () => {
  const directory = await scratch('suite-gate-');
  const file = join(directory, 'gate');
  const other = join(directory, 'other');
  // the queue directory and the gate file come first, under the usual umask
  await (await acquireGate(other, unexpectedWait)).close();
  await writeFile(file, '', { mode: 0o600 });
  const umask = process.umask(0o277);

  const masked = await acquireGate(file, unexpectedWait).finally(() =>
    process.umask(umask),
  );

  await masked.close();

  for (const next of [file, other])
    await (await acquireGate(next, unexpectedWait)).close();
});
