import { runCommand } from './command.js';

/** an ignored directory such as node_modules lists every file it holds. */
const listBuffer = 64 * 1024 * 1024;
const list = (output: string) => output.split('\0').filter(Boolean);

function* ancestors(path: string) {
  for (
    let end = path.lastIndexOf('/');
    end > 0;
    end = path.lastIndexOf('/', end - 1)
  )
    yield path.slice(0, end);
}

/**
 * the untracked and ignored files a merge of `commit` into HEAD would replace, relative to the checkout's top.
 * a three-way merge replaces an ignored file without a warning, and neither --no-overwrite-ignore nor a read-tree
 * dry run stops or reports it. reads only: merge-tree writes objects, never the index or the working tree.
 */
export async function mergeCollisions(
  cwd: string,
  commit: string,
): Promise<string[]> {
  const git = async (directory: string, ...args: string[]) =>
    (
      await runCommand('git', args, {
        cwd: directory,
        timeout: 60_000,
        maxBuffer: listBuffer,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
    ).stdout;

  const top = (await git(cwd, 'rev-parse', '--show-toplevel')).replace(
    /\n$/,
    '',
  );

  const theirs = (
    await git(
      top,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${commit}^{commit}`,
    )
  ).trim();

  // exit 1 is a merge with conflicts, whose tree still holds every path the merge writes
  const merged = await git(
    top,
    'merge-tree',
    '--write-tree',
    '--no-messages',
    'HEAD',
    theirs,
  ).catch((error: unknown) => {
    const { code, stdout } = error as { code?: unknown; stdout?: unknown };

    if (code === 1 && typeof stdout === 'string') return stdout;

    throw error;
  });

  // a conflict can move a file aside, to a path a rename would hide
  const created = list(
    await git(
      top,
      'diff',
      '--no-renames',
      '--name-only',
      '--diff-filter=A',
      '-z',
      'HEAD',
      merged.split('\n')[0]!,
    ),
  );

  if (!created.length) return [];

  const writes = new Set(created);
  const above = new Set(created.flatMap((path) => [...ancestors(path)]));

  // a nested repository is listed as its directory, with a trailing slash
  return list(await git(top, 'ls-files', '--others', '-z'))
    .map((path) => path.replace(/\/$/, ''))
    .filter(
      (path) =>
        writes.has(path) ||
        above.has(path) ||
        [...ancestors(path)].some((parent) => writes.has(parent)),
    );
}
