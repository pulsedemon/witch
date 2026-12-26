import { constants } from 'node:fs';
import { mkdir, readdir, unlink, type FileHandle } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestProject } from 'vitest/node';
import { openLocked, tryOpenLocked } from '../../src/persistence/lock.js';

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
    gate ||
    process.env[holding] ||
    project.vitest.state.getPaths().length <= cutoff
  )
    return;

  // TMPDIR differs per Witch session, so the default can't come from it
  const file =
    process.env.WITCH_TEST_SUITE_GATE ??
    `/tmp/witch-test-suite-${userInfo().uid}.lock`;

  let waiting = false;

  gate = await acquireGate(file, async () => {
    if (!waiting)
      process.stderr.write('Waiting for another suite-sized test run\n');

    waiting = true;
    await delay(1000);
  });

  process.env[holding] = '1';
}

export async function acquireGate(file: string, wait: () => Promise<void>) {
  const queue = `${file}.queue`;
  await mkdir(queue, { recursive: true, mode: 0o700 });
  let ticket: FileHandle | undefined;
  let number = 0;

  try {
    for (;;) {
      // serialize ticket assignment and removal, but never sleep with the directory locked.
      const lock = await openLocked(
        queue,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );

      try {
        if ((await lock.stat()).uid !== userInfo().uid)
          throw new Error(`Suite queue belongs to another user: ${queue}`);

        const tickets = (await readdir(queue))
          .filter((name) => /^\d+$/.test(name))
          .map(Number)
          .sort((a, b) => a - b);

        if (!ticket) {
          number = (tickets.at(-1) ?? 0) + 1;

          ticket = await openLocked(
            join(queue, String(number)),
            constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
            { mode: 0o600 },
          );
        }

        if (await firstInLine(queue, tickets, number)) {
          const handle = await tryOpenLocked(
            file,
            constants.O_RDWR | constants.O_CREAT,
            { mode: 0o600 },
          );

          if (handle) {
            await unlink(join(queue, String(number)));

            return handle;
          }
        }
      } finally {
        await lock.close();
      }

      await wait();
    }
  } finally {
    await ticket?.close();
  }
}

async function firstInLine(queue: string, tickets: number[], number: number) {
  for (const earlier of tickets) {
    if (earlier >= number) break;

    // an interrupted waiter leaves its ticket behind, but the kernel drops its lock.
    const path = join(queue, String(earlier));

    const abandoned = await tryOpenLocked(
      path,
      constants.O_RDWR | constants.O_NOFOLLOW,
    );

    if (!abandoned) return false;

    await abandoned.close();
    await unlink(path);
  }

  return true;
}
