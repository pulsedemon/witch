import process from 'node:process';
import { performance } from 'node:perf_hooks';
import childProcess from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  watch,
} from 'node:fs';
import files from 'node:fs/promises';
import { appendFile, open, readFile, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setImmediate, setInterval } from 'node:timers';
import timers from 'node:timers/promises';
import {
  marker as nativeMarker,
  watchMarkerWrites,
} from './native-markers.mjs';

const { fault, root, draftFile, checkout, replaceOnRead, blockLock } =
  JSON.parse(process.env.WITCH_TEST_PLAN_REVIEW);

/** more than a pipe buffer holds, so the output stays queued until the test reads it. */
const backpressured = 1024 * 1024;
const stalled = Promise.withResolvers();
const schedule = globalThis.setTimeout;
const cancel = globalThis.clearTimeout;
const held = new Set();

function after(gate, callback) {
  const handle = {};
  held.add(handle);

  void gate.then(() => {
    if (held.delete(handle)) callback();
  });

  return handle;
}

globalThis.clearTimeout = (timer) => {
  if (!held.delete(timer)) cancel(timer);
};

// the preload marks the specific beforeDeadline call. other native shutdown timers keep their own clocks
let checking = false;

globalThis.reviewDeadline = (deadline) => {
  checking = true;

  return deadline;
};

globalThis.setTimeout = (callback, ms, ...args) => {
  if (checking) {
    checking = false;

    return after(stalled.promise, () => callback(...args));
  }

  if (
    ms === 180_000 &&
    fault.startsWith('stalled-') &&
    !fault.startsWith('stalled-draft-check') &&
    fault !== 'stalled-receipt-check' &&
    fault !== 'stalled-mailbox-stop'
  )
    return after(stalled.promise, () => callback(...args));

  if (ms === 120_000 && fault === 'unacknowledged-start')
    return after(stalled.promise, () => callback(...args));

  return schedule(callback, ms, ...args);
};

