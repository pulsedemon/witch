import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { promises as files } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { onTestFinished, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { controlPrefix } from '../../src/cli/cli-control.js';
import { Coordinator } from '../../src/core/coordinator.js';
import { SessionCoordination } from '../../src/core/coordination/coordination.js';
import type { TransferField } from '../../src/core/coordination/coordination-state.js';
import type { MemoryScope } from '../../src/memory/memory.js';
import { CoordinationStore } from '../../src/persistence/coordination.js';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import * as json from '../../src/persistence/json.js';
import * as locks from '../../src/persistence/lock.js';
import * as openFile from '../../src/persistence/open-file.js';
import { StateStore } from '../../src/persistence/store.js';
import { FixtureAgent } from './agent.js';
import { scratch } from './scratch.js';
import { seededMemory } from './seeded-memory.js';
import { EmptyMemory } from './empty-memory.js';
import { ephemeralFiles } from './ephemeral-files.js';
import { openFamiliarHost } from './familiar-host.js';
import type { RegisterCleanup } from './cleanup.js';
import { unlessAborted, within } from './within.js';

const execute = promisify(execFile);
export const git = (...args: string[]) => execute('git', args);
// a local origin costs every project read three more git processes to follow its repository
const origin = 'https://example.com/witch/origin.git';
const entry = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

/** use only with in-process senders. this replaces the doorbell watch, so rings from child processes won't wake the host. */
export function serveControlRequests(written?: (file: string) => void) {
  const hosts = new Map<string, ControlHost>();
  const write = json.writeJson;
  const open = openFile.openWithoutSymlinks;

  // a client's ring wakes its host after the timestamp lands, for either protocol
  vi.spyOn(openFile, 'openWithoutSymlinks').mockImplementation(
    async (...args) => {
      const file = await open(...args);

      if (basename(args[0]) !== 'doorbell') return file;

      const utimes = file.utimes.bind(file);

      file.utimes = async (...times: Parameters<typeof utimes>) => {
        await utimes(...times);

        hosts
          .get(join(dirname(args[0]), 'inbox'))
          ?.['watcher']?.emit('change', 'change', null);
      };

      return file;
    },
  );

  vi.spyOn(ControlHost, 'open').mockImplementation(async (...args) => {
    const host = await openFamiliarHost(...args);
    hosts.set(join(host.directory, 'inbox'), host);

    return host;
  });

  vi.spyOn(json, 'writeJson').mockImplementation(async (...args) => {
    await write(...args);
    written?.(args[0]);
  });
}

/** a full refresh would race answer admission for the ledger lock. */
export async function refreshRequests(coordination: SessionCoordination) {
  await coordination.events.pending;
  await coordination['refreshEvents']();
}

/** wake in-process hosts at the completed rename, ahead of the client's ring. */
export function signalControlWrites(...sessions: SessionCoordination[]) {
  const inboxes = new Map<string, SessionCoordination['host']>();

  for (const session of sessions) {
    const familiar = session['familiarHost'];
    inboxes.set(join(session['directory'], 'inbox'), session['host']);
    inboxes.set(join(familiar.directory, 'inbox'), familiar);
  }

  const write = json.writeJson;

  vi.spyOn(json, 'writeJson').mockImplementation(async (...args) => {
    await write(...args);
    inboxes.get(dirname(args[0]))?.['poll']('change');
  });
}

/** keeps mailbox polling live while tests control periodic session discovery. */
export function pauseDiscovery(spyOn: typeof vi.spyOn) {
  const refreshes: (() => void)[] = [];
  const interval = globalThis.setInterval;

  spyOn(globalThis, 'setInterval').mockImplementation(
    <Args extends unknown[]>(
      run: (...args: Args) => void,
      milliseconds?: number,
      ...args: Args
    ) => {
      if (milliseconds !== 2000) return interval(run, milliseconds, ...args);

      refreshes.push(() => run(...args));

      return interval(() => {}, milliseconds);
    },
  );

  return refreshes;
}

/** a mailbox deadline can expire before the test reaches the gate that releases the request. */
export async function beforeReply<T>(
  request: Promise<unknown>,
  gate: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  phase: string,
) {
  const stop = new AbortController();

  try {
    return await within(
      Promise.race([
        typeof gate === 'function' ? gate(stop.signal) : gate,
        request.then(() => assert.fail(`request ended before ${phase}`)),
      ]),
      phase,
    );
  } finally {
    stop.abort();
  }
}

export async function measureControl<T>(
  spyOn: typeof vi.spyOn,
  run: () => Promise<T>,
) {
  let discoveries = 0;
  let reads = 0;
  const open = StateStore.prototype.openConversations;

  const opening = spyOn(
    StateStore.prototype,
    'openConversations',
  ).mockImplementation(function (this: StateStore, ...args) {
    if (args[0] === undefined) discoveries++;

    return open.apply(this, args);
  });

  const read = files.readFile;

  const reading = spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof read>) => {
      if (String(args[0]).endsWith('/coordination/claims.json')) reads++;

      return read(...args);
    },
  );

  syncBuiltinESMExports();

  try {
    return { value: await run(), discoveries, reads };
  } finally {
    opening.mockRestore();
    reading.mockRestore();
    syncBuiltinESMExports();
  }
}

