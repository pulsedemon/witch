import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readdir,
  readFile,
  realpath,
  utimes,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../errors.js';
import { shownPath, within } from '../paths.js';
import { runCommand, streamCommand } from '../core/repository/command.js';
import { planDirectories } from '../core/repository/merged-plans.js';
import type { Run } from '../core/repository/repository.js';
import { processIdentity } from '../core/state.js';
import type { Identity } from '../persistence/directories.js';
import {
  describeMoves,
  repairMoves,
  savedBefore,
} from '../core/repository/move-repair.js';
import { listWorktrees } from '../core/repository/worktree-repair.js';
import { Memory, memoryRepository } from '../memory/memory.js';
import {
  adoptIdentity,
  identify,
  identitySchema,
  mapper,
  present,
  readLedger,
  sameIdentity,
  updateLedger,
} from '../persistence/directories.js';
import { gone, unlessGone, writeJson } from '../persistence/json.js';
import { lockedFiles, openLocked, tryOpenLocked } from '../persistence/lock.js';
import { identifyProcess, runs } from '../persistence/process.js';
import { StateStore } from '../persistence/store.js';
import { oneLine } from '../ui/links.js';
import { bytes, gitPaths, latin1, lookup, shown } from './raw-paths.js';
import { Seeded } from './seeded.js';

interface Spawned {
  path: string;
  /** false for a path that isn't a registered worktree on disk, which gets no install or tab. */
  slot: boolean;
  created: boolean;
  opened: boolean;
  error?: string;
}

// AppleScript receives the directory and the line the tab types as arguments, so neither's spaces or quotes become script text
const openTab = `on run {typed, directory}
  tell application "Ghostty"
    set surface to new surface configuration
    set initial working directory of surface to directory
    set initial input of surface to typed & return
    if (count of windows) > 0 then
      new tab in front window with configuration surface
    else
      new window with configuration surface
    end if
  end tell
end run`;

const failure = (error: unknown) => oneLine(errorMessage(error)).trim();
/** git's one-line answer without its newline. a path can end in a space, so nothing else goes. */
const line = ({ stdout }: { stdout: string }) => stdout.replace(/\n$/, '');

/** the Git directory of the worktree registration holding `cwd`, which no other worktree or checkout shares. */
const gitDirectory = async (run: Run, cwd: string) =>
  line(
    await run('git', ['rev-parse', '--absolute-git-dir'], {
      cwd,
      timeout: 60_000,
    }),
  );

/** one spawn's prompt for one slot, named for the token its tab's first witch holds, so no two share a file. */
const promptFile = (directory: string, token: string) =>
  join(directory, `witch-spawn-prompt.${token}`);

/**
 * locked by the Witch that took a slot's prompt, and naming its process, which a restart keeps while it drops the lock,
 * so a slot works on one spawned prompt at a time.
 */
const takerFile = (directory: string) => join(directory, 'witch-spawn-taker');

/**
 * whether the process the slot's taker file names still runs. a file cut short by its writer's exit names none. throws
 * when the process can't be looked up, so the slot stays taken until it can.
 */
async function takerRuns(directory: string): Promise<boolean> {
  const text = await unlessGone(readFile(takerFile(directory), 'utf8'));
  let recorded;

  try {
    recorded = processIdentity.parse(JSON.parse(text ?? ''));
  } catch {
    return false;
  }

  return runs(recorded);
}

const leftPrompt = z.object({ directory: identitySchema, prompt: z.string() });
const untaken = /^witch-spawn-prompt\.[0-9a-f-]{36}$/;
/** how long a prompt holds its slot for the tab that was opened on it, which starts its Witch within seconds. */
const tabStart = 60_000;
// kept open, since closing one releases its lock
const takers: FileHandle[] = [];

/**
 * the prompt a spawn left for the directory `cwd`, for the Witch its tab starts with that slot's `token`, claimed
 * under the slot's lock so it is taken once, with the file that keeps it until the slot's next prompt is taken, since
 * startup can fail before the session saves it. undefined without one, and in any other directory, such as a copy that
 * replaced the slot. throws while a Witch that took an earlier prompt runs there or `live` finds a session open there,
 * moving this one aside so it no longer holds the slot, and on any other failure.
 */
export async function takePrompt(
  cwd: string,
  token: string,
  live: (path: string) => Promise<boolean>,
): Promise<{ prompt: string; kept: string } | undefined> {
  // it becomes part of a path
  if (!/^[0-9a-f-]{36}$/.test(token)) return undefined;

  const directory = await gitDirectory(runCommand, cwd).catch(
    (error: unknown) => {
      // a tab whose directory was gone opens outside any repository
      if (/not a git repository/i.test(errorMessage(error))) return undefined;

      throw error;
    },
  );

  if (!directory) return undefined;

  const file = promptFile(directory, token);

  if (!(await present(file))) return undefined;

  const taker = await tryOpenLocked(
    takerFile(directory),
    constants.O_RDWR | constants.O_CREAT,
    { mode: 0o600 },
  );

  const claimed = join(directory, 'witch-spawn-taken');
  let recorded = false;

  const refuse = async (reason: string) => {
    const refused = `${file}.refused`;
    await rename(file, refused);

    return new Error(`${reason}; this prompt stays in ${refused}`);
  };

  try {
    if (!taker || (await takerRuns(directory)))
      throw await refuse(
        'a Witch that took an earlier prompt still runs in this worktree',
      );

    const left = leftPrompt.parse(JSON.parse(await readFile(file, 'utf8')));

    if (sameIdentity(left.directory, await identify(cwd))) {
      const identity = await identifyProcess(process.pid);
      await taker.truncate(0);
      recorded = true;

      if (identity) await taker.write(JSON.stringify(identity), 0);

      // asked directly before the claim, since a session can open here after the spawn looked
      if (await live(cwd))
        throw await refuse('a session is already open in this worktree');

      await rename(file, claimed);
      takers.push(taker);

      return { prompt: left.prompt, kept: claimed };
    }
  } catch (error) {
    if (recorded) await taker?.truncate(0).catch(() => {});

    await taker?.close();

    // the spawn took the file back after its tab failed to open
    if (gone(error)) return undefined;

    throw error;
  }

  await taker.close();

  return undefined;
}

