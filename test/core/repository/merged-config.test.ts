import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { removeLeftovers } from '../../../src/core/repository/merged-leftovers.js';
import { git } from '../../fixtures/git.js';
import { pullRequest, withGit, write } from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { scratch } from '../../fixtures/scratch.js';
import { exists, written } from '../../fixtures/within.js';

configureGitEnvironment();

async function fixture() {
  const root = await scratch('merge-config-');
  const checkout = join(root, 'checkout');
  await git(root, 'init', checkout);
  const local = join(checkout, '.git/config');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await writeFile(join(checkout, '.git/info/exclude'), 'docs/superpowers/\n');
  await write(plan, 'git switch -c feat/x\n');
  await git(checkout, 'config', 'branch.feat/x.remote', 'original');
  const progress: MergeCleanup = { deleted: [] };

  const cleanup = (cwd = checkout, env = process.env, signal?: AbortSignal) =>
    removeLeftovers(
      gitIn(cwd, signal, undefined, env),
      pullRequest('a'.repeat(40)),
      progress,
      'merged',
    );

  return { root, checkout, local, plan, progress, cleanup };
}

test('cleanup from a subdirectory removes the local section and keeps included and differently cased entries', async () => {
  const { root, checkout, local, plan, cleanup } = await fixture();
  const nested = join(checkout, 'nested');
  await mkdir(nested);

  await write(
    join(root, 'actual/sub/settings'),
    '[include]\n path = ../branch\n',
  );

  await write(
    join(root, 'actual/branch'),
    '[branch "feat/x"]\n merge = refs/heads/retained\n',
  );

  await symlink(join(root, 'actual/sub'), join(root, 'link'));
  await git(checkout, 'config', 'include.path', '../../link/settings');
  await appendFile(local, '[Branch "feat/x"]\n description = retained\n');
  assert.deepEqual(await cleanup(nested), { plans: 'plan x.md', kept: '' });

  assert.equal(
    await git(checkout, 'config', '--get-regexp', '^branch[.]feat/x[.]'),
    'branch.feat/x.merge refs/heads/retained\nbranch.feat/x.description retained',
  );

  assert.equal(await exists(plan), false);
});

test('cleanup reads a config path relative to an explicitly configured checkout', async () => {
  const { root, checkout, cleanup } = await fixture();

  await appendFile(
    join(checkout, '.git/config'),
    '[Branch "feat/x"]\n description = retained\n',
  );

  assert.deepEqual(
    await cleanup(root, {
      ...process.env,
      GIT_DIR: 'checkout/.git',
      GIT_WORK_TREE: 'checkout',
    }),
    { plans: 'plan x.md', kept: '' },
  );

  assert.equal(
    await git(checkout, 'config', '--get-regexp', '^branch[.]feat/x[.]'),
    'branch.feat/x.description retained',
  );
});

test('cleanup retries a missing local section after Git creates an empty config', async ({
  signal,
}) => {
  const { root, checkout, local, plan, progress, cleanup } = await fixture();
  const global = join(root, 'global');
  await rename(local, join(root, 'saved'));
  await write(global, '[branch "feat/x"]\n remote = global\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
  const marker = join(root, 'removal');
  await writeFile(marker, 'waiting');
  const controller = new AbortController();

  await withGit(
    root,
    ['--remove-section'],
    `if (!args.includes('--file')) {
  const result = run(args);
  if (result.status !== 128) process.exit(1);
  writeFileSync(${JSON.stringify(marker)}, 'written');
  spawnSync('/bin/sleep', ['30']);
}`,
    async () => {
      const stopped = AbortSignal.any([signal, controller.signal]);

      const entered = written(
        marker,
        async () => (await readFile(marker, 'utf8')) === 'written',
        stopped,
      );

      const attempt = cleanup(
        checkout,
        { ...env, PATH: process.env.PATH },
        controller.signal,
      );

      try {
        await Promise.race([entered, attempt]);
      } finally {
        controller.abort();
      }

      await assert.rejects(
        attempt,
        (error: unknown) => error === controller.signal.reason,
      );
    },
  );

  assert.equal((await readFile(local)).length, 0);
  assert.equal(progress.unset, undefined);
  assert.equal(progress.unconfirmed, undefined);
  assert.equal(await exists(plan), true);
  const outcome = await cleanup(checkout, env);
  assert.ok('plans' in outcome);
  assert.equal(outcome.plans, 'plan x.md');

  assert.match(
    outcome.kept,
    /config section branch[.]feat\/x stayed.*\n.*no such section/,
  );

  assert.equal(await exists(plan), false);
});

test.runIf(process.platform === 'linux')(
  'cleanup keeps entries from an include with a raw byte in its filename',
  async () => {
    const { root, checkout, local, cleanup } = await fixture();

    const path = Buffer.concat([
      Buffer.from(join(root, 'include-')),
      Buffer.from([255]),
    ]);

    await writeFile(path, '[branch "feat/x"]\n description = retained\n');

    await appendFile(
      local,
      Buffer.concat([
        Buffer.from('[include]\n path = '),
        path,
        Buffer.from('\n'),
      ]),
    );

    assert.deepEqual(await cleanup(), { plans: 'plan x.md', kept: '' });

    assert.equal(
      await git(checkout, 'config', '--get-regexp', '^branch[.]feat/x[.]'),
      'branch.feat/x.description retained',
    );
  },
);

test('cleanup keeps a replacement written while preparing the removal', async () => {
  const { root, checkout, plan, cleanup } = await fixture();

  const outcome = await withGit(
    root,
    ['--remove-section'],
    `if (args.includes('--file')) {
  if (run(['config', 'branch.feat/x.remote', 'replacement']).status !== 0) process.exit(1);
}`,
    () => cleanup(),
  );

  assert.deepEqual(outcome, {
    text: 'merged, but its config changed, so its config and plans stayed.',
    cleaned: false,
  });

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.remote'),
    'replacement',
  );

  assert.equal(await exists(plan), true);
});

