import { once } from 'node:events';
import { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import timers from 'node:timers/promises';

const inbox = join(
  process.argv[process.argv.indexOf('--control-dir') + 1],
  'inbox',
);

const rename = files.rename;
const lutimes = files.lutimes;
let posted;
// the request still awaiting its reply when the signal arrived
let pending;

files.rename = async (from, to) => {
  await rename(from, to);

  if (dirname(to) !== inbox) return;

  posted = to;
  process.stderr.write('posted\n');
};

files.lutimes = async (path, ...times) => {
  // a touch already under way when the signal arrived doesn't count
  const renotifies = path === pending;
  await lutimes(path, ...times);

  if (!renotifies) return;

  pending = undefined;
  process.stderr.write('renotified\n');
};

// hold only the selection loop's pause. the host and each waiting helper advance past the first request together.
const delay = timers.setTimeout;
const now = Date.now;
let observed;
let skipped = 0;

timers.setTimeout = async (ms, value, options) => {
  const signal = options?.signal;

  if (ms !== 1000 || !signal) return delay(ms, value, options);

  if (!observed) {
    observed = true;

    signal.addEventListener('abort', () => {
      pending = posted;
      process.stderr.write('stopped\n');
    });
  }

  const next = once(process.stdin, 'data', { signal });
  process.stdin.resume();
  process.stderr.write('waiting\n');

  try {
    const [step] = await next;
    skipped += Number(step);
    Date.now = () => now() + skipped;
  } finally {
    process.stdin.pause();
  }
};

syncBuiltinESMExports();