/** one spawn at a time fills a repository's slots, so none starts an agent in a worktree another is still seeding. */
export async function spawnWorktrees(
  cwd: string,
  count: number,
  options: Parameters<typeof fillSlots>[2],
): ReturnType<typeof fillSlots> {
  const common = line(
    await options.run(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd, timeout: 60_000 },
    ),
  );

  const lock = await openLocked(
    join(common, 'witch-spawn'),
    constants.O_RDWR | constants.O_CREAT,
    { mode: 0o600 },
  );

  try {
    const warn = (error: unknown) =>
      process.stderr.write(
        `witch: could not reclaim spawn staging: ${failure(error)}\n`,
      );

    await Seeded.reclaim(common, warn).catch(warn);

    return await fillSlots(cwd, count, options, common, lock);
  } finally {
    await lock.close();
  }
}

/** adds to a slot's error, since its copies, session check, install and tab can each fail. */
const report = (spawned: Spawned, message: string) => {
  spawned.error = [spawned.error, message].filter(Boolean).join(', ');
};

/**
 * the end of a failed command's own output, which says why. execFile's message repeats the command line, which for
 * osascript is the whole script.
 */
function commandFailure(command: string, error: unknown): string {
  if (error instanceof AggregateError)
    return error.errors.map((each) => commandFailure(command, each)).join(', ');

  const { stdout, stderr, killed } = error as {
    stdout?: unknown;
    stderr?: unknown;
    killed?: unknown;
  };

  const output = [stdout, stderr]
    .filter((text) => typeof text === 'string')
    .join('\n')
    .trim()
    .split('\n')
    .slice(-20)
    .join('\n');

  if (!output) return failure(error);

  return `${command} ${killed === true ? 'timed out' : 'failed'}: ${oneLine(output)}`;
}

/** 'inside' includes the submodule itself, 'above' names an ancestor and undefined means neither. */
type Boundary = (path: Buffer) => Promise<'inside' | 'above' | undefined>;

