import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'vitest';
import { main } from '../../../src/memory/names.js';
import { result, state } from '../../fixtures/claude-background.js';
import {
  archivedWorktrees,
  onlyMemoryArchive,
} from '../../fixtures/coordinator-memory.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';

type Fixture = Awaited<ReturnType<typeof idleClaude>>;

const holders = [
  {
    holder: 'an unfinished run',
    end: (f: Fixture) => f.emit(failed, state('idle')),
  },
  {
    holder: 'an error reported during the run',
    end: (f: Fixture) => {
      f.coordinator.report(new Error('Reported during the run'));

      return f.emit(result('Saved.'), state('idle'));
    },
  },
];

const notices = (f: Fixture) =>
  f.coordinator.snapshot.items.filter(
    ({ kind, text }) => kind === 'notice' && text.startsWith('Memory archive '),
  );

for (const { holder, end } of holders) {
  test(`a self-started run archives its unsaved notes after ${holder}`, async (context) => {
    const f = await idleClaude(context);
    const before = await f.published();
    const note = join(f.notes, 'brew.md');
    await f.run();
    await writeFile(note, 'held\n');
    await end(f);
    await f.quiet();
    const archive = await onlyMemoryArchive(f.workspace);

    assert.equal(
      await readFile(join(archive, relative(f.workspace.root, note)), 'utf8'),
      'held\n',
    );

    assert.equal(notices(f).length, 1);
    assert.equal(await f.published(), before);
    assert.equal((await f.workspace.status()).dirty, false);
  });

  test(`a self-started run that wrote nothing posts no archive notice after ${holder}`, async (context) => {
    const f = await idleClaude(context);
    await f.run();
    await end(f);
    await f.quiet();
    assert.deepEqual(notices(f), []);
    assert.deepEqual(await archivedWorktrees(f.workspace), []);
  });
}

for (const ending of ['success', 'failure'] as const) {
  test(`a self-started run ending in ${ending} archives its notes alongside preexisting edits`, async (context) => {
    const f = await idleClaude(context);
    const before = await f.published();
    const manual = join(f.notes, 'manual.md');
    const agent = join(f.notes, 'agent.md');
    await writeFile(manual, 'written outside any run\n');
    await f.run();
    await writeFile(agent, 'written by the run\n');

    await f.emit(
      ending === 'success' ? result('Saved.') : failed,
      state('idle'),
    );

    await f.quiet();
    const archive = await onlyMemoryArchive(f.workspace);

    assert.equal(
      await readFile(join(archive, relative(f.workspace.root, manual)), 'utf8'),
      'written outside any run\n',
    );

    assert.equal(
      await readFile(join(archive, relative(f.workspace.root, agent)), 'utf8'),
      'written by the run\n',
    );

    assert.equal(await f.published(), before);
    assert.equal((await f.workspace.status()).dirty, false);
  });
}

test('a pending tool approval stays reachable while an independent run saves valid notes', async (context) => {
  const f = await idleClaude(context);
  const note = join(f.notes, 'brew.md');
  await f.run();
  await writeFile(note, 'saved with approval pending\n');

  await f.emit({
    type: 'control_request',
    request_id: 'ask',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: 'true' },
      tool_use_id: 'ask',
    },
  });

  await f.eventually('the approval', () =>
    f.coordinator.snapshot.requests.some(({ id }) => id === 'ask'),
  );

  await f.emit(result('Saved.'), state('idle'));
  await f.quiet();

  assert.equal(
    await f.memory.git(f.memory.root, [
      'show',
      `${main}:${relative(f.workspace.root, note)}`,
    ]),
    'saved with approval pending\n',
  );

  assert.deepEqual(await archivedWorktrees(f.workspace), []);

  assert.deepEqual(
    f.coordinator.snapshot.requests.map(({ id }) => id),
    ['ask'],
  );

  await f.coordinator.respond('ask', { decision: 'accept' });

  await f.eventually(
    'approval resolved',
    () => f.coordinator.snapshot.requests.length === 0,
  );
});
