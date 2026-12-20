import assert from 'node:assert/strict';
import { mkdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { launchRefusal } from '../../../src/agents/opencode/launch-directory.js';
import { git } from '../../fixtures/coordination.js';
import { scratch } from '../../fixtures/scratch.js';

const overlaps = (root: string, control: string) =>
  new RegExp(`: ${root} overlaps ${control}, the directory holding it\\.`);

test("a launch directory is refused when it or its Git working tree overlaps the directory holding Witch's control directory, by resolved path", async () => {
  const base = await realpath(await scratch('witch-launch-directory-'));
  const checkout = join(base, 'checkout');
  const control = join(checkout, 'state');
  const nested = join(checkout, 'nested');
  const apart = join(base, 'apart');
  const link = join(apart, 'link');

  for (const directory of [control, nested, apart])
    await mkdir(directory, { recursive: true });

  await symlink(control, link);
  const { signal } = new AbortController();
  const ask = (directory: string) => launchRefusal(directory, control, signal);
  assert.equal(await ask(apart), undefined);
  assert.match((await ask(checkout))!, overlaps(checkout, control));

  assert.match(
    (await ask(join(control, '..', 'state')))!,
    overlaps(control, control),
  );

  // the path a familiar launched through the link would report as its working directory
  assert.match((await ask(link))!, overlaps(control, control));
  // outside a repository only the directory itself counts
  assert.equal(await ask(nested), undefined);
  await git('-C', checkout, 'init', '--quiet');
  assert.match((await ask(nested))!, overlaps(checkout, control));

  assert.match(
    (await launchRefusal(nested, apart, signal, [control]))!,
    /out of the reviewed checkout/,
  );
});

test('a launch directory that cannot be read is refused with the failure, and an aborted check rejects', async () => {
  const base = await realpath(await scratch('witch-launch-directory-'));
  const missing = join(base, 'missing');

  assert.match(
    (await launchRefusal(
      missing,
      join(base, 'state'),
      new AbortController().signal,
    ))!,
    /^Could not tell whether .*missing is in a Git checkout that holds Witch's control directory: ENOENT/,
  );

  const reason = new Error('stopped');

  await assert.rejects(
    launchRefusal(base, join(base, 'state'), AbortSignal.abort(reason)),
    reason,
  );
});