/** only gitlinks matter, and the full index can exceed the command buffer. */
async function submodules(worktree: string) {
  const git = streamCommand('git', ['ls-files', '--stage', '-z'], {
    cwd: worktree,
    timeout: 60_000,
    signal: new AbortController().signal,
  });

  git.input.end();
  const paths: string[] = [];
  let tail = '';

  try {
    // keep each byte until the path is complete. invalid UTF-8 must stay distinct from a literal U+FFFD.
    for await (const chunk of git.output.setEncoding('latin1')) {
      const entries = (tail + chunk).split('\0');
      tail = entries.pop()!;

      for (const entry of entries)
        if (entry.startsWith('160000 '))
          paths.push(entry.slice(entry.indexOf('\t') + 1));
    }

    await git.finished;
  } finally {
    await git.close();
  }

  if (!paths.length) return;

  const links = paths.map((path) => path.split('/'));
  const components = new Set(links.flat());
  const rootDevice = (await stat(worktree, { bigint: true })).dev;
  const outer = dirname(worktree);
  const outside = (await stat(outer, { bigint: true })).dev === rootDevice;
  const directories: string[] = [];

  const volumes = new Map<
    bigint,
    { directory: string; inodes: Map<string, bigint> }
  >();

  // a hook can remove the gitlink and all its parents. let the volume compare the names even then, from any writable
  // directory on it, since the hook can also leave the slot root read-only.
  const names = async (
    device: bigint,
    first: string[],
    deeper: () => Promise<string[]>,
  ) => {
    const known = volumes.get(device);

    if (known) return known;

    const probe = async (
      places: string[],
      index: number,
      last: () => Promise<string>,
    ): Promise<string> =>
      index === places.length
        ? last()
        : mkdtemp(join(places[index]!, '.witch-names-')).catch(() =>
            probe(places, index + 1, last),
          );

    const directory = await probe(first, 0, async () =>
      probe(await deeper(), 0, () => mkdtemp(join(first[0]!, '.witch-names-'))),
    );

    directories.push(directory);
    const inodes = new Map<string, bigint>();

    for (const part of components) {
      const bytes = Buffer.from(part, 'latin1');

      if (!isUtf8(bytes)) continue;

      const file = join(directory, bytes.toString());
      await mkdir(file, { recursive: true });
      inodes.set(part, (await lstat(file, { bigint: true })).ino);
    }

    const volume = { directory, inodes };
    volumes.set(device, volume);

    return volume;
  };

  let gitlinks: Promise<Set<string>> | undefined;

  /** the slot's gitlink directories by identity, which an alias on a case-insensitive volume shares. */
  const linked = () =>
    (gitlinks ??= (async () => {
      const found = new Set<string>();

      for (const path of paths) {
        const info = await lstat(
          Buffer.concat([
            Buffer.from(`${worktree}/`),
            Buffer.from(path, 'latin1'),
          ]),
          { bigint: true },
        ).catch(() => undefined);

        if (info) found.add(`${info.dev}:${info.ino}`);
      }

      return found;
    })());

  /** directories past `from` along `parts` on `device`, short of any gitlink, for when `from` is read-only. */
  const along = async (
    from: string,
    parts: string[],
    start: number,
    device: bigint,
  ) => {
    const places = [from];
    const gitlink = await linked();

    for (let index = start; index < parts.length; index++) {
      const bytes = Buffer.from(parts[index]!, 'latin1');

      if (
        !isUtf8(bytes) ||
        links.some(
          (link) =>
            link.length <= index + 1 &&
            link.every((part, at) => parts[at] === part),
        )
      )
        break;

      const at = join(places.at(-1)!, bytes.toString());
      const found = await lstat(at, { bigint: true }).catch(() => undefined);

      if (
        !found?.isDirectory() ||
        found.dev !== device ||
        gitlink.has(`${found.dev}:${found.ino}`)
      )
        break;

      places.push(at);
    }

    return places.slice(1);
  };

  const check: Boundary = async (path) => {
    let candidates = links;
    let parent: string | undefined = worktree;
    const parts = path.toString('latin1').split('/');

    let volume = await names(
      rootDevice,
      outside ? [worktree, outer] : [worktree],
      () => along(worktree, parts, 0, rootDevice),
    );

    for (const [index, part] of parts.entries()) {
      const bytes = Buffer.from(part, 'latin1');
      const name = isUtf8(bytes) ? bytes.toString() : undefined;

      const entry =
        name === undefined
          ? undefined
          : await unlessGone(
              lstat(join(volume.directory, name), { bigint: true }),
            );

      candidates = candidates.filter(
        (link) =>
          link[index] === part ||
          (entry && volume.inodes.get(link[index]!) === entry.ino),
      );

      if (!candidates.length) return;

      if (candidates.some((link) => link.length === index + 1)) return 'inside';

      // a symlink's landing is checked separately. never put a probe through it.
      if (parent && name) {
        parent = join(parent, name);
        const directory = await unlessGone(lstat(parent, { bigint: true }));

        if (directory?.isDirectory())
          // a mount's root can be read-only while a directory further along the path on it is writable
          volume = await names(directory.dev, [parent], () =>
            along(parent!, parts, index + 1, directory.dev),
          );
        else parent = undefined;
      } else parent = undefined;
    }

    return 'above';
  };

  return { check, directories };
}

/** return the candidate inside a copy, the copied descendant of a candidate such as a plan or ledger
 * directory, or nothing for disjoint paths. the volume decides which spellings match. */
async function copiedPart(slot: Buffer, candidate: Buffer, landing: Buffer) {
  let left = slot.length;
  let right = 0;

  for (;;) {
    left = candidate.indexOf('/', left);
    right = landing.indexOf('/', right);
    const path = left < 0 ? candidate : candidate.subarray(0, left);

    const copy = Buffer.concat([
      slot,
      right < 0 ? landing : landing.subarray(0, right),
    ]);

    if (!path.equals(copy)) {
      // two hard links are separate entries.
      const a = await unlessGone(lstat(path, { bigint: true }));

      if (!a || (!a.isDirectory() && a.nlink !== 1n)) return;

      const b = await unlessGone(lstat(copy, { bigint: true }));

      if (a.dev !== b?.dev || a.ino !== b.ino) return;
    }

    if (right < 0) return candidate;

    if (left < 0) {
      const child = Buffer.concat([candidate, landing.subarray(right)]);

      // the landing's parents were real directories when seed checked them
      for (
        let end = candidate.length;
        end >= 0;
        end = child.indexOf('/', end + 1)
      )
        if (!(await unlessGone(lstat(child.subarray(0, end))))?.isDirectory())
          return;

      return child;
    }

    left++;
    right++;
  }
}

