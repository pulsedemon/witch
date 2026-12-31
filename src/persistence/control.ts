import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, promises as files, watch } from 'node:fs';
import type { FSWatcher, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { previewStatusSchema } from '../core/preview.js';
import { errorMessage } from '../errors.js';
import {
  familiarActionSchema,
  familiarOutcomeSchema,
} from '../agents/familiar-report.js';
import type { FamiliarAction } from '../agents/familiar-report.js';
import {
  coordinationActionSchema,
  coordinationSnapshotSchema,
  conversationSummarySchema,
  taskClaimSchema,
  selectionStateSchema,
} from '../core/coordination/coordination-state.js';
import type { CoordinationAction } from '../core/coordination/coordination-state.js';
import { ownershipSchema } from '../core/coordination/github-ownership.js';
import {
  peerRequestSchema,
  peerRequestStatusSchema,
} from '../core/coordination/peer-requests.js';
import { pauseSchema, pauseStatusSchema } from '../core/coordination/pauses.js';
import { checkDeadline } from './coordination.js';
import { controlTiming, LoopSamples, slowExchange } from './control-timing.js';
import type {
  ControlTiming,
  Exchange,
  Pass,
  PassCause,
} from './control-timing.js';
import { controlWindow, removalWindow } from './control-window.js';
import { writeJson } from './json.js';
import { noFollowAny, openWithoutSymlinks } from './open-file.js';

const execute = promisify(execFile);

const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK;

const cleanup = `
my ($directory, $name, $flags, $openFirst, @parts) = @ARGV;
my @directories;
sub remove {
  for my $handle (splice(@directories)) {
    chdir($handle) or die "Cannot enter mailbox directory: $!";
    unlink($name) or $!{ENOENT} or die "Cannot remove control file: $!";
    close($handle) or die "Cannot close mailbox directory: $!";
  }
}
for my $part (@parts) {
  my $handle;
  if (!sysopen($handle, "$directory/$part", $flags)) {
    next if $!{ENOENT} && !$openFirst;
    die "Cannot open $part: $!";
  }
  push @directories, $handle;
  remove() unless $openFirst;
}
remove();
`;

const idSchema = z.string().uuid();
/** the file a client touches after publishing a request, so a host can watch a file instead of the inbox directory. */
const doorbell = 'doorbell';
/** how often a waiting client touches its request. hosts from before the doorbell watch the inbox directory and wake on these touches. */
const renotify = 100;
/** retry delay after a failed pass or a pass without a watch. */
const interval = 250;
/** how long after a pass a watched inbox is read anyway. kqueue re-arms a file watch only after its listener returns, so a ring in between waits for this read. */
const fallback = 1000;
/** a handler's GitHub work ends this long before the request's deadline, so the reply is written in time. */
export const replyMargin = 2000;

export const controlBindingSchema = z.object({
  directory: z.string().min(1),
  conversation: z.string().min(1),
  activation: idSchema,
});

export const controlRequestSchema = controlBindingSchema
  .omit({ directory: true })
  .extend({
    version: z.union([z.literal(1), z.literal(2)]),
    id: idSchema,
    deadline: z.number(),
    action: z.union([coordinationActionSchema, familiarActionSchema]),
  });

const routedSchema = z.object({
  runtime: z.string(),
  model: z.string(),
  reason: z.string(),
  from: z.string().optional(),
  effort: z.string().optional(),
});

const [affiliated, outside, unconfirmed] = ownershipSchema.options;

const ownershipReply = {
  kind: z.literal('ownership'),
  repository: z.string(),
};

const controlOutcomeSchema = z.discriminatedUnion('kind', [
  familiarOutcomeSchema,
  z.object({ kind: z.literal('familiar-launched'), run: idSchema }),
  z.object({
    kind: z.literal('preview'),
    preview: previewStatusSchema.optional(),
    closed: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('phase'),
    decision: z.enum(['yield', 'continue']),
    reason: z.string(),
  }),
  z.object({ kind: z.literal('review'), admitted: z.literal(true) }),
  z.object({ kind: z.literal('peers'), snapshot: coordinationSnapshotSchema }),
  z.object({
    kind: z.literal('claimed'),
    claim: taskClaimSchema,
    warning: z.string().optional(),
  }),
  z.object({ kind: z.literal('released') }),
  z.object({
    kind: z.literal('references-released'),
    references: z.array(z.string()).min(1),
    claim: taskClaimSchema.optional(),
  }),
  z.object({
    kind: z.literal('selection'),
    selection: selectionStateSchema,
    snapshot: coordinationSnapshotSchema,
    // at first position, the tasks of the project's ranking that no claim holds
    ranking: z.array(z.string()).optional(),
  }),
  z.object({ kind: z.literal('selection-cancelled'), selection: idSchema }),
  z.object({
    kind: z.literal('peer-request'),
    request: peerRequestSchema,
    status: peerRequestStatusSchema,
  }),
  z.object({
    kind: z.literal('pause'),
    pause: pauseSchema,
    statuses: z.record(z.string(), pauseStatusSchema),
  }),
  z.object({
    kind: z.literal('conflict'),
    claim: taskClaimSchema,
    owner: conversationSummarySchema.optional(),
    message: z.string(),
  }),
  z.object({ kind: z.literal('error'), message: z.string() }),
  z.object({
    kind: z.literal('route'),
    routes: z.array(routedSchema),
    folded: z.array(routedSchema).optional(),
    dropped: z
      .array(z.object({ runtime: z.string(), reason: z.string() }))
      .optional(),
    sittingOut: z
      .array(z.object({ runtime: z.string(), reason: z.string() }))
      .optional(),
  }),
  z.discriminatedUnion('standing', [
    affiliated.extend(ownershipReply),
    outside.extend(ownershipReply),
    unconfirmed.extend(ownershipReply),
  ]),
]);

const controlResultSchema = controlOutcomeSchema.and(
  z.object({ id: idSchema }),
);

/** the host took a version 2 request and found it expired before running anything. */
const notHandled = { kind: 'not-handled' } as const;

const replySchema = z.union([
  controlResultSchema,
  z.object({ kind: z.literal('not-handled'), id: idSchema }),
]);

export type ControlBinding = z.infer<typeof controlBindingSchema>;

export type ControlRequest = z.infer<typeof controlRequestSchema>;

export type ControlOutcome = z.infer<typeof controlOutcomeSchema>;

type Published = (outcome: ControlOutcome | undefined) => void;

/** owned registrations settle on client acknowledgement. other replies settle on write. failure returns undefined. */
export type OnReply = (callback: Published) => void;

type ControlHandler = (
  request: ControlRequest,
  onReply: OnReply,
) => Promise<ControlOutcome>;

export type ControlResult = z.infer<typeof controlResultSchema>;

function missing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

// a FIFO with no writer must not block a thread past the caller's deadline
const readFlags = constants.O_RDONLY | constants.O_NONBLOCK;

const readText = (file: string | FileHandle) =>
  files.readFile(file, { encoding: 'utf8', flag: readFlags });

async function readProtected<T>(
  file: string,
  consume: (handle: FileHandle) => Promise<T>,
): Promise<T | undefined> {
  const handle = await openWithoutSymlinks(file, readFlags).catch(missing);

  if (!handle) return;

  try {
    return await consume(handle).catch(missing);
  } finally {
    await handle.close();
  }
}

function read(file: string, protectedRead: boolean) {
  return protectedRead
    ? readProtected(file, readText)
    : readText(file).catch(missing);
}

function releaseOnAbort(child: ChildProcess, abandoned: AbortSignal) {
  const release = () => {
    child.unref();

    for (const stream of [child.stdin, child.stdout, child.stderr])
      (stream as Socket | null)?.unref();
  };

  if (abandoned.aborted) release();
  else abandoned.addEventListener('abort', release, { once: true });
}

const inboxOperation = `
use Fcntl qw(O_WRONLY O_CREAT O_EXCL);
my ($operation, $temporary, $name) = @ARGV;
chdir(STDIN) or die "Cannot enter inbox: $!";
if ($operation eq "create") {
  sysopen(my $file, $temporary, O_WRONLY | O_CREAT | O_EXCL, 0600)
    or die "Cannot create temporary request: $!";
  my ($dev, $ino) = stat($file) or die "Cannot identify temporary request: $!";
  print "$dev:$ino";
} elsif ($operation eq "publish") {
  rename($temporary, $name) or die "Cannot publish request: $!";
} else {
  unlink($temporary) or die "Cannot remove temporary request: $!";
}
`;

async function requestIdentity(file: FileHandle) {
  const { dev, ino } = await file.stat({ bigint: true });

  return `${dev}:${ino}`;
}

/** keep the rename and any cleanup in the directory we opened, even if the inbox path changes during the write. */
async function publish(
  inbox: string,
  request: ControlRequest,
  abandoned: AbortSignal,
  proceed?: () => void,
) {
  if (request.version === 1) {
    await writeJson(inbox, request, proceed);

    return;
  }

  proceed?.();
  const directory = await openWithoutSymlinks(dirname(inbox), directoryFlags);
  const name = basename(inbox);

  try {
    const temporary = `${name}.${randomUUID()}.tmp`;
    const linux = process.platform === 'linux';
    const path = linux ? `/proc/self/fd/${directory.fd}` : dirname(inbox);
    const pending = join(path, temporary);

    // macOS has no /proc/self/fd. only the child changes its working directory.
    const inInbox = async (operation: 'create' | 'publish' | 'remove') => {
      const child = spawn(
        '/usr/bin/perl',
        ['-e', inboxOperation, operation, temporary, name],
        { env: {}, stdio: [directory.fd, 'pipe', 'pipe'] },
      );

      releaseOnAbort(child, abandoned);
      let identity = '';
      let message = '';

      child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
        identity += chunk;
      });

      child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
        message += chunk;
      });

      const [code] = await once(child, 'close');

      if (code !== 0)
        throw new Error(message.trim() || 'Cannot finish control request.');

      return identity;
    };

    proceed?.();
    const created = linux ? undefined : await inInbox('create');
    let identity: string;
    let file: FileHandle | undefined;

    try {
      proceed?.();

      file = linux
        ? await files.open(pending, 'wx', 0o600)
        : await openWithoutSymlinks(
            pending,
            constants.O_WRONLY | constants.O_NONBLOCK,
          );

      try {
        // the inbox path may now lead to another directory with the same temporary name.
        identity = await requestIdentity(file);

        if (created !== undefined && identity !== created)
          throw new Error('The temporary control request was replaced.');

        proceed?.();
        await file.writeFile(`${JSON.stringify(request, null, 2)}\n`);
        proceed?.();
        await file.sync();
      } finally {
        await file.close();
      }

      proceed?.();

      if (linux) await files.rename(pending, join(path, name));
      else await inInbox('publish');

      return identity;
    } catch (error) {
      if (!linux) await inInbox('remove').catch(() => {});
      else if (file) await files.unlink(pending).catch(() => {});

      throw error;
    }
  } finally {
    // a failed close cannot undo publication or change its outcome.
    await directory.close().catch(() => {});
  }
}

