import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { fcntlSync } from 'fs-ext';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { boundMarker } from '../../src/agents/familiar-report.js';
import { controlPrefix } from '../../src/cli/cli-control.js';
import { controlWindow } from '../../src/persistence/control-window.js';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlBinding,
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { quote } from '../../src/shell.js';
import { cliDeadlineHook } from '../fixtures/cli-deadline.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import { eventually, unlessAborted } from '../fixtures/within.js';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const fixture = (name: string) => join(repository, 'test/fixtures', name);
const getFlags = 3;
const setFlags = 4;
const watched = constants.O_NONBLOCK | constants.O_APPEND;
const { O_NONBLOCK: nonblocking, O_APPEND: append } = constants;

/** inherited flags for fds 0 to 2 that differ per fd, so a restore to the wrong fd shows. */
const distinct = [
  [nonblocking, 0, nonblocking | append],
  [0, nonblocking | append, nonblocking],
] as const;

const refused: ControlOutcome = { kind: 'error', message: 'refused' };
// the preload samples the production window, so the expected deadline must be independent
const expectedSettleWindow = 1000;

const throughWindow = [
  { settle: expectedSettleWindow - 1 },
  { poll: 10 },
  { settle: expectedSettleWindow },
];

type Mode =
  | 'read'
  | 'release'
  | 'close'
  | 'inbox'
  | 'replies'
  | 'publish'
  | 'answer'
  | 'none';

interface Launch {
  mode: Mode;
  initial?: readonly [number, number, number];
  stdin?: string;
  /** bytes the preload writes to stdout and stderr during the finishing step's wait. */
  write?: number;
  env?: NodeJS.ProcessEnv;
  /** closes the stderr pipe's reader before launch. */
  unreadStderr?: boolean;
  /** stops the stdout reader until the drain after the settle window, so the preload can queue a write below the high-water mark. */
  stalledStdout?: boolean;
  cwd?: string;
  /** the running test, whose signal aborts at its timeout so a hung command is stopped and its log reported. */
  context: TestContext;
}

/**
 * a FIFO's two open descriptions, opened without blocking and added to `held` as each opens.
 * the test keeps the writer to read the flags it shares with the CLI, or to fill the gate.
 */
function fifo(path: string, held: Set<number>) {
  execFileSync('mkfifo', [path]);
  const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  held.add(reader);
  const writer = openSync(path, constants.O_WRONLY);
  held.add(writer);

  return { reader, writer };
}

const watchedFlags = (fd: number) => fcntlSync(fd, getFlags) & watched;

/** resolves once the child runs; a failed spawn, such as on a missing working directory, can emit `error` without `exit`. */
const started = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) =>
    child.once('spawn', resolve).once('error', reject),
  );

/**
 * runs a shell command with stdout and stderr on FIFOs this test shares and stdin on a pipe from `sh`,
 * since Node never sees a FIFO's end of file on macOS. `stdin-flags.mjs` sets and reads fd 0 in the pipeline.
 */