/** removes what seed leaves out from a directory copy. one od per batch of matches hex-encodes them, so names that aren't UTF-8 stay exact. */
async function prune(
  run: Run,
  main: string,
  source: string,
  target: string,
  slot: Buffer,
  copied: Seeded,
) {
  const stuck: string[] = [];

  const record = (error: unknown) => {
    stuck.push(failure(error));
  };

  const { landings } = copied;
  const current = landings.slice(-1);
  const inside = (path: Buffer) => path.subarray(0, slot.length).equals(slot);

  const pruneCopies = async (resolved: Buffer, copies: Buffer[]) => {
    for (const landing of copies) {
      const part = await copiedPart(slot, resolved, landing).catch(record);

      if (!part) continue;

      try {
        copied.remove(part, record);
      } catch (error) {
        record(error);
      }

      if (part.equals(resolved)) return true;

      try {
        for (
          let end = part.lastIndexOf('/');
          end >= resolved.length;
          end = part.lastIndexOf('/', end - 1)
        )
          if (!copied.remove(part.subarray(0, end), record, true)) break;
      } catch (error) {
        record(error);
      }
    }

    return false;
  };

  const remove = async (path: Buffer, reserved = false) => {
    const slash = path.lastIndexOf('/');

    const parent = await unlessGone(
      realpath(path.subarray(0, slash), { encoding: 'buffer' }),
    );

    if (!parent) return;

    const resolved = Buffer.concat([parent, path.subarray(slash)]);

    if (!inside(resolved)) return;

    if (await pruneCopies(resolved, reserved ? landings : current)) return;

    // a hook's link stays, but individual copies may have landed through it
    if (reserved && (await unlessGone(lstat(resolved)))?.isSymbolicLink()) {
      const target = await unlessGone(
        realpath(resolved, { encoding: 'buffer' }),
      );

      if (target && inside(target)) await pruneCopies(target, landings);
    }
  };

  const root = Buffer.from(target);

  const found = await run(
    'find',
    [
      source,
      '-mindepth',
      '1',
      '(',
      '-name',
      '.godot',
      '-o',
      '-iname',
      '.git',
      '!',
      '-type',
      'd',
      '-o',
      '-name',
      'pyvenv.cfg',
      ')',
      '-prune',
      '-exec',
      '/bin/sh',
      '-c',
      'printf "%s\\0" "$@" | od -An -v -tx1',
      'find',
      '{}',
      '+',
    ],
    // od writes about three characters a byte, more than the default buffer holds for a large listing
    { cwd: main, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 },
  ).catch(async (error: unknown) => {
    await remove(root).catch(record);

    if (stuck.length)
      throw new Error(
        `${failure(error)}, left in the copy: ${stuck.join(', ')}`,
      );

    throw error;
  });

  const listing = Buffer.from(found.stdout.replace(/\s/g, ''), 'hex');
  const matches: Buffer[] = [];

  for (
    let start = 0, end;
    (end = listing.indexOf(0, start)) >= 0;
    start = end + 1
  )
    matches.push(listing.subarray(start, end));

  const prefix = Buffer.from(`${source}/`);
  const leftovers: Buffer[] = [];

  for (const match of matches) {
    const slash = match.lastIndexOf('/');
    const name = match.subarray(slash + 1).toString();
    const directory = match.subarray(0, slash);

    if (name === '.godot') leftovers.push(match);
    else if (name === 'pyvenv.cfg') leftovers.push(directory);
    else {
      // a .git spelling or link counts where the directory's .git resolves to a file. the copy answers after the source
      // moved, and the source where a failed copy never got that far
      const copy = Buffer.concat([root, directory.subarray(prefix.length - 1)]);

      for (const at of [copy, directory])
        if (
          (
            await stat(Buffer.concat([at, Buffer.from('/.git')])).catch(
              () => undefined,
            )
          )?.isFile()
        ) {
          leftovers.push(directory);

          break;
        }
    }
  }

  const plans = [...planDirectories.plans, planDirectories.ledgers].map(
    (plan) => Buffer.from(join(main, plan)),
  );

  for (const [paths, reserved] of [
    [leftovers, false],
    [plans, true],
  ] as const)
    for (const path of paths)
      if (path.subarray(0, prefix.length).equals(prefix))
        await remove(
          Buffer.concat([root, path.subarray(prefix.length - 1)]),
          reserved,
        ).catch(record);

  if (stuck.length) throw new Error(`left in the copy: ${stuck.join(', ')}`);
}

/**
 * skip .godot entries and directories containing a pyvenv.cfg entry to avoid copying engine state and virtualenvs.
 * skip directories whose .git resolves to a regular file. standalone clones keep their own .git. plans and ledgers belong to
 * the original checkout. skip destination submodules and report a copy that would occupy an absent gitlink ancestor.
 * `copied` records where each copy lands, even if it fails partway through. git lists a directory with a slash, and a
 * `child` read from a directory has none, so its own lookup says whether it is one.
 */
