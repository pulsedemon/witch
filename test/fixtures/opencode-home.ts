import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scratch } from './scratch.js';

export type Credential = [
  id: string,
  integration: string,
  value: string,
  active: number | null,
  created: number,
];

export const key = (text: string) => JSON.stringify({ type: 'key', key: text });

const familiarCredentials: Credential[] = [
  ['cred_old', 'openrouter', key('old-key'), null, 1],
  ['cred_new', 'openrouter', key('stored-key'), null, 2],
  ['cred_other', 'ainode', key('other-key'), null, 3],
];

/** a disposable HOME whose opencode database has the credential columns `storedKey` reads. */
export async function opencodeHome(
  credentials: Credential[] = familiarCredentials,
): Promise<string> {
  const home = await scratch('opencode-home-');
  const data = join(home, '.local', 'share', 'opencode');
  await mkdir(data, { recursive: true });
  const database = new DatabaseSync(join(data, 'opencode.db'));

  try {
    database.exec(
      'create table credential (id text primary key, integration_id text, value text not null, active integer, time_created integer not null)',
    );

    const insert = database.prepare(
      'insert into credential values (?, ?, ?, ?, ?)',
    );

    for (const credential of credentials) insert.run(...credential);
  } finally {
    database.close();
  }

  return home;
}

/** An isolated LM Studio configuration for a local familiar, with no hosted key. */
export async function studioHome(jit = false) {
  const home = await scratch('lm-studio-home-');
  const directory = join(home, '.lmstudio', '.internal');
  await mkdir(directory, { recursive: true });

  await writeFile(
    join(directory, 'http-server-config.json'),
    JSON.stringify({ port: 1234, justInTimeModelLoading: jit }),
  );

  return home;
}
