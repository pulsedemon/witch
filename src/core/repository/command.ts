import { execFile, spawn } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import type { Duplex, Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  NativeStopTimeout,
  running,
  signalGroup,
  stopDeadline,
  stopOptions,
} from '../../agents/shutdown.js';
import { membershipQuery, processTable } from '../../persistence/process.js';
import { lockGuard, orphanLauncher } from './lock-guard.js';
import type { Run } from './repository.js';

const execute = promisify(execFile);
/** guard launchers that have not exited yet. */
const launching = new Set<Promise<void>>();

/**
 * waits until every guard launcher has exited, and throws after `timeout` ms. a launcher still running when `/restart`
 * calls `execve` is never reaped by the replacement, which leaves it a zombie, so the restart must not go on.
 */
export async function reapLaunchers(timeout = 5000): Promise<void> {
  const expired = new AbortController();

  const deadline = delay(timeout, false, { signal: expired.signal }).catch(
    () => true,
  );

  // a launcher can start while an earlier batch exits, so the live set is read again after each batch
  while (launching.size) {
    const exited = await Promise.race([
      Promise.all([...launching]).then(() => true),
      deadline.then(() => false),
    ]);

    if (!exited) {
      expired.abort();

      throw new Error(`A guard launcher did not exit within ${timeout} ms.`);
    }
  }

  expired.abort();
}

type CommandInput = (stdin: Writable, stdout: Readable) => Promise<void>;

export async function runCommand(
  command: string,
  args: string[],
  options: Parameters<Run>[2],
  input?: CommandInput,
): ReturnType<Run> {
  if (options.signal || input || options.locks || options.release)
    return cancellable(
      command,
      args,
      options.signal ?? new AbortController().signal,
      options,
      input,
    );

  try {
    return await execute(command, args, {
      ...options,
      killSignal: options.killSignal ?? 'SIGKILL',
    });
  } catch (error) {
    const failure = error as ExecFileException;

    if (failure.killed === true)
      failure.message = `Timed out after ${options.timeout} ms: ${failure.message}`;

    throw error;
  }
}

/** execFile cannot create a process group; cancellation must stop children before checkout changes resume. */
async function cancellable(
  command: string,
  args: string[],
  signal: AbortSignal,
  options: Parameters<Run>[2],
  input?: CommandInput,
): ReturnType<Run> {
  const { child, finished, interrupt } = cancellableProcess(
    command,
    args,
    signal,
    options,
    input ? 'input' : 'buffered',
  );

  const output = { stdout: '', stderr: '' };
  const limit = options.maxBuffer ?? 1 << 20;
  let failure: Error | undefined;

  for (const name of ['stdout', 'stderr'] as const) {
    let size = 0;
    const decoder = new StringDecoder('utf8');

    child[name]!.on('data', (chunk: Buffer) => {
      if (failure) return;

      size += chunk.length;

      if (size > limit) {
        failure = Object.assign(
          new Error(`${name} maxBuffer length exceeded`),
          {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          },
        );

        interrupt();
      } else output[name] += decoder.write(chunk);
    });

    child[name]!.once('end', () => (output[name] += decoder.end()));
  }

  let inputFailure: { reason: unknown } | undefined;

  if (input) child.stdin!.on('error', () => {});

  const sent = input?.(child.stdin!, child.stdout!)
    .catch((reason: unknown) => {
      inputFailure = { reason };
    })
    .finally(() => child.stdin!.end());

  const { result, timedOut, stopped, error } = await finished;
  const failed = error ?? failure;

  if (failed) throw Object.assign(failed, output);

  if (result.code !== 0 || timedOut)
    throw Object.assign(
      new Error(
        `${timedOut ? `Timed out after ${options.timeout} ms: ` : ''}Command failed: ${[command, ...args].join(' ')}\n${output.stderr}`,
      ),
      {
        ...result,
        ...output,
        killed: stopped,
      },
    );

  await sent;

  if (inputFailure) throw inputFailure.reason;

  return output;
}