/** holds an existing conversation's `lock` without `coordinated`, as a Witch from before registration locks does. */
export function legacyLock(store: StateStore, id: string): Promise<FileHandle> {
  return locks.openLocked(
    join(store.root, 'conversations', id, 'lock'),
    constants.O_RDWR | constants.O_NONBLOCK,
  );
}

/** a checkout in A and B's project. */
async function checkout(path: string) {
  await git('init', '--quiet', path);
  await git('-C', path, 'remote', 'add', 'origin', origin);
}

let repositories: Promise<string> | undefined;

/** A, B, `other` and C, built once per test file and copied into each fixture. */
async function template(): Promise<string> {
  const root = await scratch('witch-coordination-repositories-');
  await checkout(join(root, 'A'));
  await checkout(join(root, 'B'));
  await git('init', '--bare', join(root, 'other'));
  await git('clone', join(root, 'other'), join(root, 'C'));

  return root;
}

interface FixtureOptions {
  cliEntry?: string;
  nativeProcesses?: boolean;
  jobs?: ConstructorParameters<typeof Coordinator>[3];
  workspaceFamiliarExecutable?: string;
  ownership?: Parameters<typeof SessionCoordination.open>[5];
  /** reviews stage in the store's records, as `Witch.tsx` has them, instead of the per-start staging directory. */
  records?: boolean;
}