async function launch(command: string, options: Launch) {
  const root = await scratch('witch-blocked-exit-');
  const log = join(root, 'log');
  const blocked = join(root, 'blocked');
  const input = join(root, 'input');
  const stdinAfter = join(root, 'stdin-after');
  execFileSync('mkfifo', [blocked]);
  await writeFile(input, options.stdin ?? '');
  const initial = options.initial ?? [0, 0, 0];
  const { signal } = options.context;
  const held = new Set<number>();

  const close = (fd: number) => {
    if (held.delete(fd)) closeSync(fd);
  };

  const output: {
    ended: Promise<void>;
    text: () => string;
    cat?: ChildProcess;
  }[] = [];

  let child: ChildProcess | undefined;

  // the timeout's failure reports only itself, so a hung command's log goes on the test as an annotation
  const hung = () =>
    void options.context.annotate(
      `the command never exited\n${existsSync(log) ? readFileSync(log, 'utf8') : ''}${output[1]?.text() ?? ''}`,
    );

  signal.addEventListener('abort', hung, { once: true });

  try {
    const pipes = ['stdout', 'stderr'].map((name) =>
      fifo(join(root, name), held),
    );

    const shared = pipes.map(({ writer }) => writer);
    const gatePath = join(root, 'gate');
    const gate = fifo(gatePath, held);

    // a Node stream on a FIFO misses its end of file on macOS, so `cat` reads each one
    for (const [index, { reader }] of pipes.entries()) {
      if (index === 1 && options.unreadStderr) {
        close(reader);
        output.push({ ended: Promise.resolve(), text: () => '' });

        continue;
      }

      const cat = spawn('cat', [], { stdio: [reader, 'pipe', 'ignore'] });
      close(reader);
      let text = '';

      const ended = new Promise<void>((resolve) =>
        cat.once('close', () => resolve()),
      );

      output.push({ ended, text: () => text, cat });
      await started(cat);

      if (index === 0 && options.stalledStdout) cat.kill('SIGSTOP');

      cat
        .stdout!.setEncoding('utf8')
        .on('data', (chunk: string) => (text += chunk));
    }

    const flags = `${quote(process.execPath)} ${quote(fixture('stdin-flags.mjs'))}`;

    const script = [
      `read -r _ < ${quote(gatePath)} || exit 90`,
      `cat ${quote(input)} 3>&- 4>&- | {`,
      `  ${flags} ${initial[0]} > /dev/null || exit 91`,
      `  NODE_OPTIONS="$WITCH_TEST_IMPORT" ${command} >&3 2>&4 3>&- 4>&-`,
      '  status=$?',
      `  ${flags} > ${quote(stdinAfter)} 3>&- 4>&- || exit 92`,
      '  exit $status',
      '}',
    ].join('\n');

    const shell = spawn('/bin/sh', ['-c', script], {
      cwd: options.cwd ?? root,
      env: {
        ...process.env,
        // the fixture host takes version 1 requests; the deadline cases select version 2
        WITCH_CONTROL_PROTOCOL: undefined,
        // with one inherited thread, the held FIFO open would block every other file request
        UV_THREADPOOL_SIZE: '4',
        WITCH_TEST_IMPORT: `--import ${pathToFileURL(fixture('blocked-exit.mjs')).href}`,
        WITCH_TEST_BLOCKED_EXIT: JSON.stringify({
          log,
          fifo: blocked,
          mode: options.mode,
          write: options.write,
          stalled: options.stalledStdout ? output[0]!.cat!.pid : undefined,
        }),
        ...options.env,
      },
      stdio: ['ignore', 'ignore', 'pipe', ...shared],
      // its own group, so a timeout can stop the CLI under `sh` too
      detached: true,
    });

    child = shell;

    const exited = new Promise<number | null>((resolve) =>
      shell.once('exit', (code) => resolve(code)),
    );

    await started(shell);
    // the shell's own stderr, where its steps around the command report their failures
    let shellError = '';

    shell
      .stderr!.setEncoding('utf8')
      .on('data', (chunk: string) => (shellError += chunk));

    const shellErrorClosed = new Promise<void>((resolve) =>
      shell.stderr!.once('close', () => resolve()),
    );

    // libuv's spawn clears O_NONBLOCK on every descriptor it hands over, so the flags are set after it
    shared.forEach((fd, index) =>
      fcntlSync(
        fd,
        setFlags,
        (fcntlSync(fd, getFlags) & ~watched) | initial[index + 1]!,
      ),
    );

    // the gate's own read end lets the test open its writer and queue the start signal before the shell opens the FIFO
    writeSync(gate.writer, 'go\n');
    const status = await unlessAborted(exited, signal);
    signal.removeEventListener('abort', hung);

    // the preload resumes a stalled reader at the drain after the settle window; a step that skips the drain leaves it to this
    for (const { cat } of output) cat?.kill('SIGCONT');

    // a shell that failed before recording stdin's flags, leaving the file absent or empty, reports through its status and stderr
    const stdinFlags = await readFile(stdinAfter, 'utf8').catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

        return '';
      },
    );

    if (!stdinFlags) {
      await unlessAborted(shellErrorClosed, signal);

      throw new Error(
        `the shell exited with ${status} before recording stdin's flags\n${shellError}`,
      );
    }

    const after = [Number(stdinFlags), ...shared.map(watchedFlags)];
    shared.forEach(close);

    await unlessAborted(
      Promise.all(output.map((stream) => stream.ended)),
      signal,
    );

    // a preload that failed before logging leaves the command's status and stderr as the report
    const logged = await readFile(log, 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

      throw new Error(
        `the command exited with ${status} before its preload logged anything\n${output[1]!.text()}`,
        { cause: error },
      );
    });

    const entries = logged
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    return {
      status,
      stdout: output[0]!.text(),
      stderr: output[1]!.text(),
      initial,
      loaded: (entries[0]!.flags as number[]).map((flags) => flags & watched),
      after,
      entries,
      events: entries.flatMap((entry) => entry.event ?? []),
      settle: entries.filter((entry) => 'settle' in entry || 'poll' in entry),
      resources: entries.findLast((entry) => entry.resources)?.resources as
        string[] | undefined,
    };
  } finally {
    signal.removeEventListener('abort', hung);

    if (
      child?.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    )
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // a group that ends after the check fails the signal with ESRCH, or EPERM on macOS
      }

    for (const fd of held) closeSync(fd);

    // a stopped or blocked cat keeps its stdout pipe open after a timeout
    for (const { cat } of output) {
      cat?.kill('SIGCONT');
      cat?.kill();
    }
  }
}