for (const replacement of [false, true])
  test(`verified removal ${replacement ? 'keeps plans for replacement config' : 'continues after an unrelated write'}`, async () => {
    const { root, checkout, plan, cleanup } = await fixture();
    const included = join(root, 'included');
    await write(included, '[branch "feat/x"]\n description = original\n');
    await git(checkout, 'config', 'include.path', included);

    const update = replacement
      ? [
          'config',
          '--file',
          included,
          'branch.feat/x.description',
          'replacement',
        ]
      : ['config', 'branch.other.remote', 'retained'];

    const outcome = await withGit(
      root,
      ['--remove-section'],
      `if (!args.includes('--file')) {
  const result = run(args);
  if (result.status !== 0) process.exit(result.status ?? 1);
  process.exit(run(${JSON.stringify(update)}).status ?? 1);
}`,
      () => cleanup(),
    );

    if (replacement) {
      assert.deepEqual(outcome, {
        text: 'merged. Removed its local config section, but its config changed, so its remaining config and plans stayed.',
        cleaned: false,
      });

      assert.equal(
        await git(checkout, 'config', 'branch.feat/x.description'),
        'replacement',
      );
    } else {
      assert.deepEqual(outcome, { plans: 'plan x.md', kept: '' });

      assert.equal(
        await git(checkout, 'config', 'branch.other.remote'),
        'retained',
      );
    }

    assert.equal(await exists(plan), replacement);
  });

test('preview recognizes a missing section with a Unicode line separator in its name', async () => {
  const { root, checkout } = await fixture();
  const branch = 'feat/x\u2028suffix';
  const included = join(root, 'included');
  await write(included, `[branch "${branch}"]\n description = retained\n`);
  await git(checkout, 'config', 'include.path', included);

  const outcome = await removeLeftovers(
    gitIn(checkout),
    { ...pullRequest('a'.repeat(40)), branch },
    { deleted: [] },
    'merged',
  );

  assert.ok('kept' in outcome);
  assert.ok(outcome.kept.includes(`no such section: branch.${branch}`));

  assert.equal(
    await git(checkout, 'config', `branch.${branch}.description`),
    'retained',
  );
});

test('raw origin reads preserve UTF-8 config diagnostics', async () => {
  const { root, cleanup } = await fixture();
  const diagnostic = 'fatal: cannot read café';

  await withGit(
    root,
    ['--show-origin'],
    `process.stderr.write(${JSON.stringify(diagnostic)} + '\\n'); process.exit(128);`,
    () =>
      assert.rejects(
        cleanup,
        (error: unknown) =>
          error instanceof Error && error.message.includes(diagnostic),
      ),
  );
});

test('preview reads only the merged branch from a large local config', async () => {
  const { checkout, plan, cleanup } = await fixture();

  await appendFile(
    join(checkout, '.git/config'),
    `[other]\n${' filler = ' + 'x'.repeat(100) + '\n'.repeat(1)}`.repeat(1) +
      Array.from(
        { length: 11000 },
        (_, i) => `\tkey${i} = ${'y'.repeat(100)}\n`,
      ).join(''),
  );

  assert.deepEqual(await cleanup(), { plans: 'plan x.md', kept: '' });
  assert.equal(await exists(plan), false);
});

test('cleanup continues after Git writes the removal and then exits nonzero', async () => {
  const { root, checkout, plan, cleanup } = await fixture();

  const outcome = await withGit(
    root,
    ['--remove-section'],
    `if (!args.includes('--file')) {
  const result = run(args);
  process.exit(result.status === 0 ? 1 : result.status ?? 1);
}`,
    () => cleanup(),
  );

  assert.deepEqual(outcome, { plans: 'plan x.md', kept: '' });
  assert.equal(await exists(plan), false);

  assert.equal(
    await git(checkout, 'config', '--get-regexp', '^branch[.]feat/x[.]').catch(
      () => '',
    ),
    '',
  );
});