export async function coordinationFixture(
  register: RegisterCleanup,
  assign: Parameters<typeof SessionCoordination.open>[4] = async () => ({
    assigned: [],
  }),
  {
    unit = false,
    cliEntry = entry,
    nativeProcesses = true,
    jobs,
    workspaceFamiliarExecutable,
    ownership,
    records = false,
  }: FixtureOptions & { unit?: boolean } = {},
) {
  const root = await scratch('witch-coordination-');

  if (unit) ephemeralFiles(root);

  const source = await (repositories ??= template());
  await execute('/bin/cp', ['-R', `${source}/.`, root]);

  // C's copied origin still names the template's `other`
  await git(
    '-C',
    join(root, 'C'),
    'remote',
    'set-url',
    'origin',
    join(root, 'other'),
  );

  const store = await StateStore.open(join(root, 'state'));
  const memoryRoot = join(store.root, 'memory.git');

  const memory = unit
    ? new EmptyMemory(memoryRoot)
    : await seededMemory(memoryRoot);

  const registry = await CoordinationStore.open(store);
  const clients: Coordinator[] = [];
  let started = 0;

  register(async () => {
    const errors: unknown[] = [];

    for (const coordinator of clients)
      await coordinator.close().catch((error: unknown) => errors.push(error));

    if (errors.length) throw new AggregateError(errors, 'fixture close failed');
  });

  const start = async (
    name = 'A',
    launch: Parameters<Coordinator['initialize']>[1] = {},
    agents?: ConstructorParameters<typeof Coordinator>[2],
  ) => {
    // taken before any await, so overlapping starts get distinct directories
    const index = started++;
    const directory = join(root, `control-${index}`);
    // a directory of its own, as `Witch.tsx` gives one; made first, so a failure leaves nothing open
    const staging = join(root, `staging-${index}`);
    await files.mkdir(staging);

    const coordination = await SessionCoordination.open(
      store,
      memory,
      directory,
      (binding, arbitrated) => controlPrefix(binding, cliEntry, arbitrated),
      assign,
      ownership,
    );

    const a = new FixtureAgent('a');
    const b = new FixtureAgent('b');
    a.reportProcess = b.reportProcess = nativeProcesses;
    a.skills = [{ name: 'review', description: 'Review changes' }];

    const coordinator = new Coordinator(
      store,
      memory,
      agents ?? [a, b].map((adapter) => ({ adapter, executable: adapter.id })),
      jobs,
      undefined,
      coordination,
      undefined,
      { staging, ...(records && { records: store.reviewRecords }) },
      workspaceFamiliarExecutable,
    );

    clients.push(coordinator);
    await coordinator.initialize(join(root, name), launch);

    const binding = async () => {
      const presence = (await registry.presences()).find(
        (presence) => presence.id === coordinator.snapshot.conversation!.id,
      );

      assert.ok(presence, 'current presence was published');

      return {
        directory,
        conversation: presence.id,
        activation: presence.activation,
      };
    };

    const query = async () => {
      const result = await callControl(await binding(), { kind: 'peers' });

      if (result.kind !== 'peers') assert.fail(JSON.stringify(result));

      return result.snapshot;
    };

    const claim = async (reference = 'task:shared', summary = `${name} task`) =>
      callControl(await binding(), {
        kind: 'claim',
        input: { reference, summary },
      });

    return {
      coordinator,
      coordination,
      a,
      b,
      directory,
      binding,
      query,
      claim,
    };
  };

  const ledger = () =>
    readFile(join(store.root, 'coordination', 'claims.json'), 'utf8');

  return {
    root,
    store,
    memory,
    registry,
    start,
    ledger,
    checkout: (name: string) => checkout(join(root, name)),
  };
}

/** unit cases keep repository lookup, state files and locks with empty memory. */
export function unitCoordinationFixture(
  register: Parameters<typeof coordinationFixture>[0],
  assign?: Parameters<typeof coordinationFixture>[1],
  options?: FixtureOptions,
) {
  return coordinationFixture(register, assign, { ...options, unit: true });
}

/** reuses the first real scope of each checkout whose identity the test holds fixed. */
export function fixedProjectScopes(
  {
    root,
    memory,
  }: Pick<Awaited<ReturnType<typeof coordinationFixture>>, 'root' | 'memory'>,
  ...checkouts: string[]
): void {
  const paths = new Map<string, MemoryScope | undefined>(
    checkouts.map((name) => [join(root, name), undefined]),
  );

  const read = memory.scopePaths.bind(memory);

  vi.spyOn(memory, 'scopePaths').mockImplementation(
    async (directory, signal, trackGit) => {
      signal?.throwIfAborted();
      const known = paths.get(directory);

      if (known) return known;

      const scope = await read(directory, signal, trackGit);

      if (paths.has(directory)) paths.set(directory, scope);

      return scope;
    },
  );
}

/**
 * advances just the in-process transfer polls, and after one poll at real time, optionally to the request's recorded expiry.
 * a poll waits while another ledger lock is wanted: rereading under the lock at once starves the owner's 25 ms retries.
 * it resumes at once after another session's ledger access or a clock jump, and otherwise after a 25 ms pause that an
 * access during the pause doesn't cut short.
 */