/** asserts the preload saw the inherited flags and the CLI left them as inherited. */
function assertInherited(run: Awaited<ReturnType<typeof launch>>) {
  assert.deepEqual(run.loaded, run.initial, 'flags when the preload ran');
  assert.deepEqual(run.after, run.initial, 'flags after the command');
}

async function host(
  t: { onTestFinished: (cleanup: () => Promise<void>) => void },
  handle: (request: ControlRequest) => ControlOutcome = () => refused,
) {
  const binding: ControlBinding = {
    directory: await scratch('witch-blocked-control-'),
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const opened = await ControlHost.open(
    binding.directory,
    async (request) => handle(request),
    (error) => {
      throw error;
    },
  );

  t.onTestFinished(() => opened.close());

  return binding;
}

function bound(binding: ControlBinding, entry: string) {
  return [
    process.execPath,
    entry,
    '--control-dir',
    binding.directory,
    '--control-conversation',
    binding.conversation,
    '--control-activation',
    binding.activation,
  ]
    .map(quote)
    .join(' ');
}

/** a request or reply file, or its temporary, directly in the named mailbox directory. */
const inMailbox = (directory: string) =>
  new RegExp(`/${directory}/[^/]+\\.json(\\.[^/]+\\.tmp)?$`);

const releaseCall = () => `--release ${randomUUID()}`;

/** whether Node's natural exit ran, which a replaced process skips. */
const exitedNaturally = (events: unknown[]) =>
  events.includes('beforeExit') && events.at(-1) === 'exit';

test('a control command blocked on a file request exits with its status, complete output and inherited flags', async (t) => {
  const binding = await host(t);
  const command = `${bound(binding, await compiledCli())} ${releaseCall()}`;
  const write = 1024 * 1024;

  for (const initial of distinct) {
    const run = await launch(command, {
      mode: 'read',
      context: t,
      initial,
      write,
    });

    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, 'o'.repeat(write));
    assert.equal(run.stderr, `refused\n${'e'.repeat(write)}`);
    assert.ok(run.resources?.includes('FSReqPromise'), String(run.resources));
    assert.deepEqual(run.events, []);
    assert.deepEqual(run.settle, throughWindow);
    assertInherited(run);
  }
});

test('a small write queued behind a stalled reader reaches stdout before the process is replaced', async (t) => {
  const binding = await host(t);
  const command = `${bound(binding, await compiledCli())} ${releaseCall()}`;

  const run = await launch(command, {
    mode: 'read',
    context: t,
    stalledStdout: true,
  });

  assert.equal(run.status, 1, run.stderr);
  const queued = run.entries.find((entry) => 'queued' in entry);
  assert.ok(queued, JSON.stringify(run.entries));
  assert.ok(Number(queued.queued) > 0, JSON.stringify(queued));
  assert.equal(queued.needDrain, false);
  assert.equal(run.stdout, 's'.repeat(Number(queued.written)));
  assert.deepEqual(run.events, []);
  assert.deepEqual(run.settle, throughWindow);

  // the drain that delivers the queued write runs once the window is over, not inside it
  assert.ok(
    run.entries.findIndex((entry) => entry.drain) >
      run.entries.findIndex((entry) => entry.settle === expectedSettleWindow),
    JSON.stringify(run.entries),
  );

  assertInherited(run);
});

