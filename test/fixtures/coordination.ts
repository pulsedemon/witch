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
import { StateStore } from '../../src/persistence/store.js';
import { FixtureAgent } from './agent.js';
import { scratch } from './scratch.js';
import { seededMemory } from './seeded-memory.js';
import { EmptyMemory } from './empty-memory.js';
import { ephemeralFiles } from './ephemeral-files.js';
import type { RegisterCleanup } from './cleanup.js';
import { eventually, settled, until } from './within.js';

const execute = promisify(execFile);
export const git = (...args: string[]) => execute('git', args);
// a local origin costs every project read three more git processes to follow its repository
const origin = 'https://example.com/witch/origin.git';
const entry = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
// taken at import, before a test fakes timers, so a faked clock can't hold a request write past its deadline
const { setTimeout: realTimeout, clearTimeout: realClear } = globalThis;

/** returns once a request's reply is synced, so the client's first read finds it; otherwise at once for a request the host's scan leaves unstarted and at the request's deadline at the latest, leaving those to the client's own polling and deadline. */
export function serveControlRequests(written?: (file: string) => void) {
  const hosts = new Map<
    string,
    {
      host: ControlHost;
      started: Set<string>;
      replied: (id: string) => Promise<void>;
    }
  >();

  const open = ControlHost.open;
  const write = json.writeJson;

  vi.spyOn(ControlHost, 'open').mockImplementation(async (...args) => {
    const host = await open(...args);
    const started = new Set<string>();
    const replies = new Map<string, PromiseWithResolvers<void>>();
    const start = host['start'].bind(host);
    const reply = host['reply'].bind(host);

    const waiting = (id: string) =>
      replies.get(id) ??
      replies.set(id, Promise.withResolvers<void>()).get(id)!;

    host['start'] = (id, ...rest) => {
      started.add(id);
      start(id, ...rest);
    };

    host['reply'] = async (id, ...rest) => {
      await reply(id, ...rest);
      waiting(id).resolve();
    };

    hosts.set(join(host.directory, 'inbox'), {
      host,
      started,
      replied: (id) => waiting(id).promise,
    });

    return host;
  });

  vi.spyOn(json, 'writeJson').mockImplementation(async (...args) => {
    await write(...args);
    written?.(args[0]);
    const served = hosts.get(dirname(args[0]));

    if (!served) return;

    const { host, started, replied } = served;
    const id = basename(args[0], '.json');
    const { deadline } = args[1] as { deadline: number };
    host['poll']('change');
    let timer: NodeJS.Timeout | undefined;

    const expired = new Promise<void>((resolve) => {
      timer = realTimeout(resolve, Math.max(0, deadline - Date.now()));
    });

    const unstarted = (async () => {
      while (host['reading'] && !started.has(id)) await host['reading'];

      if (started.has(id)) await expired;
    })();

    try {
      await Promise.race([replied(id), unstarted, expired]);
    } finally {
      realClear(timer);
    }
  });
}

/** a full refresh would race answer admission for the ledger lock. */
export async function refreshRequests(coordination: SessionCoordination) {
  await coordination.events.pending;
  await coordination['refreshEvents']();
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
    for (const coordinator of clients) await coordinator.close();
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
      staging,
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
      assert.equal(result.kind, 'peers', JSON.stringify(result));

      if (result.kind !== 'peers') assert.fail('expected a peer snapshot');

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
    async (directory, signal) => {
      signal?.throwIfAborted();
      const known = paths.get(directory);

      if (known) return known;

      const scope = await read(directory, signal);

      if (paths.has(directory)) paths.set(directory, scope);

      return scope;
    },
  );
}

/** advances just the in-process transfer polls, and after one poll at real time, optionally to the request's recorded expiry. */
export async function driveTransfer<T>(
  run: () => Promise<T>,
  expires?: () => Promise<number | undefined>,
): Promise<T> {
  const delay = timers.setTimeout;
  const polls = new Set<() => void>();

  const resumePolls = () => {
    for (const resume of polls) resume();

    polls.clear();
  };

  const sleep = vi.spyOn(timers, 'setTimeout').mockImplementation((...args) => {
    if (args.length !== 1 || args[0] !== 250) return delay(...args);

    return new Promise<void>((resume) => polls.add(resume));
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
    const done = settled(result);

    await eventually(finished.signal, 'transfer result', async () => {
      if (done()) return true;

      if (!polls.size) return false;

      // the first poll reads the still-pending request before any jump to its expiry
      const expiry = restoreClock || !polled ? undefined : await expires?.();
      polled = true;

      if (expiry !== undefined) {
        const offset = Math.max(0, expiry - now());

        const clock = vi
          .spyOn(Date, 'now')
          .mockImplementation(() => now() + offset);

        restoreClock = () => clock.mockRestore();
      }

      resumePolls();

      return false;
    });

    return await result;
  } finally {
    restoreClock?.();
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

  const release = () =>
    (releasing ??= unlock().then(() => {
      held = false;
    }));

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
    await release();
    locking.mockRestore();
    clock.mockRestore();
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

/** waits for the debounced presence write to land, so a read after it sees everything published so far. */
export async function presenceWritten(coordination: SessionCoordination) {
  const presence = coordination['presence'];
  await until('presence write started', () => !presence['scheduled']);
  await presence.idle();
}
