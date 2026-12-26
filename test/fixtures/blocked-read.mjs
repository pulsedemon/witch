// holds a threadpool thread for the whole run: opening a FIFO with no writer blocks until the process ends.
// prompt history opens are held until the app restores the terminal on quit, then released a turn later, logging
// whether the finishing step had already started, which it may only do once the held append is written
import { appendFileSync, existsSync } from 'node:fs';
import files, { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import process from 'node:process';
import { setImmediate } from 'node:timers';

const { fifo, finishing, log } = JSON.parse(
  process.env.WITCH_TEST_BLOCKED_READ,
);

void readFile(fifo);
const restored = Promise.withResolvers();
const write = process.stdout.write.bind(process.stdout);
let resets = 0;

process.stdout.write = (chunk, ...rest) => {
  // part of `releaseMouse`, which the app writes as it unmounts and again as it restores; its module can't load here
  if (String(chunk).includes('\u001b[?1003l') && ++resets === 2)
    setImmediate(() => {
      appendFileSync(log, existsSync(finishing) ? 'finishing' : 'held');
      restored.resolve();
    });

  return write(chunk, ...rest);
};

const open = files.open;

files.open = async (path, ...rest) => {
  if (String(path).endsWith('/prompts.jsonl')) await restored.promise;

  return open(path, ...rest);
};

syncBuiltinESMExports();