test('a familiar blocked on a file request exits with its status and complete report, restoring the stdin it read', async (t) => {
  const binding = await host(t, (request) => ({
    kind:
      request.action.kind === 'familiar-register'
        ? 'familiar-registered'
        : 'familiar-updated',
  }));

  const root = await scratch('witch-blocked-familiar-');
  await mkdir(join(root, 'bin'));
  await copyFile(fixture('claude-task.mjs'), join(root, 'bin/claude'));
  await chmod(join(root, 'bin/claude'), 0o700);
  const reportFile = join(root, 'report.txt');
  const report = 'Full review.\n'.repeat(7000);

  for (const mode of ['read', 'none'] as const) {
    await rm(reportFile, { force: true });
    await rm(join(root, 'launched.json'), { force: true });

    const run = await launch(
      `${bound(binding, await compiledCli())} --familiar-claude probe --report-file ${quote(reportFile)} -- --model requested-alias --effort high --permission-prompts none`,
      {
        mode,
        context: t,
        initial: [0, 0, nonblocking],
        stdin: 'Read the supplied plan.',
        cwd: root,
        env: {
          WITCH_CLAUDE_EXECUTABLE: join(root, 'bin/claude'),
          WITCH_FAMILIAR_FIXTURE: 'success',
        },
      },
    );

    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, 'native stderr\n');
    const tail = `${report}\n\nSaved report: ${reportFile}\n`;
    assert.ok(run.stdout.endsWith(tail), run.stdout.slice(0, 200));
    const markers = run.stdout.slice(0, -tail.length);
    assert.ok(markers.endsWith('\n'), markers);

    for (const line of markers.slice(0, -1).split('\n'))
      assert.ok(boundMarker(line, binding), line);

    assert.equal(await readFile(reportFile, 'utf8'), report);

    assert.equal(
      JSON.parse(await readFile(join(root, 'launched.json'), 'utf8')).prompt,
      'Read the supplied plan.',
    );

    assert.equal(exitedNaturally(run.events), mode === 'none');
    assert.deepEqual(run.settle, mode === 'none' ? [] : throughWindow);
    assertInherited(run);
  }
});

test('a file close awaited just before the finishing step is not taken for a pending request', async (t) => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [fixture('finish-after-close.mjs')],
    { encoding: 'utf8', signal: t.signal },
  );

  const checks = JSON.parse(stdout) as string[][];
  assert.ok(checks.length > 0, stdout);

  for (const requests of checks) assert.deepEqual(requests, [], stdout);
});

for (const blockedRead of [true, false]) {
  const request = blockedRead
    ? 'a blocked file request'
    : 'no blocked file request';

  test(`an abandoned command exits with a full pipe and ${request}`, async (t) => {
    const root = await scratch('witch-abandoned-finish-');
    const held = new Set<number>();
    const blocked = join(root, 'blocked');

    if (blockedRead) execFileSync('mkfifo', [blocked]);

    try {
      // the reader end stays open and unread, so the pipe fills and stays full
      const { writer } = fifo(join(root, 'stdout'), held);

      const child = spawn(
        process.execPath,
        [fixture('finish-abandoned.mjs'), ...(blockedRead ? [blocked] : [])],
        { stdio: ['ignore', writer, 'pipe'], signal: t.signal },
      );

      let stderr = '';

      child
        .stderr!.setEncoding('utf8')
        .on('data', (chunk) => (stderr += chunk));

      const [code, signal] = (await once(child, 'close')) as [
        number | null,
        NodeJS.Signals | null,
      ];

      assert.deepEqual(
        { code, signal, stderr },
        {
          code: 3,
          signal: null,
          stderr: blockedRead ? '' : 'exit handler ran\n',
        },
      );
    } finally {
      for (const fd of held) closeSync(fd);
    }
  });
}

test('a control command launched through the source prefix from outside the checkout restores its inherited flags', async (t) => {
  const binding = await host(t);
  const prefix = controlPrefix(binding, join(repository, 'src/cli.ts'));

  const run = await launch(`${prefix} ${releaseCall()}`, {
    mode: 'read',
    context: t,
    initial: distinct[0],
    cwd: await scratch('witch-blocked-outside-'),
  });

  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, 'refused\n');
  assert.deepEqual(run.events, []);
  assert.deepEqual(run.settle, throughWindow);
  assertInherited(run);
});

