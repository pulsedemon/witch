import { ChildProcess, execFileSync } from 'node:child_process';
import {
  appendFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Readable } from 'node:stream';

export function identity(pid: number) {
  const started = execFileSync(
    '/bin/ps',
    ['-p', String(pid), '-o', 'lstart='],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LC_ALL: process.platform === 'linux' ? 'C.UTF-8' : undefined,
        LC_TIME: 'C',
        LC_NUMERIC: 'C',
        TZ: 'UTC',
      },
    },
  ).trim();

  return { pid, started };
}

export function publish(file: string, value: unknown): void {
  writeFileSync(file + '.tmp', JSON.stringify(value));
  renameSync(file + '.tmp', file);
}

interface ControlResponse {
  type: string;
  response?: {
    subtype?: unknown;
    request_id?: unknown;
    response?: { applied?: { model?: unknown; effort?: unknown } };
  };
}

// a settings reply carries raw per-source settings; keep only what identifies the applied effort.
// an unparsed line, such as a reply cut off at exit, keeps only its length and still fails the live check's stream parse
function redact(line: string): string {
  try {
    const frame = JSON.parse(line) as ControlResponse;

    if (frame.type !== 'control_response') return line;

    const { subtype, request_id, response } = frame.response ?? {};
    const applied = response?.applied;

    return JSON.stringify({
      type: frame.type,
      response: {
        subtype,
        request_id,
        ...(applied && {
          response: {
            applied: { model: applied.model, effort: applied.effort },
          },
        }),
      },
    });
  } catch {
    return 'unparsed stdout, ' + line.length + ' characters';
  }
}

/** appends each line of a native stream-json stdout to `file`, redacted. */
export function recordStdout(stdout: Readable, file: string): void {
  let partial = '';

  stdout.on('data', (chunk: Buffer) => {
    const lines = (partial + chunk.toString()).split('\n');
    partial = lines.pop() ?? '';

    for (const line of lines) appendFileSync(file, redact(line) + '\n');
  });

  // the wrapper can destroy stdout without an end
  stdout.once('close', () => {
    if (partial) appendFileSync(file, redact(partial));
  });
}

/** Node's internal launch step, which @types/node doesn't declare. */
interface Launch {
  spawn(this: ChildProcess, options: { file: string }): unknown;
}

const launch = ChildProcess.prototype as ChildProcess & Launch;
const original = launch.spawn;

launch.spawn = function (options) {
  const result = original.call(this, options);
  const audit = process.env.WITCH_REVIEW_AUDIT;

  if (
    audit &&
    this.pid !== undefined &&
    this.stdout &&
    isAbsolute(options.file) &&
    realpathSync.native(options.file) === process.env.WITCH_REVIEW_EXECUTABLE
  ) {
    publish(audit + '.processes.json', {
      child: identity(this.pid),
      wrapper: identity(process.pid),
    });

    recordStdout(this.stdout, audit + '.jsonl');

    this.once('exit', (code, signal) =>
      publish(audit + '.exit.json', { code, signal }),
    );
  }

  return result;
};
