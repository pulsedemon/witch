import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, existsSync, type BigIntStats, type Dirent } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import type { Readable } from 'node:stream';
import { shownPath } from '../../paths.js';
import { gone, unlessGone } from '../../persistence/json.js';
import { sameEntry } from './branch-operations.js';
import {
  branchHeld,
  checkObjectId,
  commonDirectory,
  gitIn,
  gitPath,
  sharedRepositorySetting,
  symbolicTarget,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { branchTarget, headGit } from './branch-refs.js';
import type { PullRequest } from './pull-requests.js';
import { readRegisteredHead } from './registered-head.js';
import type { RegisteredHead } from './registered-head.js';
import { observationsBusy, upstreamUnseen } from './upstream-observation.js';
import { RetryHeadLookup } from './head-retention.js';
import { holdRef, transactRefs } from './ref-transaction.js';
import { streamCommand } from './command.js';
import { gitEnv } from './repository.js';

/** a digest of the whole config, hashed as it streams, since the list can exceed the command buffer. */
export async function configDigest(git: Git): Promise<string> {
  const args = ['config', '--null', '--list'];

  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    env: gitEnv(args, process.env),
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();
  const hash = createHash('sha256');

  try {
    for await (const chunk of read.output) hash.update(chunk as Buffer);

    await read.finished;
  } finally {
    await read.close();
  }

  return hash.digest('hex');
}

/**
 * whether the ref exists. `show-ref --verify` opens it by path, as the deletion's transaction will, so a loose ref that
 * differs in case on a case-insensitive filesystem still counts. `rev-parse` would also resolve a tag named like it.
 */
const refExists = (git: Git, ref: string) =>
  unlessExit1(
    git('show-ref', '--verify', '--quiet', ref).then(() => true),
    false,
  );

export async function siblingPresent(git: Git, name: string) {
  return (
    (await refExists(git, `refs/heads/${name}`)) ||
    !!(await symbolicTarget(git, name))
  );
}

async function conflictingRef(git: Git, upstream: string) {
  for (
    let end = upstream.lastIndexOf('/');
    end > 'refs'.length;
    end = upstream.lastIndexOf('/', end - 1)
  ) {
    const parent = upstream.slice(0, end);

    if (await refExists(git, parent))
      return [
        parent,
        await git('show-ref', '--verify', '--hash', parent),
      ] as const;
  }

  const descendant = await git(
    'for-each-ref',
    '--count=1',
    '--format=%(refname)%09%(objectname)',
    upstream + '/',
  );

  if (descendant) {
    const [ref, oid] = descendant.split('\t');

    return [ref!, oid!] as const;
  }
}

/** packed refs can have distinct names but need the same loose lock on this volume. */
async function baseLockAliases(git: Git, base: string, refs: string[]) {
  const candidates = refs.filter(
    (ref) => ref !== base && ref.split('/').length === base.split('/').length,
  );

  if (
    !candidates.length ||
    (await git('rev-parse', '--show-ref-format')) === 'reftable'
  )
    return;

  const common = await commonDirectory(git);
  const probe = await mkdtemp(join(common, 'witch-locks-'));

  try {
    await mkdir(join(probe, base + '.lock'), { recursive: true });

    const aliases = candidates.filter((ref) =>
      existsSync(join(probe, ref + '.lock')),
    );

    if (aliases.length) return { common, aliases };
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

/** Git can name a blocker that for-each-ref omits, including a dangling symref in reftable. */
export async function blockingBranch(
  git: Git,
  name: string,
  diagnostic: string,
  present = siblingPresent,
) {
  const hint = /'refs\/heads\/([^ ]+)' exists; cannot create '/.exec(
    diagnostic,
  )?.[1];

  if (hint && (hint.startsWith(name + '/') || name.startsWith(hint + '/'))) {
    await git('check-ref-format', `refs/heads/${hint}`);

    if (await present(git, hint)) return hint;
  }

  // a parent stored as a symlink can give only a directory creation error
  for (
    let end = name.lastIndexOf('/');
    end > 0;
    end = name.lastIndexOf('/', end - 1)
  ) {
    const parent = name.slice(0, end);

    if (await present(git, parent)) return parent;
  }

  // APFS can resolve a different spelling and Git reports only a nonempty directory.
  const directory = await gitPath(git, `refs/heads/${name}`);

  const entries = await unlessGone(
    readdir(directory, { recursive: true, withFileTypes: true }),
  );

  for (const entry of entries ?? []) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const suffix = relative(directory, join(entry.parentPath, entry.name));
    const child = `${name}/${suffix}`;

    if (
      (await unlessExit1(
        git('check-ref-format', `refs/heads/${child}`).then(() => true),
        false,
      )) &&
      (await present(git, child))
    )
      return child;
  }
}

/** share the ref locks without loading hooks that can change between config discovery and Git startup. */
export async function holdMissingBranch(
  git: Git,
  name: string,
  work: (common: string, held: Git) => Promise<void>,
  cleanupFailed: (directory: string, error: unknown) => void,
) {
  await git('check-ref-format', `refs/heads/${name}`);
  const common = await commonDirectory(git);

  const formats = await git(
    'rev-parse',
    '--show-ref-format',
    '--show-object-format',
  );

  const [refs, objects] = formats.split('\n');

  // older Git echoes the unknown option and supports only files.
  if (
    (refs !== 'files' && refs !== '--show-ref-format' && refs !== 'reftable') ||
    (objects !== 'sha1' && objects !== 'sha256')
  )
    throw new Error('unknown Git repository format');

  // Git can recreate shared parent directories when locking a missing loose ref.
  const sharing = await sharedRepositorySetting(git);
  const directory = await mkdtemp(join(common, 'witch-hold-'));

  try {
    await mkdir(join(directory, 'objects'));
    await writeFile(join(directory, 'HEAD'), 'ref: refs/heads/unused\n');

    await writeFile(
      join(directory, 'config'),
      `[core]\nrepositoryFormatVersion = 1\nbare = true\n${sharing}[extensions]\nobjectFormat = ${objects}\n` +
        (refs === 'reftable' ? 'refStorage = reftable\n' : ''),
    );

    // omit packed-refs so a case-folded conflict cannot prevent taking the exact loose lock.
    // the caller checks for a packed replacement in the real checkout under that lock.
    await symlink(join(common, 'refs'), join(directory, 'refs'));

    if (refs === 'reftable')
      await symlink(join(common, 'reftable'), join(directory, 'reftable'));

    await holdBranchName(git, directory, name, (held) => work(common, held));
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(
      (error: unknown) => cleanupFailed(directory, error),
    );
  }
}

async function holdBranchName(
  git: Git,
  directory: string,
  name: string,
  work: (held: Git) => Promise<void>,
) {
  const held = (signal: AbortSignal) =>
    gitIn(git.cwd, signal, undefined, git.env);

  let started = false;

  try {
    await holdRef(git, directory, `verify refs/heads/${name}`, (signal) => {
      started = true;

      return work(held(signal));
    });
  } catch (error) {
    git.signal?.throwIfAborted();

    if (started) throw error;

    const diagnostic = String((error as { stderr?: string })?.stderr ?? '');
    const blocker = await blockingBranch(git, name, diagnostic);

    if (!blocker) throw error;

    // preparing a no-deref delete locks even a dangling symref across Git versions. the hold always aborts.
    await holdRef(
      git,
      directory,
      `delete refs/heads/${blocker}`,
      async (signal) => {
        const read = held(signal);

        if (!(await siblingPresent(read, blocker))) throw error;

        await work(read);
      },
    );
  }
}

/** undefined for a path that cannot reach the target reflog: missing, unsearchable, looping or too long. */
const reachable = <T>(read: Promise<T>) =>
  read.catch((error: unknown) => {
    const { code } = error as NodeJS.ErrnoException;

    if (gone(error) || ['EACCES', 'ELOOP', 'ENAMETOOLONG'].includes(code!))
      return undefined;

    throw error;
  });

const identity = async (path: string | Buffer) => {
  const found = await reachable(stat(path, { bigint: true }));

  return found && `${found.dev}:${found.ino}`;
};

/** latin1 keeps one character per byte, including refnames that aren't UTF-8. */
async function* records(output: Readable) {
  let rest = '';

  for await (const chunk of output) {
    const lines = (rest + (chunk as Buffer).toString('latin1')).split('\n');
    rest = lines.pop()!;
    yield* lines;
  }

  if (rest) yield rest;
}

const perWorktree = /^refs\/(?:bisect|rewritten|worktree)\//;

type Kind = Pick<Dirent, 'isFile' | 'isDirectory' | 'isSymbolicLink'>;

const bytes = (path: string) => Buffer.from(path, 'latin1');

const privateRef = (name: string) =>
  /^[A-Z_-]+$/.test(name) || perWorktree.test(name);

const ownerName = (name: Buffer) =>
  isUtf8(name) ? name.toString() : shownPath(name);

const mark = (found: BigIntStats | undefined) =>
  found && `${found.dev}:${found.ino}:${found.size}:${found.ctimeNs}`;

/**
 * a sibling Git creates through a shared reflog path appends to the file, which changes its size and change time. Git
 * appends through a symlinked reflog to its target, so a symlink's target counts too.
 */
const reflogMark = async (path: string, entry: BigIntStats | undefined) =>
  `${mark(entry)}|${entry?.isSymbolicLink() ? mark(await reachable(stat(path, { bigint: true }))) : ''}`;

/**
 * `owner` is the ref whose loose reflog is the directory entry Git unlinks for `ref`, through a case-insensitive name
 * or a symlinked parent. separate hard links to that entry's inode keep their own entries, so they don't count.
 * a parent swap can make two refs share a reflog without changing the entry itself.
 */
async function sharedReflog(
  git: Git,
  ref: string,
  width: number,
): Promise<{ owner?: string; unchanged: () => Promise<boolean> }> {
  const gitDirectory = await commonDirectory(git);
  const logs = join(gitDirectory, 'logs');
  const path = join(logs, ref);
  const look = async () => reachable(lstat(path, { bigint: true }));
  const entry = await look();
  const before = await reflogMark(path, entry);

  const unchanged = async () =>
    (await reflogMark(path, await look())) === before;

  if (!entry) return { unchanged };

  // firmlinks give one directory two canonical paths, so parents compare by identity
  const parent = await identity(dirname(path));
  const parents = new Map<string, Promise<string | undefined>>();
  const target = Buffer.from(ref);
  const listedTarget = target.toString('latin1');
  const common = Buffer.from(logs + '/');
  let local: typeof common | undefined;

  /** compare names on the parent volume without following either hard-linked symlink. */
  const separate = async (other: Buffer) => {
    if (entry.nlink === 1n) return false;

    if (!entry.isSymbolicLink()) {
      const [mine, theirs] = await Promise.all(
        [path, other].map((link) =>
          reachable(realpath(link, { encoding: 'buffer' })),
        ),
      );

      if (!mine || !theirs || mine.equals(theirs)) return false;

      const minePath = mine.toString('latin1');
      const theirPath = theirs.toString('latin1');

      if (basename(minePath) !== basename(theirPath)) return true;

      // a parent link can be retargeted while its cached identity still matches.
      const [here, there] = await Promise.all(
        [minePath, theirPath].map((resolved) =>
          identity(Buffer.from(dirname(resolved), 'latin1')),
        ),
      );

      return here !== undefined && there !== undefined && here !== there;
    }

    // keep the probe prefix shorter than logs/refs/heads/ when the log shares Git's volume.
    const root =
      (await stat(gitDirectory, { bigint: true })).dev === entry.dev
        ? gitDirectory
        : dirname(path);

    const probe = await mkdtemp(join(root, '.witch-'));
    const mine = join(probe, basename(path));

    try {
      await mkdir(mine);

      try {
        const leaf = other.subarray(other.lastIndexOf('/'));

        return !(await unlessGone(
          lstat(Buffer.concat([Buffer.from(probe), leaf])),
        ));
      } finally {
        await rmdir(mine);
      }
    } finally {
      await rmdir(probe);
    }
  };

  const sameLog = async (other: Buffer) => {
    const found = await reachable(lstat(other, { bigint: true }));

    return (
      found?.dev === entry.dev &&
      found.ino === entry.ino &&
      !(await separate(other))
    );
  };

  const args = ['for-each-ref', '--format=%(refname)'];

  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    env: gitEnv(args, git.env ?? process.env),
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();

  try {
    for await (const candidate of records(read.output)) {
      if (candidate === listedTarget) continue;

      let root = common;

      if (perWorktree.test(candidate)) {
        local ??= Buffer.from(
          join(await git('rev-parse', '--absolute-git-dir'), 'logs') + '/',
        );

        root = local;
      }

      const name = Buffer.from(candidate, 'latin1');
      const other = Buffer.concat([root, name]);
      const directory = other.subarray(0, other.lastIndexOf('/'));
      const key = directory.toString('latin1');

      if (!parents.has(key)) parents.set(key, identity(directory));

      if ((await parents.get(key)) !== parent) continue;

      if (await sameLog(other)) return { owner: ownerName(name), unchanged };
    }

    await read.finished;
  } finally {
    await read.close();
  }

  const owner =
    (await looseOwner(
      gitDirectory,
      target,
      width,
      parent,
      sameLog,
      git.signal,
    )) ?? (await linkedOwner(gitDirectory, target, width));

  return { owner, unchanged };
}

/** undefined once the link is gone or another process replaced it with another kind of entry. */
const linkText = (path: Buffer) =>
  readlink(path).catch((error: unknown) => {
    if (gone(error) || (error as NodeJS.ErrnoException).code === 'EINVAL')
      return undefined;

    throw error;
  });

/** Git omits a malformed loose ref, and outside refs/ a matching name can be an administrative file such as config. */
async function hasRefContents(path: Buffer, width: number) {
  const file = await unlessGone(
    open(path, constants.O_RDONLY | constants.O_NONBLOCK),
  );

  if (!file) return false;

  try {
    const header = Buffer.alloc(width + 1);
    const { bytesRead } = await file.read(header);

    // Git reads `ref:` exactly but object IDs in either case, at the repository's own width.
    return new RegExp(`^(?:ref:|[\\da-fA-F]{${width}}(?:\\s|$))`).test(
      header.toString('latin1', 0, bytesRead),
    );
  } finally {
    await file.close();
  }
}

/** a dangling symref or another worktree's private ref can reach the log through a link on either side. */
async function looseOwner(
  common: string,
  target: Buffer,
  width: number,
  parent: string | undefined,
  sameLog: (path: Buffer) => Promise<boolean>,
  signal?: AbortSignal,
) {
  const root = Buffer.from(common).toString('latin1');
  const ancestors = new Set<string>();
  const leafOf = target.subarray(target.lastIndexOf('/') + 1);
  const targetLeaf = leafOf.toString('latin1');

  async function search(
    admin: string,
    prefix: string,
    directory: string,
  ): Promise<string | undefined> {
    signal?.throwIfAborted();
    const logs = join(admin, 'logs', directory);
    const logId = await identity(bytes(logs + '/'));

    if (!logId) return;

    const refs = bytes(join(admin, directory));
    const refId = await identity(refs);

    if (!refId) return;

    // different loose directories can share a log root, and directory links can lead back to an ancestor.
    const pair = refId + '/' + logId;

    if (ancestors.has(pair)) return;

    ancestors.add(pair);

    const entries: { name: Buffer; kind: Kind }[] = (
      (await unlessGone(
        readdir(refs, { encoding: 'buffer', withFileTypes: true }),
      )) ?? []
    ).map((entry) => ({ name: entry.name, kind: entry }));

    // case-insensitive refs answer to the target's log leaf under another stored spelling.
    if (logId === parent && !entries.some(({ name }) => name.equals(leafOf))) {
      const kind = await reachable(
        lstat(bytes(join(admin, directory, targetLeaf))),
      );

      if (kind && !kind.isDirectory()) entries.push({ name: leafOf, kind });
    }

    for (const { name: stored, kind: entry } of entries) {
      signal?.throwIfAborted();

      if (logId !== parent && entry.isFile()) continue;

      const leaf = stored.toString('latin1');

      if (leaf.startsWith('.') || leaf.endsWith('.lock')) continue;

      const name = join(directory, leaf);
      const path = bytes(join(admin, name));
      const link = entry.isSymbolicLink();
      const symbolic = link && (await linkText(path))?.startsWith('refs/');
      // Git lists through a directory link whatever its text says.
      const file = link ? await reachable(stat(path)) : entry;

      if (file?.isDirectory()) {
        if (admin === root || name === 'refs' || perWorktree.test(name + '/')) {
          const owner = await search(admin, prefix, name);

          if (owner) return owner;
        }

        if (!symbolic) continue;
      }

      if (logId !== parent || (!symbolic && !file?.isFile())) continue;

      const local = privateRef(name);

      if (admin !== root && !local) continue;

      const candidate = bytes(name);

      if (candidate.equals(target)) continue;

      const qualified = /^(?:main-worktree|worktrees\/[^/]+)\/(.+)$/s.exec(
        name,
      );

      if (qualified && privateRef(qualified[1]!)) continue;

      if (!(await sameLog(bytes(join(logs, leaf))))) continue;

      // Git can list a composed target whose loose filename is decomposed.
      if (admin === root && (await sameEntry(common, target, candidate)))
        continue;

      if (!symbolic && !(await hasRefContents(path, width))) continue;

      return ownerName(local ? bytes(prefix + name) : candidate);
    }

    ancestors.delete(pair);
  }

  const owner = await search(root, 'main-worktree/', '');

  if (owner) return owner;

  const worktrees = join(root, 'worktrees');

  const ids = await unlessGone(
    readdir(bytes(worktrees), { encoding: 'buffer' }),
  );

  for (const id of ids ?? []) {
    const name = id.toString('latin1');

    const found = await search(
      join(worktrees, name),
      'worktrees/' + name + '/',
      '',
    );

    if (found) return found;
  }
}

/**
 * the ref whose own log path is the entry `target` reaches through a symlinked log directory. resolving that directory
 * and opening the ref by the target's spelling also finds refs whose stored names fold differently from their logs.
 */
async function linkedOwner(common: string, target: Buffer, width: number) {
  const root = Buffer.from(common).toString('latin1');
  const logs = join(root, 'logs');
  const ref = target.toString('latin1');
  const parts = ref.split('/');
  let linked = false;

  for (let end = 1; end < parts.length && !linked; end++)
    linked = !!(
      await reachable(lstat(bytes(join(logs, ...parts.slice(0, end)))))
    )?.isSymbolicLink();

  if (!linked) return undefined;

  const resolved = await reachable(
    realpath(bytes(join(logs, dirname(ref))), { encoding: 'buffer' }),
  );

  if (!resolved) return undefined;

  // the main worktree's private refs share the common directory
  const roots = new Map([
    [await identity(bytes(logs)), { refs: root, prefix: 'main-worktree/' }],
  ]);

  const worktrees = join(root, 'worktrees');

  for (const id of (await unlessGone(
    readdir(bytes(worktrees), { encoding: 'buffer' }),
  )) ?? []) {
    const refs = join(worktrees, id.toString('latin1'));

    roots.set(await identity(bytes(join(refs, 'logs'))), {
      refs,
      prefix: `worktrees/${id.toString('latin1')}/`,
    });
  }

  roots.delete(undefined);
  const location = resolved.toString('latin1');
  let base = location;
  let found = roots.get(await identity(bytes(base)));

  while (!found) {
    if (base === dirname(base)) return undefined;

    base = dirname(base);
    found = roots.get(await identity(bytes(base)));
  }

  const below = location.slice(base.length + 1);
  const name = below ? `${below}/${basename(ref)}` : basename(ref);
  const shared = name.startsWith('refs/') && !perWorktree.test(name);

  // Git logs a worktree's private refs and root refs such as HEAD in its own directory, the rest in the common one
  if (shared ? found.prefix !== 'main-worktree/' : !privateRef(name))
    return undefined;

  const candidate = bytes(name);

  if (
    shared &&
    (candidate.equals(target) || (await sameEntry(common, target, candidate)))
  )
    return undefined;

  const loose = bytes(join(found.refs, name));
  const file = await reachable(lstat(loose));

  if (!file || file.isDirectory()) return undefined;

  // Git reads refs/... links as symbolic refs even when their filesystem targets are missing.
  const symbolic =
    file.isSymbolicLink() && (await linkText(loose))?.startsWith('refs/');

  if (
    !symbolic &&
    (!(await reachable(stat(loose)))?.isFile() ||
      !(await hasRefContents(loose, width)))
  )
    return undefined;

  return ownerName(shared ? candidate : bytes(found.prefix + name));
}

/**
 * deletes `branch` at `commit`, or returns why it stays. `config` is the digest from the caller's own checks.
 * config and other worktrees' HEADs stay unlocked and can change after their last reads.
 * reflog paths can also change after their last reads.
 * the promise rejects when a worktree check finds the branch held.
 */
export async function deleteDirectBranch(
  git: Git,
  branch: string,
  commit: string,
  {
    upstream,
    tip,
    base,
    approve,
    config,
    request,
    observations = [],
  }: {
    request?: PullRequest;
    observations?: string[];
    upstream?: string;
    tip?: string;
    base?: { head: string; branch: string; detached?: boolean };
    approve?: () => Promise<string | undefined>;
    config?: string;
  } = {},
  prepared?: (registered: RegisteredHead | undefined) => void,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const read = base ? git : headGit(git, branch);
  await git('check-ref-format', ref);
  checkObjectId(commit);
  let guard: readonly [string, string] | undefined;

  if (upstream) {
    await git('check-ref-format', upstream);

    // a locked parent or descendant prevents Git from creating the missing ref
    guard = (tip ? undefined : await conflictingRef(read, upstream)) ?? [
      upstream,
      tip ?? '0'.repeat(commit.length),
    ];

    checkObjectId(guard[1]);
  }

  const baseRef = base && `refs/heads/${base.branch}`;
  const attached = base?.detached ? undefined : baseRef;

  if (baseRef) await git('check-ref-format', baseRef);

  const shared = baseRef
    ? await baseLockAliases(
        git,
        baseRef,
        attached && guard ? [ref, guard[0]] : [ref],
      )
    : undefined;

  // deleting a packed alias would also remove the base's reflog
  if (shared?.aliases.includes(ref)) return 'it shares the base branch lock';

  // reftable commits stacks in order. publish the deletion before releasing a linked worktree's HEAD.
  const commands = ['option no-deref', `delete ${ref} ${commit}`];

  if (base) {
    checkObjectId(base.head);
    // a dereferenced verify writes an all-zero destination to the HEAD reflog
    commands.push(`update HEAD ${base.head} ${base.head}`);
  }

  if (guard) {
    const [target, oid] = guard;

    if (target === attached) {
      if (oid !== base!.head) return 'its upstream changed';
    } else if (!shared?.aliases.includes(target))
      commands.push('option no-deref', `verify ${target} ${oid}`);
  }

  const check = async () => {
    if (base) {
      const target = await unlessExit1<string | undefined>(
        git('symbolic-ref', '--quiet', '--no-recurse', 'HEAD'),
        undefined,
      );

      if (
        target !== attached ||
        (attached && (await symbolicTarget(git, base.branch)))
      )
        return 'the checkout changed';
    }

    if (shared) {
      const { common, aliases } = shared;
      const lock = await realpath(join(common, attached + '.lock'));

      for (const alias of aliases)
        if ((await realpath(join(common, alias + '.lock'))) !== lock)
          return 'the base lock changed';

      if (
        guard &&
        (guard[0] !== upstream || tip) &&
        (await git('show-ref', '--verify', '--hash', guard[0])) !== guard[1]
      )
        return 'its upstream changed';
    }

    // pruning supplies the base. the pr branch uses the exact spelling verified before deletion.
    const target = base ? symbolicTarget : branchTarget;

    if (await target(git, branch)) return `${branch} is a symbolic ref`;

    const changed = 'Git config changed while its deletion was checked';

    const before =
      upstream || approve || config ? await configDigest(git) : undefined;

    if (config && before !== config) return changed;

    const rejected = await approve?.();

    if (rejected) return rejected;

    const registered = await readRegisteredHead(
      git,
      branch,
      commit,
      request,
      'prepared',
    );

    if (registered === false) return 'its branch or remote changed';

    const markers = [
      ...new Set([...observations, ...(registered?.observations ?? [])]),
    ];

    const observed = `an upstream was observed on ${branch}`;

    if (!markers.every(upstreamUnseen)) return observed;

    if (
      upstream &&
      ((await read('for-each-ref', '--format=%(upstream)', ref)) !== upstream ||
        (await unlessExit1(read('symbolic-ref', '--quiet', upstream), '')) ||
        (!tip && (await refExists(read, upstream))))
    )
      return 'its upstream changed';

    const configChanged = async () =>
      before !== undefined && (await configDigest(git)) !== before;

    if (await configChanged()) return changed;

    const checkWorktrees = async () => {
      if (await branchHeld(read, branch))
        throw new Error(`branch ${branch} is held by a worktree`);
    };

    await checkWorktrees();
    // the digest after the first scan covers config changes during it, and the rescan covers sharing during that digest
    const reflog = await sharedReflog(git, ref, commit.length);

    if (reflog.owner) return `it shares a reflog with ${reflog.owner}`;

    if (await configChanged()) return changed;

    const changedLog = 'its reflog changed while its deletion was checked';
    const rescan = await sharedReflog(git, ref, commit.length);

    // the loose search can see a sibling created after Git listed the refs.
    if (rescan.owner)
      return (await rescan.unchanged())
        ? `it shares a reflog with ${rescan.owner}`
        : changedLog;

    if (before !== undefined) {
      if (!(await reflog.unchanged())) return changedLog;

      // Git replaces the local config on a tracking change. watch it across the last owner scan.
      const local = await gitPath(git, 'config');

      const stamp = async () =>
        mark(await unlessGone(stat(local, { bigint: true })));

      const prior = await stamp();

      if (await configChanged()) return changed;

      await checkWorktrees();

      if ((await sharedReflog(git, ref, commit.length)).owner)
        return changedLog;

      if ((await stamp()) !== prior) return changed;
    }

    if (!(await reflog.unchanged())) return changedLog;

    let busy: boolean;

    try {
      busy = await observationsBusy(markers);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (
        code &&
        ['EMFILE', 'ENFILE', 'EAGAIN', 'ENOMEM', 'ENOSPC', 'EDQUOT'].includes(
          code,
        )
      )
        return new RetryHeadLookup(`upstream observation unavailable: ${code}`);

      throw error;
    }

    // last, so a worktree that takes the branch during the reflog reads still keeps it
    await checkWorktrees();

    if (!markers.every(upstreamUnseen)) return observed;

    if (busy) return new RetryHeadLookup('upstream observation is pending');

    return registered;
  };

  let kept: string | RetryHeadLookup | undefined;

  try {
    await transactRefs(
      git,
      commands,
      async () => {
        const result = await check();

        if (typeof result === 'string' || result instanceof RetryHeadLookup) {
          kept = result;

          return false;
        }

        git.signal?.throwIfAborted();
        prepared?.(result);

        return true;
      },
      {
        ...(base && { message: `witch: prune merged ${branch}` }),
        // the reflog scans and the repeated config and worktree checks all run while Git waits to commit
        timeout: 120_000,
      },
    );
  } finally {
    // a failed update-ref can return while the checks are still running
    prepared = undefined;
  }

  if (kept instanceof RetryHeadLookup) throw kept;

  return kept;
}
