import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startupDeadlineMs } from '../../src/cli/familiar-run.js';
import { cliDeadlineHook } from './cli-deadline.js';

const clientSetup = `import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { OpencodeClient } = await import(new URL('./agents/opencode/client.js', pathToFileURL(process.argv[1])));
const client = OpencodeClient.prototype;
const trace = event => appendFileSync('opencode-startup', event + '\\n');`;

export async function opencodeHooks(
  root: string,
  options: {
    mode?: string;
    local?: boolean;
    processReport?: boolean;
  },
) {
  const preload: string[] = [];

  const addHook = async (name: string, source: string) => {
    const hook = join(root, `${name}.mjs`);
    await writeFile(hook, source);
    preload.push('--import', hook);
  };

  if (options.mode === 'reject-usage')
    preload.push(
      '--import',
      new URL('./reject-usage.mjs', import.meta.url).href,
    );

  if (options.local)
    preload.push('--import', new URL('./lm-studio.mjs', import.meta.url).href);

  if (options.processReport) {
    preload.push('--import', cliDeadlineHook('reply-validated'));

    await addHook(
      'process-report',
      `${clientSetup}
globalThis.familiarTrace = trace;
const { location } = client;
client.location = function (signal) {
  trace('request');
  return location.call(this, signal);
};
`,
    );
  }

  if (options.mode === 'spawn-error') {
    await addHook(
      'missing-cwd',
      `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (Array.isArray(args) && args.includes('serve')) options = { ...options, cwd: options.cwd + '/absent' };
  return spawn(command, args, options);
};
syncBuiltinESMExports();
`,
    );
  }

  if (options.mode?.startsWith('late-'))
    await addHook(
      'late-result',
      `${clientSetup}
const outcome = ${JSON.stringify(options.mode.slice('late-'.length))};
const expire = () => {
  const now = performance.now.bind(performance);
  performance.now = () => now() + 73000;
};
const { listen, prompt } = client;
client.listen = function (receive, ...args) {
  return listen.call(this, event => {
    if (event.type === 'session.execution.' + outcome) expire();
    receive(event);
  }, ...args);
};
client.prompt = async function (...args) {
  try {
    return await prompt.apply(this, args);
  } catch (error) {
    if (outcome === 'refused-prompt') expire();
    throw error;
  }
};
`,
    );

  const runTimeout = options.local && options.mode === 'hang';

  if (
    runTimeout ||
    options.mode === 'silent' ||
    options.mode === 'selection-session'
  ) {
    await writeFile(join(root, 'work', 'deadline-gate'), '');

    await addHook(
      'familiar-deadline',
      `import { watch } from 'node:fs';
const timeout = globalThis.setTimeout;
const cancel = globalThis.clearTimeout;
globalThis.setTimeout = (callback, milliseconds, ...rest) => {
  if (milliseconds !== ${runTimeout ? 73_000 : startupDeadlineMs}) return timeout(callback, milliseconds, ...rest);
  globalThis.setTimeout = timeout;
  const gate = watch('deadline-gate', { persistent: false }, () => {
    gate.close();
    callback(...rest);
  });
  globalThis.clearTimeout = (handle) => {
    if (handle !== gate) return cancel(handle);
    gate.close();
    globalThis.clearTimeout = cancel;
  };
  return gate;
};
`,
    );
  }

  if (options.mode?.startsWith('selection-')) {
    // order delivery at the wrapper. writes to the two server connections can arrive in either order
    await addHook(
      'selection',
      `${clientSetup}
import { setImmediate as nextTurn } from 'node:timers/promises';
const { listen, setModel, prompt } = client;
const mode = ${JSON.stringify(options.mode)};
const selection = Promise.withResolvers();
client.listen = function (receive, signal) {
  return listen.call(this, event => {
    if (event.type !== 'session.model.selected') return receive(event);
    selection.resolve(() => {
      trace('selection');
      receive(event);
      if (mode === 'selection-session') setImmediate(() => appendFileSync('deadline-gate', 'ready'));
    });
  }, signal);
};
client.setModel = async function (...args) {
  await setModel.apply(this, args);
  const deliver = await selection.promise;
  if (mode === 'selection-first') {
    deliver();
    await nextTurn();
  } else setImmediate(deliver);
  trace('response');
};
client.prompt = function (...args) {
  trace('prompt');
  return prompt.apply(this, args);
};
`,
    );
  }

  if (options.mode === 'stop-timeout') {
    // leave the server alive and expire each wait that terminateChild arms after signaling it
    await addHook(
      'stop-timeout',
      `import { ChildProcess } from 'node:child_process';
const { kill } = ChildProcess.prototype;
ChildProcess.prototype.kill = function (signal) {
  if (!this.spawnargs.includes('serve')) return kill.call(this, signal);
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, milliseconds, ...args) => {
    globalThis.setTimeout = timeout;
    return setImmediate(callback, ...args);
  };
  return true;
};
`,
    );
  }

  return preload;
}
