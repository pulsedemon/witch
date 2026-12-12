import assert from 'node:assert/strict';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { runCommand } from '../../../src/core/repository/command.js';
import { checkTargets } from '../../../src/core/review/review-checks.js';
import { committedReference } from '../../../src/core/review/review.js';
import { snapshotTargets } from '../../../src/core/review/review-files.js';
import { git } from '../../fixtures/git.js';
import { scratch } from '../../fixtures/scratch.js';

vi.mock('../../../src/core/repository/command.js', { spy: true });

async function committed(files: Record<string, string>) {
  const root = await scratch('witch-committed-review-checks-');
  await git(root, 'init');
  await git(root, 'remote', 'add', 'origin', 'git@github.com:owner/repo.git');

  for (const [file, text] of Object.entries(files))
    await writeFile(join(root, file), text);

  await git(root, 'add', '-A');
  await git(root, 'commit', '-m', 'files');

  return { root, commit: await git(root, 'rev-parse', 'HEAD') };
}

test('a blob link checks existence without reading content unless it cites a line or heading', async () => {
  const { root, commit } = await committed({
    'x.ts': 'one\n',
    'metadata-only.txt': 'content\n',
  });

  await writeFile(
    join(root, 'plan.md'),
    `[a](https://github.com/owner/repo/blob/${commit}/gone.ts#L1)\n[b](https://github.com/owner/repo/blob/0000000/x.ts#L1)\n[c](https://github.com/other/repo/blob/${commit}/gone.ts)\n[d](https://github.com/owner/repo/blob/${commit}/metadata-only.txt)\n[e](https://github.com/owner/repo/blob/${commit}/gone.txt#top)\n`,
  );

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const command = vi.mocked(runCommand);
  command.mockClear();

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root })).map(
      ({ line, message }) => `${line}: ${message}`,
    ),
    [
      '1: link target gone.ts does not exist',
      '5: link target gone.txt does not exist',
    ],
  );

  assert.ok(
    command.mock.calls.some(
      ([, args]) =>
        args[0] === 'cat-file' && args.at(-1) === `${commit}:metadata-only.txt`,
    ),
  );

  assert.ok(
    !command.mock.calls.some(
      ([, args]) => args[0] === 'cat-file' && args[1] === 'blob',
    ),
  );
});

test('committed mechanical checks ignore the untracked alias of a reviewed file', async () => {
  const text = '[obsolete](obsolete.md)\n';

  const { root, commit } = await committed({
    'plan.md': text,
  });

  await rename(join(root, 'plan.md'), join(root, 'obsolete.md'));
  await symlink('obsolete.md', join(root, 'plan.md'));
  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
    {
      file: 'plan.md',
      line: 1,
      message: 'link target obsolete.md does not exist',
    },
  ]);
});

test('committed citations require regular files and read executable file content', async () => {
  const { root } = await committed({
    'plan.md':
      '`folder:1`\n[folder](folder#L1)\n[alias](alias.md#target)\n[script](script.sh#L2)\n',
    'target.md': '# Target\n',
    'script.sh': '#!/bin/sh\necho ready\n',
  });

  await mkdir(join(root, 'folder'));
  await writeFile(join(root, 'folder', 'file'), 'one\n');
  await symlink('target.md', join(root, 'alias.md'));
  await git(root, 'add', '-A');
  await git(root, 'update-index', '--chmod=+x', 'script.sh');
  await git(root, 'commit', '-m', 'add referenced entry types');
  const commit = await git(root, 'rev-parse', 'HEAD');
  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root, commit })).map(
      ({ line, message }) => [line, message],
    ),
    [
      [1, 'citation target folder is not a regular file'],
      [2, 'link target folder is not a regular file'],
      [3, 'link target alias.md is not a regular file'],
    ],
  );
});

test('list-item fences hide example links and leave following prose visible', async () => {
  const { root, commit } = await committed({
    'plan.md': '- ```md\n  [example](ignored.md)\n  ```\n[real](missing.md)\n',
    'nested.md':
      '- - ```md\n    [example](ignored.md)\n    ```\n  [real](absent.md)\n',
  });

  const snapshot = await snapshotTargets(
    root,
    ['plan.md', 'nested.md'],
    [root],
  );

  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
    {
      file: 'plan.md',
      line: 4,
      message: 'link target missing.md does not exist',
    },
    {
      file: 'nested.md',
      line: 4,
      message: 'link target absent.md does not exist',
    },
  ]);
});

test.for([' ', '\n  '])(
  'heading anchors resolve reference destinations separated by %j',
  async (separator) => {
    const { root, commit } = await committed({
      'plan.md': '[guide](guide.md#guide)\n[bad](guide.md#guideref)\n',
      'guide.md': `# [Guide][ref]\n\n[ref]:${separator}https://example.com/guide\n`,
    });

    const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

    assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
      {
        file: 'plan.md',
        line: 2,
        message: 'no heading in guide.md has the anchor #guideref',
      },
    ]);
  },
);

test('lazy quote continuations skip writing rules while checking links and citations', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '> quoted text\nmore — [here](missing.md) and `example.ts:9`\ncontinued — here\n    - quoted — text\n<span>Quoted CI text.</span>\n<div>Own CI text.</div>\n> # Heading\nOwn — text.\n',
    'example.ts': 'export {}\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root, commit })).map(
      ({ line, message }) => [line, message],
    ),
    [
      [2, 'link target missing.md does not exist'],
      [2, 'example.ts:9 is past the end of example.ts (1 lines)'],
      [6, 'uppercase CI in prose'],
      [8, 'em dash in prose'],
    ],
  );
});

test('a branch move after mode lookup preserves the verified blob', async () => {
  const { root, commit } = await committed({ 'guide.md': '# Original\n' });
  await git(root, 'branch', 'moving', commit);
  await writeFile(join(root, 'guide.md'), '# Later\n');
  await git(root, 'commit', '-am', 'change guide');
  const read = vi.mocked(runCommand);

  const { runCommand: original } = await vi.importActual<{
    runCommand: typeof runCommand;
  }>('../../../src/core/repository/command.js');

  read.mockImplementationOnce(async (...args) => {
    const entry = await original(...args);
    await git(root, 'branch', '-f', 'moving', 'HEAD');

    return entry;
  });

  assert.deepEqual(await committedReference(root, 'moving', 'guide.md', true), {
    text: '# Original\n',
  });
});
