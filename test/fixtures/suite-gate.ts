import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestProject } from 'vitest/node';
import { tryOpenLocked } from '../../src/persistence/lock.js';

/** set while this process holds the gate, so runs its tests start don't wait on their parent. */
const holding = 'WITCH_TEST_SUITE_GATE_HELD';
// never closed: the kernel releases it at exit, after Vitest joins its workers, while global teardown runs before that
let gate: FileHandle | undefined;

/**
 * queues one-shot runs that select more files than the cutoff below while another process of this user holds
 * the same lock file, from any checkout, so overlapping suites don't oversubscribe the machine.
 * `WITCH_TEST_SUITE_GATE` names another lock file.
 */
export default async function setup(project: TestProject) {
  // caps at the pool an 8-core machine had, 12 on macOS and 8 on Linux: more cores didn't make overlapping runs cheaper
  const cutoff = Math.min(
    project.config.maxWorkers,
    process.platform === 'darwin' ? 12 : 8,
  );

  if (
    project.config.watch ||
    process.env[holding] ||
    project.vitest.state.getPaths().length <= cutoff
  )
    return;

  // TMPDIR differs per Witch session, so the default can't come from it
  const file =
    process.env.WITCH_TEST_SUITE_GATE ??
    `/tmp/witch-test-suite-${userInfo().uid}.lock`;

  for (let waiting = false; ; waiting = true) {
    gate = await tryOpenLocked(file, constants.O_RDWR | constants.O_CREAT, {
      mode: 0o600,
    });

    if (gate) break;

    if (!waiting)
      process.stderr.write('Waiting for another suite-sized test run\n');

    await delay(1000);
  }

  process.env[holding] = '1';
}
