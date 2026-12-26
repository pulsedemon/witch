import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify, stripVTControlCharacters } from 'node:util';
import { shellWords } from '../src/agents/tool-title.js';
import { StateStore } from '../src/persistence/store.js';
import { quote } from '../src/shell.js';
import { writeMarker } from '../test/fixtures/codex-markers.js';
import { written } from '../test/fixtures/within.js';

const execute = promisify(execFile);
const fixture = resolve(import.meta.dirname, '../test/fixtures');

const preload = new URL('../test/fixtures/package-probe.mjs', import.meta.url)
  .href;

function checkGuard(runtime: string, home: string) {
  execFileSync(
    runtime,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { subscribe } from 'node:diagnostics_channel';
    import { constants } from 'node:fs';
    import { runCommand } from './core/repository/command.js';
    import { openLocked, tryOpenLocked } from './persistence/lock.js';

    let launcher;
    subscribe('tracing:child_process.spawn:start', ({ process: child }) => {
      if (child.spawnfile === process.execPath) launcher = child;
    });
    const path = process.argv[1];
    const lock = await openLocked(path, constants.O_CREAT | constants.O_RDWR);
    const { stdout } = await runCommand('/usr/bin/printf', ['%s', 'guarded'], {
      cwd: process.env.HOME, timeout: 15000, killSignal: 'SIGTERM', locks: [lock]
    });
    assert.equal(stdout, 'guarded');
    assert.equal(launcher?.exitCode, 0);
    await lock.close();
    const again = await tryOpenLocked(path, constants.O_RDWR);
    assert.ok(again);
    await again.close();
  `,
      join(home, 'guard.lock'),
    ],
    { cwd: dirname(runtime), env: { HOME: home, PATH: '/usr/bin:/bin' } },
  );
}

async function checkCommands(
  cwd: string,
  env: NodeJS.ProcessEnv,
  runtime: string,
  entry: string,
  signal: AbortSignal,
) {
  const context = JSON.parse(await readFile(join(cwd, 'context.json'), 'utf8'));

  const lines: string[] = context.items.flatMap(
    (item: { content: { text: string }[] }) =>
      item.content.flatMap((part) => part.text.split('\n')),
  );

  function prefix(label: string) {
    const line = lines.find((line) => line.includes(label));
    assert.ok(line, label);
    const parsed = shellWords(line.slice(line.indexOf(label) + label.length));
    assert.ok(parsed && !parsed.rest.trim());
    assert.ok(parsed.words.includes('--control-conversation'));

    assert.equal(
      parsed.words[parsed.words.indexOf('--control-conversation') + 1],
      'probe',
    );

    return parsed.words;
  }

  const control = prefix('Control command: ');
  const familiar = prefix('using this familiar prefix: ');

  assert.deepEqual(control.slice(0, 4), [
    'env',
    'WITCH_CONTROL_PROTOCOL=2',
    runtime,
    entry,
  ]);

  assert.deepEqual(familiar.slice(0, 2), [runtime, entry]);

  const peers = await execute(
    '/usr/bin/env',
    [...control.slice(1), '--peers', '--json'],
    { cwd, env, signal },
  );

  assert.equal(JSON.parse(peers.stdout).kind, 'peers');
  const claude = join(cwd, 'claude');
  const report = join(cwd, 'report.txt');

  await writeFile(
    claude,
    `#!/bin/sh\nexec ${quote(runtime)} ${quote(join(fixture, 'claude-task.mjs'))} "$@"\n`,
    { mode: 0o755 },
  );

  await writeFile(join(cwd, 'review-reply.txt'), 'fixture report');

  const args = [
    ...familiar.slice(1),
    '--familiar-claude',
    'check',
    '--report-file',
    report,
    '--',
    '--model',
    'requested-alias',
    '--effort',
    'high',
    '--permission-prompts',
    'none',
  ];

  const result = execute(runtime, args, {
    cwd,
    env: {
      ...env,
      WITCH_CLAUDE_EXECUTABLE: claude,
      WITCH_FAMILIAR_FIXTURE: 'success',
    },
    signal,
  });

  const wrapper = result.child;
  wrapper.stdin!.end('check');
  const output = createInterface({ input: wrapper.stdout! });
  const params = { threadId: 'native-thread', turnId: 'turn-1' };

  const item = {
    type: 'commandExecution',
    id: 'check',
    processId: String(wrapper.pid),
    command: [runtime, ...args].map(quote).join(' '),
    cwd,
    status: 'inProgress',
    source: 'unifiedExecStartup',
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
  };

  // replay the wrapper's registration marker through the native command stream.
  const register = async () => {
    for await (const line of output) {
      if (!line.startsWith('WITCH_FAMILIAR ')) continue;

      await writeMarker(cwd, 'events-1.json', [
        { method: 'item/started', params: { ...params, item } },
        {
          method: 'item/commandExecution/outputDelta',
          params: { ...params, itemId: item.id, delta: line + '\n' },
        },
      ]);

      return;
    }

    assert.fail('No registration marker');
  };

  await Promise.all([result, register()]);
  assert.equal((await readFile(report, 'utf8')).trim(), 'fixture report');

  await writeMarker(cwd, 'events-2.json', [
    {
      method: 'item/completed',
      params: {
        ...params,
        item: { ...item, status: 'completed', exitCode: 0 },
      },
    },
    {
      method: 'turn/completed',
      params: {
        threadId: params.threadId,
        turn: { id: params.turnId, status: 'completed', error: null },
      },
    },
  ]);
}

