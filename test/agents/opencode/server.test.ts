import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import {
  familiarConfig,
  withoutReads,
} from '../../../src/agents/opencode/server.js';
import { scratch } from '../../fixtures/scratch.js';

test.runIf(process.platform === 'darwin')(
  'the read denial holds for a directory whose name has a quote and a space, through a symlink too',
  async () => {
    const root = await realpath(await scratch('opencode-server-'));
    const denied = join(root, 'it\'s "held" here');
    await mkdir(denied);
    await writeFile(join(denied, 'token'), 'held\n');
    await writeFile(join(root, 'beside'), 'open\n');
    await symlink(denied, join(root, 'alias'));
    const checkout = join(root, 'checkout');
    const git = join(root, 'git');
    await mkdir(checkout);
    await mkdir(git);
    await writeFile(join(checkout, 'target'), 'target');
    await writeFile(join(git, 'HEAD'), 'commit');

    const cat = async (path: string) => {
      const [command, ...leading] = withoutReads('/bin/cat', [
        denied,
        checkout,
        git,
      ]);

      return promisify(execFile)(command, [...leading, path], {
        cwd: root,
      }).then(
        ({ stdout }) => stdout,
        (error: { stderr: string }) => error.stderr,
      );
    };

    assert.match(await cat('alias/token'), /Operation not permitted/);
    assert.match(await cat(join(denied, 'token')), /Operation not permitted/);
    assert.match(await cat('checkout/target'), /Operation not permitted/);
    assert.match(await cat('git/HEAD'), /Operation not permitted/);
    assert.equal(await cat('beside'), 'open\n');
  },
);

test('the familiar config gives a review run the findings server, its permission and a system sentence, and others none of them', () => {
  const provider = { id: 'lmstudio', system: 'You are read-only.' };
  const findings = { url: 'http://127.0.0.1:9/mcp', authorization: 'Bearer t' };
  const plain = familiarConfig('model-a', provider);
  const review = familiarConfig('model-a', provider, findings);
  assert.equal('mcp' in plain, false);
  assert.equal(plain.agents.witch.system, 'You are read-only.');

  assert.deepEqual(
    plain.agents.witch.permissions.map(({ action }) => action),
    ['*', 'read', 'grep', 'glob'],
  );

  assert.deepEqual(review.mcp, {
    servers: {
      witch: {
        type: 'remote',
        url: findings.url,
        headers: { Authorization: findings.authorization },
        oauth: false,
      },
    },
  });

  assert.deepEqual(
    review.agents.witch.permissions.map(({ action }) => action),
    ['*', 'read', 'grep', 'glob', 'witch_report_findings'],
  );

  assert.match(
    review.agents.witch.system!,
    /^You are read-only\. .*report_findings/,
  );
});
