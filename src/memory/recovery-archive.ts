import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { readJson, unlessGone, writeJson } from '../persistence/json.js';
import { branchOf, main } from './names.js';
import type { Workspace } from './workspace.js';

const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);

const journal = z.object({
  id: z.uuid(),
  conversation: z.string(),
  original: z.string(),
  branchTip: oid,
  checkoutTip: oid,
  revision: oid,
  accepted: oid,
  receipt: oid.optional(),
  activity: z.string().optional(),
  notesRun: z.string().optional(),
  stage: z.uuid().optional(),
  replacement: z.string().optional(),
  done: z.boolean().optional(),
  shown: z.boolean().optional(),
});

type Journal = z.infer<typeof journal>;

export type MemoryWriter = Pick<Journal, 'activity' | 'notesRun'>;

const archiveRoot = ({ root }: Pick<Workspace, 'root'>) =>
  join(dirname(root), 'memory-recovery');

const manifest = (workspace: Workspace, id: string) =>
  join(archiveRoot(workspace), id, 'archive.json');

async function records(workspace: Workspace): Promise<Journal[]> {
  const root = archiveRoot(workspace);
  const info = await unlessGone(lstat(root));

  if (!info) return [];

  if (!info.isDirectory()) throw new Error('Memory archive path is occupied');

  const ids = (await readdir(root)).filter(
    (name) => z.uuid().safeParse(name).success,
  );

  const found: Journal[] = [];

  for (const id of ids) {
    const slot = await lstat(join(root, id));

    if (!slot.isDirectory())
      throw new Error('Memory archive entry is occupied');

    const entry = await readJson(manifest(workspace, id), journal);

    if (!entry) continue;

    if (entry.id !== id || entry.conversation !== workspace.id)
      throw new Error('Memory archive identity changed');

    found.push(entry);
  }

  return found;
}

export async function pendingMemoryArchives(
  workspace: Workspace,
): Promise<string[]> {
  const prefix = refusalArchives(workspace);

  const refs = await workspace.memory.git(workspace.memory.root, [
    'for-each-ref',
    '--format=%(refname:strip=-1)',
    prefix,
  ]);

  return [
    ...(await records(workspace))
      .filter(({ done, shown }) => done && !shown)
      .map(({ id }) => id),
    ...refs.trim().split('\n').filter(Boolean),
  ];
}

const refusalArchives = (workspace: Workspace) =>
  `refs/witch/memory-recovery/${workspace.id}`;

export async function markMemoryArchiveShown(
  workspace: Workspace,
  id: string,
): Promise<void> {
  if (oid.safeParse(id).success) {
    const pending = `${refusalArchives(workspace)}/${id}`;
    const shown = `refs/witch/memory-recovery-shown/${workspace.id}/${id}`;

    const update = await workspace.memory.run(
      workspace.memory.root,
      ['update-ref', '--stdin'],
      {
        input: `update ${shown} ${id}\ndelete ${pending} ${id}\n`,
        codes: [0, 1, 128],
      },
    );

    // another Witch recorded this notice first
    if (
      update.code !== 0 &&
      (await workspace.memory.resolve(shown).catch(() => undefined)) !== id
    )
      throw new Error(update.stderr.trim() || 'Memory archive notice failed');

    return;
  }

  const file = manifest(workspace, id);
  const entry = await readJson(file, journal);

  if (!entry?.done || entry.id !== id || entry.conversation !== workspace.id)
    throw new Error('Memory archive changed before its notice was recorded');

  await writeJson(file, { ...entry, shown: true });
}

/** a watcher can recreate the active directory once the original moved. a directory with no worktree registration is a draft of its own. */
async function setAside(root: string, directory: string): Promise<void> {
  const recreated = await unlessGone(lstat(root));

  if (
    recreated?.isDirectory() &&
    !(await unlessGone(lstat(join(root, '.git'))))
  )
    await rename(root, join(directory, `recreated-${randomUUID()}`));
}

export async function hasMemoryArchive(workspace: Workspace): Promise<boolean> {
  return (await records(workspace)).some(({ done, shown }) => !done || !shown);
}

async function registration(
  workspace: Workspace,
  path: string,
): Promise<string | undefined> {
  const stat = await unlessGone(lstat(path));

  if (!stat) return;

  if (!stat.isDirectory()) throw new Error('Memory worktree path is occupied');

  const file = join(path, '.git');
  const gitfile = await lstat(file);

  if (!gitfile.isFile())
    throw new Error('Memory worktree has no linked registration');

  const entry = /^gitdir: (.+?)\r?\n$/s.exec(await readFile(file, 'utf8'))?.[1];

  if (!entry) throw new Error('Invalid memory worktree registration');

  const admin = await realpath(resolve(path, entry));
  const common = await realpath(workspace.memory.root);

  if (dirname(admin) !== join(common, 'worktrees'))
    throw new Error('Memory worktree belongs to another repository');

  return admin;
}

async function repair(workspace: Workspace, path: string, admin: string) {
  const file = join(path, '.git');

  const pointsBack = async () => {
    const target = (await readFile(join(admin, 'gitdir'), 'utf8')).replace(
      /\r?\n$/,
      '',
    );

    return resolve(admin, target) === (await realpath(file));
  };

  if (!(await pointsBack()))
    await workspace.memory.git(workspace.memory.root, [
      'worktree',
      'repair',
      path,
    ]);

  if (!(await pointsBack()) || (await registration(workspace, path)) !== admin)
    throw new Error('Memory worktree registration could not be repaired');
}