for (const mailbox of ['inbox', 'replies'] as const)
  test(`a stalled ${mailbox} removal after a validated reply doesn't hold back the result`, async (t) => {
    const binding = await host(t);

    const run = await launch(
      `${bound(binding, await compiledCli())} ${releaseCall()}`,
      { mode: mailbox, context: t },
    );

    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stderr, 'refused\n');
    assert.ok(run.entries.some((entry) => entry.stalled));

    // one shared window for both removals
    assert.deepEqual(
      run.entries.filter((entry) => 'removal' in entry),
      [{ removal: 1000 }],
    );

    assert.deepEqual(run.settle, throughWindow);
    assertInherited(run);

    // the inbox removal comes first, so a stalled one leaves both files
    for (const [directory, left] of [
      ['inbox', mailbox === 'inbox' ? 1 : 0],
      ['replies', 1],
    ] as const)
      assert.equal(
        (await readdir(join(binding.directory, directory))).length,
        left,
        directory,
      );
  });

for (const [mode, step, part] of [
  ['publish', 'request write', 'inbox'],
  ['answer', 'reply read', 'replies'],
] as const)
  test(`a version 2 control command whose ${step} never settles reports the deadline failure at its last limit and exits`, async (t) => {
    // no host, so nothing answers before the last limit
    const binding: ControlBinding = {
      directory: await scratch('witch-blocked-mailbox-'),
      conversation: 'conversation',
      activation: randomUUID(),
    };

    for (const directory of ['inbox', 'replies'])
      await mkdir(join(binding.directory, directory));

    const run = await launch(
      `${bound(binding, await compiledCli())} ${releaseCall()}`,
      {
        mode,
        context: t,
        env: { WITCH_CONTROL_PROTOCOL: '2' },
      },
    );

    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, '');

    assert.equal(
      run.stderr,
      'Coordination result unknown. Query peers before doing work. The host did not reply before the deadline.\n',
    );

    assert.ok(
      run.entries.some((entry) => inMailbox(part).test(String(entry.stalled))),
      'the hold engaged',
    );

    assert.deepEqual(run.events, []);
    assert.deepEqual(run.settle, throughWindow);

    // the wait on the held request outlasts the request deadline; the cutoff ends it one window later and the CLI reports while the request stays blocked
    assert.deepEqual(
      run.entries.filter((entry) => 'clock' in entry || 'reported' in entry),
      [{ clock: 'request deadline' }, { reported: 2 * controlWindow }],
    );

    assertInherited(run);
  });

test('a blocked file close with no other file request pending exits the same way', async (t) => {
  const binding = await host(t);

  const run = await launch(
    `${bound(binding, await compiledCli())} ${releaseCall()}`,
    {
      mode: 'close',
      context: t,
      initial: distinct[1],
      env: { UV_THREADPOOL_SIZE: '1' },
    },
  );

  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr, 'refused\n');
  assert.ok(run.resources?.includes('CloseReq'), String(run.resources));

  assert.ok(
    !run.resources!.some((name) => name.startsWith('FSReq')),
    String(run.resources),
  );

  assert.deepEqual(run.events, []);
  assert.deepEqual(run.settle, throughWindow);
  assertInherited(run);
});

test('a control command with no pending file request ends through the natural exit, writing nothing to an unread stream', async (t) => {
  const binding = await host(t, () => ({ kind: 'released' }));

  const run = await launch(
    `${bound(binding, await compiledCli())} ${releaseCall()} --json`,
    { mode: 'none', context: t, unreadStderr: true },
  );

  assert.equal(run.status, 0);
  assert.equal(JSON.parse(run.stdout).kind, 'released');
  assert.ok(exitedNaturally(run.events), String(run.events));
  assertInherited(run);
});

test('a file request released after the finishing step saw it pending ends through the natural exit', async (t) => {
  const binding = await host(t);

  const run = await launch(
    `${bound(binding, await compiledCli())} ${releaseCall()}`,
    {
      mode: 'release',
      context: t,
    },
  );

  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr, 'refused\n');

  assert.ok(
    run.entries.some((entry) =>
      (entry.resources as string[] | undefined)?.includes('FSReqPromise'),
    ),
  );

  assert.ok(run.entries.some((entry) => entry.released));
  assert.ok(exitedNaturally(run.events), String(run.events));
  assertInherited(run);
});

