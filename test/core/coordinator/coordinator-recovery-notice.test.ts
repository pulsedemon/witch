import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { test } from 'vitest';
import { result, state } from '../../fixtures/claude-background.js';
import {
  onlyMemoryArchive,
  publishOutside,
} from '../../fixtures/coordinator-memory.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';

test('an archived conflict keeps its original save and leaves the next tool call and review admission available', async (context) => {
  const f = await idleClaude(context);
  const note = join(f.notes, 'brew.md');
  const path = relative(f.workspace.root, note);
  await f.run();
  await writeFile(note, 'mine\n');
  await publishOutside(f, { [path]: 'theirs\n' });
  const accepted = await f.published();
  await f.emit(result('Saved.'), state('idle'));
  await f.quiet();
  const id = f.coordinator.snapshot.conversation!.id;

  const notices = () =>
    f.coordinator.snapshot.items.flatMap(({ kind, text }) =>
      kind === 'notice' && text.startsWith('Memory archive ') ? [text] : [],
    );

  const kept = await onlyMemoryArchive(f.workspace);
  const key = basename(dirname(kept));
  const notice = `Memory archive ${id}/${key} kept locally. Using accepted memory.`;
  assert.deepEqual(notices(), [notice]);
  const archive = `refs/heads/witch-archive/${key}`;
  assert.equal(await f.published(), accepted);
  assert.equal(await readFile(note, 'utf8'), 'theirs\n');

  assert.equal(
    await f.memory.git(f.memory.root, ['show', `${archive}:${path}`]),
    'mine\n',
  );

  assert.match(
    await f.memory.git(f.memory.root, ['show', '-s', '--format=%B', archive]),
    new RegExp(
      `^chore\\(memory\\): save claude notes\\n\\nconversation: ${id}\\nturn: [0-9a-f-]{36}`,
    ),
  );

  await f.run();

  assert.deepEqual(
    await f.preToolUse({ tool_name: 'Bash', tool_input: { command: 'pwd' } }),
    {},
  );

  await f.emit(result('Done.'), state('idle'));
  await f.quiet();
  assert.deepEqual(notices(), [notice]);
  await f.run();
  await f.coordinator['delivery'].requestReview('plan.md');
  assert.equal(f.coordinator['fileReviews'].requested?.argument, 'plan.md');
});

test("a later successful run neither publishes the failed run's notes nor repeats its archive notice", async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();

  const notices = () =>
    f.coordinator.snapshot.items.filter(
      ({ kind, text }) =>
        kind === 'notice' && text.startsWith('Memory archive '),
    );

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written before a failure\n');
  await f.emit(failed, state('idle'));
  await f.quiet();
  assert.equal(notices().length, 1);
  await f.run();
  await f.emit(result('Saved.'), state('idle'));
  await f.quiet();
  assert.equal(notices().length, 1);
  assert.equal(await f.published(), before);
  assert.equal((await f.workspace.status()).dirty, false);
  const archive = await onlyMemoryArchive(f.workspace);

  assert.equal(
    await readFile(
      join(archive, relative(f.workspace.root, f.notes), 'brew.md'),
      'utf8',
    ),
    'written before a failure\n',
  );
});
