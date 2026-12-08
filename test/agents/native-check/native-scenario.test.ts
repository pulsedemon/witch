import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { probeProcesses } from '../../../src/agents/native-check/native-scenario.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import { holdPs } from '../../fixtures/processes.js';
import { scratch } from '../../fixtures/scratch.js';
import { within } from '../../fixtures/within.js';

test.runIf(process.platform === 'darwin')(
  'the native check lists a probe under the native process while every ps is stopped',
  async (t) => {
    const cwd = await scratch('witch-native-probe-');

    await writeFile(
      join(cwd, 'probe.mjs'),
      'process.stdout.write(String(process.pid)); setInterval(() => {}, 1 << 30);\n',
    );

    // the trailing `:` keeps sh from exec'ing node, so the probe stays a child of the native stand-in
    const native = spawn(
      '/bin/sh',
      ['-c', `'${process.execPath}' probe.mjs; :`],
      {
        cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );

    t.onTestFinished(async () => {
      const exited = once(native, 'exit');
      process.kill(-native.pid!, 'SIGKILL');
      await exited;
    });

    const [pid] = (await once(native.stdout, 'data')) as [Buffer];
    const nativeIdentity = await identifyProcess(native.pid!);
    const probe = await identifyProcess(Number(pid.toString()));
    assert.ok(nativeIdentity && probe);
    const hold = holdPs();

    try {
      assert.deepEqual(
        await within(
          probeProcesses(nativeIdentity, cwd),
          15_000,
          'the probe listing',
        ),
        [probe],
      );

      assert.equal(hold.held.length, 0);
    } finally {
      await hold.release();
    }
  },
);
