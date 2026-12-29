import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Duplex, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { joinStops, signalGroup, stopOptions } from '../../agents/shutdown.js';
import { aborted, errorMessage, Refusal } from '../../errors.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { unlessGone } from '../../persistence/json.js';
import { trackRestartChild } from '../../restart-children.js';
import { quote } from '../../shell.js';
import { configEnv, gitEnv, parseStatus, statusArgs } from './repository.js';
import type { Repository, Run } from './repository.js';
import {
  branchInOperation,
  worktreeAliases,
  worktreeNames,
} from './branch-operations.js';
import { checkoutFiles } from './checkout-recovery.js';
import type { BaseTracking } from './head-retention.js';
import { holdIndex } from './lock-guard.js';
import { runCommand } from './command.js';
import { transactRefs } from './ref-transaction.js';

/** a password prompt would draw over the TUI, and nothing could answer it. */
export const gitIn = (
  cwd: string,
  signal?: AbortSignal,
  locale?: string,
  env = process.env,
) =>
  Object.assign(
    async (...args: string[]) =>
      (
        await runCommand('git', args, {
          cwd,
          timeout: 60_000,
          env: {
            ...gitEnv(args, env),
            GIT_TERMINAL_PROMPT: '0',
            ...(locale && { LC_ALL: locale }),
          },
          signal,
        })
      ).stdout.replace(/\n$/, ''),
    { cwd, signal, env } as {
      cwd: string;
      signal?: AbortSignal;
      env?: NodeJS.ProcessEnv;
    },
  );

export type Git = ReturnType<typeof gitIn>;

export type GitRead = (...args: string[]) => Promise<string>;

export const unlessExit1 = <T>(promise: Promise<T>, absent: T): Promise<T> =>
  promise.catch((error: unknown) => {
    if ((error as { code?: unknown } | null | undefined)?.code === 1)
      return absent;

    throw error;
  });

/** a Git config value, or '' when it's unset, which Git reports with exit 1. any other failure throws. */
export const configValue = (git: Git, key: string) =>
  unlessExit1(git('config', key), '');

export class FetchRefConflict extends Error {}

/** uses ssh batch mode to avoid passphrase and host key prompts unless the user configured an ssh command. */
export const remoteGit = async (git: Git, ...args: string[]) => {
  const own =
    process.env.GIT_SSH || (await configValue(git, 'core.sshCommand'));

  return git(
    ...(own ? [] : ['-c', 'core.sshCommand=ssh -o BatchMode=yes']),
    ...args,
  );
};

export const fetchRemote = async (git: Git, ...args: string[]) => {
  try {
    await remoteGit(git, 'fetch', ...args);
  } catch (error) {
    if (!(error instanceof Error)) throw error;

    const { code, stderr, killed } = error as Error & Record<string, unknown>;

    const diagnostics =
      typeof stderr === 'string'
        ? stderr
            .split(/\r?\n/)
            .filter((line) => /^(?:remote: )?(?:error|fatal):/.test(line))
        : [];

    if (
      code === 1 &&
      !killed &&
      diagnostics.length &&
      diagnostics.every(
        (line) =>
          /^error: cannot lock ref 'refs\/remotes\/[^\r\n]+': is at [0-9a-f]+ but expected [0-9a-f]+$/.test(
            line,
          ) ||
          /^error: fetching ref refs\/remotes\/[^\r\n]+ failed: incorrect old value provided$/.test(
            line,
          ),
      )
    )
      throw new FetchRefConflict(error.message, { cause: error });

    throw error;
  }
};

/** cleanup wrappers retain the fetch failure as their cause. */
export function isFetchRefConflict(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof FetchRefConflict) return true;

  return false;
}

export interface CheckoutProgress {
  phase?: 'published' | 'checking' | 'unconfirmed';
  /** the commit the ref moved to, which `phase` stops showing once the post-merge hook runs. a retry can plan another `target`. */
  published?: string;
  head?: string;
  target?: string;
  done?: boolean;
}

export const topLevel = (git: Git) => git('rev-parse', '--show-toplevel');

/**
 * the first fatal line of a Git call that exited 128 under `LC_ALL=C`. warnings can precede it, and a later line can be
 * the rest of a path with a line break in it.
 */
export function fatalLine(error: unknown): string | undefined {
  const { code, stderr } = (error ?? {}) as {
    code?: unknown;
    stderr?: unknown;
  };

  return code === 128 && typeof stderr === 'string'
    ? /^fatal: .*/m.exec(stderr)?.[0]
    : undefined;
}

/** whether a Git call failed on Git's own answer that its directory is outside a repository. a broken .git file says `not a git repository: <path>` instead. */
export const outsideRepository = (error: unknown): boolean =>
  !!fatalLine(error)?.startsWith('fatal: not a git repository (');

/**
 * the commit `ref` names. --end-of-options keeps a ref named like an option from being read as a flag, and --verify
 * keeps rev-parse from echoing that separator ahead of the commit.
 */
export const commitAt = (git: GitRead, ref: string) =>
  git('rev-parse', '--verify', '--end-of-options', ref);

