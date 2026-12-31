import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { remaining } from '../../persistence/coordination.js';
import { unlessGone } from '../../persistence/json.js';
import { reviewGitEnv } from '../review/expanded-review.js';
import { runCommand, streamCommand } from './command.js';
import { gitPath, pendingMerge } from './checkout-git.js';
import type { Repair } from './pr-repair.js';
import { statusArgs, statusEnv, type Run } from './repository.js';

function repairGit(run: Run, cwd: string, signal: AbortSignal) {
  return Object.assign(
    async (...args: string[]) =>
      (
        await run('git', ['--no-replace-objects', ...args], {
          cwd,
          timeout: 10_000,
          env: reviewGitEnv(),
        })
      ).stdout.replace(/\n$/, ''),
    { cwd, signal },
  );
}

/** reads index flags and gitlinks without buffering the rest of the tracked paths. */
async function repairGitlinks(
  cwd: string,
  signal: AbortSignal,
  deadline?: number,
) {
  const read = streamCommand('git', ['ls-files', '-v', '--stage', '-z'], {
    cwd,
    signal,
    timeout: remaining(deadline) ?? 10_000,
    env: reviewGitEnv(),
  });

  read.input.end();
  const links: { path: string; head: string }[] = [];
  let tail = '';

  try {
    for await (const chunk of read.output.setEncoding('latin1')) {
      const entries = (tail + chunk).split('\0');
      tail = entries.pop()!;

      for (const entry of entries) {
        // lowercase marks assume-unchanged. S marks skip-worktree.
        if (/^[a-zS] /.test(entry)) return;

        const link = /^[A-Z] 160000 ([0-9a-f]+) 0\t([\s\S]+)$/.exec(entry);

        if (link)
          links.push({
            head: link[1]!,
            path: new TextDecoder('utf-8', {
              fatal: true,
              ignoreBOM: true,
            }).decode(Buffer.from(link[2]!, 'latin1')),
          });
      }
    }

    await read.finished;

    return links;
  } finally {
    await read.close();
  }
}

async function cleanRepairCheckout(
  run: Run,
  cwd: string,
  head: string,
  signal: AbortSignal,
  deadline?: number,
  branch?: string,
): Promise<boolean> {
  const git = repairGit(run, cwd, signal);

  if (await pendingMerge(git)) return false;

  if (await unlessGone(lstat(await gitPath(git, 'BISECT_START'))))
    throw new Error(`A Git bisect is active in ${cwd}.`);

  const links = await repairGitlinks(cwd, signal, deadline);

  if (!links) return false;

  for (const link of links) {
    const path = join(cwd, link.path);

    const directory = await lstat(path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );

    if (!directory) continue;

    if (
      !directory.isDirectory() ||
      (await realpath(path)) !== join(await realpath(cwd), link.path)
    )
      return false;

    const entries = await readdir(path);

    if (!entries.length) continue;

    if (!entries.includes('.git')) return false;

    const child = await run('git', ['rev-parse', '--show-toplevel'], {
      cwd: path,
      timeout: 10_000,
      env: reviewGitEnv(),
    });

    if (
      child.stdout.replace(/\n$/, '') !== path ||
      !(await cleanRepairCheckout(run, path, link.head, signal, deadline))
    )
      return false;
  }

  const checkout = await run(
    'git',
    [
      '--no-replace-objects',
      ...statusArgs,
      '--untracked-files=normal',
      '--ignore-submodules=dirty',
    ],
    { cwd, timeout: 10_000, env: await statusEnv(run, cwd) },
  );

  const lines = checkout.stdout.trim().split('\n');

  return (
    lines.includes(`# branch.oid ${head}`) &&
    (branch === undefined || lines.includes(`# branch.head ${branch}`)) &&
    lines.every((line) => line.startsWith('# '))
  );
}

/** the checked-out branch and commit; a checkout with no confirmed branch has none, and a failed read returns nothing. */
export async function checkoutHead(
  cwd: string,
  signal: AbortSignal,
): Promise<{ branch?: string; commit: string } | undefined> {
  const run: Run = (command, args, options) => {
    signal.throwIfAborted();

    return runCommand(command, args, { ...options, signal, timeout: 1000 });
  };

  try {
    const result = await run(
      'git',
      [...statusArgs, '-uno', '--ignore-submodules=all'],
      { cwd, timeout: 1000, env: await statusEnv(run, cwd) },
    );

    // only LF ends a record; a branch name can hold other line separators
    const branch = /(?:^|\n)# branch\.head ([^\n]+)/.exec(result.stdout)?.[1];
    const commit = /^# branch\.oid ([a-f0-9]+)$/m.exec(result.stdout)?.[1];

    if (!branch || !commit) return;

    if (branch !== '(detached)') return { branch, commit };

    // one read for both, so a branch named (detached) gets its own commit
    const [oid, head] = (
      await repairGit(run, cwd, signal)(
        'rev-parse',
        'HEAD',
        '--symbolic-full-name',
        'HEAD',
      )
    ).split('\n');

    // any other answer is a detach or a switch since the status read
    return head === 'refs/heads/(detached)' && oid
      ? { branch, commit: oid }
      : { commit };
  } catch {
    // a failed read returns no checkout.
  }
}

export async function preparedBase(
  directory: string,
  repair: Repair,
  signal: AbortSignal,
  deadline?: number,
): Promise<string | undefined> {
  const { branch, commit } = repair.pullRequest;

  const run: Run = (command, args, options) => {
    signal.throwIfAborted();

    return runCommand(command, args, {
      ...options,
      signal,
      timeout: remaining(deadline) ?? options.timeout,
    });
  };

  const root = await run('git', ['rev-parse', '--show-toplevel'], {
    cwd: directory,
    timeout: 10_000,
    env: reviewGitEnv(),
  });

  const cwd = root.stdout.replace(/\n$/, '');
  const git = repairGit(run, cwd, signal);

  const commits = (
    await git(
      'rev-list',
      '--first-parent',
      '--parents',
      `${commit}..HEAD`,
      '--',
    )
  )
    .split('\n')
    .map((row) => row.split(' '));

  const head = commits[0]?.[0];
  const [base, ...earlier] = commits.flatMap(([, , second]) => second ?? []);

  if (
    !head ||
    head !== repair.prepared ||
    commits.at(-1)![1] !== commit ||
    commits.some((row) => row.length < 2 || row.length > 3) ||
    commits.at(-1)!.length !== 3 ||
    (!repair.left && commits.length > 1)
  )
    return;

  // GitHub confirms only the last merged commit, so each earlier one must be an older tip of the same branch
  for (const tip of earlier) {
    const path = await git(
      'rev-list',
      '--first-parent',
      '--parents',
      `${tip}..${base}`,
      '--',
    );

    if (path.split('\n').at(-1)?.split(' ')[1] !== tip) return;
  }

  if (!(await cleanRepairCheckout(run, cwd, head, signal, deadline, branch)))
    return;

  return base;
}