async function seed(
  run: Run,
  main: string,
  worktree: string,
  given: string,
  copied: Seeded,
  boundary: Boundary | undefined,
  child = false,
): Promise<void> {
  const from = latin1(main);
  const to = latin1(worktree);
  const name = given.replace(/\/$/, '');
  const source = join(from, name);
  const target = join(to, name);
  const logical = await boundary?.(bytes(name));

  if (logical === 'inside') return;

  const plans = [...planDirectories.plans, planDirectories.ledgers].map(
    (plan) => join(from, plan),
  );

  // a failed look reads as nothing to leave behind, so an ignored link into an unreadable directory is still copied
  // a pyvenv.cfg link counts even when dangling, as find's name match does
  const left = async (directory: string) =>
    basename(directory) === '.godot' ||
    !!(
      await stat(bytes(join(directory, '.git'))).catch(() => undefined)
    )?.isFile() ||
    !!(await lstat(bytes(join(directory, 'pyvenv.cfg'))).catch(
      () => undefined,
    ));

  // the source can disappear after git lists it
  const listed = await unlessGone(lookup(bytes(source), (file) => lstat(file)));

  if (!listed) return;

  // lstat checks only the final component, so a tracked symlink there is never followed and a hook's file never replaced.
  // symlinks in the parent components are resolved below.
  const placed = await unlessGone(lookup(bytes(target), (file) => lstat(file)));

  if (placed && !placed.isDirectory()) return;

  if (plans.some((plan) => within(source, plan))) return;

  // git lists what sits inside a partly tracked directory on its own
  for (
    let directory = source;
    directory !== from;
    directory = dirname(directory)
  )
    if (await left(directory)) return;

  const slashed = child ? listed.isDirectory() : given.endsWith('/');
  const path = slashed ? `${name}/` : name;

  if (placed) {
    if (path.endsWith('/') && listed.isDirectory()) {
      const failed: string[] = [];

      // names only. with entry types readdir can look a child up itself, and that failure names it as node decodes it
      for (const entry of await lookup(bytes(source), (directory) =>
        readdir(directory, { encoding: 'buffer' }),
      ))
        await seed(
          run,
          main,
          worktree,
          `${path}${entry.toString('latin1')}`,
          copied,
          boundary,
          true,
        ).catch((error: unknown) => {
          failed.push(commandFailure('copy', error));
        });

      if (failed.length) throw new Error(failed.join(', '));
    }

    return;
  }

  let parent = dirname(target);

  while (!(await lstat(bytes(parent)).catch(() => undefined)))
    parent = dirname(parent);

  // as bytes, so a name that isn't UTF-8 reaches the boundary check as cp would follow it
  const [real, root] = [
    await lookup(bytes(parent), (directory) =>
      realpath(directory, { encoding: 'buffer' }),
    ),
    await realpath(worktree, { encoding: 'buffer' }),
  ];

  const prefix = Buffer.concat([root, Buffer.from('/')]);
  const inside = real.subarray(0, prefix.length).equals(prefix);

  if (!inside && !real.equals(root))
    throw new Error(
      `${shown(path)} would land outside the worktree, at ${shownPath(real)}`,
    );

  // a tracked symlink can redirect an individually listed child into a submodule.
  const rest = bytes(relative(parent, target));

  const landing = inside
    ? Buffer.concat([real.subarray(prefix.length), Buffer.from('/'), rest])
    : rest;

  const resolved = landing.equals(bytes(name))
    ? logical
    : await boundary?.(landing);

  if (resolved === 'inside') return;

  // the copy would occupy an absent gitlink ancestor
  if (logical === 'above' || resolved === 'above')
    throw new Error(
      `${shown(path)} holds a submodule the worktree adds, so it wasn't copied`,
    );

  const named = bytes(source);

  // cp takes the source as an argument, which a name that isn't UTF-8 can't be
  if (!isUtf8(named))
    throw new Error(`${shown(path)} isn't UTF-8, so spawn can't copy it`);

  const copy = copied.copy(run, main, named.toString(), landing);

  if (!path.endsWith('/')) {
    await copy;

    return;
  }

  const pruned = async () => {
    if (copied.landings.at(-1) === landing)
      await prune(
        run,
        main,
        named.toString(),
        bytes(target).toString(),
        prefix,
        copied,
      );
  };

  // a failed copy still leaves what it got through, so the paths seed leaves out are removed from it either way
  await copy.then(pruned, async (error: unknown) => {
    await pruned().catch((left: unknown) => {
      throw new Error(`${commandFailure('cp', error)}, ${failure(left)}`);
    });

    throw error;
  });
}

/**
 * fetches the main worktree's upstream and fills slots 1 to `count` with worktrees detached at it: the registered
 * worktree `slots` names, wherever it moved, else a new `<main>-<i>`, or `<main>-<i>-2` and on when another slot holds
 * that name. a new one, or one git left registered when its post-checkout hook failed the add, gets copies of the main
 * checkout's ignored files and directories, except what `seed` leaves behind, then loses any copy its own rules don't
 * ignore, and keeps what the hook wrote. a slot where `live` finds a session, or where a Witch holds
 * the lock of a prompt it took or is the process that took one, or where an earlier spawn's prompt still awaits its
 * tab, gets nothing more. each other one gets `pnpm install` if it has a `pnpm-lock.yaml` and a Ghostty tab, with a
 * `prompt` left in its Git directory for the Witch that tab starts, withheld from a slot with an error. never removes
 * or moves a worktree.
 */