async function touchRequest(inbox: string, identity: string | undefined) {
  const now = new Date();

  if (identity === undefined) return files.lutimes(inbox, now, now);

  const file = await openWithoutSymlinks(inbox, readFlags);

  try {
    if ((await requestIdentity(file)) !== identity)
      throw new Error('The control request was replaced.');

    await file.utimes(now, now);
  } finally {
    await file.close();
  }
}

/**
 * touches the bell only while the request is live and the bell is a regular file with no other link, so the touch stays inside the mailbox.
 * the request must still sit in the mailbox the bell opened from, which a replacement directory fails. a version 1 mailbox can be a directory alias, so `aliased` resolves the request's directory, never its entry, which the open still refuses as a symlink.
 * `live` is checked before each step, so a step already running finishes and closes its handles, and a finished call starts no further step.
 */
async function ringDoorbell(
  inbox: string,
  identity: string | undefined,
  live: () => boolean,
  aliased: boolean,
) {
  const entry = aliased
    ? join(await files.realpath(dirname(inbox)), basename(inbox))
    : inbox;

  if (!live()) return;

  const file = await openWithoutSymlinks(
    join(dirname(dirname(entry)), doorbell),
    readFlags,
  );

  try {
    if (!live()) return;

    const bell = await file.stat();

    if (!bell.isFile() || bell.nlink !== 1 || !live()) return;

    const request = await openWithoutSymlinks(entry, readFlags);

    try {
      if (!live()) return;

      if (identity && (await requestIdentity(request)) !== identity) return;
    } finally {
      await request.close();
    }

    if (!live()) return;

    const now = new Date();
    await file.utimes(now, now);
  } finally {
    await file.close();
  }
}

