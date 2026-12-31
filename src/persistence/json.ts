import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import type { ZodType } from 'zod';

type FileTimes = { atime: Date | number; mtime: Date | number };

/**
 * readers see the complete old or new value, and private files never inherit permissive defaults. `proceed` runs before each
 * further step and throws to abandon the write, leaving only cleanup of the temporary file.
 */
export async function writeJson(
  file: string,
  value: unknown,
  proceed?: () => void,
  times?: FileTimes,
): Promise<void> {
  await replaceFile(
    file,
    `${JSON.stringify(value, null, 2)}\n`,
    times,
    proceed,
  );
}

/** replaces a file whole, keeping `times` when given, so a reader ordering files by mtime sees no change. */
export async function replaceFile(
  file: string,
  content: string | Buffer,
  times?: FileTimes,
  proceed: () => void = () => {},
): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  proceed();
  const handle = await open(temporary, 'wx', 0o600);

  try {
    proceed();
    await handle.writeFile(content);
    proceed();
    await handle.sync();

    if (times) await handle.utimes(times.atime, times.mtime);

    await handle.close();
    proceed();
    await rename(temporary, file);
  } catch (error) {
    // the original failure is the one worth reporting, so cleanup failures stay quiet
    await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});

    throw error;
  }
}

/** undefined when the file is missing; unreadable, malformed or schema-invalid content throws. */
export async function readJson<T>(
  file: string,
  schema: ZodType<T>,
): Promise<T | undefined> {
  const text = await unlessGone(readFile(file, 'utf8'));

  return text === undefined ? undefined : schema.parse(JSON.parse(text));
}

/** whether a path is gone; ENOTDIR covers one under a stray file, such as Finder's .DS_Store, where a directory would be. */
export function gone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** undefined for a file that's gone; one that can't be read throws, so its caller reports it rather than skipping it. */
export const unlessGone = <T>(read: Promise<T>): Promise<T | undefined> =>
  read.catch((error: unknown) => {
    if (gone(error)) return undefined;

    throw error;
  });