async function fillSlots(
  cwd: string,
  count: number,
  {
    run,
    live,
    slots = new Map(),
    prompt = '',
  }: {
    run: Run;
    live(path: string): Promise<boolean>;
    slots?: ReadonlyMap<number, string>;
    prompt?: string;
  },
  common: string,
  lock: FileHandle,
): Promise<{ base: string; slots: Spawned[] }> {
  const git = async (directory: string, ...args: string[]) =>
    (await run('git', args, { cwd: directory, timeout: 60_000 })).stdout;

  const registered = await listWorktrees(run, cwd);
  const main = registered[0]!;
  const branch = await git(main, 'rev-parse', '--symbolic-full-name', 'HEAD');

  if (branch.trim() === 'HEAD')
    throw new Error(
      `${main} is detached; switch it to the branch worktrees should start from.`,
    );

  const [ref, base, remote] = (
    await git(
      main,
      'for-each-ref',
      '--format=%(upstream)%00%(upstream:short)%00%(upstream:remotename)',
      branch.trim(),
    )
  )
    .trim()
    .split('\0');

  if (!ref || !base || !remote)
    throw new Error(`${main} has no upstream branch to start worktrees from.`);

  // a signal would detach git from the terminal, where ssh asks for a passphrase, and a timeout would kill it mid-prompt
  await run('git', ['fetch', remote], { cwd: main, timeout: 0 });
  let resolved: Promise<string> | undefined;

  /** the commit every add starts at, read once a slot needs it, so a fetch during a hook can't move it under a failed add's check. */
  const start = () =>
    (resolved ??= git(main, 'rev-parse', `${ref}^{commit}`).then((commit) =>
      commit.trim(),
    ));

  const { paths: local, stderr } = await gitPaths(
    run,
    main,
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  );

  // git exits 0 when it can't read a directory, and says so only on stderr
  const unread = oneLine(stderr).trim();
  const results: Spawned[] = [];
  // each slot as it was selected, so a prompt is left only for that directory
  const selected = new Map<Spawned, Identity>();
  const held = new Set(slots.values());

  /**
   * whether a failed add left its worktree behind, as git does when the post-checkout hook fails. an add that timed out
   * or was signaled doesn't count, since its hook may still be writing there, and neither does a worktree whose hook
   * moved HEAD off the commit spawn reports it starts at.
   */
  const leftBy = async (error: unknown, path: string) => {
    const { code, killed, signal } = error as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
    };

    if (typeof code !== 'number' || killed === true || signal) return false;

    try {
      return (
        (await listWorktrees(run, cwd)).includes(path) &&
        line(
          await run('git', ['rev-parse', '--show-toplevel'], {
            cwd: path,
            timeout: 60_000,
          }),
        ) === (await realpath(path)) &&
        (await git(path, 'rev-parse', '--symbolic-full-name', 'HEAD')) ===
          'HEAD\n' &&
        (await git(path, 'rev-parse', 'HEAD')).trim() === (await start())
      );
    } catch {
      return false;
    }
  };

  /**
   * seeds a worktree this spawn added, then removes the copies its own rules don't ignore. git and the
   * filesystem can spell one name two ways, so the scan selects candidates by identity.
   */
  const fill = async (spawned: Spawned) => {
    if (unread) report(spawned, `ignored files may be missing: ${unread}`);

    let copied: Seeded;
    let boundary: Awaited<ReturnType<typeof submodules>>;

    try {
      copied = new Seeded(
        await realpath(spawned.path, { encoding: 'buffer' }),
        common,
        lock,
      );

      if (local.length) boundary = await submodules(spawned.path);
    } catch (error) {
      report(spawned, failure(error));

      return;
    }

    try {
      for (const path of local)
        await seed(
          run,
          main,
          spawned.path,
          path,
          copied,
          boundary?.check,
        ).catch((error: unknown) => {
          report(spawned, commandFailure('copy', error));
        });
    } finally {
      if (boundary)
        for (const directory of boundary.directories)
          await rm(directory, { recursive: true, force: true }).catch(
            (error: unknown) => report(spawned, failure(error)),
          );
    }

    const slot = latin1(spawned.path);
    const landed = copied.landings.map((landing) => landing.toString('latin1'));

    /** whether a copied directory or one above a copy can't be listed, where the worktree's rules don't ignore it. */
    const hidden = async () => {
      const above = new Set<string>();

      for (const copy of landed) {
        for (let at = dirname(copy); at !== '.'; at = dirname(at))
          above.add(at);

        // a copied directory can land without its owner's read bit
        if (
          (
            await lstat(bytes(join(slot, copy))).catch(() => undefined)
          )?.isDirectory()
        )
          above.add(copy);
      }

      for (const directory of above)
        try {
          await (await opendir(bytes(join(slot, directory)))).close();
        } catch {
          // exit 1 means no rule covers the path. stdin carries it, since an argument can't be a name that isn't UTF-8
          try {
            await runCommand(
              'git',
              ['check-ignore', '-q', '--stdin', '-z'],
              { cwd: spawned.path, timeout: 60_000 },
              async (stdin) => {
                stdin.write(
                  Buffer.concat([bytes(directory), Buffer.from([0])]),
                );
              },
            );
          } catch {
            return true;
          }
        }

      return false;
    };

    const removed: string[] = [];
    // git can spell a removed path differently from the filesystem report
    const removedByGitName = new Map<string, boolean>();
    const warnings = new Set<string>();
    const warn = (error: unknown) => warnings.add(failure(error));

    // a copy the worktree's effective ignore rules don't cover, such as a secret, could get committed.
    // what a post-checkout hook left untracked is listed too, and stays
    try {
      // removing a copied .gitignore uncovers what it ignored, so the listing repeats while it finds a copy not yet tried
      for (;;) {
        const looked = new Map<string, Promise<string | undefined>>();

        /** the device and inode identities of a worktree path and its ancestors, nearest first; undefined where lstat fails. */
        const named = (path: string) => {
          const files: Promise<string | undefined>[] = [];

          for (let at = path; at !== '.'; at = dirname(at)) {
            if (!looked.has(at))
              looked.set(
                at,
                lstat(bytes(join(slot, at)), { bigint: true }).then(
                  ({ dev, ino }) => `${dev}:${ino}`,
                  () => undefined,
                ),
              );

            files.push(looked.get(at)!);
          }

          return Promise.all(files);
        };

        const copies = new Set<string>();
        const holding = new Map<string, string[]>();

        for (const copy of landed) {
          const [own, ...above] = await named(copy);

          if (!own) continue;

          copies.add(own);

          for (const directory of above) {
            if (!directory) continue;

            if (!holding.has(directory)) holding.set(directory, []);

            holding.get(directory)!.push(copy);
          }
        }

        const scan = await gitPaths(
          run,
          spawned.path,
          '--others',
          '--exclude-standard',
        );

        // git exits 0 when it can't read a directory, and a later pass can fall silent once an ignore rule covers it.
        // a hook can also leave unreadable directories unrelated to the copies
        const warning = oneLine(scan.stderr).trim();

        if (warning && (await hidden())) warnings.add(warning);

        const doomed: string[] = [];

        for (const listed of scan.paths) {
          const files = await named(listed.replace(/\/$/, ''));

          if (files.some((file) => file && copies.has(file)))
            doomed.push(listed);
          // a nested repository is listed as its directory, and nothing inside it is
          else if (listed.endsWith('/') && files[0])
            doomed.push(...(holding.get(files[0]) ?? []));
        }

        const fresh = doomed.filter((path) => !removedByGitName.has(path));

        if (!fresh.length) {
          // a name git's output respelled can answer to another file, which went in its place
          const back = doomed.filter((path) => removedByGitName.get(path));

          if (back.length)
            warnings.add(
              `still listed after removal: ${back.map(shown).join(', ')}`,
            );

          break;
        }

        for (const path of fresh) {
          removedByGitName.set(path, false);
          const file = bytes(join(slot, path));

          try {
            if (await unlessGone(lookup(file, (entry) => lstat(entry)))) {
              if (copied.remove(file, warn, false, removed))
                removedByGitName.set(path, true);
            } else
              warnings.add(`git lists ${shown(path)}, which names no file`);
          } catch (error) {
            warn(error);
          }
        }
      }
    } catch (error) {
      warnings.add(commandFailure('ls-files', error));
    }

    if (removed.length)
      report(
        spawned,
        `removed copies the worktree doesn't ignore: ${removed.join(', ')}`,
      );

    if (warnings.size)
      report(
        spawned,
        `copies the worktree doesn't ignore may remain: ${[...warnings].join(', ')}`,
      );
  };

  for (let index = 1; index <= count; index++) {
    let path = slots.get(index);

    for (let copy = 1; !path; copy++) {
      const candidate = `${main}-${index}${copy > 1 ? `-${copy}` : ''}`;

      if (!held.has(candidate)) path = candidate;
    }

    held.add(path);

    const spawned: Spawned = {
      path,
      slot: false,
      created: false,
      opened: false,
    };

    results.push(spawned);

    if (!registered.includes(spawned.path)) {
      // a worktree another command registered here since the first listing may still be checking out or in its hook
      try {
        if ((await listWorktrees(run, cwd)).includes(spawned.path))
          throw new Error(
            'another command added a worktree here; spawn again once it is ready',
          );
      } catch (error) {
        spawned.error = failure(error);

        continue;
      }

      try {
        await git(
          main,
          'worktree',
          'add',
          '--detach',
          spawned.path,
          await start(),
        );
      } catch (error) {
        spawned.error = failure(error);

        if (!(await leftBy(error, spawned.path))) continue;
      }

      spawned.created = true;
      await fill(spawned);
    }

    try {
      const identity = await identify(spawned.path);

      if (identity) {
        spawned.slot = true;
        selected.set(spawned, identity);
      } else
        report(spawned, 'registered but missing; start Witch where it moved');
    } catch (error) {
      report(spawned, failure(error));
    }
  }

  const idle = async (spawned: Spawned) => {
    try {
      const directory = await gitDirectory(run, spawned.path);
      const now = Date.now();

      for (const name of await readdir(directory)) {
        if (!untaken.test(name)) continue;

        const left = await unlessGone(stat(join(directory, name)));

        // its tab may still be starting the Witch that takes it. one a tab never took stays for its user
        if (left && now - left.mtimeMs < tabStart) {
          report(
            spawned,
            `the prompt in ${join(directory, name)} awaits its tab`,
          );

          return false;
        }
      }

      return (
        !(await live(spawned.path)) &&
        !(await lockedFiles([takerFile(directory)])).size &&
        !(await takerRuns(directory))
      );
    } catch (error) {
      report(spawned, failure(error));

      return false;
    }
  };

  const installed: Spawned[] = [];

  for (const spawned of results) {
    if (!spawned.slot || !(await idle(spawned))) continue;

    installed.push(spawned);

    const locked = await present(join(spawned.path, 'pnpm-lock.yaml')).catch(
      (error: unknown) => {
        report(spawned, failure(error));

        return false;
      },
    );

    if (locked)
      await run('pnpm', ['install', '--frozen-lockfile'], {
        cwd: spawned.path,
        timeout: 300_000,
      }).catch((error: unknown) => {
        report(spawned, commandFailure('pnpm install', error));
      });
  }

  for (const spawned of installed) {
    // asked again, since a session can open in a slot while a later one installs
    if (!(await idle(spawned))) continue;

    // one per slot, so a tab's token takes no other slot's prompt
    const token = randomUUID();
    let file: string | undefined;

    if (prompt && spawned.error) report(spawned, 'prompt withheld');
    else if (prompt)
      try {
        const directory = selected.get(spawned)!;

        if (!sameIdentity(directory, await identify(spawned.path)))
          throw new Error('the slot was replaced');

        file = promptFile(await gitDirectory(run, spawned.path), token);
        await writeJson(file, { directory, prompt });
      } catch (error) {
        file = undefined;
        report(spawned, `prompt withheld: ${failure(error)}`);
      }

    // one tab a call, so a tab that fails takes only its own prompt back. no timeout, since the first Apple Events
    // permission prompt waits for the user
    await run(
      'osascript',
      [
        '-e',
        openTab,
        // on the command alone, so no later witch in the tab's shell holds the token. env, since tcsh has no
        // assignment prefix
        file ? `env WITCH_SPAWNED=${token} witch` : 'witch',
        spawned.path,
      ],
      { cwd: main, timeout: 0 },
    ).then(
      async () => {
        spawned.opened = true;

        // the tab starts now, however long the Apple Events prompt waited. gone once its Witch took it
        if (file) await utimes(file, new Date(), new Date()).catch(() => {});
      },
      async (error: unknown) => {
        report(spawned, commandFailure('osascript', error));

        if (file)
          await rm(file, { force: true }).catch((left: unknown) => {
            report(spawned, `its prompt stays in ${file}: ${failure(left)}`);
          });
      },
    );
  }

  return { base, slots: results };
}