export async function driveTransfer<T>(
  run: () => Promise<T>,
  expires?: () => Promise<number | undefined>,
): Promise<T> {
  const delay = timers.setTimeout;
  const polls = new Set<() => void>();
  let next = Promise.withResolvers<void>();
  let contenders = 0;
  let releases = 0;
  let baseline = 0;
  let resumed = 0;

  const resumePolls = () => {
    for (const resume of polls) resume();

    polls.clear();
  };

  const sleep = vi.spyOn(timers, 'setTimeout').mockImplementation((...args) => {
    if (args.length !== 1 || args[0] !== 250) return delay(...args);

    return new Promise<void>((resume) => {
      polls.add(resume);
      next.resolve();
    });
  });

  const ledgers = CoordinationStore.prototype as unknown as Record<
    'lock',
    (...args: unknown[]) => Promise<FileHandle>
  >;

  const lock = ledgers.lock;

  const locking = vi.spyOn(ledgers, 'lock').mockImplementation(async function (
    this: unknown,
    ...args
  ) {
    contenders++;
    let held = true;

    const release = () => {
      if (!held) return;

      held = false;
      contenders--;
      releases++;
      next.resolve();
    };

    try {
      const handle = await lock.apply(this, args);
      const close = handle.close.bind(handle);

      handle.close = async () => {
        try {
          await close();
        } finally {
          release();
        }
      };

      return handle;
    } catch (error) {
      release();

      throw error;
    }
  });

  syncBuiltinESMExports();
  const now = Date.now;
  let restoreClock: (() => void) | undefined;
  let polled = false;
  // a timed-out test still reaches the finally that restores the patched timers
  const finished = new AbortController();
  onTestFinished(() => finished.abort());

  try {
    const result = run();
    let done = false;

    const complete = () => {
      done = true;
      next.resolve();
    };

    void result.then(complete, complete);

    while (!done) {
      await unlessAborted(next.promise, finished.signal);

      if (done) break;

      next = Promise.withResolvers<void>();

      if (!polls.size || contenders) continue;

      // the first poll reads the still-pending request before any jump to its expiry
      const first = !polled;

      const expiry =
        restoreClock || first || !expires
          ? undefined
          : await unlessAborted(expires(), finished.signal);

      polled = true;

      // a lock wanted during the expiry read would lose its deadline to the jump
      if (contenders) continue;

      if (expiry !== undefined) {
        const offset = Math.max(0, expiry - now());

        const clock = vi
          .spyOn(Date, 'now')
          .mockImplementation(() => now() + offset);

        restoreClock = () => clock.mockRestore();
      } else if (!first && !restoreClock && releases - baseline <= resumed) {
        // each resumed poll's own read releases the lock once
        await delay(25);

        if (contenders) continue;
      }

      baseline = releases;
      resumed = polls.size;
      resumePolls();
    }

    return await result;
  } finally {
    restoreClock?.();
    locking.mockRestore();
    sleep.mockRestore();
    syncBuiltinESMExports();
    resumePolls();
  }
}

export async function transferExpiry(
  registry: CoordinationStore,
  field: TransferField = 'automaticTransfer',
): Promise<number | undefined> {
  return (await registry.claims()).find((claim) => claim[field])?.[field]
    ?.expires;
}

/** holds the ledger lock as another session's write would, and returns its release. */
export async function holdLedger(
  registry: CoordinationStore,
): Promise<() => Promise<void>> {
  const store = registry as unknown as {
    lock(deadline: number): Promise<FileHandle>;
  };

  const lock = await store.lock(Date.now() + 10_000);

  return () => lock.close();
}

