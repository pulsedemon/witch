import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { opencodeProvider } from './models.js';

/** the stored OpenRouter key, or nothing when opencode stores none. */
export type StoredKey = () => string | undefined;

const credentialSchema = z.object({ key: z.string().min(1) });

/** `text` as JSON, or nothing: a parse error quotes its input, which holds the key. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * the OpenRouter key the pinned opencode uses: the credential its `opencode.db` beneath `home` lists first, by active
 * flag with false ahead of unset, then newest. read here since `opencode auth --standalone` starts a server on that
 * database, which runs the automations it stores. a failure never carries the stored text.
 */
export function storedKey(home = homedir()): string | undefined {
  const path = join(home, '.local', 'share', 'opencode', 'opencode.db');

  if (!existsSync(path)) return undefined;

  let value: unknown;

  try {
    // loaded here: importing it prints an ExperimentalWarning on Node 24.0, which every CLI command would carry
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const database = new DatabaseSync(path, { readOnly: true });

    try {
      value = database
        .prepare(
          'select value from credential where integration_id = ? order by active desc, time_created desc, id desc limit 1',
        )
        .get(opencodeProvider)?.value;
    } finally {
      database.close();
    }
  } catch {
    throw new Error("Could not read opencode's stored credentials");
  }

  return typeof value === 'string'
    ? credentialSchema.safeParse(parsed(value)).data?.key
    : undefined;
}

/** the stored key, for a caller that can't go on without one. */
export function requireKey(stored: StoredKey = storedKey): string {
  const key = stored();

  if (!key) throw new Error('OpenRouter has no stored key');

  return key;
}

let connected = false;

/** whether this process has seen opencode's provider connected; synchronous readers take this. */
export function opencodeConnected(): boolean {
  return connected;
}

/**
 * whether opencode stores an OpenRouter key, or `undefined` when the caller's signal had already ended its wait.
 * a positive answer holds for the process, and a negative or failed read is asked again next time.
 */
export async function checkOpencodeConnection(
  signal?: AbortSignal,
  stored: StoredKey = storedKey,
): Promise<boolean | undefined> {
  if (connected) return true;

  if (signal?.aborted) return undefined;

  try {
    connected = stored() !== undefined;
  } catch {
    return false;
  }

  return connected;
}