/**
 * whether a conversation the store holds open has its `cwd` at or under the path, read on every query. one without a
 * readable record, or an unreadable ledger, rejects the query, since its session could be anywhere.
 */
export function sessionsIn(
  stateRoot: string,
): (path: string) => Promise<boolean> {
  return async (path) => {
    const store = await StateStore.open(stateRoot);
    const ids = [...(await store.openConversations()).keys()];
    const { records, unreadable } = await store.records(ids);

    // a new conversation locks before its first save
    if (records.length < ids.length)
      throw new Error(
        `cannot determine session ownership: ${unreadable.map((entry) => entry.file).join(', ') || 'a conversation is still saving its first record'}`,
      );

    const real = await realpath(path);
    // a session left in a directory that has since moved still holds it
    const { map } = await mapper(await readLedger(stateRoot));

    return records.some((record) =>
      [record.cwd, map(record.cwd, savedBefore(record))].some(
        (held) => held && within(held, real),
      ),
    );
  };
}

function describe({ path, slot, created, opened, error }: Spawned): string {
  if (!slot) return `${path}: ${error}`;

  return [
    `${path}: ${created ? 'created' : 'exists'}`,
    ...(error ? [error] : []),
    ...(opened ? ['opened'] : error ? [] : ['already open']),
  ].join(', ');
}

