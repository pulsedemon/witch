import assert from 'node:assert/strict';
import { chmod, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanUpMerge } from '../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../src/core/repository/merged.js';
import type { PullRequest } from '../../src/core/repository/pull-requests.js';
import { quote } from '../../src/shell.js';
import { git, identity } from './git.js';
import { execute } from './merged-environment.js';
import { scratch } from './scratch.js';
import { written } from './within.js';

export function refreshStep(args: string[]) {
  if (args[0] === 'install') {
    assert.deepEqual(args, ['install', '--frozen-lockfile']);

    return 'install';
  }

  assert.match(args[4]!, /^dist\.source-\w{8}\/source\/scripts\/build\.mjs$/);

  assert.deepEqual(args, [
    '--dir',
    '..',
    'exec',
    'node',
    args[4],
    'dist',
    '--refresh',
  ]);

  return 'build';
}

export const write = async (path: string, text: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};

let template: ReturnType<typeof freshMerged> | undefined;

export async function merged(...overrides: Parameters<typeof freshMerged>) {
  if (overrides.length) return freshMerged(...overrides);

  const { root: source, tip } = await (template ??= freshMerged());
  const copy = await mergedPaths();
  await execute('/bin/cp', ['-R', `${source}/.`, copy.root]);

  await Promise.all(
    [copy.checkout, copy.other].map((checkout) =>
      git(checkout, 'remote', 'set-url', 'origin', copy.origin),
    ),
  );

  return { ...copy, tip };
}

async function mergedPaths() {
  const root = await scratch('witch-merged-');

  return {
    root,
    origin: join(root, 'origin.git'),
    launcher: join(root, 'launcher'),
    checkout: join(root, 'checkout'),
    other: join(root, 'other'),
  };
}

/** puts `checkout` on `feat/x`, linked to `launcher` on `main` when `worktree` is true. */
export async function freshMerged(
  files: Record<string, string> = {},
  ignore: string[] = [],
  worktree = false,
  trackBase = false,
) {
  const paths = await mergedPaths();
  const { root, origin, launcher, checkout, other } = paths;
  const main = worktree ? launcher : checkout;
  await git(root, 'init', '--bare', origin);
  await git(root, 'clone', origin, main);

  await write(
    join(main, '.gitignore'),
    ['docs/superpowers/', '.superpowers/', ...ignore, ''].join('\n'),
  );

  for (const [name, text] of Object.entries(files))
    await write(join(main, name), text);

  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'base');
  await git(main, 'push', '-u', 'origin', 'main');

  if (trackBase) {
    const ssh = join(root, 'ssh');

    await write(
      ssh,
      `#!/bin/sh
case "$*" in
  *git-upload-pack*) exec git upload-pack ${quote(origin)} ;;
  *git-receive-pack*) exec git receive-pack ${quote(origin)} ;;
  *) exit 1 ;;
esac
`,
    );

    await chmod(ssh, 0o755);
    await git(main, 'config', 'core.sshCommand', quote(ssh));
    await git(main, 'config', 'ssh.variant', 'simple');
    await git(main, 'remote', 'set-url', 'origin', 'git@github.test:o/r.git');
  }

  if (worktree)
    await git(
      launcher,
      'worktree',
      'add',
      '-b',
      'feat/x',
      checkout,
      ...(trackBase ? ['origin/main'] : []),
    );
  else
    await git(
      checkout,
      'switch',
      '-c',
      'feat/x',
      ...(trackBase ? ['origin/main'] : []),
    );

  await write(join(checkout, 'x.txt'), 'x\n');
  await git(checkout, 'add', '.');
  await git(checkout, 'commit', '-m', 'x');
  await git(checkout, 'push', ...(trackBase ? [] : ['-u']), 'origin', 'feat/x');
  await git(root, 'clone', origin, other);

  return {
    ...paths,
    tip: await git(checkout, 'rev-parse', 'HEAD'),
  };
}

export const baseTrackingMerge = () => freshMerged({}, [], false, true);

export async function merge(other: string, branch: string, keep = false) {
  await git(other, 'pull');

  await git(
    other,
    'merge',
    '--no-ff',
    '-m',
    `merge ${branch}`,
    `origin/${branch}`,
  );

  await git(other, 'push', 'origin', 'main');

  if (!keep) await git(other, 'push', 'origin', '--delete', branch);
}

export async function ignoredVendor() {
  const state = await merged({ 'vendor/lib.js': 'tracked\n' });
  const { checkout } = state;
  await git(checkout, 'rm', '--cached', 'vendor/lib.js');

  await write(
    join(checkout, '.gitignore'),
    'docs/superpowers/\n.superpowers/\nvendor/lib.js\n',
  );

  await git(checkout, 'add', '.gitignore');
  await git(checkout, 'commit', '-m', 'ignore vendor');
  await git(checkout, 'push');
  await write(join(checkout, 'vendor/lib.js'), 'installed\n');

  return { ...state, tip: await git(checkout, 'rev-parse', 'HEAD') };
}

