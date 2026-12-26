import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { bashRecord, runShell } from '../../../src/agents/claude/user-shell.js';
import { running } from '../../../src/agents/shutdown.js';
import { readLines } from '../../../src/agents/stderr.js';
import { reapRestartChildren } from '../../../src/restart-children.js';
import { processTable } from '../../../src/persistence/process.js';
import { tableRow } from '../../fixtures/processes.js';
import { scratch } from '../../fixtures/scratch.js';
import {
  drainShell,
  shellGate,
  waitForExit,
} from '../../fixtures/shell-gate.js';
import { within, written } from '../../fixtures/within.js';

vi.mock('../../../src/persistence/process.js', { spy: true });

function run(command: string, cwd: string, onSpawn?: (pid: number) => void) {
  const chunks: string[] = [];

  const result = runShell(command, {
    cwd,
    signal: new AbortController().signal,
    onSpawn,
    onOutput: (text) => chunks.push(text),
  });

  return { chunks, result };
}

test('restart waits for the Claude user shell to exit', async () => {
  const cwd = await scratch('witch-shell-restart-');
  const gate = await shellGate(cwd);
  onTestFinished(gate.close);
  const { result } = run('read -r answer < go', cwd, gate.onSpawn);
  await assert.rejects(reapRestartChildren(1), /Claude user shell/);
  gate.release();
  await reapRestartChildren();
  assert.equal((await result).code, 0);
});

test("a command runs in its directory through the user's shell without a login or stdin and returns its merged output and exit code", async () => {
  const cwd = await scratch('witch-shell-');

  // an open stdin would leave `cat` waiting, and `ps` isn't the last command, so the shell doesn't exec it
  const { result } = run(
    'cat; pwd -P; echo out; echo err >&2; ps -o args= -p $$; exit 3',
    cwd,
  );

  const shell = await within(result, 3000, 'the command');
  const lines = shell.output.split('\n');
  assert.ok(lines.includes(await realpath(cwd)));
  assert.ok(lines.includes('out'));
  assert.ok(lines.includes('err'));

  assert.ok(
    lines.some((line) =>
      line.startsWith(`${process.env.SHELL || '/bin/zsh'} -c `),
    ),
    shell.output,
  );

  assert.equal(shell.code, 3);
  assert.equal(shell.interrupted, false);
});

for (const [when, command, attempts] of [
  [
    'with a live descendant',
    "/bin/sh -c 'echo started; read -r answer' <go; echo after",
    1,
  ],
  // a child can fork as the first kill lands, so repeat to exercise the second kill.
  [
    'during a fork',
    'exec 3<go; echo started; cat <&3 & cat <&3; echo after',
    5,
  ],
] as const)
  test(`an abort ${when} kills the whole process group and reports the command interrupted`, async () => {
    const cwd = await scratch('witch-shell-');
    const gate = await shellGate(cwd);
    onTestFinished(gate.close);
    const groups = new Set<number>();

    for (let attempt = 0; attempt < attempts; attempt++) {
      const controller = new AbortController();
      let output = '';

      const shell = await within(
        runShell(command, {
          cwd,
          signal: controller.signal,
          onSpawn(pid) {
            gate.onSpawn(pid);
            groups.add(pid);
          },
          onOutput: (text) => {
            output += text;

            if (output.includes('started')) controller.abort();
          },
        }),
        3000,
        'the aborted command',
      );

      assert.equal(shell.interrupted, true);
      assert.doesNotMatch(shell.output, /after/);
    }

    assert.equal(groups.size, attempts);
    await gate.waitForPipes();
    await waitForExit(groups);
  });

test('closing the gate immediately after spawn stops the shell even before it reads', async () => {
  const cwd = await scratch('witch-shell-');
  const gate = await shellGate(cwd);

  const { result } = run(
    'read -r answer <go; echo released',
    cwd,
    gate.onSpawn,
  );

  const groups = gate.groups;
  gate.close();
  const shell = await within(result, 3000, 'the stopped reader');
  assert.equal(shell.code, null);
  assert.doesNotMatch(shell.output, /released/);
  assert.equal(groups.size, 1);
  await waitForExit(groups);
});

test('an orphan that exits between the group snapshot and the exit watch can remain a zombie', async () => {
  const child = spawn('/usr/bin/true', [], { detached: true });
  await once(child, 'close');

  const reader = tableRow({
    pid: child.pid!,
    started: 'Thu Jan  1 00:00:00 1970',
  });

  const table = vi.mocked(processTable).mockClear();

  try {
    table.mockResolvedValueOnce([reader]);
    table.mockResolvedValueOnce([{ ...reader, zombie: true }]);
    await waitForExit(new Set([reader.pgid]));
    assert.equal(table.mock.calls.length, 2);
  } finally {
    table.mockReset();
  }
});

test('a shell that settles before exit preserves its failure or reports early settlement', async () => {
  const failure = new Error('shell failed');
  const exited = Promise.withResolvers<void>();

  await assert.rejects(
    drainShell(Promise.reject(failure), exited.promise, 2000),
    (error) => error === failure,
  );

  await assert.rejects(
    drainShell(Promise.resolve(), exited.promise, 2000),
    /settled before the pipe deadline/,
  );
});

