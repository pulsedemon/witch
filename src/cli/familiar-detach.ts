import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { familiarRunVariable } from '../agents/familiar-runtime.js';

/** where the runner sends its exit record, a pipe only its carrier reads. */
const exitDescriptor = 3;

/** starts the runner as a session leader and exits, so the runner's parent is gone before anything can stop its tree. */
const intermediate = `const [command, ...args] = process.argv.slice(1);
require('node:child_process').spawn(command, args, { detached: true, stdio: [0, 1, 2, ${exitDescriptor}] }).unref();`;

let runner: { run: string; carrier: number } | undefined;

/** the detached run this process is, which its carrier named. */
export function detachedRun(): { run: string; carrier: number } | undefined {
  return runner;
}

/** the id a wrapper registers under: the one its carrier put in its arguments, so Witch can match the two, or a new one. */
export function runId(): string {
  return runner?.run ?? randomUUID();
}

/**
 * runs this wrapper invocation again as a runner whose parent has exited and that leads its own session, so stopping the
 * command that carried it leaves it running, and resolves with the runner's exit code, or 1 when it ends without one.
 * forwards no signal: Witch decides what becomes of the runner of a carrier that was stopped.
 */
export async function carry(
  args: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const separator = args.indexOf('--');
  const at = separator < 0 ? args.length : separator;

  const child = spawn(
    process.execPath,
    [
      '-e',
      intermediate,
      process.execPath,
      ...process.execArgv,
      process.argv[1]!,
      ...args.slice(0, at),
      '--familiar-run',
      randomUUID(),
      '--familiar-carrier',
      String(process.pid),
      ...args.slice(at),
    ],
    { detached: true, stdio: ['inherit', 'inherit', 'inherit', 'pipe'] },
  );

  const records = createInterface({ input: child.stdio[3] as Readable });

  return new Promise<number>((resolve) => {
    child.once('error', () => resolve(1));

    // the first record decides, since anything the runner started can hold the pipe open after it
    records.once('line', (line) => {
      const code = /^exit (\d+)$/.exec(line);
      resolve(code ? Number(code[1]) : 1);
    });

    records.once('close', () => resolve(1));
  });
}

/** whether a write failed because nothing reads it any more: a closed pipe, or a terminal whose owner closed it. */
export const readerGone = ({ code }: NodeJS.ErrnoException) =>
  code === 'EPIPE' || code === 'EIO';

/** makes this process the runner its carrier named, whose readers can all be gone before it finishes. */
export function becomeRunner(run: string, carrier: number): void {
  runner = { run, carrier };
  // a child can outlive this runner before Witch sees its first process report
  process.env[familiarRunVariable] = run;

  for (const stream of [process.stdout, process.stderr])
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (!readerGone(error)) throw error;
    });

  process.once('exit', runnerExit);
}

let recorded = false;

/** tells the carrier the exit code once; a carrier that is gone reads nothing. */
export function runnerExit(code = Number(process.exitCode ?? 0)): void {
  if (!runner || recorded) return;

  recorded = true;

  try {
    writeSync(exitDescriptor, `exit ${code}\n`);
  } catch {
    // the carrier was stopped
  }
}
