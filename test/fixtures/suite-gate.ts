import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestProject } from 'vitest/node';
import { openLocked, tryOpenLocked } from '../../src/persistence/lock.js';

/** set while this process holds the gate, so runs its tests start don't wait on their parent. */
const holding = 'WITCH_TEST_SUITE_GATE_HELD';
// never closed: the kernel releases it at exit, after Vitest joins its workers, while global teardown runs before that
let gate: Awaited<ReturnType<typeof acquireGate>> | undefined;

/**
 * queues one-shot runs that select more files than the cutoff below behind the current holder of the same lock
 * file, from any of this user's checkouts, so overlapping suites don't oversubscribe the machine. runs on the
 * default gate also wait for the runs that queued for it earlier. `WITCH_TEST_SUITE_GATE` names another lock
 * file, whose waiters take it in no particular order.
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
  const shared = `/tmp/witch-test-suite-${process.geteuid!()}`;
  const configured = process.env.WITCH_TEST_SUITE_GATE;
  let waiting = false;

  gate = await acquireGate(
    configured ?? `${shared}.lock`,
    async () => {
      if (!waiting)
        process.stderr.write('Waiting for another suite-sized test run\n');

      waiting = true;
      await delay(1000);
    },
    // a configured gate can be reached by paths no fixed queue name would follow, so only the default one queues
    configured === undefined ? `${shared}.queue` : undefined,
  );

  process.env[holding] = '1';
}

/**
 * waits for earlier live tickets before trying the gate. `close` releases the gate and this run's ticket.
 * without a queue, the first waiter to try a free gate takes it.
 */
export async function acquireGate(
  file: string,
  wait: () => Promise<void>,
  queue?: string,
) {
  if (queue) await prepare(queue);

  let ticket: FileHandle | undefined;
  let number = 0;

  try {
    for (;;) {
      let first = true;

      if (queue) {
        // serialize ticket assignment and removal, but never sleep with the directory locked.
        const lock = await tryOpenLocked(
          queue,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );

        if (!lock) {
          await wait();

          continue;
        }

        try {
          const live = await liveTickets(queue);

          if (!ticket) {
            number = Math.max(0, ...live) + 1;
            ticket = await takeTicket(queue, number);
          }

          first = live.every((other) => other >= number);
        } finally {
          await lock.close();
        }
      }

      const handle = first
        ? await tryGate(file, queue !== undefined)
        : undefined;

      if (handle) {
        const place = ticket;

        return {
          async close() {
            try {
              await handle.close();
            } finally {
              await place?.close();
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

async function tryGate(file: string, queued: boolean) {
  try {
    // exclusive locks over NFS can require a writable descriptor.
    return await tryOpenLocked(file, constants.O_RDWR | constants.O_CREAT, {
      mode: 0o600,
    });
  } catch (error) {
    if (!queued || (error as NodeJS.ErrnoException).code !== 'EACCES')
      throw error;

    // a previous run's umask can leave the default gate readable but not writable.
    return tryOpenLocked(file, constants.O_RDONLY);
  }
}

async function prepare(queue: string) {
  await mkdir(queue, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });

  const info = await lstat(queue);

  if (!info.isDirectory())
    throw new Error(`Suite queue is not a directory: ${queue}`);

  if (info.uid !== process.geteuid!())
    throw new Error(`Suite queue belongs to another user: ${queue}`);

  // the umask, or a run that exited before this repair, can leave the owner without the access tickets need
  if ((info.mode & 0o700) !== 0o700) await chmod(queue, 0o700);
}

/** a ticket that appears under its number only once it is locked and readable, whatever the umask. */
async function takeTicket(queue: string, number: number) {
  const pending = join(queue, `pending-${process.pid}`);

  const ticket = await openLocked(
    pending,
    constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL,
  );

  try {
    await ticket.chmod(0o600);
    await rename(pending, join(queue, String(number)));
  } catch (error) {
    await ticket.close();

    throw error;
  }

  return ticket;
}

/** numbers of the tickets live runs hold in `queue`, after removing the tickets nobody holds. */
async function liveTickets(queue: string) {
  const live: number[] = [];

  for (const name of await readdir(queue)) {
    const path = join(queue, name);

    // tickets are only made under the directory lock this scan holds, so a pending one belongs to a run that failed
    if (name.startsWith('pending-')) {
      await unlink(path);

      continue;
    }

    if (!/^\d+$/.test(name)) continue;

    // a run closes its ticket when it releases the gate, fails or exits, and the kernel drops its lock.
    const abandoned = await tryOpenLocked(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );

    if (!abandoned) {
      live.push(Number(name));

      continue;
    }

    await abandoned.close();
    await unlink(path);
  }

  return live;
}
