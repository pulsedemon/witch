import process from 'node:process';
import childProcess from 'node:child_process';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { appendFile, open, readFile, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { clearInterval, setImmediate, setInterval } from 'node:timers';

const { fault, root, draftFile, checkout } = JSON.parse(
  process.env.WITCH_TEST_PLAN_REVIEW,
);

if (fault.startsWith('stalled-')) {
  const marker = join(
    root,
    fault === 'stalled-checkout' ? 'git-started' : 'directory-check-stalled',
  );

  if (fault !== 'stalled-checkout') {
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

    if (fault === 'stalled-receipt-open') {
      const opening = files.open;

      files.open = (path, ...args) => {
        if (!String(path).endsWith('/attempt.json'))
          return opening(path, ...args);

        writeFileSync(marker, 'yes');
        setInterval(() => {}, 1000);

        return new Promise(() => {});
      };
    }

    files.realpath = (path, ...args) => {
      if (path === brief) inputsRead = true;

      if (path === blocked && inputsRead && (!gate || existsSync(gate))) {
        writeFileSync(marker, 'yes');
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

  const timer = globalThis.setTimeout;

  globalThis.setTimeout = (callback, milliseconds, ...args) => {
    if (
      milliseconds !== 180_000 ||
      fault === 'stalled-draft-check' ||
      fault === 'stalled-receipt-check' ||
      fault === 'stalled-mailbox-stop'
    )
      return timer(callback, milliseconds, ...args);

    const startup = setInterval(() => {
      if (!existsSync(marker)) return;

      clearInterval(startup);
      callback(...args);
    }, 20);

    return startup;
  };
} else if (fault === 'unacknowledged-start') {
  const timer = globalThis.setTimeout;

  globalThis.setTimeout = (callback, milliseconds, ...args) =>
    timer(callback, milliseconds === 120_000 ? 1000 : milliseconds, ...args);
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
  Date.now = () => now() + (existsSync(timeout) ? 31000 : 0);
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
  } else if (fault === 'held-receipt-handle') {
    const { close, stat, sync } = prototype;
    const pending = new WeakMap();
    let held = false;

    prototype.sync = async function () {
      await sync.call(this);

      held ||= (
        await readFile(join(root, 'attempt.json'), 'utf8').catch(() => '')
      ).includes('"status":"completed"');
    };

    // a stat holds its handle until it settles, and close waits for it, as Node's binding does
    prototype.stat = function (options) {
      if (!held || !options?.bigint) return stat.call(this, options);

      // the pending native request keeps the process alive
      setInterval(() => {}, 1000);
      const stalled = new Promise(() => {});
      pending.set(this, stalled);

      return stalled;
    };

    prototype.close = async function () {
      await pending.get(this);

      return close.call(this);
    };
  } else if (fault === 'claude-retry-save') {
    const sync = prototype.sync;
    const receiptFile = join(root, 'attempt.json');

    // fails every receipt save until the fallback settlement writes its diagnostic
    prototype.sync = async function () {
      const [handle, receipt] = await Promise.all([
        this.stat(),
        stat(receiptFile).catch(() => undefined),
      ]);

      if (
        handle.ino === receipt?.ino &&
        !(await readFile(receiptFile, 'utf8')).includes(
          'Could not save the plan review receipt',
        )
      )
        throw new Error('Fixture receipt sync failed');

      await sync.call(this);
    };
  } else if (
    fault === 'draft-after-save' ||
    fault === 'missing-draft-and-write'
  ) {
    const sync = prototype.sync;
    const receiptFile = join(root, 'attempt.json');

    prototype.sync = async function () {
      const receipt = await readFile(receiptFile, 'utf8').catch(() => '');

      if (
        fault === 'missing-draft-and-write' &&
        receipt.includes('Could not reread the plan draft')
      )
        throw new Error('Fixture receipt sync failed');

      await sync.call(this);

      if (receipt.includes('"status":"completed"')) {
        prototype.sync = sync;
        await writeFile(draftFile, 'Edited during receipt sync');
      }
    };
  }
}
