import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { instanceDirectory } from '../../src/persistence/instance.js';
import { openLocked } from '../../src/persistence/lock.js';
import { scratch } from '../fixtures/scratch.js';

const instance = fileURLToPath(
  new URL('../../src/persistence/instance.ts', import.meta.url),
);

test("an instance directory goes when its process exits, read-only contents included, and so do those of processes that are gone or of an earlier process with its pid, while live and unprobeable processes' directories stay", async () => {
  const parent = await scratch('witch-instance-');
  const exited = spawn('/usr/bin/true');
  await once(exited, 'exit');
  await mkdir(join(parent, String(exited.pid)));
  await mkdir(join(parent, String(process.pid)));
  await mkdir(join(parent, 'notes'));
  await mkdir(join(parent, '100001'));
  await writeFile(join(parent, '100001', 'marker'), 'kept');

  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawnSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { instanceDirectory } from ${JSON.stringify(instance)};
    // what the process this one replaced with execve left
    mkdirSync(join(${JSON.stringify(parent)}, String(process.pid), 'stale'), { recursive: true });
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => {
      if (pid === 100001) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      return kill(pid, signal);
    };
    const parent = ${JSON.stringify(parent)};
    const own = join(parent, String(process.pid));
    const stale = join(parent, ${JSON.stringify(String(exited.pid))});
    const probe = (mode) => spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e',
      'open(my $d, "<", $ARGV[0]) or die $!; exit 0 if flock($d, ($ARGV[1] eq "shared" ? LOCK_SH : LOCK_EX) | LOCK_NB); exit($!{EWOULDBLOCK} ? 1 : 2)',
      parent, mode]).status;

    const open = fs.promises.open.bind(fs.promises);
    const list = fs.readdirSync;
    fs.promises.open = async () => { throw new Error('lock unavailable'); };
    fs.readdirSync = () => assert.fail('sweep ran before acquisition');
    syncBuiltinESMExports();
    await assert.rejects(instanceDirectory(parent), /lock unavailable/);
    assert.ok(existsSync(stale));
    fs.promises.open = open;

    fs.readdirSync = () => { throw new Error('listing failed'); };
    syncBuiltinESMExports();
    await assert.rejects(instanceDirectory(parent), /listing failed/);
    assert.equal(probe('exclusive'), 0, 'failed startup released the parent lock');
    fs.readdirSync = list;

    const observed = [];
    let owner;
    fs.promises.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (path === parent) {
        assert.equal(owner, undefined, 'one acquisition covers the whole sweep');
        owner = handle;
      }
      return handle;
    };
    const checkOwner = () => assert.ok(owner && owner.fd >= 0, 'the original handle stays open');
    const checkPid = process.kill;
    process.kill = (pid, signal) => {
      if (String(pid) === ${JSON.stringify(String(exited.pid))}) {
        checkOwner();
        observed.push('liveness');
      }
      return checkPid(pid, signal);
    };
    for (const [method, target] of [['readdirSync', parent], ['rmSync', stale], ['mkdirSync', own]]) {
      const original = fs[method];
      fs[method] = function(path, ...args) {
        if (path === target) {
          checkOwner();
          assert.equal(probe('shared'), 1, method + ' requires the exclusive parent lock');
          observed.push(method);
        }
        return original.call(this, path, ...args);
      };
    }
    syncBuiltinESMExports();
    const directory = await instanceDirectory(parent);
    assert.deepEqual(observed, ['readdirSync', 'liveness', 'rmSync', 'mkdirSync']);
    assert.equal(owner.fd, -1);
    assert.equal(probe('exclusive'), 0, 'startup released the parent lock');
    if (existsSync(join(directory, 'stale'))) throw new Error('stale');
    mkdirSync(join(directory, 'locked'));
    writeFileSync(join(directory, 'locked', 'file'), 'x');
    chmodSync(join(directory, 'locked'), 0o500);
    console.log(directory);
  `;

  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '--eval',
      script,
    ],
    {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );

  let stdout = '';

  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });

  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(stdout.trim(), join(parent, String(child.pid)));

  assert.deepEqual(
    (await readdir(parent)).sort(),
    ['100001', String(process.pid), 'notes'].sort(),
  );

  assert.equal(
    await readFile(join(parent, '100001', 'marker'), 'utf8'),
    'kept',
  );
});

test('keep retains the directory a /restart replacement inherits with its pid, and still clears those of processes that are gone', async () => {
  const parent = await scratch('witch-instance-');
  const exited = spawn('/usr/bin/true');
  await once(exited, 'exit');
  await mkdir(join(parent, String(exited.pid)));
  await mkdir(join(parent, String(process.pid)));
  await writeFile(join(parent, String(process.pid), 'report.md'), 'report');
  const directory = await instanceDirectory(parent, { keep: true });
  assert.equal(directory, join(parent, String(process.pid)));
  assert.equal(await readFile(join(directory, 'report.md'), 'utf8'), 'report');
  assert.deepEqual(await readdir(parent), [String(process.pid)]);
});

test('a queued startup replaces its stale PID directory and keeps its files through another startup', async () => {
  const parent = await scratch('witch-instance-queue-');

  const lock = await openLocked(
    parent,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );

  const script = `
    import { once } from 'node:events';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { instanceDirectory } from ${JSON.stringify(instance)};
    const parent = ${JSON.stringify(parent)};
    const own = join(parent, String(process.pid));
    mkdirSync(own);
    writeFileSync(join(own, 'old'), 'previous owner');
    const { promises, constants } = await import('node:fs');
    const { syncBuiltinESMExports } = await import('node:module');
    const { default: assert } = await import('node:assert/strict');
    const { tryOpenLocked } = await import(${JSON.stringify(fileURLToPath(new URL('../../src/persistence/lock.ts', import.meta.url)))});
    const open = promises.open.bind(promises);
    promises.open = async (path, flags, mode) => {
      promises.open = open;
      syncBuiltinESMExports();
      assert.equal(path, parent);
      assert.equal(flags & constants.O_NONBLOCK, 0, 'startup must wait for the lock');
      assert.equal(await tryOpenLocked(parent, constants.O_RDONLY | constants.O_DIRECTORY), undefined);
      const pending = open(path, flags, mode);
      process.send('contended');
      return pending;
    };
    syncBuiltinESMExports();
    const directory = await instanceDirectory(parent);
    writeFileSync(join(directory, 'new'), 'current owner');
    const finish = once(process, 'message');
    process.send('ready');
    await finish;
  `;

  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '--eval',
      script,
    ],
    {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      timeout: 30000,
    },
  );

  const own = join(parent, String(child.pid));

  try {
    const options = { signal: AbortSignal.timeout(30_000) };
    assert.equal((await once(child, 'message', options))[0], 'contended');
    assert.deepEqual(await readdir(own), ['old']);

    const [[ready]] = await Promise.all([
      once(child, 'message', options),
      lock.close(),
    ]);

    assert.equal(ready, 'ready');
    await instanceDirectory(parent);
    assert.deepEqual(await readdir(own), ['new']);
    assert.equal(await readFile(join(own, 'new'), 'utf8'), 'current owner');
    child.send('finish');
    assert.deepEqual(await once(child, 'close', options), [0, null]);
  } finally {
    child.kill();
    await lock.close();
  }
});
