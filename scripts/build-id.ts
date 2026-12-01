import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** names the id itself and its temporary writes use, which the id leaves out so it never hashes a previous value. */
export const buildIdName = 'build-id';

/**
 * what a restart would load: every file under `output` and the lockfile the install came from. identical source
 * gives an identical id, so a rebuild after a docs-only merge doesn't announce an update.
 */
export async function buildId(
  output: string,
  repository: string,
): Promise<string> {
  const hash = createHash('sha256');

  // length prefixes keep one entry's path or bytes from reading as the next one's
  const add = (data: string | Buffer) => {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  };

  const files = (
    await readdir(output, { recursive: true, withFileTypes: true })
  )
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(output.length + 1))
    .filter((path) => !path.startsWith(buildIdName))
    .sort();

  for (const path of files) {
    add(path);
    add(await readFile(join(output, path)));
  }

  add(await readFile(join(repository, 'pnpm-lock.yaml')));

  return hash.digest('hex');
}
