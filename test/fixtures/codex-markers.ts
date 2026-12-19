import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJson } from '../../src/persistence/json.js';

/** signal only after the complete marker is visible. the signal file stays on the same inode. */
export async function writeMarker(cwd: string, name: string, value?: unknown) {
  const path = join(cwd, name);

  if (value === undefined) await writeFile(path, '');
  else await writeJson(path, value);

  await appendFile(join(cwd, 'marker-writes'), '\n');
}
