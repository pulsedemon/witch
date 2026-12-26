import type * as fsPromises from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

/** runs `installIsolated` on the checkout in `argv[2]` and kills itself right after the old node_modules moves aside. */
const [root] = process.argv.slice(2);

if (!root) throw new Error('Usage: killed-swap.ts <checkout>');

const files = createRequire(import.meta.url)(
  'node:fs/promises',
) as typeof fsPromises;

const { rename } = files;

// the abort tests can't reach this state, since nothing checks the signal between the renames
files.rename = async (from, to) => {
  await rename(from, to);

  if (to === join(root, 'dist.isolated', 'previous')) {
    process.kill(process.pid, 'SIGKILL');
    // park, so the swap can't reach its second rename before the kill lands
    await new Promise(() => undefined);
  }
};

syncBuiltinESMExports();
const { runCommand } = await import('../../src/core/repository/command.js');

const { installIsolated } =
  await import('../../src/core/repository/isolated-install.js');

await installIsolated(root, {
  stage: (directory) => mkdir(directory),
  install: async () => undefined,
  run: runCommand,
});