export const read = async (git: Git) => parseStatus(await git(...statusArgs));

/** untracked files can stay because `git switch` refuses to overwrite them. */
export const changed = ({ staged, modified, conflicts }: Repository) =>
  !!(staged || modified || conflicts);

export const upstreamCommit = (git: Git, base: string) =>
  unlessExit1(
    git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${base}@{upstream}^{commit}`,
    ),
    undefined,
  );

/** an install fetches separately to recheck peer turns before moving files. both paths recheck the checkout before merging. */
export async function fastForward(
  git: Git,
  base: string,
  progress: CheckoutProgress = {},
  fetched?: { upstream: string; target: string },
  remote?: string | BaseTracking,
): Promise<boolean> {
  const before = await read(git);
  // a base pushed by commit ID tracks nothing, so it takes the copy on the remote its caller names
  const from = before.upstream ? undefined : remote;

  const left = (status: Repository) =>
    status.branch !== base ||
    changed(status) ||
    (typeof from === 'object' && status.upstream) ||
    (fetched && status.upstream !== fetched.upstream);

  if (left(before) || !before.commit) return false;

  let target: string;

  if (fetched) target = fetched.target;
  else if (typeof from === 'object') {
    const verify = async () => {
      if ((await git('remote', 'get-url', '--', from.name)) !== from.url)
        throw new Error('the head remote changed during cleanup');
    };

    // a custom refspec can map another branch to origin/main. use this fetch's result.
    const args = ['--porcelain', '--no-tags', '--no-prune', '--refmap=', '--'];
    const ref = `refs/heads/${base}`;
    await verify();
    const request = remoteGit(git, 'fetch', ...args, from.url, ref);

    // the command error can include credentials from the URL
    const row = await request.catch(() => {
      throw git.signal?.reason ?? new Error(`could not fetch ${ref}`);
    });

    await verify();
    target = /^\* 0+ ([a-f0-9]+) FETCH_HEAD$/.exec(row)?.[1] ?? '';
    checkObjectId(target);
  } else if (from) {
    // fetches the base itself for the same reason. --porcelain turns off submodule recursion, so the commit comes from
    // FETCH_HEAD, which another fetch in this worktree can overwrite before the read
    const ref = `refs/heads/${base}`;
    const args = ['--write-fetch-head', '--no-tags', '--no-prune', '--refmap='];
    await fetchRemote(git, ...args, '--', from, ref);
    const written = await readFile(await gitPath(git, 'FETCH_HEAD'), 'utf8');
    const row = /^([a-f0-9]+)\t\tbranch '(.*)' of [^\n]*\n$/.exec(written);

    if (row?.[2] !== base) throw new Error(`could not read the fetched ${ref}`);

    target = row[1]!;
    checkObjectId(target);
  } else {
    await fetchRemote(git);
    target = await commitAt(git, `${base}@{upstream}^{commit}`);
  }

  const head = before.commit;
  const ahead = target !== head && (await isAncestor(git, target, head));
  const next = ahead ? head : target;

  if (progress.head && head !== progress.head && head !== progress.target)
    return false;

  const matches = async (expected: string) => {
    const status = await read(git);

    return !left(status) && status.commit === expected;
  };

  const ready = async (expected = head) =>
    (await matches(expected)) && (await clearToMerge(git, !!fetched));

  if (!(await ready())) return false;

  if (progress.phase === 'published') {
    if (head !== progress.target) return false;

    await postMerge(git, progress);

    if (!(await matches(head))) return false;
  }

  progress.phase = 'checking';
  progress.head = head;
  progress.target = next;

  if (
    !(await advanceCheckout(
      git,
      base,
      head,
      target,
      next,
      progress,
      ready,
      from !== undefined,
    ))
  )
    return false;

  if (head !== next) await postMerge(git, progress);

  if (!(await ready(next))) return false;

  delete progress.phase;
  progress.head = next;
  progress.done = true;

  return true;
}

async function postMerge(git: Git, progress: CheckoutProgress) {
  git.signal?.throwIfAborted();
  progress.phase = 'checking';

  await ignoreHookExit(
    git,
    git('hook', 'run', '--ignore-missing', 'post-merge', '--', '0'),
  );
}

async function ignoreHookExit(git: Git, hook: Promise<string>) {
  try {
    await hook;
  } catch (error) {
    const { code, killed } = (error ?? {}) as {
      code?: unknown;
      killed?: boolean;
    };

    if (git.signal?.aborted || typeof code !== 'number' || killed) throw error;
  }
}

export function commonDirectory(git: Git) {
  return git('rev-parse', '--path-format=absolute', '--git-common-dir');
}

export const gitPath = (git: Git, name: string) =>
  git('rev-parse', '--path-format=absolute', '--git-path', name);

async function clearToMerge(git: Git, installing: boolean) {
  const pending = await pendingMerge(git);

  if (pending && !installing)
    throw new Error(`Git operation in progress (${pending})`);

  return !pending;
}

export async function pendingMerge(git: Git) {
  git.signal?.throwIfAborted();

  for (const name of [
    'MERGE_HEAD',
    'REVERT_HEAD',
    'sequencer',
    'rebase-merge',
    'rebase-apply',
  ]) {
    if (await unlessGone(stat(await gitPath(git, name)))) return name;
  }

  try {
    await git('show-ref', '--exists', 'CHERRY_PICK_HEAD');

    return 'CHERRY_PICK_HEAD';
  } catch (error) {
    if (git.signal?.aborted || (error as { code?: unknown }).code !== 2)
      throw error;
  }
}

function quoted(value: string) {
  return '"' + value.replace(/["\\]/g, '\\$&').replaceAll('\n', '\\n') + '"';
}

/** a bare key enables group sharing, while an explicit empty value uses the umask. */
export async function sharedRepositorySetting(git: Git) {
  const settings = await unlessExit1(
    git('config', '--null', '--get-regexp', '^core\\.sharedrepository$'),
    '',
  );

  const last = settings.split('\0').at(-2);

  if (!last) return '';

  const newline = last.indexOf('\n');

  return newline < 0
    ? 'sharedRepository\n'
    : `sharedRepository = ${quoted(last.slice(newline + 1))}\n`;
}

/** the keys of `config --null --list --show-scope` entries, which alternate scope and `key\nvalue`. */
const listedKeys = (entries: string[]) =>
  entries.filter((_, i) => i % 2).map((entry) => entry.split('\n', 1)[0]!);

export function silentHooks(keys: string[]) {
  const hooks = new Set<string>();

  for (const key of keys)
    if (key.startsWith('hook.') && key.endsWith('.event'))
      hooks.add(key.replace(/\.event$/, '.enabled'));

  // Git splits --config-env at the last equals sign, so a hook name can itself contain one.
  return [...hooks].map((key) => `--config-env=${key}=GIT_TERMINAL_PROMPT`);
}

async function effectiveConfig(git: Git) {
  const env = configEnv();
  const readConfig = gitIn(git.cwd, git.signal, undefined, env);

  const entries = (
    await readConfig('config', '--null', '--list', '--includes', '--show-scope')
  ).split('\0');

  return { env, entries };
}

/** Git splits branch merge options with split_cmdline before parsing grouped short flags. */
function mergeArguments(options: string, root: string) {
  const args: string[] = [];
  let arg = '';
  let quotedBy = '';
  let started = false;

  for (let i = 0; i < options.length; i++) {
    const char = options[i]!;

    if (!quotedBy && /[ \t\r\n]/.test(char)) {
      if (started) args.push(arg);

      arg = '';
      started = false;

      continue;
    }

    started = true;

    if (char === quotedBy) quotedBy = '';
    else if (!quotedBy && (char === "'" || char === '"')) quotedBy = char;
    else if (char === '\\' && quotedBy !== "'") arg += options[++i] ?? '';
    else arg += char;
  }

  if (started) args.push(arg);

  const strategies: string[] = [];

  const names = [
    'message',
    'file',
    'strategy',
    'strategy-option',
    'into-name',
    'cleanup',
  ];

  let rewritten = false;

  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;

    if (word === '--') break;

    const long = /^--([^=]+)(?:=(.*))?$/s.exec(word);
    const short = /^(-[qvne]*)([sXmF])(.*)$/s.exec(word);
    let option: string | undefined;
    let attached: string | undefined;
    let prefix: string;

    if (long) {
      option = names.find((name) => name.startsWith(long[1]!));

      if (!option) continue;

      attached = long[2];
      prefix = '--' + long[1] + '=';
    } else if (short) {
      option = short[2];
      attached = short[3] || undefined;
      prefix = short[1]! + option;
    } else continue;

    const value = attached ?? args[++i];

    if (value === undefined) break;

    if (option === 'strategy' || option === 's') strategies.push(value);

    if (option === 'file' || option === 'F') {
      args[i] = (attached === undefined ? '' : prefix) + resolve(root, value);
      rewritten = true;
    }
  }

  return {
    strategies,
    options: rewritten ? args.map(quote).join(' ') : options,
  };
}

/** resolve gitdir includes in the real checkout, before changing directories. */
async function checkoutSettings(
  git: Git,
  directory: string,
  base: string,
  moving: boolean,
  root: string,
) {
  const { env, entries } = await effectiveConfig(git);
  const local: string[] = [];
  const command: string[] = [];
  const filterRoot = quote(root);
  const expandedRoot = filterRoot.replaceAll('%', '%%');
  let storage = '';
  let strategies: string[] = [];
  let twoHead = '';

  for (let i = 0; i < entries.length - 1; i += 2) {
    const entry = entries[i + 1]!;
    const newline = entry.indexOf('\n');
    const key = newline < 0 ? entry : entry.slice(0, newline);
    let value = newline < 0 ? undefined : entry.slice(newline + 1);

    if (
      /^(include(if)?|extensions)\./.test(key) &&
      !key.startsWith('extensions.objectformat') &&
      !key.startsWith('extensions.partialclone')
    )
      continue;

    if (key.startsWith('hook.')) continue;

    if (key === 'lfs.storage') storage = value ?? '';

    if (key === `branch.${base}.mergeoptions` && value !== undefined)
      ({ strategies, options: value } = mergeArguments(value, root));

    if (key === 'pull.twohead') twoHead = value ?? '';

    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    const section = key.slice(0, first);
    const name = first === last ? '' : ' ' + quoted(key.slice(first + 1, last));
    // filters may use scripts and files relative to the original checkout.
    const cwd = key.endsWith('.process') ? filterRoot : expandedRoot;

    const setting =
      value && /^filter\..+\.(smudge|process|clean)$/.test(key)
        ? 'cd ' + cwd + ' && ' + value
        : value;

    const assignment = setting === undefined ? '' : ' = ' + quoted(setting);
    const lines = entries[i] === 'command' ? command : local;
    lines.push(`[${section}${name}]\n${key.slice(last + 1)}${assignment}\n`);
  }

  // ours and subtree override --ff-only even when the flag comes last.
  const selected = strategies.length ? strategies : twoHead.split(/\s+/);

  if (
    moving &&
    selected.some((strategy) => strategy === 'ours' || strategy === 'subtree')
  )
    throw new Error('The configured merge strategy prevents a fast-forward.');

  const override = join(directory, 'overrides');
  await writeFile(join(directory, 'config'), local.join(''), { mode: 0o600 });
  await writeFile(override, command.join(''), { mode: 0o600 });
  const common = await commonDirectory(git);

  const quiet = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.splitIndex=false',
    '-c',
    'core.fsmonitor=false',
  ];

  const disabled = silentHooks(listedKeys(entries));

  const options = [
    '-c',
    `include.path=${override}`,
    ...quiet,
    '-c',
    'maintenance.auto=false',
    '-c',
    `lfs.storage=${resolve(common, storage || 'lfs')}`,
  ];

  for (const key of Object.keys(env))
    if (/^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(key))
      delete env[key];

  return { env, options, disabled, quiet };
}

async function copyIfPresent(from: string, to: string) {
  try {
    await copyFile(from, to);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    return false;
  }
}

/** private refs let merge run without taking a second lock on the real reftable. */
async function privateCheckout(
  git: Git,
  directory: string,
  base: string,
  head: string,
  moving: boolean,
) {
  const ref = `refs/heads/${base}`;
  await git('check-ref-format', ref);
  await mkdir(dirname(join(directory, ref)), { recursive: true });
  await writeFile(join(directory, ref), head + '\n');
  await writeFile(join(directory, 'HEAD'), `ref: ${ref}\n`);
  await mkdir(join(directory, 'info'));

  for (const name of [
    'shallow',
    'info/grafts',
    'info/attributes',
    'info/exclude',
    'info/sparse-checkout',
  ])
    await copyIfPresent(await gitPath(git, name), join(directory, name));

  const prefix = process.env.GIT_REPLACE_REF_BASE || 'refs/replace/';

  const replacements = await git(
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    '--',
    prefix,
  );

  for (const line of replacements.split('\n').filter(Boolean)) {
    const [name, oid] = line.split(' ');
    await mkdir(dirname(join(directory, name!)), { recursive: true });
    await writeFile(join(directory, name!), oid + '\n');
  }

  const root = await topLevel(git);

  const { env, options, disabled, quiet } = await checkoutSettings(
    git,
    directory,
    base,
    moving,
    root,
  );

  const tree = join(directory, 'tree');
  await mkdir(tree);
  const objects = await gitPath(git, 'objects');

  const run = (index: string, signal = new AbortController().signal) => {
    const command = gitIn(root, signal, undefined, {
      ...env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_DIR: directory,
      GIT_COMMON_DIR: directory,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_WORK_TREE: tree,
    });

    return (...args: string[]) => command(...options, ...args);
  };

  const working = join(directory, 'index');
  const staged = run(working);

  const prepare = async (index: string) => {
    const exists = await copyIfPresent(index, working);

    if (exists) {
      const original = gitIn(git.cwd, git.signal, undefined, {
        ...process.env,
        GIT_INDEX_FILE: working,
      });

      if (await original('rev-parse', '--shared-index-path'))
        await original(
          ...quiet,
          ...disabled,
          'update-index',
          '--no-split-index',
        );
    } else await staged('read-tree', '--empty');

    return exists;
  };

  return { working, prepare, disabled, root, tree, run };
}

/** preparing can veto before Git takes ref locks. defer prepared until the published index matches the files. */
const transactionHook = `#!/bin/sh
set -e
case "$1" in
  preparing)
    cat > "$0.input"
    unset GIT_CONFIG_PARAMETERS
    if test "\${WITCH_GIT_PARAMETERS+x}" = x; then
      export GIT_CONFIG_PARAMETERS="$WITCH_GIT_PARAMETERS"
      unset WITCH_GIT_PARAMETERS
    fi
    exec git hook run --ignore-missing --to-stdin="$0.input" reference-transaction -- preparing
    ;;
  prepared) cat > "$0.input" ;;
  committed|aborted) cat > "$0.$1" ;;