/** retains the index and every file by moving the linked worktree before installing a replacement. */
export async function archiveMemory(
  workspace: Workspace,
  replacement?: { head: string; revision: string },
  writer?: MemoryWriter,
): Promise<string | undefined> {
  const { root, memory, id } = workspace;
  const branch = 'refs/heads/' + branchOf(id);
  const git = (args: string[]) => memory.git(memory.root, args);
  const unfinished = (await records(workspace)).filter(({ done }) => !done);

  if (unfinished.length > 1)
    throw new Error('Multiple unfinished memory archives');

  let entry = unfinished[0];

  if (!entry && replacement) {
    const original = await registration(workspace, root);

    if (!original) throw new Error('Memory worktree disappeared');

    await repair(workspace, root, original);
    const stopped = await workspace.rebaseStopped();
    const checkoutTip = await workspace.revision();
    const branchTip = await memory.resolve(branch);

    const recordedBranch = stopped
      ? (
          await readFile(join(original, 'rebase-merge', 'head-name'), 'utf8')
        ).trim()
      : (await memory.git(root, ['symbolic-ref', 'HEAD'])).trim();

    if (
      branchTip !== replacement.head ||
      recordedBranch !== branch ||
      (!stopped && checkoutTip !== branchTip)
    )
      throw new Error('Memory branch changed before archival');

    if (
      stopped &&
      (
        await readFile(join(original, 'rebase-merge', 'orig-head'), 'utf8')
      ).trim() !== branchTip
    )
      throw new Error('Stopped memory rebase belongs to a different revision');

    entry = {
      id: randomUUID(),
      conversation: id,
      original,
      branchTip,
      checkoutTip,
      revision: replacement.revision,
      accepted: await memory.resolve(main),
      receipt: await workspace.refusalBase(),
      ...writer,
    };

    await mkdir(archiveRoot(workspace), { recursive: true, mode: 0o700 });
    await mkdir(dirname(manifest(workspace, entry.id)), { mode: 0o700 });
    await writeJson(manifest(workspace, entry.id), entry);
  }

  if (!entry) return;

  const file = manifest(workspace, entry.id);
  const directory = dirname(file);
  const kept = join(directory, 'worktree');
  const archiveBranch = 'refs/heads/witch-archive/' + entry.id;
  const original = await registration(workspace, kept);

  if (!original) {
    if ((await registration(workspace, root)) !== entry.original)
      throw new Error('Original memory worktree changed before archival');

    await rename(root, kept);
  } else if (original !== entry.original)
    throw new Error('Archive contains a different worktree');

  await repair(workspace, kept, entry.original);

  if (!(await unlessGone(lstat(join(entry.original, 'locked')))))
    await git(['worktree', 'lock', '--reason', 'Witch memory archive', kept]);

  await git([
    'update-ref',
    archiveBranch,
    entry.checkoutTip,
    entry.checkoutTip,
  ]).catch(async () => {
    await git([
      'update-ref',
      archiveBranch,
      entry.checkoutTip,
      '0'.repeat(entry.checkoutTip.length),
    ]);
  });

  if (entry.checkoutTip !== entry.branchTip)
    await git([
      'update-ref',
      `refs/witch/memory-before-rebase/${entry.id}`,
      entry.branchTip,
    ]);

  if (await unlessGone(lstat(join(entry.original, 'rebase-merge'))))
    await memory.git(kept, ['rebase', '--quit']);

  await memory.git(kept, ['symbolic-ref', 'HEAD', archiveBranch]);
  const receipt = await workspace.refusalBase();

  if (receipt !== entry.receipt)
    throw new Error('Memory publication receipt changed during archival');

  const tip = await memory.resolve(branch);

  if (tip !== entry.revision)
    await git(['update-ref', branch, entry.revision, entry.branchTip]);

  await setAside(root, directory);
  const active = await registration(workspace, root);

  if (!active) {
    if (!entry.replacement) {
      // an interrupted git add can leave a partial directory. a fresh detached checkout leaves it intact.
      entry.stage = randomUUID();
      await writeJson(file, entry);
      const stage = join(directory, entry.stage);

      await git([
        'worktree',
        'add',
        '--quiet',
        '--detach',
        stage,
        entry.revision,
      ]);

      entry.replacement = await registration(workspace, stage);

      if (!entry.replacement)
        throw new Error('Memory replacement was not staged');

      await writeJson(file, entry);
    }

    if (!entry.stage) throw new Error('Memory replacement has no staging path');

    const stage = join(directory, entry.stage);
    const next = entry.replacement;

    if ((await registration(workspace, stage)) !== next)
      throw new Error('Memory replacement worktree changed');

    await repair(workspace, stage, next);

    if (
      (await memory.resolve('HEAD', stage)) !== entry.revision ||
      (
        await memory.git(stage, [
          'status',
          '--porcelain=v2',
          '--untracked-files=normal',
          '--ignored',
        ])
      ).trim()
    )
      throw new Error('Memory replacement is not clean');

    await setAside(root, directory);

    if (await unlessGone(lstat(root)))
      throw new Error('Memory replacement path is occupied');

    await rename(stage, root);
  }

  if (
    !entry.replacement ||
    (await registration(workspace, root)) !== entry.replacement
  )
    throw new Error('Memory replacement was not installed');

  await repair(workspace, root, entry.replacement);

  if ((await workspace.revision()) !== entry.revision)
    throw new Error('Memory replacement revision changed');

  await memory.git(root, ['symbolic-ref', 'HEAD', branch]);
  await writeJson(file, { ...entry, done: true });

  return entry.id;
}