/**
 * repairs moved directories first, so a moved main checkout reuses its worktrees wherever they are, then spawns. a cwd
 * whose Git a move broke is repaired only when the ledger knows it, so a directory outside any repository still exits
 * with Git's error, or the ledger's when that can't be read, and leaves no state behind.
 */
export async function runSpawn(
  cwd: string,
  count: number,
  stateRoot: string,
  run: Run = runCommand,
  prompt = '',
): Promise<number> {
  try {
    await listWorktrees(run, cwd).catch(async (error: unknown) => {
      const identity = await identify(cwd);
      const { entries } = await readLedger(stateRoot);

      if (!entries.some((entry) => sameIdentity(entry, identity))) throw error;
    });

    const store = await StateStore.open(stateRoot);
    const memory = new Memory(memoryRepository(stateRoot));
    // spawning without a repair would open worktrees whose registrations nothing checked
    const repaired = await repairMoves(store, memory, cwd, { run });
    const notice = describeMoves(repaired, stateRoot);

    if (notice) process.stdout.write(`${notice}\n`);

    const list = await listWorktrees(run, cwd);
    const main = list[0]!;

    if (repaired.blocked.some(({ repository }) => repository === main))
      return 1;

    const { entries } = await readLedger(stateRoot);

    const slots = new Map(
      entries.flatMap(({ path, main: owner, slot }) =>
        owner === main && slot !== undefined && list.includes(path)
          ? [[slot, path] as const]
          : [],
      ),
    );

    const { base, slots: spawned } = await spawnWorktrees(cwd, count, {
      run,
      live: sessionsIn(stateRoot),
      slots,
      prompt,
    });

    const recorded = await updateLedger(stateRoot, async ({ entries }) => {
      for (const [index, result] of spawned.entries()) {
        if (!result.slot) continue;

        const identity = await identify(result.path);

        if (!identity) continue;

        let entry = entries.find((known) => known.path === result.path);

        if (!entry) entries.push((entry = { path: result.path, ...identity }));
        else if (!(await adoptIdentity(entry, identity))) continue;

        Object.assign(entry, { main, slot: index + 1 });
      }
    }).then(
      () => true,
      (error: unknown) => {
        process.stdout.write(
          `Could not record the worktrees: ${failure(error)}\n`,
        );

        return false;
      },
    );

    process.stdout.write(
      `${[`Worktrees start at ${base}.`, ...spawned.map(describe)].join('\n')}\n`,
    );

    return recorded && !spawned.some(({ error }) => error) ? 0 : 1;
  } catch (error) {
    process.stderr.write(`witch: ${failure(error)}\n`);

    return 1;
  }
}