esac
`;

export class CheckoutBusy extends Error {}

/** Git's prepare failure for a ref lock another writer holds. the quoted lock path can hold a newline. */
export function refBusy(code: unknown, stderr: unknown) {
  if (code !== 128 || typeof stderr !== 'string') return false;

  // a preparing hook can report its own files-backend error before reftable fails
  if (/(?:^|\n)fatal: prepare: cannot lock references\n?$/.test(stderr))
    return true;

  // the path itself can contain a quoted lock error, so read the errno after the last delimiter
  const failure =
    /^fatal: prepare: (?:cannot lock ref [^]*|Unable to create '[^]*\/packed-refs)\.lock': ([^\n]*)/m.exec(
      stderr,
    );

  return failure?.[1] === 'File exists.';
}

/** a switch writes files before taking HEAD.lock. hold index.lock too, including through rollback. */
async function advanceCheckout(
  git: Git,
  base: string,
  head: string,
  target: string,
  next: string,
  progress: CheckoutProgress,
  matches: () => Promise<boolean>,
  untracked: boolean,
): Promise<boolean> {
  for (const commit of [head, target]) checkObjectId(commit);

  const index = await gitPath(git, 'index');
  const lock = index + '.lock';
  const directory = await mkdtemp(index + '.witch-');
  const original = join(directory, 'original');
  const transaction = gitIn(git.cwd);
  const moving = head !== next;
  const stop = new AbortController();

  const signal = git.signal
    ? AbortSignal.any([git.signal, stop.signal])
    : stop.signal;

  try {
    const { working, prepare, disabled, tree, run, root } =
      await privateCheckout(git, directory, base, head, moving);

    const forward = run(working, signal);
    const capture = join(directory, 'reference-transaction');

    if (moving) await writeFile(capture, transactionHook, { mode: 0o700 });

    const notify = (runner: Git, phase: string) =>
      runner(
        'hook',
        'run',
        '--ignore-missing',
        `--to-stdin=${capture}.input`,
        'reference-transaction',
        '--',
        phase,
      );

    let hadIndex = false;
    let replaced = false;
    let checked = false;
    let outcome: 'committed' | 'aborted' | undefined = 'aborted';
    let approval: Promise<boolean> | undefined;
    let recovery: Awaited<ReturnType<typeof checkoutFiles>> | undefined;

    async function rollback() {
      try {
        await recovery?.rollback();
      } finally {
        if (replaced) {
          if (hadIndex) await rename(original, index);
          else await unlink(index);
        }
      }
    }

    async function approve() {
      if (!(await matches())) return false;

      signal.throwIfAborted();

      if (moving)
        recovery = await checkoutFiles(
          forward,
          root,
          directory,
          tree,
          head,
          next,
        );

      try {
        await forward(
          'merge',
          '--ff-only',
          '--no-squash',
          '--no-autostash',
          '--no-overwrite-ignore',
          target,
        );

        if (
          (await commitAt(forward, 'HEAD')) !== next ||
          (await forward('write-tree')) !==
            (await commitAt(transaction, `${next}^{tree}`))
        )
          throw new Error('Git did not produce the expected fast-forward.');

        if (moving) {
          if (!(await matches())) return false;

          await recovery!.apply(signal);
          const ready = join(directory, 'ready');
          signal.throwIfAborted();
          await copyFile(working, ready);
          signal.throwIfAborted();
          await rename(ready, index);
          replaced = true;
          signal.throwIfAborted();
          await notify(gitIn(git.cwd, signal), 'prepared');
          // a target chosen without an upstream can't publish once the hook sets one
          const ref = `refs/heads/${base}`;
          const runner = gitIn(git.cwd, signal, undefined, git.env);

          if (
            untracked &&
            (await runner('for-each-ref', '--format=%(upstream)', '--', ref))
          )
            throw new Error(
              `${base} gained an upstream while its fast-forward was prepared`,
            );
        }

        signal.throwIfAborted();
        checked = true;

        return true;
      } catch (error) {
        await rollback();

        throw error;
      }
    }

    const published = () => {
      outcome = 'committed';
      progress.phase = 'published';
      progress.published = next;
    };

    await writeFile(lock, '', { flag: 'wx' }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST')
          throw new CheckoutBusy('The checkout index is locked.');

        throw error;
      },
    );

    let deadline: NodeJS.Timeout | undefined;
    const preparing = new AbortController();
    const cancel = () => preparing.abort(git.signal?.reason);
    git.signal?.addEventListener('abort', cancel, { once: true });
    const prepared = () => git.signal?.removeEventListener('abort', cancel);

    try {
      git.signal?.throwIfAborted();
      hadIndex = await prepare(index);

      if (hadIndex) await copyFile(index, original);

      const recoveryUpdate = ['option no-deref', `update ORIG_HEAD ${head}`];

      const args = [
        ...disabled,
        '-c',
        `core.hooksPath=${moving ? directory : '/dev/null'}`,
      ];

      const guard = `verify HEAD ${head}`;

      const separate =
        !moving && (await git('rev-parse', '--show-ref-format')) !== 'reftable';

      let work = approve;

      if (separate) {
        const path = await gitPath(git, 'ORIG_HEAD');
        const snapshot = () => unlessGone(lstat(path, { bigint: true }));
        const previous = await snapshot();

        // Git replaces the loose ref by rename. a newer recovery point wins without invalidating the checkout.
        const unchanged = async () => {
          const current = await snapshot();

          return (
            current?.ino === previous?.ino &&
            current?.ctimeNs === previous?.ctimeNs
          );
        };

        const limit = (phase: string) => {
          const expire = () =>
            preparing.abort(new Error(`Timed out ${phase} the Git HEAD guard`));

          return setTimeout(expire, 60_000);
        };

        deadline = limit('preparing');
        // forward cancellation without the caller's deadline. HEAD must stay locked until Git exits.
        const child = gitIn(git.cwd, stop.signal);
        const cancelUpdate = () => stop.abort();

        work = async () => {
          git.signal?.addEventListener('abort', cancelUpdate, { once: true });

          try {
            if (await approve())
              await transactRefs(child, recoveryUpdate, unchanged, { args });

            // committing this guard writes a zero destination to the HEAD reflog on the files backend.
            return false;
          } finally {
            git.signal?.removeEventListener('abort', cancelUpdate);
            deadline = limit('releasing');
          }
        };
      }

      const committed = await transactRefs(
        gitIn(git.cwd, preparing.signal),
        separate
          ? [guard]
          : [...recoveryUpdate, moving ? `update HEAD ${next} ${head}` : guard],
        () => {
          preparing.signal.throwIfAborted();
          stop.signal.throwIfAborted();
          prepared();
          clearTimeout(deadline);

          return (approval = work());
        },
        separate
          ? { args, timeout: 0 }
          : { message: `merge ${target}: Fast-forward`, args },
      );

      if (committed && moving) published();

      return checked;
    } catch (error) {
      stop.abort(error);
      // a command timeout can return while the approval callback is still recovering files.
      await approval?.catch(() => {});

      if (moving && checked) {
        outcome = undefined;
        progress.phase = 'unconfirmed';
        const current = await commitAt(transaction, `refs/heads/${base}`);

        if (current === next) {
          if (await unlessGone(stat(capture + '.committed'))) published();

          git.signal?.throwIfAborted();

          return outcome === 'committed';
        }

        if (current === head) {
          outcome = 'aborted';
          await rollback();
        }
      }

      git.signal?.throwIfAborted();
      const failure = error as { code?: unknown; stderr?: unknown } | null;

      if ((!approval || !moving) && refBusy(failure?.code, failure?.stderr))
        throw new CheckoutBusy('The checkout reference is locked.', {
          cause: error,
        });

      throw error;
    } finally {
      clearTimeout(deadline);
      prepared();
      await unlink(lock);

      if (moving && outcome && (await unlessGone(stat(capture + '.input')))) {
        const hooks = gitIn(git.cwd, new AbortController().signal);
        await ignoreHookExit(hooks, notify(hooks, outcome));
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

type BuildGuard = NonNullable<Parameters<Run>[2]['checkout']>;

/** a null code means the guard closed its report without a result, as when it died before running Git. */
function guardFailure(code: number | null, diagnostic: string) {
  const outcome = code === null ? 'ended without a result' : `exited ${code}`;

  return `Git checkout guard ${outcome}: ${diagnostic.trim()}`;
}

/** the guard inherits Git's input. EOF aborts the transaction only after the last build member exits. */
export async function guardBuild(
  git: Git,
  base: string,
  head: string,
  build: (guard: BuildGuard, snapshot: string) => Promise<'moved' | void>,
  closing?: AbortSignal,
) {
  checkObjectId(head);
  const indexLock = (await gitPath(git, 'index')) + '.lock';
  const { env, entries } = await effectiveConfig(git);

  const args = [
    ...silentHooks(listedKeys(entries)),
    '-c',
    'core.hooksPath=/dev/null',
    'update-ref',
    '--stdin',
  ];

  git.signal?.throwIfAborted();

  const child = spawn(
    '/usr/bin/perl',
    ['-e', holdIndex, indexLock, 'git', ...args],
    {
      cwd: git.cwd,
      env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
      detached: true,
      // node closes a child's stdin when the launcher exits, even when git still needs it.
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    },
  );

  trackRestartChild(child, 'index guard launcher');
  const input = child.stdio[3] as Duplex;
  const report = child.stdio[4] as Readable;
  const reports = createInterface({ input: report });
  let reporting = true;
  reports.once('close', () => (reporting = false));
  let result: number | undefined;

  reports.on('line', (line) => {
    const status = /^result (\d+)$/.exec(line);

    if (status) result = Number(status[1]);
  });

  let diagnostic = '';

  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    diagnostic += chunk;
  });

  const {
    promise: closed,
    resolve: exited,
    reject,
  } = Promise.withResolvers<number | null>();

  child.once('error', reject);
  child.once('close', (code) => exited(result ?? (code === 0 ? null : code)));
  void closed.catch(() => {});
  const lines = createInterface({ input: child.stdout! });
  // closing the reader releases preparation. only the build callback can give up Git's input while staging.
  let deadline = Infinity;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const overdue = Promise.withResolvers<never>();
  void overdue.promise.catch(reject);
  // after the deadline, Git's input stays open until the build callback settles.
  let building: Promise<unknown> | undefined;

  const arm = () => {
    const next = Math.min(
      stopOptions(git.signal)?.deadline ?? Infinity,
      stopOptions(closing)?.deadline ?? Infinity,
    );

    if (next >= deadline) return;

    deadline = next;
    clearTimeout(expiry);

    expiry = setTimeout(
      () => {
        expired = true;
        lines.close();

        overdue.reject(
          git.signal?.aborted ? git.signal.reason : closing?.reason,
        );
      },
      Math.max(0, deadline - performance.now()),
    );
  };

  git.signal?.addEventListener('abort', arm, { once: true });
  closing?.addEventListener('abort', arm, { once: true });
  arm();
  input.on('error', () => {});
  const guard: BuildGuard = { input };

  const stop = () => {
    input.destroy();

    if (child.pid && result === undefined && reporting)
      signalGroup(child.pid, 'SIGTERM');
  };

  let prepared = false;
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, 60_000);

  git.signal?.addEventListener('abort', stop, { once: true });

  const finishPreparation = () => {
    clearTimeout(timer);
    git.signal?.removeEventListener('abort', stop);
  };

  try {
    input.write(`start\nupdate HEAD ${head} ${head}\nprepare\n`);
    let snapshot: string | undefined;

    for await (const line of lines) {
      if (!snapshot) {
        snapshot = line;

        continue;
      }

      if (line === 'index busy') return 'busy';

      if (line !== 'prepare: ok') continue;

      finishPreparation();
      prepared = true;
      const status = await read(git);

      if (
        status.branch !== base ||
        status.commit !== head ||
        changed(status) ||
        (await pendingMerge(git))
      )
        return 'moved';

      git.signal?.throwIfAborted();
      const built = build(guard, snapshot);
      building = built.catch(() => {});

      return (await Promise.race([built, overdue.promise])) ?? 'built';
    }

    git.signal?.throwIfAborted();

    if (timedOut) throw new Error('Timed out preparing Git checkout guard');

    const code = await closed;
    const current = await read(git);

    if (current.branch !== base || current.commit !== head) return 'moved';

    if (refBusy(code, diagnostic)) return 'busy';

    throw new Error(guardFailure(code, diagnostic));
  } finally {
    finishPreparation();
    lines.close();

    if (expired && building) void building.then(() => input.destroy());
    else input.destroy();

    try {
      if (!guard.released)
        await closed.then((code) => {
          if (prepared && code !== 0 && !git.signal?.aborted)
            throw new Error(guardFailure(code, diagnostic));
        });
    } finally {
      clearTimeout(expiry);
      git.signal?.removeEventListener('abort', arm);
      closing?.removeEventListener('abort', arm);

      if (guard.released || expired) {
        child.stdout!.destroy();
        child.stderr!.destroy();
        report.destroy();
        child.unref();
      }
    }
  }
}

/** git answers no with exit 1; any other failure throws. */
export const isAncestor = (git: GitRead, ancestor: string, commit: string) =>
  unlessExit1(
    git('merge-base', '--is-ancestor', ancestor, commit).then(() => true),
    false,
  );

/** the ref a symbolic branch points at, even one that doesn't exist yet, or nothing for an ordinary branch. */
export const symbolicTarget = (
  git: Git,
  branch: string,
  ...options: string[]
) =>
  unlessExit1<string | undefined>(
    git(...options, 'symbolic-ref', '--quiet', `refs/heads/${branch}`),
    undefined,
  );

/** switching to the stale base would check out files the merge stopped tracking over their ignored replacements. */
export async function advanceBase(git: Git, base: string, commonDir: string) {
  const upstream = await upstreamCommit(git, base);
  const local = await refHead(git, base);

  if (!local || !upstream || local === upstream) return;

  if (!(await isAncestor(git, local, upstream))) return;

  if (
    (await symbolicTarget(git, base)) ||
    (await git(
      'for-each-ref',
      '--format=%(worktreepath)',
      `refs/heads/${base}`,
    )) ||
    (await branchInOperation(commonDir, base))
  )
    return;

  // a base made symbolic after the checks is overwritten, never followed into a branch they didn't cover
  await git('update-ref', '--no-deref', `refs/heads/${base}`, upstream, local);
}

/** serialize cleanup in the git directory. only exclude readers of the work tree once the operation needs to write. */
export async function lockCheckout(git: Git) {
  // separate reads keep newlines in either path from becoming separators
  const [gitDir, top] = await Promise.all([
    git('rev-parse', '--absolute-git-dir'),
    git('rev-parse', '--path-format=absolute', '--show-toplevel'),
  ]);

  const metadata = await tryOpenLocked(gitDir, constants.O_RDONLY);

  if (!metadata) return;

  let writer: FileHandle | undefined;

  return {
    gitDir,
    top,
    async write() {
      writer ??= await tryOpenLocked(top, constants.O_RDONLY);

      return !!writer;
    },
    /** the open lock descriptors, for a command that must keep them held past this process. */
    handles: () => (writer ? [metadata, writer] : [metadata]),
    close: () => joinStops([writer?.close(), metadata.close()]),
  };
}

interface CheckoutAccess {
  controller: AbortController;
  lock: Promise<FileHandle | undefined>;
  ready: Promise<boolean>;
  users: number;
}

/** turns and native work share a lock, but Escape cancels only the turn's wait for it. */
export class CheckoutUse {
  private turn?: PromiseWithResolvers<never>;
  private native = false;
  private access?: CheckoutAccess;

  constructor(private readonly notice: (text: string) => void) {}

  async enter(cwd: string): Promise<void> {
    const turn = (this.turn ??= Promise.withResolvers<never>());
    await Promise.race([this.acquire(cwd), turn.promise]);
  }

  /** a notification can start Claude without waiting for enter. refuse its tools while the writer holds the checkout. */
  async ready(): Promise<boolean> {
    const access = this.access;

    return !!access && (await access.ready) && access === this.access;
  }

  /** a worker can outlive its turn and connection. its exit releases only the checkout it started in. */
  retainUntil(exit: Promise<unknown>): void {
    const access = this.access;

    if (!access) return;

    access.users++;
    const release = () => this.drop(access);
    void exit.then(release, release).catch(this.failed);
  }

  private readonly failed = (error: unknown) => {
    if (!aborted(error))
      this.notice(
        `Witch couldn't update the checkout lock: ${errorMessage(error)}`,
      );
  };

  observe(cwd: string | undefined): void {
    if (this.native === !!cwd) return;

    this.native = !!cwd;

    if (this.turn) return;

    const change = cwd ? this.acquire(cwd) : this.close();
    void change?.catch(this.failed);
  }

  private acquire(cwd: string) {
    if (!this.access) {
      const controller = new AbortController();
      const first = Promise.withResolvers<boolean>();

      const lock = this.share(cwd, controller.signal, () =>
        first.resolve(false),
      );

      const access = { controller, lock, ready: first.promise, users: 1 };
      this.access = access;

      void lock.then(
        () => {
          access.ready = Promise.resolve(true);
          first.resolve(true);
        },
        () => first.resolve(false),
      );
    }

    return this.access.lock;
  }

  private async share(
    cwd: string,
    signal: AbortSignal,
    busy: () => void,
  ): Promise<FileHandle | undefined> {
    try {
      const git = gitIn(cwd, signal, 'C');
      const root = await topLevel(git);
      let waiting = false;

      for (;;) {
        signal.throwIfAborted();

        const lock = await tryOpenLocked(root, constants.O_RDONLY, {
          shared: true,
        });

        if (lock) return lock;

        if (!waiting) {
          busy();

          if (this.turn)
            this.notice('Waiting for Witch to finish updating this checkout.');
        }

        waiting = true;
        await delay(100, undefined, { signal });
      }
    } catch (error) {
      signal.throwIfAborted();

      if (
        !outsideRepository(error) &&
        fatalLine(error) !== 'fatal: this operation must be run in a work tree'
      )
        throw error;
    }
  }

  cancel(): void {
    this.turn?.reject(
      new Refusal('Turn interrupted while waiting for the checkout.'),
    );
  }

  release(): Promise<void> | undefined {
    this.turn = undefined;

    if (!this.native) return this.close();
  }

  private close() {
    const access = this.access;
    this.access = undefined;

    if (access) return this.drop(access);
  }

  private drop(access: CheckoutAccess) {
    if (--access.users) return;

    access.controller.abort();

    // enter or observe reports any acquisition failure
    return access.lock.then(
      (lock) => lock?.close(),
      () => {},
    );
  }
}

