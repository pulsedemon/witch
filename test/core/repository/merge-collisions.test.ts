import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { mergeCollisions } from '../../../src/core/repository/merge-collisions.js';
import { compiledCli } from '../../fixtures/compiled-cli.js';
import { git } from '../../fixtures/git.js';
import { scratch } from '../../fixtures/scratch.js';

type Files = Record<string, string | null>;

/** writes the files, removes the null ones and commits; a path Git ignores is added anyway. */
async function commit(checkout: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      await git(checkout, 'rm', '-r', '-q', path);

      continue;
    }

    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await writeFile(join(checkout, path), content);
    await git(checkout, 'add', '-f', path);
  }

  await git(checkout, 'commit', '-q', '-m', 'change');
}

/**
 * a checkout on `pr`, which holds `ours` over a shared start, beside a `main` that holds `theirs`. the start ignores
 * `local`, `local-dir` and the side path Git moves a file to in a file/directory conflict.
 */
async function diverged(ours: Files, theirs: Files, start: Files = {}) {
  const checkout = await scratch('witch-merge-collisions-');
  await git(checkout, 'init', '-q');

  await commit(checkout, {
    '.gitignore': 'local\nlocal-dir\nmoved~HEAD\n',
    'shared.txt': 'start\n',
    ...start,
  });

  await git(checkout, 'switch', '-q', '-c', 'pr');
  await commit(checkout, { 'pr.txt': 'pr\n', ...ours });
  await git(checkout, 'switch', '-q', 'main');
  await commit(checkout, { 'main.txt': 'main\n', ...theirs });
  await git(checkout, 'switch', '-q', 'pr');

  return checkout;
}

async function local(checkout: string, path: string) {
  await mkdir(dirname(join(checkout, path)), { recursive: true });
  await writeFile(join(checkout, path), 'mine');
}

const conflict = { 'shared.txt': 'pr\n' };

test('an ignored file at a path the base starts tracking is reported, though the merge stops on a conflict elsewhere', async () => {
  const checkout = await diverged(conflict, {
    'shared.txt': 'main\n',
    local: 'theirs\n',
  });

  await local(checkout, 'local');
  const before = await git(checkout, 'status', '--porcelain', '--ignored');
  assert.deepEqual(await mergeCollisions(checkout, 'main'), ['local']);

  assert.equal(
    await git(checkout, 'status', '--porcelain', '--ignored'),
    before,
  );

  assert.equal(await readFile(join(checkout, 'local'), 'utf8'), 'mine');
  assert.equal(await readFile(join(checkout, 'shared.txt'), 'utf8'), 'pr\n');
});

test('an ignored file where the merge creates a directory is reported', async () => {
  const checkout = await diverged({}, { 'local/inner.txt': 'theirs\n' });
  await local(checkout, 'local');
  assert.deepEqual(await mergeCollisions(checkout, 'main'), ['local']);
});

test('a file inside an ignored directory where the merge creates a file is reported', async () => {
  const checkout = await diverged({}, { 'local-dir': 'theirs\n' });
  await local(checkout, 'local-dir/deep/keep.txt');

  assert.deepEqual(await mergeCollisions(checkout, 'main'), [
    'local-dir/deep/keep.txt',
  ]);
});

test('an ignored file at the path a file/directory conflict moves a file to is reported', async () => {
  const checkout = await diverged(
    { moved: 'pr\n' },
    { moved: null, 'moved/inner.txt': 'theirs\n' },
    { moved: 'start\n' },
  );

  await local(checkout, 'moved~HEAD');
  assert.deepEqual(await mergeCollisions(checkout, 'main'), ['moved~HEAD']);
});

test('an untracked file that is not ignored, at a path the merge creates, is reported from a subdirectory too', async () => {
  const checkout = await diverged(
    { 'sub/pr.txt': 'pr\n' },
    { 'new.txt': 'theirs\n' },
  );

  await local(checkout, 'new.txt');

  assert.deepEqual(await mergeCollisions(join(checkout, 'sub'), 'main'), [
    'new.txt',
  ]);
});

test('an ignored file at a path the pull request deleted and the base left unchanged is not reported', async () => {
  const checkout = await diverged({ local: null }, {}, { local: 'start\n' });
  await local(checkout, 'local');
  assert.deepEqual(await mergeCollisions(checkout, 'main'), []);
});

test('an ignored file outside the paths the merge creates is not reported', async () => {
  const checkout = await diverged({}, { 'local-dir-2/new.txt': 'theirs\n' });
  await local(checkout, 'local');
  await local(checkout, 'local-dir/keep.txt');
  assert.deepEqual(await mergeCollisions(checkout, 'main'), []);
});

test('a directory of tracked files the merge replaces with a file is not reported', async () => {
  const checkout = await diverged(
    {},
    { tracked: null },
    { 'tracked/a.txt': 'start\n' },
  );

  await git(checkout, 'switch', '-q', 'main');
  await commit(checkout, { tracked: 'file\n' });
  await git(checkout, 'switch', '-q', 'pr');
  assert.deepEqual(await mergeCollisions(checkout, 'main'), []);
});

test('a commit that does not resolve rejects', async () => {
  const checkout = await diverged({}, {});
  await assert.rejects(mergeCollisions(checkout, 'absent'), /absent/);
  await assert.rejects(mergeCollisions(checkout, '--all'), /--all/);
});

test('witch --merge-collisions after the control prefix prints the files and exits 0, and exits 1 when the check fails', async () => {
  const checkout = await diverged({}, { local: 'theirs\n' });
  await local(checkout, 'local');

  const run = (...args: string[]) =>
    compiledCli().then((cli) =>
      promisify(execFile)(
        process.execPath,
        [
          cli,
          '--control-dir',
          join(checkout, 'absent'),
          '--control-conversation',
          'c',
          '--control-activation',
          'a',
          ...args,
        ],
        { cwd: checkout },
      ),
    );

  assert.equal(
    (await run('--merge-collisions', 'main')).stdout,
    'The merge would replace these untracked or ignored files:\nlocal\n',
  );

  assert.deepEqual(
    JSON.parse((await run('--merge-collisions', 'main', '--json')).stdout),
    { kind: 'merge-collisions', paths: ['local'] },
  );

  assert.equal(
    (await run('--merge-collisions', 'pr')).stdout,
    "No untracked or ignored file is in the merge's way.\n",
  );

  await assert.rejects(run('--merge-collisions', 'absent'), {
    code: 1,
    stdout: '',
  });

  await assert.rejects(run('--merge-collisions', 'main', '--peers'), {
    code: 1,
    stderr: /takes only --json and the control prefix/,
  });
});
