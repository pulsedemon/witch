import { quotedBytes } from '../core/repository/git-quoting.js';
import type { Run } from '../core/repository/repository.js';
import { shownPath } from '../paths.js';

/** a path as one character per byte, the form seeding and cleanup keep paths in, so a name that isn't UTF-8 stays exact. */
export const latin1 = (path: string) => Buffer.from(path).toString('latin1');
export const bytes = (path: string) => Buffer.from(path, 'latin1');
export const shown = (path: string) => shownPath(bytes(path));

/**
 * `call` on a path given as bytes, with a failure that names that path as shownPath spells it. node words one from the
 * path decoded as UTF-8, where a name that isn't UTF-8 reads as U+FFFD. `call` looks up that path alone, since a
 * failure that names another keeps node's wording.
 */
export async function lookup<T>(
  path: Buffer,
  call: (path: Buffer) => Promise<T>,
): Promise<T> {
  try {
    return await call(path);
  } catch (error) {
    const text = path.toString();

    if (error instanceof Error && 'path' in error && error.path === text)
      error.message = error.message.replace(
        `'${text}'`,
        () => `'${shownPath(path)}'`,
      );

    throw error;
  }
}

/**
 * the paths `git ls-files` lists, one character per byte. quoted, since a name that isn't UTF-8 would otherwise decode
 * to a literal U+FFFD, and a quoted byte takes up to four characters, so the buffer keeps the default's room for names.
 */
export async function gitPaths(run: Run, cwd: string, ...args: string[]) {
  const { stdout, stderr = '' } = await run(
    'git',
    ['-c', 'core.quotePath=true', 'ls-files', ...args],
    { cwd, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
  );

  const paths = stdout
    .split('\n')
    .filter(Boolean)
    .map((path) =>
      (path.startsWith('"')
        ? quotedBytes(path.slice(1, -1))
        : Buffer.from(path)
      ).toString('latin1'),
    );

  return { paths, stderr };
}
