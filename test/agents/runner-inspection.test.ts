import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'vitest';
import { inspectRunner } from '../../src/agents/familiar-process.js';
import { identifyProcess, ps } from '../../src/persistence/process.js';
import { detachedFamiliar } from '../fixtures/detached-familiar.js';

test('Witch accepts a detached wrapper only as the group leader that runs this session’s familiar under the registered run', async () => {
  const f = await detachedFamiliar('gated');
  const { action, pid, identity } = await f.registered();
  const carrier = f.child.pid!;

  const inspect = ({
    runner = pid,
    run = action.run,
    prefix = f.prefix,
    runtime = 'claude' as const,
  } = {}) => inspectRunner(runner, carrier, run, prefix, runtime);

  assert.deepEqual(await inspect(), identity);

  await assert.rejects(
    inspect({ run: randomUUID() }),
    /not a Claude familiar of this session/,
  );

  await assert.rejects(
    inspect({ runtime: 'codex' as never }),
    /not a Codex familiar of this session/,
  );

  await assert.rejects(
    inspect({ prefix: f.prefix.replace(f.binding.activation, randomUUID()) }),
    /not a Claude familiar of this session/,
  );

  await assert.rejects(
    inspect({ runner: carrier }),
    /does not lead its process group/,
  );
});

test('a wrapper still under its command, however many starters that still run are between them, is not yet a detached runner', async ({
  onTestFinished,
}) => {
  const idle = 'setInterval(() => {}, 1 << 30)';

  const starting = (script: string, stdio: string) =>
    `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(script)}], { detached: true, stdio: ${stdio} }); ${idle};`;

  // prints the pid of a child in its own group, and keeps running as that child's parent
  const inner = `${starting(idle, "'ignore'")} console.log(child.pid);`;

  const outer = spawn(
    process.execPath,
    ['-e', starting(inner, "['ignore', 'inherit', 'inherit']")],
    { detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
  );

  const starter = spawn(process.execPath, ['-e', inner], {
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  const [deep] = (await once(
    createInterface({ input: outer.stdout }),
    'line',
  )) as [string];

  const [line] = (await once(
    createInterface({ input: starter.stdout }),
    'line',
  )) as [string];

  const grandchild = Number(line);
  const descendant = Number(deep);
  const [middle] = await ps('ppid=', [descendant]);

  onTestFinished(() => {
    for (const pid of [grandchild, descendant, Number(middle)])
      process.kill(pid, 'SIGKILL');

    starter.kill('SIGKILL');
    outer.kill('SIGKILL');
  });

  assert.ok(await identifyProcess(grandchild));

  // its parent's parent's parent is the command
  assert.equal(
    await inspectRunner(
      descendant,
      process.pid,
      randomUUID(),
      'witch',
      'claude',
    ),
    undefined,
  );

  assert.equal(
    await inspectRunner(
      grandchild,
      process.pid,
      randomUUID(),
      'witch',
      'claude',
    ),
    undefined,
  );

  await assert.rejects(
    inspectRunner(starter.pid!, process.pid, randomUUID(), 'witch', 'claude'),
    /The familiar did not detach\./,
  );
});