test('a command whose background child holds its output ends when the shell exits and forwards nothing after', async () => {
  const cwd = await scratch('witch-shell-');
  const gate = await shellGate(cwd);
  onTestFinished(gate.close);
  const done = join(cwd, 'done');
  await writeFile(done, '');

  const { chunks, result } = run(
    'exec 3<go; echo parent; (read -r answer <&3; echo late; echo done >done) &',
    cwd,
    gate.onSpawn,
  );

  const groups = gate.groups;
  const shell = await drainShell(result, gate.exited, 2000);
  assert.match(shell.output, /parent\n$/);
  assert.equal(shell.code, 0);
  assert.equal(groups.size, 1);
  assert.deepEqual(gate.groups, groups);
  gate.release();
  await written(done, async () => (await readFile(done, 'utf8')) === 'done\n');
  await gate.waitForPipes();
  assert.doesNotMatch(chunks.join(''), /late/);
  await waitForExit(groups);
});

test("a background child holding a command's output doesn't keep the process alive", async () => {
  const cwd = await scratch('witch-shell-');
  const script = join(cwd, 'quit.mts');

  await writeFile(
    script,
    `import { runShell } from ${JSON.stringify(new URL('../../../src/agents/claude/user-shell.ts', import.meta.url).href)};
import { drainShell, shellGate } from ${JSON.stringify(new URL('../../fixtures/shell-gate.ts', import.meta.url).href)};
const cwd = process.cwd();
const gate = await shellGate(cwd);
process.once('exit', gate.close);
process.once('SIGTERM', () => process.exit(1));
const result = runShell('exec 3<go; echo parent; (read -r answer <&3; echo late) &', {
  cwd, signal: new AbortController().signal, onOutput() {},
  onSpawn(pid) {
    gate.onSpawn(pid);
    console.log('group', pid);
  },
});
await drainShell(result, gate.exited, 2000);
console.log('settled');
`,
  );

  const child = spawn(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), script],
    {
      cwd,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );

  const groups = new Set<number>();
  const settled = Promise.withResolvers<void>();
  child.once('error', settled.reject);

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', (code) => {
      settled.reject(new Error(`wrapper exited before settlement (${code})`));
      resolve(code);
    }),
  );

  onTestFinished(async () => {
    if (running(child)) child.kill('SIGTERM');

    await within(closed, 1500, 'wrapper cleanup');
    await waitForExit(groups);
  });

  readLines(child.stdout, (line) => {
    const group = /^group ([1-9]\d*)$/.exec(line);

    if (group) groups.add(Number(group[1]));

    if (line === 'settled') settled.resolve();
  });

  await within(settled.promise, 10000, 'the run settling');
  assert.equal(await within(closed, 1500, 'the process exiting'), 0);
  assert.equal(groups.size, 1);
});

test('output past 1 MiB is cut once with a note, and the command still runs to its end', async () => {
  const cwd = await scratch('witch-shell-');
  // a runner that stopped reading would leave `tr` blocked on a full pipe
  const { chunks, result } = run("head -c 2000000 /dev/zero | tr '\\0' a", cwd);
  const shell = await within(result, 5000, 'the command');
  const note = '\n[output past 1 MiB cut]\n';
  assert.equal(shell.output.length, (1 << 20) + note.length);
  assert.ok(shell.output.endsWith(note));
  assert.equal(shell.code, 0);
  assert.equal(chunks.join(''), shell.output);
});

test('the record escapes output, keeps the command as typed, puts any other end in stderr with its note, and cuts long output in the middle', () => {
  assert.equal(
    bashRecord('cat <a> && x', {
      output: 'x<y>&z\n',
      code: 0,
      interrupted: false,
    }),
    '<bash-input>cat <a> && x</bash-input>\n<bash-stdout>x&lt;y&gt;&amp;z\n</bash-stdout><bash-stderr></bash-stderr>',
  );

  assert.equal(
    bashRecord('false', { output: 'no\n', code: 1, interrupted: false }),
    '<bash-input>false</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>no\nExit code 1</bash-stderr>',
  );

  assert.equal(
    bashRecord('sleep 9', { output: 'part', code: null, interrupted: true }),
    '<bash-input>sleep 9</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>part\n[Request interrupted by user]</bash-stderr>',
  );

  assert.equal(
    bashRecord('x', { output: '', code: null, interrupted: false }),
    '<bash-input>x</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>Exit code unknown</bash-stderr>',
  );

  assert.equal(
    bashRecord('x', { output: 'ok\n', code: 0, interrupted: true }),
    '<bash-input>x</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>ok\n[Request interrupted by user]</bash-stderr>',
  );

  const long = 'a'.repeat(15000) + 'b'.repeat(10000) + 'c'.repeat(15000);

  assert.equal(
    bashRecord('x', { output: long, code: 0, interrupted: false }),
    `<bash-input>x</bash-input>\n<bash-stdout>${'a'.repeat(15000)}\n[10000 characters cut]\n${'c'.repeat(15000)}</bash-stdout><bash-stderr></bash-stderr>`,
  );
});
