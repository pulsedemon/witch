// preloads the CLI with a file request held in libuv's threadpool, chosen by `WITCH_TEST_BLOCKED_EXIT`; reads no stdio getter
import { appendFileSync } from 'node:fs';
import files, { open, readFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { descriptorPath } from './descriptor-path.ts';

// importing node:process would read the stdio getters, which make piped stdio nonblocking
const { process, URL } = globalThis;

const { log, fifo, mode, write, small } = JSON.parse(
  process.env.WITCH_TEST_BLOCKED_EXIT,
);

// the CLI's own children, such as a native Claude, must not load this
delete process.env.NODE_OPTIONS;
const record = (entry) => appendFileSync(log, `${JSON.stringify(entry)}\n`);
const { fcntlSync } = createRequire(import.meta.url)('fs-ext');
record({ flags: [0, 1, 2].map((fd) => fcntlSync(fd, 3)) });
process.on('beforeExit', () => record({ event: 'beforeExit' }));
process.on('exit', () => record({ event: 'exit' }));

// a FIFO with no writer blocks the open in a threadpool thread until the test or this fixture writes
const blockedRead = () =>
  void readFile(fifo).then(() => record({ read: true }));

const resources = process.getActiveResourcesInfo;
let checks = 0;
let seen;
/** runs at the finishing step's first pending check, before it reads the resources. */
let first = () => {};

process.getActiveResourcesInfo = () => {
  if (checks++ === 0) {
    first();

    if (write)
      for (const [stream, chunk] of [
        [process.stdout, 'o'],
        [process.stderr, 'e'],
      ])
        stream.write(chunk.repeat(write));

    // with the reader stopped, the pipe fills and the first write it can't take stays queued, below the high-water mark
    if (small) {
      let written = 0;

      while (process.stdout.writableLength === 0 && written < 1 << 20) {
        process.stdout.write('s'.repeat(1024));
        written += 1024;
      }

      record({
        queued: process.stdout.writableLength,
        needDrain: process.stdout.writableNeedDrain,
        written,
      });

      // the next read is the finishing step's drain after its settle window, which the test waits for before resuming the reader
      let owner = process.stdout;
      let length;

      while (
        !(length = Object.getOwnPropertyDescriptor(owner, 'writableLength'))
      )
        owner = Object.getPrototypeOf(owner);

      Object.defineProperty(process.stdout, 'writableLength', {
        configurable: true,
        get() {
          delete process.stdout.writableLength;
          record({ drain: true });

          return length.get.call(this);
        },
      });
    }
  }

  const names = resources.call(process);
  const requests = names.filter((name) => /^(FSReq|CloseReq)/.test(name));

  if (String(requests) !== String(seen)) record({ resources: requests });

  seen = requests;

  return names;
};

if (mode === 'read') blockedRead();
else if (mode === 'release') {
  blockedRead();

  first = () =>
    void open(fifo, 'w').then(async (handle) => {
      record({ released: true });
      await handle.close();
    });
} else if (mode === 'close') {
  // with UV_THREADPOOL_SIZE=1 a long pbkdf2 holds the only thread, so the close is the one file request and stays queued
  const { pbkdf2 } = await import('node:crypto');
  const handle = await open(new URL(import.meta.url), 'r');

  first = () => {
    pbkdf2('witch', 'salt', 2 ** 30, 64, 'sha512', () => {});
    void handle.close();
  };
} else if (mode === 'inbox' || mode === 'replies') {
  const rm = files.rm;

  files.rm = (path, ...rest) => {
    if (!String(path).includes(`/${mode}/`)) return rm(path, ...rest);

    record({ stalled: String(path) });

    return readFile(fifo).then(() => rm(path, ...rest));
  };
} else if (mode === 'publish' || mode === 'answer') {
  // a request's write or its reply's read; the CLI's `json.ts` imports `open` by name, which only a sync reaches
  const part = mode === 'publish' ? '/inbox/' : '/replies/';
  const hold = files.readFile;

  for (const name of ['open', 'readFile']) {
    const original = files[name];

    files[name] = (path, ...rest) => {
      const named = descriptorPath(String(path));

      if (!named.includes(part)) return original(path, ...rest);

      record({ stalled: named });

      return hold(fifo).then(() => original(path, ...rest));
    };
  }

  syncBuiltinESMExports();
}