if (replaceOnRead) {
  // Wrap the scripted studio response so the checkout changes during the selected list request.
  const request = globalThis.fetch;
  let reads = 0;

  globalThis.fetch = async (input, init) => {
    const reply = await request(input, init);

    if (
      String(input) === 'http://127.0.0.1:1234/api/v1/models' &&
      ++reads === replaceOnRead
    ) {
      await files.rename(checkout, `${checkout}-admitted`);
      await files.mkdir(checkout);
    }

    return reply;
  };
} else if (blockLock) {
  const fifo = join(root, 'blocked');
  const opening = files.open;

  files.open = (path, ...args) => {
    if (!/\/lmstudio-[a-f0-9]+\.lock$/.test(String(path)))
      return opening(path, ...args);

    const pending = readFile(fifo);
    writeFileSync(join(root, 'directory-check-stalled'), 'yes');

    return pending.then(() => opening(path, ...args));
  };

  syncBuiltinESMExports();
  // Advance the file settlement window at the first pending check.
  const resources = process.getActiveResourcesInfo;

  process.getActiveResourcesInfo = () => {
    process.getActiveResourcesInfo = resources;
    const now = performance.now.bind(performance);
    performance.now = () => now() + 1000;

    writeFileSync(
      join(root, 'stdin-state'),
      process.stdin.destroyed ? 'closed' : 'open',
    );

    return resources.call(process);
  };

  // A failed execve must leave the test able to report the failure.
  process.on('exit', () => {
    writeFileSync(join(root, 'exit-ran'), 'yes');
    closeSync(openSync(fifo, 'r+'));
  });
} else if (fault === 'unacknowledged-start') {
  // Codex appends to this inode before renaming prompt.json, whose directory event can be lost.
  const prompts = join(checkout, 'prompts.jsonl');
  writeFileSync(prompts, '');

  const received = watch(prompts, { persistent: false }, () => {
    if (!readFileSync(prompts, 'utf8').endsWith('\n')) return;

    received.close();
    stalled.resolve();
  });
} else if (fault === 'send-deadline') {
  watchMarkerWrites();

  globalThis.sendDeadline = (callback) =>
    after(nativeMarker('launched.json'), () => {
      callback();
      writeFileSync('send-deadline-fired', 'yes');
      writeFileSync('release', 'yes', { flag: 'r+' });
    });
} else if (fault.startsWith('stalled-')) {
  process.on('exit', () => writeFileSync(join(root, 'exit-ran'), 'yes'));

  const marker = join(
    root,
    fault === 'stalled-checkout' ? 'git-started' : 'directory-check-stalled',
  );

  if (fault === 'stalled-checkout') {
    const started = watch(marker, () => {
      if (!readFileSync(marker, 'utf8').trim()) return;

      started.close();
      stalled.resolve();
    });
  } else {
    const realpath = files.realpath;
    const checkingReceipt = fault === 'stalled-receipt-check';
    const brief = join(root, 'brief.md');

    const blocked = checkingReceipt
      ? join(root, 'attempt.json')
      : fault === 'stalled-mailbox' || fault === 'stalled-mailbox-stop'
        ? join(root, 'control', 'familiars')
        : fault === 'stalled-draft-read'
          ? draftFile
          : fault === 'stalled-brief-read'
            ? brief
            : checkout;

    const gate = [
      'stalled-initial-check',
      'stalled-mailbox',
      'stalled-mailbox-stop',
      'stalled-draft-read',
      'stalled-brief-read',
      'stalled-verify',
    ].includes(fault)
      ? undefined
      : join(
          checkout,
          fault === 'stalled-final-check' ? 'connect.json' : 'prompt.json',
        );

    // the checkout lookup after the brief read is the final directory check
    let inputsRead = fault !== 'stalled-verify';
    const fifo = join(root, 'blocked');

    const nativeStall =
      fault === 'stalled-draft-check-native' ||
      fault === 'stalled-draft-check-unreplaced';

    if (fault.startsWith('stalled-draft-check-')) {
      const delay = timers.setTimeout;

      timers.setTimeout = (ms, ...args) =>
        ms === 10 ? timers.setImmediate() : delay(ms, ...args);
    }

    const backpressure = () => {
      process.stdout.write('o'.repeat(backpressured));
      process.stderr.write('e'.repeat(backpressured));
    };

    // without replacement the finishing step makes no pending check, so the output goes out with the stall
    if (fault === 'stalled-draft-check-unreplaced') process.execve = undefined;
    else if (fault.startsWith('stalled-draft-check-')) {
      const resources = process.getActiveResourcesInfo;
      const late = fault === 'stalled-draft-check-late';
      let written = false;

      // output written at a pending check is what the finishing step's second wait drains
      process.getActiveResourcesInfo = () => {
        const names = resources.call(process);

        // a late read starts at the check that ends the settle window, so only the final check can find it
        if (
          !written &&
          !(late && names.some((name) => /^(FSReq|CloseReq)/.test(name)))
        ) {
          written = true;

          if (late) void readFile(fifo);
          else {
            // the FIFO stays blocked for the entire file settlement window
            const now = performance.now.bind(performance);
            performance.now = () => now() + 1000;
          }

          backpressure();
        }

        return names;
      };
    }

    if (fault === 'stalled-receipt-open') {
      const opening = files.open;

      files.open = (path, ...args) => {
        if (!String(path).endsWith('/attempt.json'))
          return opening(path, ...args);

        writeFileSync(marker, 'yes');
        stalled.resolve();
        setInterval(() => {}, 1000);

        return new Promise(() => {});
      };
    }

    files.realpath = (path, ...args) => {
      if (path === brief) inputsRead = true;

      if (path === blocked && inputsRead && (!gate || existsSync(gate))) {
        // The pending native read can force execve, which requires an open stdin.
        writeFileSync(
          marker,
          fault.startsWith('stalled-draft-check-') && process.stdin.destroyed
            ? 'closed'
            : 'yes',
        );

        stalled.resolve();

        if (fault === 'stalled-draft-check-unreplaced') backpressure();

        // a FIFO with no writer holds this read in libuv's threadpool
        if (nativeStall)
          return readFile(fifo).then(() => realpath(path, ...args));

        // a stalled native lookup keeps the process alive
        setInterval(() => {}, 1000);

        return new Promise(() => {});
      }

      return realpath(path, ...args);
    };

    syncBuiltinESMExports();
  }

  // the fixture marks its own start only once it runs, after a wrapper that failed at once may have exited
  if (process.argv.includes('--familiar-claude')) {
    const claude = realpathSync.native(process.env.WITCH_CLAUDE_EXECUTABLE);
    const spawn = childProcess.spawn;

    childProcess.spawn = (file, ...args) => {
      if (file === claude) writeFileSync(join(root, 'native-spawned'), 'yes');

      return spawn(file, ...args);
    };

    syncBuiltinESMExports();
  }
} else if (fault === 'held-receipt-handle') {
  const opening = files.open;
  const pending = new Promise(() => {});
  let writer;
  let verifying;

  files.open = async (path, ...args) => {
    const file = await opening(path, ...args);

    if (!String(path).endsWith('/attempt.json')) return file;

    const { close, stat, sync } = file;

    file.sync = async () => {
      await sync.call(file);
      writer = file;
    };

    file.stat = (options) => {
      if (!writer || !options?.bigint) return stat.call(file, options);

      verifying = file;
      // a pending native request keeps the process alive
      setInterval(() => {}, 1000);
      stalled.resolve();

      return pending;
    };

    // Node installs close on each handle. only the handle with the stalled stat must wait.
    file.close = async () => {
      if (file === verifying) await pending;

      await close.call(file);

      if (file === writer && verifying)
        writeFileSync(join(root, 'receipt-writer-closed'), 'yes');
    };

    return file;
  };

  syncBuiltinESMExports();
} else if (fault === 'stop-at-check' || fault === 'stop-at-publication') {
  process.on('SIGTERM', () =>
    setImmediate(() => writeFileSync(join(root, 'stop-observed'), 'yes')),
  );
} else if (
  fault === 'lost-report' ||
  fault === 'lost-after-stage' ||
  fault === 'missing-draft-and-reply' ||
  fault === 'receipt-conflict-and-reply'
) {
  const now = Date.now;
  const timeout = join(root, 'mail-timeout');
  Date.now = () => now() + (existsSync(timeout) ? 91000 : 0);
} else {
  const handle = await open(draftFile);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();

  if (fault === 'grow-on-read') {
    const read = prototype.read;

    prototype.read = async function (...args) {
      prototype.read = read;
      await appendFile(draftFile, 'X');

      return read.apply(this, args);
    };
  } else if (
    fault === 'claude-retry-save' ||
    fault === 'draft-after-save' ||
    fault === 'missing-draft-and-write'
  ) {
    const sync = prototype.sync;
    const receiptFile = join(root, 'attempt.json');

    prototype.sync = async function () {
      const [handle, named] = await Promise.all([
        this.stat(),
        stat(receiptFile).catch(() => undefined),
      ]);

      // the mailbox syncs its requests through this prototype too
      if (handle.ino !== named?.ino || handle.dev !== named.dev)
        return sync.call(this);

      const receipt = await readFile(receiptFile, 'utf8');

      const fail =
        fault === 'claude-retry-save'
          ? !receipt.includes('Could not save the plan review receipt')
          : fault === 'missing-draft-and-write' &&
            receipt.includes('Could not reread the plan draft');

      if (fail) throw new Error('Fixture receipt sync failed');

      await sync.call(this);

      if (
        fault === 'draft-after-save' &&
        receipt.includes('"status":"completed"')
      ) {
        prototype.sync = sync;
        await writeFile(draftFile, 'Edited during receipt sync');
      }
    };
  }
}