/**
 * removes an exchange's files in `parts` order, stopping at the first failure; directory handles keep deletion inside the mailbox if a parent path is replaced.
 * with `openFirst` every part's directory opens before any removal, otherwise each part is removed as its directory opens and a missing directory counts as removed. a macOS removal `abandoned` while it runs no longer holds the process open through its child.
 */
async function removeExchange(
  directory: string,
  request: ControlRequest,
  parts: readonly ('inbox' | 'replies')[],
  {
    openFirst = false,
    abandoned,
  }: { openFirst?: boolean; abandoned?: AbortSignal } = {},
): Promise<void> {
  const { id } = request;
  // keep the arbitration marker until neither side can still take the request.
  const paths = request.version === 2 ? [...parts, '.'] : parts;

  if (process.platform === 'linux') {
    const directories: FileHandle[] = [];
    let removed = 0;

    const remove = async () => {
      for (; removed < directories.length; removed++)
        await files.rm(`/proc/self/fd/${directories[removed]!.fd}/${id}.json`, {
          force: true,
        });
    };

    try {
      for (const part of paths) {
        const handle = await openWithoutSymlinks(
          join(directory, part),
          directoryFlags,
        ).catch((error: unknown) => {
          if (openFirst || (error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error;
        });

        if (!handle) continue;

        directories.push(handle);

        if (!openFirst) await remove();
      }

      await remove();
    } finally {
      await Promise.all(directories.map((handle) => handle.close()));
    }

    return;
  }

  const running = execute(
    '/usr/bin/perl',
    [
      '-e',
      cleanup,
      directory,
      `${id}.json`,
      String(directoryFlags | noFollowAny),
      openFirst ? '1' : '0',
      ...paths,
    ],
    // settings such as `PERL5OPT=-T` would break it
    { env: {} },
  );

  if (abandoned) releaseOnAbort(running.child, abandoned);

  await running;
}

function createExclusive(path: string) {
  return openWithoutSymlinks(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
}

function alreadyExists(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
}

/** if replies moves, both sides can create the reply. only the winner in the mailbox root may dispatch or confirm withdrawal. */
async function createMarker(path: string): Promise<boolean> {
  const file = await createExclusive(path).catch(alreadyExists);

  if (!file) return false;

  await file.close();

  return true;
}

function sameFile(a: Stats, b: Stats | undefined): boolean {
  return a.dev === b?.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

function observed(file: Stats) {
  return { file, created: file.birthtimeMs || Date.now() };
}

export class ControlTimeoutError extends Error {}

/** when the host drops a request's exchange; a version 2 reply completed in the client's further window must outlive its last read. */
function expiry(request: ControlRequest): number {
  return request.deadline + (request.version === 2 ? 2 * controlWindow : 0);
}

/** the host never ran the request, so it can be sent again. */
export class ControlWithdrawn extends ControlTimeoutError {
  constructor() {
    super(
      'The host never handled this request, so running the command again is safe.',
    );
  }
}

/** a handler throws this for a version 2 request whose deadline passed before it ran anything. */
export class NotHandled extends Error {}

/**
 * with a `signal`, abandoning the request stops every further step except cleanup, and its deadline is checked between them.
 * an `arbitrated` request uses version 2 of the task mailbox protocol. at the deadline, the client throws `ControlWithdrawn` on a successful withdrawal or waits another `controlWindow` for an existing reply.
 * if the host took the request in another replies directory, the client reports an unknown result immediately.
 * `validated` runs once, synchronously, when the reply this returns has passed validation and before the mailbox cleanup that precedes the return.
 * `bounded` fails a mailbox file request that hasn't settled by the exchange's last limit, which an await alone never reaches when the request blocks in libuv's threadpool.
 */
export async function callControl(
  binding: ControlBinding,
  action: CoordinationAction | FamiliarAction,
  deadline = Date.now() + controlWindow,
  signal?: AbortSignal,
  arbitrated = false,
  validated?: () => void,
  bounded = false,
): Promise<ControlResult> {
  const proceed = signal
    ? () => {
        signal.throwIfAborted();

        if (Date.now() >= deadline)
          throw new ControlTimeoutError(
            'The host did not reply before the deadline.',
          );
      }
    : undefined;

  const request = controlRequestSchema.parse({
    version: arbitrated ? 2 : 1,
    id: randomUUID(),
    conversation: binding.conversation,
    activation: binding.activation,
    deadline,
    action,
  });

  // macOS cleanup needs an absolute path after chdir and cannot traverse a missing component before `..`.
  const mailbox = resolve(binding.directory);
  const inbox = join(mailbox, 'inbox', `${request.id}.json`);
  const reply = join(mailbox, 'replies', `${request.id}.json`);
  const last = deadline + (arbitrated ? controlWindow : 0);
  const cutoffReached = new AbortController();

  /** a lost request may still finish its own file operations; nothing after it runs. */
  const bound = <T>(step: Promise<T>): Promise<T> => {
    if (!bounded) return step;

    let timer: NodeJS.Timeout | undefined;

    const cutoff = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          cutoffReached.abort();

          reject(
            new ControlTimeoutError(
              'The host did not reply before the deadline.',
            ),
          );
        },
        Math.max(0, last - Date.now()),
      );
    });

    return Promise.race([step, cutoff]).finally(() => clearTimeout(timer));
  };

  const writing = Date.now();

  const identity = await bound(
    publish(inbox, request, cutoffReached.signal, proceed),
  ).catch((error: unknown) => {
    // the write may have landed, so its outcome is as unknown as a lost reply's
    if (cutoffReached.signal.aborted) throw unknown(error);

    if (signal?.aborted || error instanceof ControlTimeoutError) throw error;

    throw new Error(`Coordination host unavailable: ${errorMessage(error)}`, {
      cause: error,
    });
  });

  // a slow write spends the deadline before the host can see the request, so the failure says so
  const wrote = Date.now() - writing;
  let finished = false;
  let ringing: Promise<void> = Promise.resolve();

  /** the inbox entry first, so the host can't take a request already reported withdrawn. a version 1 call removes by path, as it reads its reply. a reply or withdrawal also waits for the ring, within the removal window, so a stalled ring operation and its close can outlive the call. */
  const clean = async () => {
    // a stalled or failed removal is abandoned to the host's expiry or scratch reclamation rather than changing the result
    const window = () => delay(removalWindow, undefined, { ref: false });

    if (!arbitrated) {
      const removal = (async () => {
        await files.rm(inbox, { force: true });
        await files.rm(reply, { force: true });
      })();

      await Promise.race([
        Promise.all([removal.catch(() => {}), ringing]),
        window(),
      ]);

      return;
    }

    const abandoned = new AbortController();
    // armed before the macOS removal launches its child, which happens synchronously
    const lapse = window();

    // each part as it opens, so a missing replies directory can't keep the inbox entry
    const removal = removeExchange(mailbox, request, ['inbox', 'replies'], {
      abandoned: abandoned.signal,
    });

    await Promise.race([
      Promise.all([removal.catch(() => {}), ringing]),
      lapse,
    ]);

    abandoned.abort();
  };

  const withdraw = async (): Promise<void> => {
    if (!(await bound(createMarker(reply)))) return;

    const won = await bound(createMarker(join(mailbox, `${request.id}.json`)));

    if (!won && Date.now() < expiry(request))
      throw new Error(
        'The host may have taken the request in another replies directory.',
      );

    const present = await bound(files.lstat(inbox)).catch(missing);
    // expiry removes the reply first, so the inbox alone can survive a handled request.
    const safe = won && present && Date.now() < expiry(request);
    await clean();

    if (safe) throw new ControlWithdrawn();

    throw new Error('The host did not reply before the deadline.');
  };

  try {
    // `proceed` exists only with a signal, so a late publication is checked against the deadline here. a failed ring leaves the request to the host's timed read.
    if (Date.now() < request.deadline) {
      proceed?.();

      ringing = ringDoorbell(
        inbox,
        identity,
        () => !finished && !signal?.aborted && Date.now() < request.deadline,
        !arbitrated,
      ).catch(() => {});
    }

    let touched = performance.now();
    let limit = request.deadline;

    for (;;) {
      while (Date.now() < limit) {
        proceed?.();
        const text = await bound(read(reply, arbitrated));
        proceed?.();

        if (text?.endsWith('\n')) {
          const result = (arbitrated ? replySchema : controlResultSchema).parse(
            JSON.parse(text),
          );

          if (result.id !== request.id)
            throw new Error('Reply id does not match.');

          if (result.kind !== 'not-handled') validated?.();

          finished = true;
          await clean();

          if (result.kind === 'not-handled') throw new ControlWithdrawn();

          return result;
        }

        if (performance.now() - touched >= renotify) {
          touched = performance.now();

          try {
            await bound(touchRequest(inbox, identity));
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
              Date.now() < request.deadline
            )
              throw error;

            // a taken request's reply can still arrive without its inbox entry
            if (!arbitrated) break;
          }
        }

        proceed?.();
        await delay(25, undefined, signal && { signal });
      }

      if (!arbitrated || limit > request.deadline) break;

      await withdraw();
      limit += controlWindow;
    }

    throw new ControlTimeoutError(
      wrote >= slowExchange
        ? `The host did not reply before the deadline. Writing the request took ${Math.round(wrote / 1000)} s.`
        : 'The host did not reply before the deadline.',
    );
  } catch (error) {
    finished = true;

    if (error instanceof ControlWithdrawn) throw error;

    throw unknown(error);
  }
}

