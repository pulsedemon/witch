import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { test, vi } from 'vitest';
import { loadWarnings, warningContext } from '../../src/memory/warnings.js';
import { scratch } from '../fixtures/scratch.js';

const retry =
  'Witch refused this call once so you can reconsider it. If the warning no longer applies, repeat the identical call to run it.';

const advice =
  'If current evidence contradicts it, verify, then update or delete the note; if it still holds, update confirmed.';

const watchdogTimeout = () =>
  Object.assign(new Error('Script execution timed out after 50ms'), {
    code: 'ERR_SCRIPT_EXECUTION_TIMEOUT',
  });

async function memoryWith(notes: Record<string, string>): Promise<string> {
  const root = await scratch('witch-warnings-');

  for (const [name, text] of Object.entries(notes)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), text);
  }

  return root;
}

test('a command trigger warns inside a longer command and stays silent otherwise', async () => {
  const root = await memoryWith({
    'watch.md':
      '---\nwarn-command: gh pr checks .*--watch\nconfirmed: 2026-11-15\n---\n# hangs on a stuck check\nbody\n',
  });

  const notes = await loadWarnings([root]);

  assert.deepEqual(
    warningContext(
      notes,
      { command: 'cd x && gh pr checks 12 --watch' },
      '/repo',
    ),
    {
      text: `Memory warning from ${join(root, 'watch.md')} (confirmed 2026-11-15):\n# hangs on a stuck check\nbody\n${advice}\n\n${retry}`,
      refuse: true,
    },
  );

  assert.equal(
    warningContext(notes, { command: 'gh pr checks 12' }, '/repo')?.text,
    undefined,
  );
});

test('a path trigger matches the cwd-relative path and the absolute path outside the cwd', async () => {
  const root = await memoryWith({
    'relative.md': '---\nwarn-path: src/*.lock\n---\nrelative\n',
    'absolute.md': '---\nwarn-path: /other/**/x.txt\n---\nabsolute\n',
  });

  const notes = await loadWarnings([root]);

  assert.match(
    warningContext(notes, { paths: ['/repo/src/a.lock'] }, '/repo')?.text ?? '',
    /\nrelative\n/,
  );

  assert.match(
    warningContext(notes, { paths: ['/other/deep/x.txt'] }, '/repo')?.text ??
      '',
    /\nabsolute\n/,
  );

  assert.equal(
    warningContext(notes, { paths: ['/elsewhere/src/a.lock'] }, '/repo')?.text,
    undefined,
  );
});

test('a note with other frontmatter and no trigger is not a warning', async () => {
  const root = await memoryWith({
    'plain.md': '---\nname: plain\ndescription: warn-path: *\n---\nbody\n',
    'bare.md': 'warn-command: .*\n',
  });

  assert.deepEqual(await loadWarnings([root]), []);
});

test('every repeated trigger key is used', async () => {
  const root = await memoryWith({
    'both.md': '---\nwarn-command: ^first\nwarn-command: ^second\n---\nbody\n',
  });

  const notes = await loadWarnings([root]);
  assert.ok(warningContext(notes, { command: 'first' }, '/repo')?.text);
  assert.ok(warningContext(notes, { command: 'second' }, '/repo')?.text);
});

test('an invalid pattern is reported once and the note keeps its valid triggers', async () => {
  const root = await memoryWith({
    'mixed.md': '---\nwarn-command: ([bad\nwarn-command: ^ok\n---\nbody\n',
  });

  const notes = await loadWarnings([root]);
  const context = warningContext(notes, { command: 'ok' }, '/repo')?.text ?? '';

  assert.equal(
    context.match(/has an invalid warn-command \(\[bad: /g)?.length,
    1,
  );

  assert.match(context, /\(unconfirmed\):\nbody\n/);
  const unmatched = warningContext(notes, { command: 'other' }, '/repo');
  assert.equal(unmatched?.refuse, false);

  assert.match(
    unmatched.text,
    /^Memory note .*mixed\.md has an invalid warn-command \(\[bad: .*\. Fix or remove it\.$/,
  );
});

test('a long body is cut to 2,000 UTF-8 bytes without splitting a character', async () => {
  const root = await memoryWith({
    'long.md': `---\nwarn-command: x\n---\n${'é'.repeat(1_500)}\n`,
  });

  const [, body] =
    warningContext(
      await loadWarnings([root]),
      { command: 'x' },
      '/repo',
    )?.text.split('\n') ?? [];

  assert.ok(body?.endsWith('é…'));
  assert.ok(Buffer.byteLength(body!) <= 2_000);
  assert.ok(Buffer.byteLength(body!) > 1_990);
});

test('nested notes load and a missing directory has none', async () => {
  const root = await memoryWith({
    'deep/er/note.md': '---\nwarn-command: x\n---\nbody\n',
  });

  assert.deepEqual(
    (await loadWarnings([root, join(root, 'missing')])).map(({ path }) => path),
    [join(root, 'deep/er/note.md')],
  );
});

test('a pattern that backtracks past its limit is skipped and reported without refusing the call', async () => {
  const root = await memoryWith({
    'slow.md': '---\nwarn-command: (a+)+$\n---\nbody\n',
  });

  const context = warningContext(
    await loadWarnings([root]),
    { command: `${'a'.repeat(40)}!` },
    '/repo',
    1,
  );

  assert.deepEqual(context, {
    text: `Memory note ${join(root, 'slow.md')} has a warn-command (a+)+$ that ran past 1 ms on this call and was skipped. Simplify or remove it.`,
    refuse: false,
  });
});

test('a glob whose braces expand past its limit is skipped and reported without refusing the call', async () => {
  const root = await memoryWith({
    'slow.md': '---\nwarn-path: {1..300000}/x\n---\nbody\n',
  });

  assert.deepEqual(
    warningContext(
      await loadWarnings([root]),
      { paths: ['/elsewhere/x'] },
      '/repo',
      1,
    ),
    {
      text: `Memory note ${join(root, 'slow.md')} has a warn-path {1..300000}/x that ran past 1 ms on this call and was skipped. Simplify or remove it.`,
      refuse: false,
    },
  );
});

test('a timeout raised after the pattern returned keeps its result instead of reporting it as slow', async () => {
  const root = await memoryWith({
    'deploy.md': '---\nwarn-command: ^deploy\\b\n---\nbody\n',
  });

  const notes = await loadWarnings([root]);
  const run = Script.prototype.runInNewContext;

  vi.spyOn(Script.prototype, 'runInNewContext').mockImplementation(function (
    this: Script,
    ...args
  ) {
    run.apply(this, args);

    throw watchdogTimeout();
  });

  assert.deepEqual(warningContext(notes, { command: 'deploy now' }, '/repo'), {
    text: `Memory warning from ${join(root, 'deploy.md')} (unconfirmed):\nbody\n${advice}\n\n${retry}`,
    refuse: true,
  });

  assert.equal(warningContext(notes, { command: 'ls' }, '/repo'), undefined);
});

test('a run cut off before the pattern starts is tried again instead of reported as slow', async () => {
  const root = await memoryWith({
    'deploy.md': '---\nwarn-command: ^deploy\\b\n---\nbody\n',
  });

  const notes = await loadWarnings([root]);

  vi.spyOn(Script.prototype, 'runInNewContext').mockImplementationOnce(() => {
    throw watchdogTimeout();
  });

  assert.deepEqual(warningContext(notes, { command: 'deploy now' }, '/repo'), {
    text: `Memory warning from ${join(root, 'deploy.md')} (unconfirmed):\nbody\n${advice}\n\n${retry}`,
    refuse: true,
  });
});
