import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { installedLockfile } from '../../src/core/repository/isolated-install.js';
import { execute } from '../fixtures/merged-environment.js';
import { write } from '../fixtures/merged.js';
import { scratch } from '../fixtures/scratch.js';

test("pnpm's record of a frozen install equals the lockfile", async () => {
  const { packageManager } = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { packageManager: string };

  const project = await scratch('witch-pnpm-record-');

  await write(
    join(project, 'package.json'),
    JSON.stringify({
      name: 'record',
      private: true,
      packageManager,
      dependencies: { dep: 'file:./dep' },
    }),
  );

  await write(
    join(project, 'dep/package.json'),
    JSON.stringify({ name: 'dep', version: '1.0.0' }),
  );

  await write(join(project, '.npmrc'), 'offline=true\n');
  const options = { cwd: project };

  await execute(
    'pnpm',
    ['install', '--lockfile-only', '--offline', '--no-frozen-lockfile'],
    options,
  );

  await execute('pnpm', ['install', '--frozen-lockfile'], options);
  assert.equal(await installedLockfile(project), 'current');
});