function unknown(error: unknown) {
  const Failure =
    error instanceof ControlTimeoutError ? ControlTimeoutError : Error;

  return new Failure(
    `Coordination result unknown. Query peers before doing work. ${errorMessage(error)}`,
    { cause: error },
  );
}

/** the doorbell held open once it is a regular file, which is all a host can watch without FSEvents. any other entry leaves the host on timed scans. */
async function openDoorbell(path: string): Promise<FileHandle | undefined> {
  // O_NONBLOCK keeps a planted FIFO from holding the open
  const bell = await openWithoutSymlinks(
    path,
    constants.O_CREAT | constants.O_RDONLY | constants.O_NONBLOCK,
    0o600,
  ).catch(() => undefined);

  if (!bell) return;

  if ((await bell.stat().catch(() => undefined))?.isFile()) return bell;

  await bell.close().catch(() => {});
}

/** reads when a client rings the doorbell, on handler settlement and at exchange expiry, with periodic scans in case a watch misses an event. */
export class ControlHost {
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private reading?: Promise<void>;
  /** requests whose handlers are running, by id. */
  private readonly handling = new Map<string, Promise<void>>();
  /** answered requests whose files are being removed, by id. */
  private readonly expiring = new Map<string, Promise<void>>();
  private readonly receipts = new Map<string, () => void>();
  /** each serial group takes one reply descriptor at a time. */
  private readonly busy = new Set<false | string>();
  /** rereading every pending request can stall the queue for seconds. only a rejected entry can be corrected under the same ID. */
  private readonly known = new Map<
    string,
    | { request: ControlRequest; answered: boolean; exchange: Exchange }
    | { rejected: Stats }
  >();
  /** the first unserved ask for a read pass. */
  private asked?: { cause: PassCause; at: number };
  private previous?: Pass;
  private readonly loop = new LoopSamples();
  /** a change arrived during the read in progress. */
  private stale = false;
  /** a failed read waits for its retry, so a burst of events doesn't repeat the failure. */
  private backoff = false;
  private closed = false;