/** holds each wait's clock before its deadline until its real lock attempt finds the ledger held, then advances it to the deadline; `budget` caps each attempt's deadline, since the jump would hide an oversized one. */
export async function holdLedgerUntilDeadline(
  registry: CoordinationStore,
  budget?: number,
): Promise<() => Promise<void>> {
  const release = await holdLedger(registry);

  const store = CoordinationStore.prototype as unknown as {
    lock(this: CoordinationStore, deadline: number): Promise<FileHandle>;
  };

  const lock = store.lock;
  const attempt = new AsyncLocalStorage<{ deadline: number; blocked?: true }>();
  const now = Date.now;

  const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
    const wait = attempt.getStore();

    if (!wait) return now();

    return wait.blocked
      ? Math.max(now(), wait.deadline)
      : Math.min(now(), wait.deadline - 1);
  });

  const locking = vi.spyOn(store, 'lock').mockImplementation(function (
    this: CoordinationStore,
    deadline: number,
  ) {
    if (this['directory'] !== registry['directory'])
      return lock.call(this, deadline);

    if (budget !== undefined)
      assert.ok(
        deadline - now() <= budget,
        `ledger wait of ${deadline - now()} ms exceeds ${budget} ms`,
      );

    return attempt.run({ deadline }, () => lock.call(this, deadline));
  });

  const open = locks.tryOpenLocked;

  const opening = vi
    .spyOn(locks, 'tryOpenLocked')
    .mockImplementation(async (...args) => {
      const handle = await open(...args);
      const wait = attempt.getStore();

      if (!handle && wait) wait.blocked = true;

      return handle;
    });

  return async () => {
    try {
      await release();
    } finally {
      opening.mockRestore();
      locking.mockRestore();
      clock.mockRestore();
    }
  };
}

/** holds the ledger lock while 1.5 s pass for every wait that starts under it. the first wait with budget left after that gets the lock. */
export async function holdLedgerPast(
  registry: CoordinationStore,
): Promise<() => Promise<void>> {
  const unlock = await holdLedger(registry);

  const store = CoordinationStore.prototype as unknown as {
    lock(deadline: number): Promise<FileHandle>;
  };

  const lock = store.lock;
  const now = Date.now;
  let offset = 0;
  let held = true;
  let releasing: Promise<void> | undefined;

  const release = () => {
    releasing ??= unlock().then(() => {
      held = false;
    });

    // the scheduled release has no awaiter until cleanup, which reports its rejection
    releasing.catch(() => {});

    return releasing;
  };

  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);

  const locking = vi.spyOn(store, 'lock').mockImplementation(function (
    this: unknown,
    deadline: number,
  ) {
    if (held) {
      offset += 1500;

      if (deadline > Date.now()) setImmediate(() => void release());
    }

    return lock.call(this, deadline);
  });

  return async () => {
    try {
      await release();
    } finally {
      locking.mockRestore();
      clock.mockRestore();
    }
  };
}

/** lets the coordination lock be taken, then moves the clock past the deadline it was given. */
export function expireAfterLock(): void {
  const store = CoordinationStore.prototype as unknown as {
    lock(deadline: number): Promise<unknown>;
  };

  const lock = store.lock;

  vi.spyOn(store, 'lock').mockImplementation(async function (
    this: unknown,
    deadline: number,
  ) {
    const held = await lock.call(this, deadline);
    vi.spyOn(Date, 'now').mockReturnValue(deadline + 1);

    return held;
  });
}

/** fire the native debounce timer without advancing discovery or waiting on a queued write. */
export function flushPresence(coordination: SessionCoordination) {
  const timer = coordination['presence']['scheduled'];

  if (!timer) return;

  const fire = timer._onTimeout;
  clearTimeout(timer);
  fire();
}

/** waits for the debounced presence write to land, so a read after it sees everything published so far. */
export async function presenceWritten(coordination: SessionCoordination) {
  const presence = coordination['presence'];
  let writing: Promise<void>;

  // an update scheduled while an earlier write drains lands in a later write
  do {
    flushPresence(coordination);
    writing = presence['writing'];
    await writing;
  } while (presence['scheduled'] || presence['writing'] !== writing);

  const failure = coordination['failures'].get('presence');
  assert.equal(failure, undefined, failure?.message);
}