async function check(launcher: string, home: string, packageRoot?: string) {
  const install = dirname(import.meta.dirname);

  const directory = packageRoot
    ? join(packageRoot, 'app')
    : join(install, 'dist');

  const runtime = join(directory, 'witch');
  const entry = join(directory, 'cli.js');
  const cwd = join(home, 'project');
  await mkdir(cwd);
  const store = await StateStore.open(join(home, 'state'));

  const files = await store.create({
    id: 'probe',
    title: 'probe',
    cwd,
    agent: 'codex',
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  await files.close();
  const codex = join(home, 'codex');

  await writeFile(
    codex,
    `#!/bin/sh\nexec "$WITCH_CHECK_RUNTIME" ${quote(join(fixture, 'codex.mjs'))} brews "$@"\n`,
    { mode: 0o755 },
  );

  const env = {
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: home,
    TERM: 'xterm-256color',
    WITCH_CODEX_EXECUTABLE: codex,
    WITCH_CLAUDE_EXECUTABLE: join(home, 'absent'),
    WITCH_OPENCODE_EXECUTABLE: join(home, 'absent'),
  };

  const child = spawn(launcher, ['--state-dir', store.root], {
    cwd,
    env: {
      ...env,
      WITCH_CONVERSATION: 'probe',
      NODE_OPTIONS: '--import=' + preload,
    },
  });

  const closed = once(child, 'close');
  const ended = new AbortController();

  void closed.then(
    () => ended.abort(),
    (error: unknown) => ended.abort(error),
  );

  child.stderr.pipe(process.stderr);
  const signal = AbortSignal.any([ended.signal, AbortSignal.timeout(60000)]);
  let screen = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (screen += chunk));

  async function expect(text: string) {
    while (!stripVTControlCharacters(screen).includes(text))
      await once(child.stdout, 'data', { signal });

    screen = '';
  }

  async function submit(text: string) {
    child.stdin.write(text);
    await expect(text);
    child.stdin.write('\r');
  }

  try {
    const startup = async (restart: boolean) => {
      await expect('IDLE');

      const name = execFileSync(
        '/bin/ps',
        ['-p', String(child.pid), '-o', 'ucomm='],
        { encoding: 'utf8' },
      ).trim();

      assert.equal(name, 'witch');

      const records = (await readFile(join(cwd, 'startup.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      const expected = (restart: boolean) => [
        { pid: child.pid, runtime, entry, restart },
        { watchMerges: packageRoot ? null : install },
        ...(packageRoot
          ? []
          : [{ watchBuild: join(install, 'dist/build-id') }]),
      ];

      assert.deepEqual(
        records,
        restart ? [...expected(false), ...expected(true)] : expected(false),
      );
    };

    await startup(false);
    await submit('/restart');
    await startup(true);
    const prompts = join(cwd, 'prompts.jsonl');
    await writeFile(prompts, '');
    await submit('probe-ready');

    await written(
      prompts,
      async () => (await readFile(prompts, 'utf8')).includes('probe-ready'),
      signal,
    );

    await checkCommands(cwd, env, runtime, entry, signal);
    await expect('IDLE');
    await submit('/exit');
    const [code] = await closed;
    assert.equal(code, 0);

    if (!packageRoot) checkGuard(runtime, home);

    console.log(
      `${launcher} kept PID ${child.pid} as witch across restart and completed the fixture turn.`,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();

    await closed;
  }
}

assert.equal(
  process.argv.length,
  4,
  'Usage: pnpm check:package <package-root> <checkout-launcher>',
);

const root = await realpath(process.argv[2]!);

const shims = execFileSync(
  '/usr/bin/find',
  [root, '-path', '*/node_modules/.bin'],
  { encoding: 'utf8' },
);

assert.equal(shims, '', `Package contains pnpm shims: ${shims}`);
const scratch = await mkdtemp(join(tmpdir(), 'witch-package-'));

try {
  await check(
    join(root, 'bin/witch'),
    await mkdtemp(join(scratch, 'package-')),
    root,
  );

  await check(
    resolve(process.argv[3]!),
    await mkdtemp(join(scratch, 'checkout-')),
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