  private constructor(
    readonly directory: string,
    private readonly handle: ControlHandler,
    private readonly failed: (error: unknown) => void,
    private readonly recovered?: () => void,
    private readonly arbitrated = false,
    private readonly concurrent?: (request: ControlRequest) => boolean | string,
    private readonly slow?: (timing: ControlTiming) => void,
    private readonly bell?: FileHandle,
  ) {
    if (bell)
      try {
        // closing a directory watch blocks the loop on macOS until FSEvents reschedules its stream, so the host watches a file. its descriptor names the file checked at open, even if the entry is swapped.
        this.watcher = watch(`/dev/fd/${bell.fd}`, { persistent: false }, () =>
          this.poll('change'),
        );

        // Node has already closed an errored watcher
        this.watcher.on('error', () => {
          this.watcher = undefined;
          this.poll('timer');
        });
      } catch {
        // without a watch subsequent scans use the shorter polling interval
      }

    this.poll('timer');
  }

  static async open(
    directory: string,
    handle: ControlHandler,
    failed: (error: unknown) => void,
    recovered?: () => void,
    {
      arbitrated = false,
      concurrent,
      slow,
    }: {
      /** accepts version 2 requests, which it takes before running them; only the task mailbox's host does. */
      arbitrated?: boolean;
      /** true admits immediately; a string serializes requests in that group separately from the default queue. */
      concurrent?: (request: ControlRequest) => boolean | string;
      /** receives each exchange answered `slowExchange` or more after its request's write began, or expired unanswered. */
      slow?: (timing: ControlTiming) => void;
    } = {},
  ): Promise<ControlHost> {
    for (const name of ['inbox', 'replies'])
      await files.mkdir(join(directory, name), {
        recursive: true,
        mode: 0o700,
      });

    const root = await files.realpath(directory);

    return new ControlHost(
      root,
      handle,
      failed,
      recovered,
      arbitrated,
      concurrent,
      slow,
      await openDoorbell(join(root, doorbell)),
    );
  }

