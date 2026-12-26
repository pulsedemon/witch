import { constants } from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestProject } from 'vitest/node';
import { openLocked, tryOpenLocked } from '../../src/persistence/lock.js';

/** set while this process holds the gate, so runs its tests start don't wait on their parent. */
const holding = 'WITCH_TEST_SUITE_GATE_HELD';
// TMPDIR differs per Witch session, so neither the default gate nor the queue can come from it
const shared = `/tmp/witch-test-suite-${userInfo().uid}`;
const queue = `${shared}.queue`;
// never closed: the kernel releases it at exit, after Vitest joins its workers, while global teardown runs before that
let gate: Awaited<ReturnType<typeof acquireGate>> | undefined;

/**
 * queues one-shot runs that select more files than the cutoff below behind the current holder of the same lock
 * file and the runs that queued for it earlier, from any of this user's checkouts, so overlapping suites don't
 * oversubscribe the machine. `WITCH_TEST_SUITE_GATE` names another lock file.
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

  const file = process.env.WITCH_TEST_SUITE_GATE ?? `${shared}.lock`;
  let waiting = false;

  gate = await acquireGate(file, async () => {
    if (!waiting)
      process.stderr.write('Waiting for another suite-sized test run\n');

    waiting = true;
    await delay(1000);
  });

  process.env[holding] = '1';
}

/**
 * holds the gate once every earlier waiter has had it, keeping this run's ticket until `close` releases both.
 * tickets are named after the gate file's device and inode, so every path to one gate shares its queue and the
 * gate's own directory needs no write access.
 */
export async function acquireGate(file: string, wait: () => Promise<void>) {
  const probe = await open(file, constants.O_RDWR | constants.O_CREAT, 0o600);

  const { dev, ino } = await probe
    .stat({ bigint: true })
    .finally(() => probe.close());

  const identity = `${dev}-${ino}`;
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

      let first = false;

      try {
        if ((await lock.stat()).uid !== userInfo().uid)
          throw new Error(`Suite queue belongs to another user: ${queue}`);

        const live = await liveTickets(identity);

        if (!ticket) {
          number = Math.max(0, ...live) + 1;

          ticket = await openLocked(
            join(queue, `${identity}-${number}`),
            constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL,
            { mode: 0o600 },
          );
        }

        first = live.every((other) => other >= number);
      } finally {
        await lock.close();
      }

      const handle = first
        ? await tryOpenLocked(file, constants.O_RDWR | constants.O_CREAT, {
            mode: 0o600,
          })
        : undefined;

      if (handle) {
        const place = ticket;

        return {
          async close() {
            try {
              await handle.close();
            } finally {
              await place.close();
            }
          },
        };
      }

      await wait();
    }
  } catch (error) {
    await ticket?.close();

    throw error;
  }
}

/** numbers of this gate's tickets that live runs hold, after removing the tickets nobody holds. */
async function liveTickets(identity: string) {
  const live: number[] = [];

  for (const name of await readdir(queue)) {
    const [, owner, number] = /^(\d+-\d+)-(\d+)$/.exec(name) ?? [];

    if (number === undefined) continue;

    const path = join(queue, name);

    if (owner !== identity) {
      // other gates' tickets are only swept, so their errors stay off this gate's path
      await held(path).catch(() => {});
    } else if (await held(path)) live.push(Number(number));
  }

  return live;
}

/** whether a live run holds the ticket, which is removed once nobody does. */
async function held(path: string) {
  // a run closes its ticket when it releases the gate, fails or exits, and the kernel drops its lock. opened
  // read-only, so a ticket's mode can't stop the check
  const abandoned = await tryOpenLocked(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );

  if (!abandoned) return true;

  await abandoned.close();
  await unlink(path);

  return false;
}