async function launchAppQuit(
  t: TestContext,
  name: string,
  preloads: string[] = [],
) {
  const root = await scratch(name);
  const project = join(root, 'project');
  const state = join(root, 'state');
  const blocked = join(root, 'blocked');
  const finishing = join(root, 'finishing');
  const log = join(root, 'log');
  const bin = join(root, 'bin');
  await mkdir(project);
  await mkdir(bin);

  // memory initialization needs the suite's Git, which may sit outside the system directories
  await symlink(
    execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(),
    join(bin, 'git'),
  );

  execFileSync('mkfifo', [blocked]);
  const missing = join(root, 'missing');

  const child = spawn(
    process.execPath,
    [
      '--import',
      fixture('cli-terminal.mjs'),
      '--import',
      fixture('blocked-read.mjs'),
      ...preloads.flatMap((name) => ['--import', fixture(name)]),
      '--import',
      cliDeadlineHook('settle-window', finishing),
      await compiledCli(),
      '--state-dir',
      state,
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        HOME: root,
        TMPDIR: root,
        PATH: `${bin}:/usr/bin:/bin`,
        TERM: 'xterm-256color',
        // the blocked read takes one worker, and startup needs another
        UV_THREADPOOL_SIZE: '4',
        WITCH_TEST_BLOCKED_READ: JSON.stringify({
          fifo: blocked,
          finishing,
          log,
        }),
        WITCH_CLAUDE_EXECUTABLE: missing,
        WITCH_CODEX_EXECUTABLE: missing,
        WITCH_CONVERSATION: undefined,
        WITCH_SCRATCH: undefined,
        WITCH_JOBS_RESUME: undefined,
        NODE_TEST_CONTEXT: undefined,
        // Ink renders only its final frame under CI, so the waits below would never see the app
        CI: undefined,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const closed = once(child, 'close');
  void closed.catch(() => {});
  let output = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));

  t.onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await closed;
  });

  await started(child);

  const shows =
    (text: string, from = 0) =>
    () => {
      assert.equal(child.exitCode ?? child.signalCode, null, stderr);

      return stripVTControlCharacters(output.slice(from)).includes(text);
    };

  // the composer row holding only `draft`, which the empty composer's placeholder and the help text never draw
  const drafted = (draft: string) => {
    const from = output.length;
    child.stdin.write(draft);
    const row = new RegExp(`┃ ${draft}\\s+┃`);

    return eventually(t.signal, `typed ${draft}`, () => {
      assert.equal(child.exitCode ?? child.signalCode, null, stderr);

      return row.test(stripVTControlCharacters(output.slice(from)));
    });
  };

  return {
    child,
    closed,
    drafted,
    shows,
    state,
    log,
    finishing,
    get output() {
      return output;
    },
    get stderr() {
      return stderr;
    },
  };
}

test('the app quit with a file request blocked in the background exits once its queued prompt history is written in order', async (t) => {
  const app = await launchAppQuit(t, 'witch-blocked-app-exit-');
  const { child, closed, drafted, shows, state, log, finishing } = app;
  // keys sent before the app opens its conversation reach an inactive composer and are dropped
  await eventually(t.signal, 'idle status', shows('IDLE'));
  // its append is held at the gate, so the quit's own entry queues behind it before starting
  await drafted('/help');
  child.stdin.write('\r');
  await eventually(t.signal, 'help page', shows('ESC BACK'));
  const closedHelp = app.output.length;
  child.stdin.write('\u001b');
  await eventually(t.signal, 'composer', shows('Ask the agent', closedHelp));
  await drafted('/exit');
  child.stdin.write('\r');
  await closed;
  assert.equal(child.exitCode, 0, app.stderr);
  assert.equal(await readFile(log, 'utf8'), 'held');
  assert.ok(existsSync(finishing));

  assert.deepEqual(
    (await readFile(join(state, 'prompts.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line).text),
    ['/help', '/exit'],
  );
});

test('a forced app quit with a file request blocked in the background exits with status 130', async (t) => {
  const app = await launchAppQuit(t, 'witch-blocked-forced-exit-', [
    'double-quit.mjs',
  ]);

  const { child, closed, drafted, shows, finishing } = app;
  await eventually(t.signal, 'idle status', shows('IDLE'));
  // its append never finishes, so a quit that waits for the app's own teardown can't exit
  await drafted('/help');
  child.stdin.write('\r');
  await eventually(t.signal, 'help page', shows('ESC BACK'));
  child.kill('SIGINT');
  await closed;
  assert.deepEqual([child.exitCode, child.signalCode], [130, null], app.stderr);
  assert.ok(existsSync(finishing));
});