  /** an event-loop sample, so a slow exchange's record measures the loop from close to when its request was written. */
  sample(): void {
    this.loop.take();
  }

  async drain(): Promise<void> {
    while (this.reading || this.handling.size || this.expiring.size)
      await Promise.all([
        this.reading,
        ...this.handling.values(),
        ...this.expiring.values(),
      ]);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.watcher?.close();

    for (const cancel of this.receipts.values()) cancel();

    clearTimeout(this.timer);
    await Promise.all([this.bell?.close().catch(() => {}), this.drain()]);
  }

  private poll(cause: PassCause): void {
    if (this.closed) return;

    const sample = this.loop.take();
    this.asked ??= { cause, at: sample.at };

    if (this.backoff) return;

    if (this.reading) {
      this.stale = true;

      return;
    }

    clearTimeout(this.timer);
    this.stale = false;

    const pass: Pass = {
      cause: this.asked.cause,
      requested: this.asked.at,
      started: sample.at,
      loop: sample,
    };

    this.asked = undefined;

    const ended = () => {
      pass.ended = Date.now();
      this.previous = pass;
    };

    this.reading = this.read(pass).then(
      (wake) => {
        ended();
        this.reading = undefined;

        if (this.backoff) return;

        this.recovered?.();

        if (this.stale) this.poll('change');
        else this.schedule(wake);
      },
      (error: unknown) => {
        ended();
        this.reading = undefined;
        this.backOff(error);
      },
    );
  }

  private schedule(at = Infinity): void {
    if (this.closed) return;

    const now = Date.now();
    const next = now + (this.watcher ? fallback : interval);

    this.timer = setTimeout(
      () => {
        this.backoff = false;
        this.poll('timer');
      },
      // Node warns on a negative delay
      Math.max(0, Math.min(at, next) - now),
    );

    this.timer.unref();
  }

  private expire(request: ControlRequest): Promise<void> {
    return removeExchange(this.directory, request, ['replies', 'inbox'], {
      openFirst: true,
    });
  }

