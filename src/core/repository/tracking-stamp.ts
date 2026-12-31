import { readFile, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { dirname, resolve } from 'node:path';
import { unlessGone } from '../../persistence/json.js';
import { fatalLine, gitIn, unlessExit1 } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { streamCommand } from './command.js';
import { gitEnv } from './repository.js';

/**
 * the config files Git reads outside the repository's own, and the repository's, with the spelling Git opens them
 * by: `git var` decides which global and system files apply but normalizes `..`, so the default global files are
 * built from `HOME` and `XDG_CONFIG_HOME` as set, and an override keeps its own spelling.
 */
async function configRoots(git: Git, top = git.cwd) {
  const files = new Set<string>();

  const absolute = (file: string) =>
    file.startsWith('/') ? file : `${top}/${file}`;

  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  const config = `${common}/config`;
  files.add(config);

  // Git reads the extension from the common config file alone
  const worktree = await unlessExit1(
    git(
      'config',
      '--file',
      config,
      '--no-includes',
      '--bool',
      'extensions.worktreeConfig',
    ),
    '',
  );

  if (worktree === 'true')
    files.add(
      `${await git('rev-parse', '--absolute-git-dir')}/config.worktree`,
    );

  const env = git.env ?? process.env;
  const { HOME: home, XDG_CONFIG_HOME: xdg } = env;

  if (await unlessExit1(git('var', 'GIT_CONFIG_GLOBAL'), '')) {
    if (env.GIT_CONFIG_GLOBAL) files.add(absolute(env.GIT_CONFIG_GLOBAL));
    else {
      if (xdg) files.add(absolute(`${xdg}/git/config`));
      else if (home !== undefined) files.add(`${home}/.config/git/config`);

      if (home !== undefined) files.add(`${home}/.gitconfig`);
    }
  }

  // a path with a newline is still one path, and Git normalizes the system override before opening it
  const system = await unlessExit1(git('var', 'GIT_CONFIG_SYSTEM'), '');

  if (system) files.add(absolute(system));

  return files;
}

/** a stamp of each file that changes when it is replaced, written or removed. */
async function stampFiles(files: Iterable<string>, signal?: AbortSignal) {
  const stamps = [];

  for (const file of files) {
    signal?.throwIfAborted();

    // a stat on an unavailable mount must not outlast the stop
    const entry = await abortable(
      unlessGone(stat(file, { bigint: true })),
      signal,
    );

    stamps.push(
      entry?.isFile() ? `${entry.ino}:${entry.ctimeNs}:${entry.size}` : '',
    );
  }

  return stamps.join(',');
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;

  return new Promise<T>((resolvePromise, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });

    promise
      .then(resolvePromise, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
}

/** include targets can gain their first setting during the checkout read. */
export async function configFiles(git: Git) {
  const files = await configRoots(git);

  const includes = await unlessExit1(
    git(
      'config',
      '--null',
      '--show-origin',
      '--type=path',
      '--get-regexp',
      '^include(if\\..*)?\\.path$',
    ),
    '',
  );

  const entries = includes.split('\0');

  for (let i = 0; i + 1 < entries.length; i += 2) {
    const origin = entries[i]!.match(/^file:(.+)$/s)?.[1];
    const entry = entries[i + 1]!;
    const target = entry.slice(entry.indexOf('\n') + 1);

    if (origin && target) {
      const source = resolve(git.cwd, origin);
      files.add(source);
      files.add(resolve(dirname(source), target));
    }
  }

  return () => stampFiles(files);
}

/** the NUL-separated fields of a Git config listing, streamed since it can exceed the command buffer. */
async function* configFields(git: Git, args: string[]) {
  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    env: gitEnv(args, git.env ?? process.env),
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();
  // a character split across chunks must not decode to a replacement
  const decoder = new StringDecoder('utf8');
  let pending = '';

  try {
    for await (const chunk of read.output) {
      const fields = (pending + decoder.write(chunk as Buffer)).split('\0');
      pending = fields.pop()!;

      for (const field of fields) {
        // a name that is not UTF-8 cannot be stamped as Git opens it
        if (field.includes('\uFFFD'))
          throw new Error('Git config names a path that is not valid UTF-8');

        yield field;
      }
    }

    await read.finished;
  } finally {
    await read.close();
  }
}

/** Git's own expansion of `~/`, `~user/` and `%(prefix)/`, which a conditional include may not allow. */
async function expandedPath(git: Git, path: string) {
  const c = gitIn(git.cwd, git.signal, 'C', git.env);

  return c(
    'config',
    '--file',
    '/dev/null',
    '--type=path',
    '--default',
    path,
    '--get',
    'witch.path',
  );
}

/**
 * the files base tracking can come from: the repository's config roots and HEAD (or the reftable list holding it),
 * every origin Git reads, and every include target, active or not, which can gain its first setting later.
 * a conditional target that cannot be read stays optional, so it need not exist or expand.
 * relative origins keep Git's spelling from `top`, so `..` after a symlink resolves as Git resolves it.
 */
async function trackingFiles(git: Git, top: string) {
  const required = await configRoots(git, top);
  const gitDir = await git('rev-parse', '--absolute-git-dir');

  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  // the branch an onbranch include sees is HEAD's, through any symbolic refs
  if ((await git('rev-parse', '--show-ref-format')) === 'reftable')
    required.add(
      await git(
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'reftable/tables.list',
      ),
    );
  else {
    let file = `${gitDir}/HEAD`;

    for (let hops = 0; hops < 8; hops++) {
      required.add(file);
      const text = await unlessGone(readFile(file, 'utf8'));
      const target = text?.match(/^ref: (.+)\n?$/s)?.[1];

      if (!target) break;

      file = `${common}/${target}`;
    }
  }

  const absolute = (path: string) =>
    path.startsWith('/') ? path : `${top}/${path}`;

  const origins = configFields(git, [
    'config',
    '--show-origin',
    '--null',
    '--name-only',
    '--list',
  ]);

  let index = 0;

  for await (const field of origins)
    if (index++ % 2 === 0 && field.startsWith('file:'))
      required.add(absolute(field.slice('file:'.length)));

  const optional = new Set<string>();

  const listing = configFields(git, [
    'config',
    '--null',
    '--show-origin',
    '--list',
  ]);

  let origin = '';
  index = 0;

  const includes: { conditional: boolean; source: string; target: string }[] =
    [];

  // drained first, since a probe awaited mid-stream can leave Git blocked on a full pipe
  for await (const field of listing) {
    if (index++ % 2 === 0) {
      origin = field;

      continue;
    }

    const newline = field.indexOf('\n');

    // an include with no value has no target
    if (newline < 0) continue;

    const key = field.slice(0, newline);
    const target = field.slice(newline + 1);

    if (target && /^include(if\..*)?\.path$/s.test(key))
      includes.push({
        conditional: key.startsWith('includeif.'),
        source: origin.startsWith('file:') ? absolute(origin.slice(5)) : '',
        target,
      });
  }

  const expanded = new Map<string, string | undefined>();

  for (const { conditional, source, target: written } of includes) {
    let target = written;
    const prefix = /^(~[^/]*\/?|%\(prefix\)\/)/.exec(target)?.[0];

    if (prefix) {
      if (!expanded.has(prefix))
        expanded.set(
          prefix,
          await expandedPath(git, prefix).catch((error: unknown) => {
            if (
              conditional &&
              fatalLine(error)?.includes('failed to expand user dir')
            )
              return undefined;

            throw error;
          }),
        );

      const path = expanded.get(prefix);

      if (path === undefined) continue;

      target = path + target.slice(prefix.length);
    }

    // a relative target is only meaningful beside a file source
    if (!target.startsWith('/') && !source) continue;

    const file = target.startsWith('/')
      ? target
      : `${source.slice(0, source.lastIndexOf('/'))}/${target}`;

    (conditional ? optional : required).add(file);
  }

  for (const file of required) optional.delete(file);

  return { required, optional };
}

/** one stamp over the files, an unreadable optional one by its error code. */
async function stampTracking(
  { required, optional }: Awaited<ReturnType<typeof trackingFiles>>,
  signal?: AbortSignal,
) {
  const stamps = [await stampFiles(required, signal)];

  for (const file of optional)
    try {
      stamps.push(await stampFiles([file], signal));
    } catch (error) {
      signal?.throwIfAborted();
      stamps.push(`!${(error as { code?: unknown }).code}`);
    }

  return stamps.join('|');
}

const fileKey = ({
  required,
  optional,
}: Awaited<ReturnType<typeof trackingFiles>>) =>
  `${[...required].join('\0')}\n${[...optional].join('\0')}`;

/**
 * the stamp of the files base tracking can come from, taken only if a second look at them finds the same files, so a
 * file that became active during the first look can't escape it. the returned check reads the filesystem alone.
 */
export async function trackingStamp(git: Git, top: string) {
  const files = await trackingFiles(git, top);
  const stamp = await stampTracking(files, git.signal);

  if (
    fileKey(await trackingFiles(git, top)) !== fileKey(files) ||
    stamp !== (await stampTracking(files, git.signal))
  )
    return undefined;

  return async () => stamp === (await stampTracking(files, git.signal));
}
