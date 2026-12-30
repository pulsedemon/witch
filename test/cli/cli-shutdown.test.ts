import { terminationReserveMs } from '../../src/agents/shutdown.js';
import { quote } from '../../src/shell.js';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { writeMarker } from '../fixtures/codex-markers.js';
import { fileURLToPath } from 'node:url';
import { killRecorded } from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { cliDeadlineHook, shortStopWindow } from '../fixtures/cli-deadline.js';
import { readRecord } from '../fixtures/coordinator.js';
import { eventually, exists, within, written } from '../fixtures/within.js';
import { promisify, stripVTControlCharacters } from 'node:util';
import { StateStore } from '../../src/persistence/store.js';
import { identifyProcess, sameProcess } from '../../src/persistence/process.js';
import { testWait } from '../fixtures/probe-clock.js';
import type { ProcessIdentity } from '../../src/core/state.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));

const git = (
  await promisify(execFile)('/usr/bin/which', ['git'])
).stdout.trim();

/** the slowest stop, a child that ignores SIGTERM, keeps the shipped window so its ten-second bound covers the real constants. */
function realStop(runtime: 'codex' | 'claude', action: string) {
  return runtime === 'codex' && action === 'exit';
}

async function check(
  runtime: 'codex' | 'claude',
  action: 'escape' | 'exit' | 'restart',
  { signal, onTestFinished }: TestContext,
) {
  const root = await scratch(`witch-${runtime}-${action}-`);
  const ignoresTerm = realStop(runtime, action);

  const cli = await within(
    compiledCli(),
    100,
    'CLI build prepared before the test deadline',
  );

  const project = join(root, 'project');
  const bin = join(root, 'bin');
  const restartGate = join(root, 'restart');
  await mkdir(project, { recursive: true });
  await mkdir(bin);
  await symlink(git, join(bin, 'git'));
  const fixture = join(repo, `test/fixtures/${runtime}.mjs`);
  const mode = runtime === 'codex' ? 'brews' : 'background';

  await writeFile(
    join(bin, runtime),
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${quote(mode)} ${ignoresTerm ? '--ignore-term' : ''} "$@"\n`,
    { mode: 0o755 },
  );

  const store = await StateStore.open(join(root, 'state'));

  const files = await store.create({
    id: 'shutdown',
    title: 'Shutdown',
    cwd: project,
    agent: runtime,
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  await files.close();
  await writeFile(join(project, 'hold-interrupt'), '');
  const trace = join(project, 'stop.jsonl');

  if (action !== 'restart') await writeFile(trace, '');

  const child = spawn(
    process.execPath,
    [
      '--import',
      join(repo, 'test/fixtures/cli-terminal.mjs'),
      ...(ignoresTerm ? [] : ['--import', cliDeadlineHook('stop-window')]),
      ...(action === 'restart'
        ? []
        : ['--import', join(repo, 'test/fixtures/cli-stop.mjs')]),
      cli,
      '--state-dir',
      store.root,
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        // the runtime the test doesn't fake must not resolve to the pinned binary
        WITCH_CLAUDE_EXECUTABLE: join(bin, 'claude'),
        WITCH_CODEX_EXECUTABLE: join(bin, 'codex'),
        HOME: root,
        TMPDIR: root,
        WITCH_CONVERSATION: 'shutdown',
        WITCH_SCRATCH: undefined,
        WITCH_JOBS_RESUME: undefined,
        WITCH_JOBS: undefined,
        WITCH_CODEX_FAMILIAR_FIXTURE: undefined,
        WITCH_TEST_RESTART_GATE: action === 'restart' ? restartGate : undefined,
        NODE_TEST_CONTEXT: undefined,
        NO_COLOR: undefined,
        FORCE_COLOR: '3',
        TERM: 'xterm-256color',
        CI: undefined,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const closed = once(child, 'close').then(() =>
    Number(process.hrtime.bigint() / 1_000_000n),
  );

  void closed.catch(() => {});
  let output = '';
  let stderr = '';

  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const identities = new Map<number, ProcessIdentity>();

  const record = async () => {
    const value = await readRecord(root, 'shutdown');

    for (const identity of [value.process, value.usageProcess])
      if (identity) identities.set(identity.pid, identity);

    return value;
  };

  const wait = (what: string, check: () => boolean | Promise<boolean>) => {
    const running = async () => {
      assert.equal(
        child.exitCode ?? child.signalCode,
        null,
        `${what}: CLI exited; ${stderr}`,
      );

      return check();
    };

    // startup can stall past any poll budget under load, so only the test timeout bounds a wait; the elapsed check bounds the stop
    return eventually(signal, what, running).catch((cause: unknown) => {
      throw new Error(
        `${what}: ${stripVTControlCharacters(output).slice(-8000)}\n${stderr}`,
        { cause },
      );
    });
  };

  const submit = async (text: string) => {
    const start = output.length;
    child.stdin.write(text);

    await wait('composer', () =>
      stripVTControlCharacters(output.slice(start)).includes(text),
    );

    child.stdin.write('\r');
  };

  const input = async (text: string) => {
    const path = join(
      project,
      runtime === 'codex' ? 'prompt.json' : 'inputs.jsonl',
    );

    return readFile(path, 'utf8').then(
      (contents) => contents.includes(text),
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;

        throw error;
      },
    );
  };

  // vitest ends the file without waiting for a timed-out body, so the processes stop in a hook it awaits
  onTestFinished(async () => {
    await record().catch(() => {});

    for (const identity of identities.values()) await killRecorded(identity);

    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await closed;
  });

  await wait('native connection', async () =>
    Boolean((await record()).process),
  );

  // keys sent before the app renders the open conversation reach an inactive composer and are dropped
  await wait('idle status', () =>
    stripVTControlCharacters(output).includes('IDLE'),
  );

  // snapshot storage sits in the state directory, since agents can write the scratch one
  assert.match((await readdir(join(store.root, 'changes'))).join(), /^\d+$/);
  const first = `shutdown-first-${randomUUID()}`;
  await submit(first);
  await wait('initial native input', () => input(first));

  // the familiar prefix the agent was given puts an opencode server's home in the state directory too.
  // Codex takes that context apart from the turn its stand-in records
  if (runtime === 'claude') {
    const texts = (value: unknown): string[] =>
      typeof value === 'string'
        ? [value]
        : value && typeof value === 'object'
          ? Object.values(value).flatMap(texts)
          : [];

    const prefix = `'--opencode-homes' ${quote(join(store.root, 'opencode'))}`;

    assert.ok(
      (await readFile(join(project, 'inputs.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => texts(JSON.parse(line)))
        .some((text) => text.includes(prefix)),
    );
  }

  const native = (await record()).process!;
  // a saved review notice names its reports, so the replacement keeps this pid's staging
  const staged = join(store.root, 'staging', String(child.pid), 'report.md');

  if (action === 'restart') await writeFile(staged, 'report');

  if (action === 'escape') child.stdin.write('\x1b');
  else await submit(`/${action}`);

  if (action === 'exit') {
    await testWait(closed, 'CLI exit', 11_000);
    assert.equal(child.exitCode, 0, stderr);
    assert.deepEqual(await readdir(join(store.root, 'changes')), []);
  } else if (action === 'restart') {
    await wait('restart handoff', () => exists(restartGate));
  } else {
    await wait('interrupted turn', async () => {
      const current = await record();

      return current.lastTurn?.status === 'interrupted' && !current.activity;
    });
  }

  if (action !== 'restart') {
    type Marker = {
      event: string;
      time: number;
      at: number;
      deadline: number;
      pid?: number;
    };

    const markers = async (): Promise<Marker[]> =>
      (await readFile(trace, 'utf8'))
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line));

    if (action === 'escape')
      await written(
        trace,
        async () => (await markers()).some((m) => m.event === 'interrupted'),
        signal,
      );

    const events = await markers();

    const start = events.find(
      (m) => m.event === (action === 'exit' ? 'exit' : 'interrupt'),
    );

    assert.ok(start);

    if (action === 'exit') {
      const elapsed = (await closed) - start.time;
      const limit = ignoresTerm ? 10_000 : shortStopWindow + 2000;
      assert.ok(elapsed < limit, `${runtime} exit: ${elapsed} ms`);
    }

    if (!ignoresTerm) {
      const expired = events.findIndex(
        (m) =>
          m.event === 'expired' &&
          m.deadline === start.deadline - terminationReserveMs,
      );

      const entry = events.findIndex(
        (m) => m.event === 'terminateChild-entry' && m.pid === native.pid,
      );

      assert.ok(expired >= 0 && entry > expired, JSON.stringify(events));
      assert.equal(events[entry]!.deadline, start.deadline);

      const end = events.find(
        (m) => m.event === (action === 'exit' ? 'joined' : 'interrupted'),
      );

      assert.ok(end);

      assert.ok(
        start.deadline <= start.at + shortStopWindow && end.at < start.deadline,
        JSON.stringify(events),
      );
    }
  }

  assert.equal(sameProcess(await identifyProcess(native.pid), native), false);

  const history = await readFile(
    join(store.root, 'conversations/shutdown/history.jsonl'),
    'utf8',
  );

  assert.match(history, /did not stop in time/);

  if (action === 'restart') {
    await writeFile(`${restartGate}.release`, '');

    await wait('replacement native connection', async () => {
      const current = await record();

      return !!current.process && !sameProcess(current.process, native);
    });

    assert.equal(await readFile(staged, 'utf8'), 'report');

    // the next prompt carries this prefix, so the probe needs no clearing keystroke.
    await wait('replacement composer accepts input', async () => {
      if ((await record()).draft?.includes('x')) return true;

      child.stdin.write('x');

      return false;
    });
  }

  if (action !== 'exit') {
    const next = `shutdown-next-${randomUUID()}`;
    await submit(next);
    await wait('next native input', () => input(next));

    await writeMarker(
      project,
      'events-1.json',
      runtime === 'codex'
        ? [
            {
              method: 'turn/completed',
              params: {
                threadId: 'native-thread',
                turn: { id: 'turn-1', status: 'completed', error: null },
              },
            },
          ]
        : [
            {
              type: 'system',
              subtype: 'session_state_changed',
              state: 'idle',
            },
          ],
    );

    await wait('next completed turn', async () => {
      const current = await record();

      return current.lastTurn?.status === 'completed' && !current.activity;
    });

    assert.equal((await record()).id, 'shutdown');

    const journal = await readFile(
      join(project, runtime === 'codex' ? 'prompts.jsonl' : 'inputs.jsonl'),
      'utf8',
    );

    assert.equal(
      journal.split('\n').filter((line) => line.includes(first)).length,
      1,
    );

    assert.equal(
      journal.split('\n').filter((line) => line.includes(next)).length,
      1,
    );

    await submit('/exit');
    await (action === 'restart' ? closed : testWait(closed, 'final exit'));
    assert.equal(child.exitCode, 0, stderr);

    if (action === 'restart') await assert.rejects(readFile(staged));
  }
}

for (const [runtime, action] of [
  ['codex', 'escape'],
  ['claude', 'escape'],
  ['codex', 'exit'],
  ['claude', 'exit'],
  ['claude', 'restart'],
] as const)
  test(`the compiled CLI completes ${runtime} ${action === 'restart' ? 'restart handoff' : `${action} ${realStop(runtime, action) ? 'within ten seconds' : 'by its stop deadline'}`} after a stalled interrupt`, (context) =>
    check(runtime, action, context));