export async function editingSequence(root: string) {
  const editor = join(root, 'editor.cjs');

  await write(
    editor,
    `#!${process.execPath}
const fs = require('node:fs');
const path = process.argv[2];
fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^pick /m, 'edit '));
`,
  );

  await chmod(editor, 0o755);

  return editor;
}

/** upload-pack's stdin and stdout belong to its protocol, so setup commands inherit neither. */
export async function duringFetch(
  root: string,
  checkout: string,
  script: string,
  when?: 'on-main' | 'after-deletion',
) {
  const realGit = (await execute('/usr/bin/which', ['git'])).stdout.trim();
  const pack = join(root, 'upload-pack.cjs');
  const marker = join(root, 'fetched');

  await write(
    pack,
    `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { statSync, writeFileSync } = require('node:fs');
const git = ${JSON.stringify(realGit)};
const run = (...args) => {
  const result = spawnSync(git, [...${JSON.stringify(identity)}, ...args], { stdio: 'ignore' });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
const ready = ${
      when === 'after-deletion'
        ? `spawnSync(git, ['-C', ${JSON.stringify(checkout)}, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/x']).status === 1`
        : when === 'on-main'
          ? `spawnSync(git, ['-C', ${JSON.stringify(checkout)}, 'branch', '--show-current'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).stdout.trim() === 'main'`
          : 'true'
    };
if (ready && !statSync(${JSON.stringify(marker)}, { throwIfNoEntry: false })?.mtimeMs) {
  writeFileSync(${JSON.stringify(marker)}, '');
  ${script}
}
process.exit(spawnSync(git, ['upload-pack', ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1);
`,
  );

  await chmod(pack, 0o755);
  await git(checkout, 'config', 'remote.origin.uploadpack', pack);

  return marker;
}

export async function pushingOnBase(
  root: string,
  checkout: string,
  other: string,
) {
  await duringFetch(
    root,
    checkout,
    `run('-C', ${JSON.stringify(other)}, 'push', '-q', 'origin', 'main');`,
    'after-deletion',
  );
}

export const pullRequest = (tip: string): PullRequest => ({
  number: 7,
  url: 'https://x.test/7',
  state: 'MERGED',
  branch: 'feat/x',
  commit: tip,
  base: 'main',
});

export const idle = async () => false;

/** a cleanup attempt that switches to the base and stops at the tracked edit a post-checkout hook leaves there, then clears it. */
export async function editAfterSwitch(
  checkout: string,
  request: PullRequest,
  progress: MergeCleanup,
) {
  const hook = join(checkout, '.git/hooks/post-checkout');
  await write(hook, '#!/bin/sh\necho edit >> .gitignore\n');
  await chmod(hook, 0o755);

  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'edited',
  );

  await rm(hook);
  await git(checkout, 'restore', '.gitignore');
}

/** a merged feat/x with plan x.md. */
export async function planned() {
  const state = await merged();
  const plan = join(state.checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  await merge(state.other, 'feat/x');
  const progress: MergeCleanup = {};

  return { ...state, plan, progress };
}

/** `planned`, with the progress of an attempt that switched to main and met a tracked edit there. */
export async function switched() {
  const state = await planned();
  await editAfterSwitch(state.checkout, pullRequest(state.tip), state.progress);

  return state;
}

/**
 * runs a cleanup attempt with `progress`, aborts it once a hook writes or touches `marker`, and checks that the abort
 * stopped it. `marker` exists beforehand with mtime 0, so hooks check its mtime, not its existence. watching a regular
 * file avoids delayed directory events on macOS.
 */
export async function interrupt(
  signal: AbortSignal,
  checkout: string,
  tip: string,
  marker: string,
  progress: MergeCleanup,
) {
  await writeFile(marker, '');
  await utimes(marker, 0, 0);
  const controller = new AbortController();
  const limit = AbortSignal.any([signal, controller.signal]);

  const outcome = cleanUpMerge(checkout, pullRequest(tip), idle, {
    signal: controller.signal,
    progress,
  }).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );

  try {
    await Promise.race([
      outcome,
      written(marker, async () => (await stat(marker)).mtimeMs !== 0, limit),
    ]);
  } finally {
    controller.abort();
  }

  const stopped = await outcome;
  assert.ok('error' in stopped, 'the cleanup finished instead of stopping');
  // cleanup tells its own cancellation from a failure by identity, so an equal error would not do
  assert.equal(stopped.error, controller.signal.reason);
}

export async function mergedOrigin(
  root: string,
  project: string,
  worktree = false,
) {
  const origin = join(root, 'origin.git');
  const install = worktree ? join(root, 'launcher') : project;
  await git(root, 'init', '--bare', origin);
  await git(root, 'clone', origin, install);
  await git(install, 'commit', '--allow-empty', '-m', 'base');
  await git(install, 'push', '-u', 'origin', 'main');
  const base = await git(install, 'rev-parse', 'HEAD');

  if (worktree) await git(install, 'worktree', 'add', '-b', 'feat/x', project);
  else await git(project, 'switch', '-c', 'feat/x');

  await git(project, 'commit', '--allow-empty', '-m', 'feature');
  const tip = await git(project, 'rev-parse', 'HEAD');
  await git(project, 'push', 'origin', 'feat/x:main');
  await git(project, 'config', 'branch.feat/x.remote', 'origin');
  await git(project, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');

  return { origin, install, base, tip };
}

// `git branch` would also list a detached HEAD
export const branches = async (checkout: string) =>
  (
    await git(
      checkout,
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
    )
  ).split('\n');

/** a GitHub URL for tests that run the retention policy lookup. */
export const url = 'https://github.test/o/r/pull/7';

const lookup = [
  'api graphql --hostname github.test',
  '-f query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { deleteBranchOnMerge defaultBranchRef { name } pullRequest(number: $number) { isCrossRepository } } }',
  '-f owner=o -f name=r -F number=7',
  '--jq .data.repository | .deleteBranchOnMerge, .defaultBranchRef.name, .pullRequest.isCrossRepository',
].join(' ');

/** a `gh` script that prints `settings`, the lines of deleteBranchOnMerge, the default branch and isCrossRepository. */
export const answering = (settings: string) =>
  `[ "$*" = ${quote(lookup)} ] || exit 1\nprintf ${quote(settings)}`;

/** a case arm answering `branch`'s open pr lookup with origin's tip and the count `action` prints, or `absent`. */
const openPullsFor = (origin: string, branch: string, action: string) =>
  `'api graphql --hostname github.test '*'ref(qualifiedName: $head) { target { oid } associatedPullRequests(first: 1, states: [OPEN]) { totalCount } }'*' -f owner=o -f name=r -f head=refs/heads/${branch} --jq .data.repository | if has("ref") and .ref == null then "absent" else .ref.target.oid, .ref.associatedPullRequests.totalCount end')
  count=$(${action}) || exit
  [ "$count" = absent ] || git --git-dir ${quote(origin)} rev-parse --verify ${quote(`refs/heads/${branch}`)} || exit
  echo "$count"
  exit ;;`;

export function answeringOpenPulls(
  origin: string,
  actions: Record<string, string>,
) {
  const cases = Object.entries(actions).map(([branch, action]) =>
    openPullsFor(origin, branch, action),
  );

  return `case "$*" in
${cases.join('\n')}
*) ${answering('false\nmain\nfalse\n')} ;;
esac`;
}

/**
 * a `gh` script answering feat/x's head lookup with `settings` and origin's tip, and its open pr lookup with
 * `openPulls`.
 */
export function answeringHead(
  origin: string,
  settings = 'true\nmain\nfalse\n',
  openPulls = 'echo 0',
) {
  return `case "$*" in
  ${openPullsFor(origin, 'feat/x', openPulls)}
  *'ref(qualifiedName: $head)'*' -f head=refs/heads/feat/x '*) ;;
  *) exit 1 ;;
esac
printf ${quote(settings)}
git --git-dir ${quote(origin)} rev-parse --verify refs/heads/feat/x 2>/dev/null || printf 'absent\\n'`;
}

/** runs `body` with `script` as the `gh` on PATH. */
export async function withGh<T>(
  root: string,
  script: string,
  body: () => Promise<T>,
): Promise<T> {
  const bin = join(root, 'bin');
  await write(join(bin, 'gh'), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, 'gh'), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;

  try {
    return await body();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
}

/**
 * runs `body` with a `git` first on PATH that runs node `script` before passing on a command
 * with an argument in `words` (`*` for every command), and execs the real git for the rest, since node starts are slow.
 */
export async function withGit<T>(
  root: string,
  words: [string, ...string[]],
  script: string,
  body: () => Promise<T>,
): Promise<T> {
  const realGit = (await execute('/usr/bin/which', ['git'])).stdout.trim();
  const previousPath = process.env.PATH;
  const bin = join(root, 'bin');
  const node = join(bin, 'git.cjs');

  await write(
    join(bin, 'git'),
    `#!/bin/sh
for arg do
  case $arg in ${words.map((word) => (word === '*' ? word : quote(word))).join('|')}) exec ${quote(process.execPath)} ${quote(node)} "$@" ;; esac
done
exec ${quote(realGit)} "$@"
`,
  );

  await write(
    node,
    `const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const run = (args, stdio = 'inherit') => spawnSync(${JSON.stringify(realGit)}, args, { stdio });
${script}
process.exit(run(args).status ?? 1);
`,
  );

  await chmod(join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}:${previousPath}`;

  try {
    return await body();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
}
