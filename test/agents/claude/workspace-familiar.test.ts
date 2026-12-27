import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { FamiliarLaunches } from '../../../src/core/familiar-launches.js';
import { startWorkspaceFamiliar } from '../../../src/agents/claude/workspace-familiar.js';
import { reapRestartChildren } from '../../../src/restart-children.js';
import { quote } from '../../../src/shell.js';
import { shellGate } from '../../fixtures/shell-gate.js';
import { scratch } from '../../fixtures/scratch.js';

for (const [kind, reason] of [
  ['missing identity', /session_id/],
  ['activity before init', /before initialization/],
  ['nested init', /before confirming/],
] as const) {
  test(`workspace startup rejects ${kind} before returning a worker ID`, async () => {
    const cwd = await scratch('witch-workspace-familiar-');
    const executable = join(cwd, 'claude.mjs');

    const init = {
      type: 'system',
      subtype: 'init',
      cwd,
      model: 'fixture',
      tools: ['Read', 'Write'],
      mcp_servers: [],
      permissionMode: 'dontAsk',
      ...(kind !== 'missing identity' && { session_id: 'worker' }),
      ...(kind === 'nested init' && { parent_tool_use_id: 'nested' }),
    };

    const frames =
      kind === 'activity before init'
        ? [
            {
              type: 'assistant',
              session_id: 'worker',
              message: {
                model: 'fixture',
                content: [{ type: 'text', text: 'Early.' }],
              },
            },
            init,
          ]
        : [init];

    await writeFile(
      executable,
      `#!${process.execPath}\nprocess.stdin.resume();\nfor (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));\n`,
      { mode: 0o700 },
    );

    const launches = new FamiliarLaunches(
      executable,
      (event) => {
        if (event.type === 'request')
          launches.respond(event.request.id, 'accept');
      },
      () => {},
      (error) => assert.fail(String(error)),
    );

    await assert.rejects(
      launches.request(
        cwd,
        'Read the fixture.',
        {
          route: { model: 'fixture' },
          privateDirectories: [],
          deadline: Date.now() + 10_000,
          signal: new AbortController().signal,
          verify() {},
        },
        async () => {},
      ),
      reason,
    );

    assert.equal(launches.running, false);
  });
}

test('restart waits for a live Claude workspace familiar to exit', async (t) => {
  const cwd = await scratch('witch-workspace-restart-');
  const gate = await shellGate(cwd);
  t.onTestFinished(gate.close);
  const executable = join(cwd, 'claude.sh');

  const init = {
    type: 'system',
    subtype: 'init',
    cwd,
    model: 'fixture',
    tools: ['Read', 'Write'],
    mcp_servers: [],
    permissionMode: 'dontAsk',
    session_id: 'worker',
  };

  await writeFile(
    executable,
    `#!/bin/sh
printf '%s\n' ${quote(JSON.stringify(init))}
read -r answer < go
`,
    { mode: 0o700 },
  );

  const familiar = await startWorkspaceFamiliar(
    executable,
    cwd,
    'Read the fixture.',
    () => {},
    () => {},
    { model: 'fixture' },
    [],
    (error) => assert.fail(String(error)),
  );

  gate.onSpawn(familiar.group);
  await familiar.ready;
  await assert.rejects(reapRestartChildren(1), /Claude workspace familiar/);
  gate.release();
  await reapRestartChildren();
  await familiar.finished;
});