  private async take(request: ControlRequest): Promise<FileHandle | undefined> {
    const name = `${request.id}.json`;

    const file = await createExclusive(
      join(this.directory, 'replies', name),
    ).catch(alreadyExists);

    if (!file) return;

    let won: boolean;
    let present: Stats | undefined;

    try {
      won = await createMarker(join(this.directory, name));

      present = await files
        .lstat(join(this.directory, 'inbox', name))
        .catch(missing);
    } catch (error) {
      // reopening the reply would fail with EEXIST and leave the client waiting.
      await this.reply(
        request.id,
        { kind: 'error', message: errorMessage(error) },
        file,
      );

      return;
    }

    if (won && present) return file;

    await file.close();

    if (!present) await this.expire(request);
  }

  /** resolves to the earliest time it must look again at a request it leaves answered; a request it starts is looked at again when its handler settles. */
  private async read(pass: Pass): Promise<number | undefined> {
    let wake: number | undefined;
    const listed = new Set<string>();
    const previous = this.previous;
    const names = await files.readdir(join(this.directory, 'inbox'));
    pass.listed = Date.now();

    // under load each entry's file operations wait seconds on the threadpool, so a pass reads its entries together
    const entries = await Promise.allSettled(
      names.map(async (name) => {
        const at = await this.entry(name, listed, pass, previous);

        if (at !== undefined) wake = Math.min(wake ?? Infinity, at);
      }),
    );

    for (const id of this.known.keys())
      if (!listed.has(id)) this.known.delete(id);

    for (const entry of entries)
      if (entry.status === 'rejected') throw entry.reason;

    return wake;
  }

  /** starts or expires one inbox entry; resolves to when an answered request must be looked at again. */
  private async entry(
    name: string,
    listed: Set<string>,
    pass: Pass,
    previous: Pass | undefined,
  ): Promise<number | undefined> {
    if (this.closed || !name.endsWith('.json')) return;

    const parsed = idSchema.safeParse(name.slice(0, -5));

    if (!parsed.success) return;

    const id = parsed.data;
    listed.add(id);

    if (this.handling.has(id) || this.expiring.has(id)) return;

    let entry = this.known.get(id);

    if (!entry || 'rejected' in entry) {
      const path = join(this.directory, 'inbox', name);

      const hasReply = () =>
        files
          .access(join(this.directory, 'replies', name))
          .then(() => true, missing);

      const [answered, listedFile] = await Promise.all([
        hasReply(),
        // the temporary file's birth time includes the client's write before the rename
        files.lstat(path).then(observed, missing),
      ]);

      if (!listedFile) return;

      // clients only rename a new file into place or touch its times, so identity alone tells a replacement
      if (entry && answered && sameFile(entry.rejected, listedFile.file))
        return;

      const checked = Date.now();

      const loaded = await this.envelope(
        path,
        id,
        entry ? undefined : listedFile,
      );

      if (!loaded) return;

      // the old reply can disappear during the read and the open file can outlive its name
      const replied = entry ? await hasReply() : answered;

      // act only on the file this read opened, which a rename may have replaced
      if (
        (entry || !('request' in loaded)) &&
        !sameFile(loaded.file, await files.lstat(path).catch(missing))
      )
        return;

      if (!('request' in loaded)) {
        if (!replied)
          await this.reply(id, { kind: 'error', message: loaded.message });

        this.known.set(id, { rejected: loaded.file });

        return;
      }

      const { created } = loaded;

      entry = {
        request: loaded.request,
        answered: !!replied,
        exchange: {
          created,
          pass,
          ...(previous?.ended !== undefined &&
            previous.ended > created && { previous }),
          checked,
          read: Date.now(),
          loop: this.loop.before(created),
        },
      };

      this.known.set(id, entry);
    }

    const { request, exchange } = entry;

    if (!entry.answered) {
      const concurrent = this.concurrent?.(request) ?? false;

      if (concurrent === true || !this.busy.has(concurrent))
        this.start(id, request, exchange, concurrent);

      return;
    }

    const until = expiry(request) + (this.receipts.has(id) ? removalWindow : 0);

    if (Date.now() < until) return until;

    this.receipts.get(id)?.();
    this.expireAnswered(request);
  }

  private envelope(
    path: string,
    id: string,
    listed?: ReturnType<typeof observed>,
  ) {
    return readProtected(path, async (handle) => {
      const text = await readText(handle);
      let request: ControlRequest;

      try {
        request = controlRequestSchema.parse(JSON.parse(text));

        if (request.id !== id)
          throw new Error('Request id does not match its file.');

        if (request.version === 2 && !this.arbitrated)
          throw new Error('This mailbox does not take version 2 requests.');
      } catch (error) {
        return { message: errorMessage(error), file: await handle.stat() };
      }

      return { request, ...(listed ?? observed(await handle.stat())) };
    });
  }