export function streamCommand(
  command: string,
  args: string[],
  options: Parameters<Run>[2] & { signal: AbortSignal },
) {
  const { child, finished, cancel } = cancellableProcess(
    command,
    args,
    options.signal,
    options,
    'streaming',
  );

  let diagnostic = '';

  child.stderr!.on('data', (chunk: Buffer) => {
    diagnostic = (diagnostic + chunk.toString()).slice(-4096);
  });

  let closed = false;
  let abandoned = false;

  const checked = finished
    .then(({ result, timedOut, error }) => {
      if (error) throw error;

      if (timedOut)
        throw new Error(
          `Timed out after ${options.timeout} ms: ${command} ${args.join(' ')}`,
        );

      if (result.code !== 0 && !abandoned)
        throw new Error(
          `Command failed: ${command} ${args.join(' ')}\n${diagnostic.trim()}`,
        );
    })
    .finally(() => {
      closed = true;
    });

  void checked.catch(() => {});

  return {
    input: child.stdin!,
    output: child.stdout!,
    finished: checked,
    async close() {
      if (closed) return;

      abandoned = true;
      cancel();
      await checked;
    },
  };
}

function cancellableProcess(
  command: string,
  args: string[],
  signal: AbortSignal,
  options: Parameters<Run>[2],
  mode: 'buffered' | 'input' | 'streaming',
) {
  signal.throwIfAborted();
  // the guard alone signals and watches its group, and its `result` line confirms the group has stopped
  const guarded = mode === 'buffered' && !!options.locks?.length;
  const stopSignal = options.killSignal ?? 'SIGKILL';

  // the guard is a member of the group it signals, so it must survive the stop
  if (guarded && (stopSignal === 'SIGKILL' || stopSignal === 'SIGSTOP'))
    throw new Error(`A command holding locks can't stop with ${stopSignal}.`);

  // the command's preloads must not run in the guard, which would read its JSON argument as a script path, nor in the
  // Perl launcher, which a missing PERL5OPT module would stop. the guard restores NODE_OPTIONS, PERL5OPT and any
  // variable named like its envelope from WITCH_GUARD_ENV, off its command line. macOS strips DYLD_* variables when
  // the launcher starts, so those travel there too
  const { NODE_OPTIONS, PERL5OPT, WITCH_GUARD_ENV, ...rest } =
    options.env ?? process.env;

  const loader = Object.fromEntries(
    Object.entries(rest).filter(([name]) => name.startsWith('DYLD_')),
  );

  const guardEnv = {
    ...rest,
    WITCH_GUARD_ENV: JSON.stringify({
      NODE_OPTIONS,
      PERL5OPT,
      WITCH_GUARD_ENV,
      ...loader,
    }),
  };

  const descriptors = [
    ...(options.locks ?? []).map(({ fd }) => fd),
    ...(options.checkout ? [options.checkout.input] : []),
  ];

  const child = guarded
    ? spawn(
        '/usr/bin/perl',
        [
          '-e',
          orphanLauncher,
          process.execPath,
          lockGuard,
          JSON.stringify([
            membershipQuery,
            command,
            args,
            descriptors.length + 1,
            options.timeout,
            stopSignal,
          ]),
        ],
        {
          cwd: options.cwd,
          env: guardEnv,
          detached: true,
          // the fourth pipe carries stop names to the guard, and its pid and its command's exit, timeout and result back
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', ...descriptors],
        },
      )
    : spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: [mode === 'buffered' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });

  let error: Error | undefined;
  let stopped = false;
  let leaderExited = false;
  /** the report pipe closing. Witch also closes it at a release deadline, while the guard can still hold the locks. */
  let reportClosed = false;
  let reported: number | null = null;
  let timedOut = false;
  /** the command's group, until a signal finds it without a member, since an empty group's id can be reused. */
  let group = guarded ? undefined : child.pid;
  let watch: ReturnType<typeof setInterval> | undefined;
  let escalate: ReturnType<typeof setTimeout> | undefined;

  const signalOwned = (sent: NodeJS.Signals | 0) => {
    if (group === undefined || signalGroup(group, sent)) return;

    group = undefined;
    clearInterval(watch);
  };

  /** stops reading once a stopped command has exited, since a descendant outside the group can hold the pipes open. */
  const release = () => {
    if (
      !stopped ||
      (!leaderExited && (guarded ? !reportClosed : running(child)))
    )
      return;

    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  const interrupt = () => {
    stopped = true;
    signalOwned(stopSignal);

    if (guarded && (child.stdio[3] as Duplex).writable)
      (child.stdio[3] as Duplex).write(`${stopSignal}\n`);

    if (mode === 'input' && group !== undefined)
      escalate ??= setTimeout(() => signalOwned('SIGKILL'), 250);

    release();
  };

  /** signals again while stopped, since a member can fork during the stop. */
  const probe = () => signalOwned(stopped ? stopSignal : 0);
  signal.addEventListener('abort', interrupt, { once: true });

  const timer =
    options.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          interrupt();

          if (mode === 'streaming') expire(stopDeadline());
        }, options.timeout)
      : undefined;

  const exited = () => {
    probe();

    // members the command left behind can exit at any time
    if (group !== undefined) watch = setInterval(probe, 20);

    release();
  };

  child.once('exit', exited);

  const launched = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });

  if (guarded) {
    let partial = '';
    launching.add(launched);
    void launched.finally(() => launching.delete(launched));

    (child.stdio[3] as Readable)
      .on('error', () => {})
      .on('close', () => {
        reportClosed = true;
        release();
      })
      .setEncoding('utf8')
      .on('data', (text: string) => {
        const lines = (partial + text).split('\n');
        partial = lines.pop()!;

        for (const line of lines) {
          const result = /^result (\d+)$/.exec(line);

          if (result) reported = Number(result[1]);

          // the guard's own timer can stop the command before this one fires
          if (line === 'timed out') {
            timedOut = true;
            interrupt();
          }

          if (line === 'exited') {
            leaderExited = true;
            release();
          }
        }
      });
  }

  const overdue = Promise.withResolvers<never>();
  let overdueTimer: ReturnType<typeof setTimeout> | undefined;
  // a stop that carries a deadline gets the command's cleanup result or a timeout by then
  let cleanupDeadline = Infinity;

  const expire = (deadline: number) => {
    if (deadline >= cleanupDeadline) return;

    cleanupDeadline = deadline;
    clearTimeout(overdueTimer);

    overdueTimer = setTimeout(
      () => {
        if (mode === 'streaming' || guarded)
          for (const pipe of child.stdio) pipe?.destroy();

        // the guard holds the locks and enforces the timeout from here, so nothing of the command may keep Witch running
        if (guarded) {
          clearTimeout(timer);

          if (options.checkout) options.checkout.released = true;

          child.unref();
        }

        overdue.reject(new NativeStopTimeout());
      },
      Math.max(0, deadline - performance.now()),
    );
  };

  const stop = () => {
    const deadline =
      stopOptions(signal)?.deadline ??
      (mode === 'streaming' ? stopDeadline() : undefined);

    if (deadline !== undefined) expire(deadline);
  };

  signal.addEventListener('abort', stop, { once: true });

  const released = () => {
    const deadline = stopOptions(options.release)?.deadline;

    if (deadline !== undefined) expire(deadline);
  };

  if (options.release?.aborted) released();
  else options.release?.addEventListener('abort', released, { once: true });

  const settling = (async () => {
    const closed = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once('error', (failure) => {
        error = failure;
      });

      child.once('close', (code, signal) =>
        resolve(guarded ? { code: reported, signal: null } : { code, signal }),
      );
    });

    if (stopped) {
      // a catchable stop lets members finish what they deferred, so it waits for them; a stop deadline still releases the caller
      const deadline = stopSignal === 'SIGKILL' ? Date.now() + 3000 : Infinity;

      // the watch can forget the group during any of these waits
      const members = async () => {
        if (group === undefined) return false;

        // a slow listing under load must not fail the stop, so only a hung one is cut off
        const listing = await processTable({ timeout: 10_000 }).catch(
          (error: unknown) => {
            // a group a signal finds empty has stopped, whatever the listing did
            probe();

            if (group === undefined) return [];

            throw error;
          },
        );

        return listing.some(({ pgid, zombie }) => pgid === group && !zombie);
      };

      while (await members()) {
        if (Date.now() >= deadline)
          throw new Error(`Command process group ${group} did not stop`);

        await delay(20);
      }
    }

    return closed;
  })();

  // cleanup outlives a caller released at its deadline, so a late exit still releases the pipes
  void settling
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      clearTimeout(escalate);
      clearInterval(watch);
      signal.removeEventListener('abort', interrupt);
      child.off('exit', exited);
    });

  const finished = Promise.race([settling, overdue.promise])
    .then((result) => {
      signal.throwIfAborted();

      return { result, timedOut, stopped, error };
    })
    .finally(() => {
      clearTimeout(overdueTimer);
      signal.removeEventListener('abort', stop);
      options.release?.removeEventListener('abort', released);
    });

  return {
    child,
    finished,
    interrupt,
    cancel() {
      interrupt();
      expire(stopDeadline());
    },
  };
}
