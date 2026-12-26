import { ChildProcess } from 'node:child_process';
import { readFileSync, watch, writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { mock } from 'node:test';
import { clearTimeout, setImmediate } from 'node:timers';
import { URL } from 'node:url';

const mode = process.env.WITCH_CODEX_FAMILIAR_FIXTURE;
const { searchParams } = new URL(import.meta.url);
// a fixture host's doorbell watch is replaced, so signal only after the whole request is visible.
const rename = files.rename;

files.rename = async (from, to) => {
  await rename(from, to);

  if (dirname(to) === join(process.cwd(), 'control/inbox'))
    process.send('posted');
};

syncBuiltinESMExports();

if (searchParams.has('heartbeat')) {
  mock.timers.enable({ apis: ['setInterval'] });
  process.on('SIGUSR2', () => mock.timers.tick(2000));
}

if (searchParams.has('startup')) {
  const deadline = Number(searchParams.get('startup'));
  const window = Number(searchParams.get('window'));
  const now = Date.now;
  let offset = 0;

  if (mode === 'gated-completion') Date.now = () => now() + offset;

  const timeout = globalThis.setTimeout;

  globalThis.setTimeout = (callback, milliseconds, ...rest) => {
    const gate = timeout(callback, milliseconds, ...rest);

    if (milliseconds !== deadline) return gate;

    const fire = () => {
      if (gate._destroyed) return;

      clearTimeout(gate);
      callback(...rest);
      writeFileSync('startup-deadline-fired', '');
    };

    if (mode === 'stalled-control') {
      const realpath = files.realpath;

      files.realpath = (path, ...args) => {
        if (path !== join(process.cwd(), 'control'))
          return realpath(path, ...args);

        setImmediate(fire);

        return new Promise(() => {});
      };

      syncBuiltinESMExports();
    } else if (searchParams.has('stdin')) {
      setImmediate(() => {
        if (process.stdin.readableEncoding === 'utf8') fire();
      });
    } else {
      const marker = 'startup-stalled';
      writeFileSync(marker, 'pending');

      const check = () => {
        if (readFileSync(marker, 'utf8') !== '') return;

        watcher.close();
        offset = window;
        fire();
        writeFileSync(marker, 'checked');
      };

      const watcher = watch(marker, { persistent: false }, check);
      check();
    }

    return gate;
  };
}

if (mode === 'write-failure' || mode === 'stop-checkpoint') {
  const open = files.open;

  files.open = async (...args) => {
    const file = await open(...args);

    if (args[0] !== join(process.cwd(), 'report.txt')) return file;

    const write = file.write.bind(file);

    file.write = async (...args) => {
      if (mode === 'write-failure')
        throw Object.assign(new Error('Report write failed: ENOSPC'), {
          code: 'ENOSPC',
        });

      file.write = write;
      process.emit('SIGTERM', 'SIGTERM');

      return write(...args);
    };

    return file;
  };

  syncBuiltinESMExports();
} else if (mode === 'stop-approval') {
  const read = files.readFile;

  files.readFile = async (...args) => {
    const reply = await read(...args);

    if (!String(reply).includes('"familiar-response"')) return reply;

    process.emit('SIGTERM', 'SIGTERM');

    return new Promise(() => {});
  };
} else if (mode === 'question-during') {
  const spawn = ChildProcess.prototype.spawn;

  ChildProcess.prototype.spawn = function (...args) {
    const result = spawn.apply(this, args);

    if (this.spawnfile === process.env.WITCH_CODEX_EXECUTABLE)
      this.once('close', () => process.stdout.write('native closed\n'));

    return result;
  };
} else if (mode === 'ignore-term') {
  const kill = ChildProcess.prototype.kill;

  ChildProcess.prototype.kill = function (signal) {
    const sent = kill.call(this, signal);

    if (sent && signal === 'SIGTERM') {
      // expire only the grace timer armed immediately after the real SIGTERM.
      const schedule = globalThis.setTimeout;

      globalThis.setTimeout = (callback, _ms, ...args) => {
        globalThis.setTimeout = schedule;

        return setImmediate(callback, ...args);
      };
    }

    return sent;
  };
}
