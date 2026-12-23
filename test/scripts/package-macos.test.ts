import assert from 'node:assert/strict';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { assemblePackage } from '../../scripts/package-macos.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';

const platform = `${process.platform}-${process.arch}`;

async function staged() {
  const parent = await scratch("witch's package $()-");
  const previous = join(parent, 'previous');
  await writeFile(previous, 'keep');
  const stage = await scratch('witch-stage-');
  const app = join(stage, 'app/agents');
  await mkdir(app, { recursive: true });

  await copyFile(
    join(dirname(await compiledCli()), 'agents/executable.js'),
    join(app, 'executable.js'),
  );

  const modules = join(stage, 'node_modules');

  for (const name of [
    '@anthropic-ai/claude-agent-sdk',
    '@openai/codex',
    '@opencode/cli',
  ])
    await mkdir(join(modules, name), { recursive: true });

  const binary = async (path: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  };

  const claude = join(
    modules,
    `@anthropic-ai/claude-agent-sdk-${platform}/claude`,
  );

  await binary(
    join(modules, `@openai/codex-${platform}/vendor/triple/bin/codex`),
  );

  await binary(join(modules, `@opencode/cli-${platform}/bin/opencode`));

  const refused = async (reason: RegExp) => {
    await assert.rejects(assemblePackage(parent, stage), reason);
    assert.deepEqual(await readdir(parent), ['previous']);
    assert.equal(await readFile(previous, 'utf8'), 'keep');
  };

  return { modules, claude, binary, refused };
}

test('an absent agent stops assembly without replacing a prior package', async () => {
  const { refused } = await staged();
  await refused(/Missing native executable for claude/);
});

test('an agent symlink to the builder cannot pass as a bundled binary', async () => {
  const { claude, refused } = await staged();
  await mkdir(dirname(claude), { recursive: true });
  await symlink(process.execPath, claude);
  await refused(/External executable for claude/);
});

test('shared pnpm shims are removed once and a missing native binding stops assembly', async () => {
  const { modules, claude, binary, refused } = await staged();
  await binary(claude);
  await mkdir(join(modules, 'shared/node_modules/.bin'), { recursive: true });
  await symlink('shared', join(modules, 'alias'));
  await refused(/ENOENT.*fs_ext\.node/);
});
