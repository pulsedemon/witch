import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, vi } from 'vitest';
import {
  nativeScenario,
  probeProcesses,
} from '../../../src/agents/native-check/native-scenario.js';
import type { SessionOptions } from '../../../src/agents/types.js';
import type * as Process from '../../../src/persistence/process.js';
import type { ProcessRow } from '../../../src/persistence/process.js';
import type * as Timers from 'node:timers/promises';
import { FixtureAgent } from '../../fixtures/agent.js';
import { scratch } from '../../fixtures/scratch.js';

const native = { pid: 424242, started: 'Tue Dec  8 18:00:00 2026' };

const row = (pid: number, ppid: number): ProcessRow => ({
  pid,
  ppid,
  pgid: native.pid,
  uid: 501,
  started: native.started,
  name: 'node',
  zombie: false,
  leadsSession: false,
});

// 4500 polls run without a real wait or a real process read
vi.mock('node:timers/promises', async (importActual) => ({
  ...(await importActual<typeof Timers>()),
  setTimeout: async () => {},
}));

vi.mock('../../../src/persistence/process.js', async (importActual) => ({
  ...(await importActual<typeof Process>()),
  identifyProcesses: async (pids: readonly number[]) =>
    new Map(pids.map((pid) => [pid, { ...native, pid }])),
  processTable: async () => [row(native.pid, 1), row(424243, native.pid)],
  processArguments: async (pids: readonly number[]) =>
    new Map(
      pids
        .filter((pid) => pid === 424243)
        .map((pid) => [pid, ['/bin/zsh', '-c', 'node other.mjs']]),
    ),
}));

test('a probe that never starts times out naming the native process and what descends from it', async () => {
  const adapter = new FixtureAgent('claude');
  adapter.reportProcess = false;
  let options: SessionOptions | undefined;

  adapter.beforeConnect = async (connecting) => {
    options = connecting;
    await connecting.onProcess(native.pid);
  };

  adapter.onSend = async (prompt) => {
    options!.onEvent({
      type: 'tool',
      id: randomUUID(),
      title: prompt,
      text: '',
      done: false,
    });
  };

  await assert.rejects(
    nativeScenario(
      adapter,
      {
        cwd: await scratch('witch-native-probe-timeout-'),
        executable: 'fixture',
        memoryDirectories: [],
      },
      'control',
      () => {},
      true,
    ),
    (error: Error) => {
      const [timeout, ...runs] = error.message.split('\n');
      assert.equal(timeout, 'Timed out waiting for native probe process');
      assert.equal(runs.length, 1);

      assert.match(
        runs[0]!,
        /^0\.0 s to \d+\.\d s, 4500 polls, longest read \d+ ms: native 424242 started Tue Dec {2}8 18:00:00 2026, descendants 424243 \(ppid 424242\) \["\/bin\/zsh","-c","node other\.mjs"\]$/,
      );

      return true;
    },
  );
});

test('a native pid that now holds another process reads as replaced, and an absent one as missing', async () => {
  const cwd = await scratch('witch-native-probe-state-');
  const earlier = { pid: native.pid, started: 'Mon Dec  7 18:00:00 2026' };
  // read is a measured duration, so it is left out of the comparison
  const replaced = await probeProcesses(earlier, cwd);

  assert.deepEqual(
    { ...replaced, read: 0 },
    { native: earlier, read: 0, state: 'replaced', started: native.started },
  );

  const absent = { pid: 424244, started: native.started };
  const missing = await probeProcesses(absent, cwd);

  assert.deepEqual(
    { ...missing, read: 0 },
    { native: absent, read: 0, state: 'missing' },
  );
});