/** an absent ref is expected after an interrupted deletion, but a Git failure is not absence. */
export async function refHead(
  git: Git,
  branch: string,
): Promise<string | undefined> {
  return unlessExit1<string | undefined>(
    git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`),
    undefined,
  );
}

export async function branchHeld(git: Git, branch: string): Promise<boolean> {
  const common = await commonDirectory(git);

  if (await branchInOperation(common, branch)) return true;

  const ref = `refs/heads/${branch}`;

  const refs = await git(
    'for-each-ref',
    '--format=%(refname)%09%(worktreepath)',
    ref,
  );

  const holder = refs.split('\n').find((line) => line.startsWith(`${ref}	`));

  if (holder?.slice(ref.length + 1)) return true;

  // once the ref is gone for-each-ref has no row, but a worktree's unborn HEAD still names it
  if (!holder && (await worktreeNames(git, ref))) return true;

  if (holder && (await worktreeAliases(common, ref))) return true;

  return branchInOperation(common, branch);
}

export function checkObjectId(commit: string) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit))
    throw new Error('the branch tip was not a Git object ID');
}

export function reconcilePull(progress: CheckoutProgress, head: string): void {
  if (!progress.phase && progress.target && head === progress.target) {
    progress.head = progress.target;
    progress.done = true;
  }
}
