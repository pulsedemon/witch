import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  ProbePolls,
  probeProcesses,
} from '../../../src/agents/native-check/native-scenario.js';
import type { ProbeObservation } from '../../../src/agents/native-check/native-scenario.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import { holdPs } from '../../fixtures/processes.js';
import { scratch } from '../../fixtures/scratch.js';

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
    t.onTestFinished(() => hold.release());
    const observed = await probeProcesses(nativeIdentity, cwd);
    assert.equal(hold.held.length, 0);
    assert.ok(observed.state === 'matched');
    assert.deepEqual(observed.probes, [probe]);

    assert.deepEqual(observed.descendants, [
      { ...probe, ppid: native.pid, args: [process.execPath, 'probe.mjs'] },
    ]);
  },
);

test('a probe timeout report collapses repeated polls and keeps the latest runs', () => {
  const native = { pid: 700, started: 'Tue Dec  8 18:00:00 2026' };

  const seen = (args?: string[]): ProbeObservation => ({
    native,
    read: 12,
    state: 'matched',
    descendants: [
      {
        pid: 701,
        started: 'Tue Dec  8 18:00:01 2026',
        ppid: 700,
        ...(args && { args }),
      },
    ],
    probes: [],
  });

  const polls = new ProbePolls();
  polls.record(0);
  polls.record(40, seen(['/bin/zsh', '-c', 'true']));
  polls.record(80, { ...seen(['/bin/zsh', '-c', 'true']), read: 95 });
  polls.record(200, seen());

  polls.record(300, {
    native,
    read: 4,
    state: 'matched',
    descendants: [],
    probes: [],
  });

  polls.record(1250, {
    native,
    read: 3,
    state: 'replaced',
    started: 'Tue Dec  8 18:01:00 2026',
  });

  polls.record(1300, { native, read: 2, state: 'missing' });

  assert.equal(
    polls.report(),
    [
      '0.0 s, 1 poll, longest read 0 ms: no native process',
      '0.0 s to 0.1 s, 2 polls, longest read 95 ms: native 700 started Tue Dec  8 18:00:00 2026, descendants 701 (ppid 700) ["/bin/zsh","-c","true"]',
      '0.2 s, 1 poll, longest read 12 ms: native 700 started Tue Dec  8 18:00:00 2026, descendants 701 (ppid 700) arguments unreadable',
      '0.3 s, 1 poll, longest read 4 ms: native 700 started Tue Dec  8 18:00:00 2026, no descendants',
      '1.3 s, 1 poll, longest read 3 ms: native 700 started Tue Dec  8 18:00:00 2026 was replaced by a process started Tue Dec  8 18:01:00 2026',
      '1.3 s, 1 poll, longest read 2 ms: native 700 started Tue Dec  8 18:00:00 2026 is gone',
    ].join('\n'),
  );

  for (let poll = 0; poll < 32; poll++)
    polls.record(2000 + poll, seen([`/bin/sleep`, String(poll)]));

  const lines = polls.report().split('\n');
  assert.equal(lines.length, 31);
  assert.equal(lines[0], '(8 earlier runs of polls dropped)');
  assert.match(lines[1]!, /^2\.0 s, 1 poll, .*\["\/bin\/sleep","2"\]$/);
  assert.match(lines[30]!, /\["\/bin\/sleep","31"\]$/);
});