  /** a stalled cleanup holds only its own entry, which stays known until it settles; a failure backs off like a failed read. */
  private expireAnswered(request: ControlRequest): void {
    const { id } = request;

    const expiring = this.expire(request)
      .then(
        () => {
          this.known.delete(id);
        },
        (error: unknown) => this.backOff(error),
      )
      .finally(() => this.expiring.delete(id));

    this.expiring.set(id, expiring);
  }

  private backOff(error: unknown): void {
    this.failed(error);
    this.backoff = true;
    clearTimeout(this.timer);
    this.schedule(Date.now() + interval);
  }

  /** a failed handler backs off like a failed read, and its entry is read from disk again; either way the inbox is read again once it settles. */
  private start(
    id: string,
    request: ControlRequest,
    exchange: Exchange,
    concurrent: boolean | string,
  ) {
    if (concurrent !== true) this.busy.add(concurrent);

    const handling = this.respond(id, request, exchange)
      .catch((error: unknown) => {
        this.known.delete(id);
        this.backOff(error);
      })
      .finally(() => {
        const entry = this.known.get(id);

        if (entry && 'answered' in entry) entry.answered = true;

        this.handling.delete(id);

        if (concurrent !== true) this.busy.delete(concurrent);

        this.poll('settled');
      });

    this.handling.set(id, handling);
  }

  private async respond(
    id: string,
    request: ControlRequest,
    exchange: Exchange,
  ): Promise<void> {
    let outcome: ControlOutcome | typeof notHandled;
    let taken: FileHandle | undefined;
    let published: Published | undefined;
    exchange.handled = Date.now();

    if (request.version === 2) {
      taken = await this.take(request);

      if (!taken) return;
    }

    try {
      // one reading of the clock decides a taken request, so a deadline passing in between can't turn not-handled into an error
      if (taken && Date.now() >= request.deadline) outcome = notHandled;
      else {
        if (!taken) checkDeadline(request.deadline);

        outcome = await this.handle(request, (callback) => {
          published = callback;
        });
      }
    } catch (error) {
      outcome =
        error instanceof NotHandled && request.version === 2
          ? notHandled
          : { kind: 'error', message: errorMessage(error) };
    }

    exchange.settled = Date.now();

    if (Date.now() >= expiry(request)) {
      published?.(undefined);
      this.slow?.(controlTiming(exchange, request, 'expired'));
      await taken?.close();
      await this.expire(request);

      return;
    }

    try {
      await this.reply(id, outcome, taken, exchange, (written) => {
        if (!published) return;

        if (outcome.kind === 'not-handled') published(undefined);
        // a late callback can follow a client read that validated and unlinked before the deadline
        else if (
          request.version === 1 &&
          outcome.kind === 'familiar-registered' &&
          outcome.owned
        )
          this.awaitReceipt(request, outcome, published);
        else if (written >= expiry(request)) published(undefined);
        else published(outcome);
      });
    } finally {
      if (exchange.written === undefined) published?.(undefined);
    }

    if (exchange.synced! - exchange.created >= slowExchange)
      this.slow?.(controlTiming(exchange, request, 'replied'));
  }

  /** only the v1 client removes its inbox entry before host expiry, after validating the reply. */
  private awaitReceipt(
    request: ControlRequest,
    outcome: ControlOutcome,
    publish: Published,
  ) {
    if (this.closed) return publish(undefined);

    const { id, deadline } = request;
    const cutoff = deadline + removalWindow;
    const inbox = join(this.directory, 'inbox', `${id}.json`);
    let retry: NodeJS.Timeout | undefined;
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, Math.max(0, cutoff - Date.now())).unref();

    const finish = (accepted: boolean) => {
      if (this.receipts.get(id) !== cancel) return;

      this.receipts.delete(id);
      clearTimeout(timer);
      clearTimeout(retry);
      publish(accepted && Date.now() < cutoff ? outcome : undefined);
    };

    const check = async () => {
      try {
        await files.lstat(inbox);
      } catch (error) {
        finish((error as NodeJS.ErrnoException).code === 'ENOENT');

        return;
      }

      if (this.receipts.get(id) === cancel)
        retry = setTimeout(() => void check(), 25).unref();
    };

    this.receipts.set(id, cancel);
    void check();
  }

  private async reply(
    id: string,
    outcome: ControlOutcome | typeof notHandled,
    taken?: FileHandle,
    exchange?: Exchange,
    written?: (time: number) => void,
  ): Promise<void> {
    const file =
      taken ??
      (await createExclusive(join(this.directory, 'replies', `${id}.json`)));

    try {
      // the final newline marks a complete reply while clients can observe a partial write.
      await file.writeFile(`${JSON.stringify({ ...outcome, id })}\n`);

      if (exchange) {
        exchange.written = Date.now();
        written?.(exchange.written);
      }

      await file.sync();

      if (exchange) exchange.synced = Date.now();
    } finally {
      await file.close();
    }
  }
}
