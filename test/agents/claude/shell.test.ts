import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getEventListeners, once } from 'node:events';
import { access, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test, vi } from 'vitest';
import { setImmediate as tick } from 'node:timers/promises';
import type {
  SDKControlRequest,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent } from '../../../src/agents/types.js';
import {
  launcher,
  fixture,
  working,
  jsonLines,
  content,
} from '../../fixtures/claude-adapter.js';
import { scratch } from '../../fixtures/scratch.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { drainShell, shellGate } from '../../fixtures/shell-gate.js';
import {
  eventLog,
  follow,
  onChange,
  settled,
  within,
  written,
} from '../../fixtures/within.js';

test("a shell command runs in the session's directory as one open tool row, sends Claude nothing, and its record goes ahead of the next prompt once", async () => {
  const tools: Extract<AgentEvent, { type: 'tool' }>[] = [];

  const { session, cwd } = await fixture((event) => {
    if (event.type === 'tool') tools.push(event);
  });

  try {
    assert.deepEqual(
      await within(session.shell('pwd -P'), 3000, 'the command'),
      { status: 'completed', text: '' },
    );

    assert.equal(new Set(tools.map(({ id }) => id)).size, 1);
    assert.equal(tools[0]!.title, 'pwd -P');
    assert.equal(tools[0]!.shell, true);
    assert.equal(tools[0]!.done, false);
    assert.equal(tools.at(-1)!.done, true);
    assert.equal(await session.contextUsage(), 12.5);
    await assert.rejects(access(join(cwd, 'inputs.jsonl')), { code: 'ENOENT' });
    await session.send('next');

    assert.deepEqual(await content(cwd), [
      {
        type: 'text',
        text: `<bash-input>pwd -P</bash-input>\n<bash-stdout>${await realpath(cwd)}\n</bash-stdout><bash-stderr></bash-stderr>`,
      },
      { type: 'text', text: 'next' },
    ]);

    await session.send('again');
    assert.equal(await content(cwd), 'again');
  } finally {
    await session.close();
  }
});

test('a shell command that exits non-zero ends its row failed', async () => {
  const tools: Extract<AgentEvent, { type: 'tool' }>[] = [];

  const { session } = await fixture((event) => {
    if (event.type === 'tool') tools.push(event);
  });

  try {
    await within(session.shell('false'), 3000, 'the failing command');
    assert.equal(tools.at(-1)!.done, true);
    assert.equal(tools.at(-1)!.failed, true);
    await within(session.shell('true'), 3000, 'the passing command');
    assert.equal(tools.at(-1)!.done, true);
    assert.equal(tools.at(-1)!.failed, undefined);
  } finally {
    await session.close();
  }
});

for (const closed of [false, true]) {
  test(`unsent command context can be taken once ${closed ? 'after close' : 'before the next prompt'}`, async () => {
    const { session, cwd } = await fixture();

    try {
      await session.shell('printf alpha');
      await session.shell('printf beta');

      if (closed) await session.close();

      assert.deepEqual(session.takeUnreadContext!(), [
        '<bash-input>printf alpha</bash-input>\n<bash-stdout>alpha</bash-stdout><bash-stderr></bash-stderr>',
        '<bash-input>printf beta</bash-input>\n<bash-stdout>beta</bash-stdout><bash-stderr></bash-stderr>',
      ]);

      assert.deepEqual(session.takeUnreadContext!(), []);

      if (!closed) {
        await session.send('next');
        assert.equal(await content(cwd), 'next');
      }
    } finally {
      await session.close();
    }
  });
}

for (const condition of [
  'written',
  'backpressure',
  'throwing writer',
  'control before input',
]) {
  test(`dispatch failure recovers only unwritten command context (${condition})`, async () => {
    const { session, cwd, child } = await fixture(undefined, 'hold-initial');
    const command = "printf 'boundary-output\\n'";
    const record = `<bash-input>${command}</bash-input>\n<bash-stdout>boundary-output\n</bash-stdout><bash-stderr></bash-stderr>`;

    try {
      await session.shell(command);
      const write = child.stdin.write.bind(child.stdin);

      child.stdin.write = (...args) => {
        const frame = JSON.parse(String(args[0])) as
          SDKControlRequest | SDKUserMessage;

        const result = Reflect.apply(write, child.stdin, args) as boolean;

        if (
          condition === 'control before input' &&
          frame.type === 'control_request' &&
          frame.request.subtype === 'get_context_usage'
        )
          assert.equal(child.kill('SIGTERM'), true);

        return condition === 'backpressure' && frame.type === 'user'
          ? false
          : result;
      };

      if (condition === 'throwing writer') {
        const write = child.stdin._write.bind(child.stdin);

        child.stdin._write = (chunk, encoding, callback) => {
          const frame = JSON.parse(String(chunk)) as SDKUserMessage;

          if (frame.type === 'user') {
            // release the pending write so the SDK can end stdin during shutdown.
            callback();

            throw new Error('fixture write failure');
          }

          write(chunk, encoding, callback);
        };
      }

      const held = join(cwd, 'held.json');
      await writeFile(held, '');
      const turn = session.send('reply');

      if (condition === 'control before input') await session.contextUsage();
      else if (condition !== 'throwing writer') {
        await written(held, async () => {
          const frames = (await jsonLines(held)) as SDKUserMessage[];

          return frames.some((frame) =>
            JSON.stringify(frame.message.content).includes('<bash-input>'),
          );
        });

        assert.equal(child.kill('SIGTERM'), true);
      }

      const result = await within(turn, 5000, 'the failed command reply');
      assert.equal(result.status, 'failed');

      if (condition === 'throwing writer')
        assert.match(result.error ?? '', /fixture write failure/);

      assert.deepEqual(
        result.unreadContext ?? [],
        condition === 'control before input' ? [record] : [],
      );

      assert.equal(
        result.inputUnsent,
        condition === 'control before input' ? true : undefined,
      );

      assert.deepEqual(session.takeUnreadContext!(), []);
    } finally {
      if (
        condition === 'throwing writer' &&
        child.exitCode === null &&
        child.signalCode === null
      )
        child.kill('SIGTERM');

      await session.close();
      assert.ok(child.exitCode !== null || child.signalCode !== null);
    }
  });
}

test('the held Claude fixture can start with a result already waiting', async () => {
  const cwd = await scratch('witch-claude-result-');

  const cli = fileURLToPath(
    new URL('../../fixtures/claude.mjs', import.meta.url),
  );

  await writeFile(
    join(cwd, 'events-1.json'),
    JSON.stringify([{ type: 'result', result: 'pre-staged' }]),
  );

  const output = execFileSync(process.execPath, [cli, 'hold-initial'], {
    cwd,
    input: '',
    encoding: 'utf8',
    timeout: 3000,
  });

  const first = JSON.parse(output.split('\n')[0]!) as {
    type: string;
    result: string;
  };

  assert.equal(first.type, 'result');
  assert.equal(first.result, 'pre-staged');
});

test('dispatch failure recovers only the later unsent command in a turn', async () => {
  const { connect, children, cwd } = await launcher();
  let commands = 0;
  const seen = observe();
  const steered = join(cwd, 'steered.jsonl');
  await writeFile(steered, '');

  const session = await connect({
    onEvent: seen.onEvent,
    onShell: async (pid) => {
      if (pid === undefined && ++commands === 2)
        assert.equal(children[0]!.kill('SIGTERM'), true);
    },
  });

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));

    assert.equal(
      await session.steer('first reply', { command: 'printf alpha' }),
      true,
    );

    await written(steered, async () => (await jsonLines(steered)).length === 1);
    await session.contextUsage();

    assert.equal(
      await session.steer('second reply', { command: 'printf beta' }),
      true,
    );

    const result = await within(turn, 5000, 'the failed second reply');
    assert.equal(result.status, 'failed');
    assert.equal(result.inputUnsent, undefined);

    assert.deepEqual(result.unreadContext, [
      '<bash-input>printf beta</bash-input>\n<bash-stdout>beta</bash-stdout><bash-stderr></bash-stderr>',
    ]);

    assert.deepEqual(session.takeUnreadContext!(), []);
    assert.equal((await jsonLines(steered)).length, 1);
  } finally {
    await session.close();

    assert.ok(
      children.every(
        (child) => child.exitCode !== null || child.signalCode !== null,
      ),
    );
  }
});

test("a shell command refuses steering, and an interrupt kills it, ends it interrupted and keeps its record for the next prompt with the next command's", async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const shell = session.shell(waiting);
    const pid = await shellStarted(seen, cwd);
    assert.equal(await session.steer('more'), false);
    await session.interrupt();

    assert.equal(
      (await within(shell, 3000, 'the interrupted command')).status,
      'interrupted',
    );

    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

    assert.equal(
      (await within(session.shell('echo second'), 3000, 'the next command'))
        .status,
      'completed',
    );

    await session.send('next');

    const blocks = JSON.parse(
      await readFile(join(cwd, 'content.json'), 'utf8'),
    ) as { text: string }[];

    assert.equal(blocks.length, 3);

    assert.ok(
      blocks[0]!.text.endsWith(
        '<bash-stderr>started\n[Request interrupted by user]</bash-stderr>',
      ),
      blocks[0]!.text,
    );

    assert.equal(
      blocks[1]!.text,
      '<bash-input>echo second</bash-input>\n<bash-stdout>second\n</bash-stdout><bash-stderr></bash-stderr>',
    );

    assert.equal(blocks[2]!.text, 'next');
  } finally {
    await session.close();
  }
});

test('closing the session during a shell command kills it, and the shell settles without throwing', async () => {
  const seen = observe();
  const { session, cwd, gate } = await gatedFixture(seen);

  try {
    const shell = session.shell(waiting);
    const pid = await shellStarted(seen, cwd);
    assert.ok(gate.groups.has(pid));
    await session.close();
    await within(shell, 3000, 'the closed command');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(gate.groups.size, 0);
  } finally {
    if (!session.closed) await session.close();
  }
});

test('close waits for the interrupted command record when a detached child holds its output pipe', async ({
  signal,
  task,
}) => {
  const seen = observe();
  const { session, cwd, child, gate } = await gatedFixture(seen);
  const done = join(cwd, 'done');
  const command = `'${process.execPath.replaceAll("'", "'\\''")}' pipe-holder.cjs`;
  let shell: ReturnType<typeof session.shell> | undefined;
  let started = false;

  try {
    await writeFile(done, '');

    await writeFile(
      join(cwd, 'pipe-holder.cjs'),
      `const { spawn } = require('node:child_process');
const { openSync } = require('node:fs');
spawn('/bin/sh', ['-c', 'echo partial-output; read -r answer <&3; echo done >done'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit', openSync('go', 'r')],
});
`,
    );

    shell = session.shell(command);

    await seen.received(() =>
      seen.output(command).includes('partial-output\n'),
    );

    started = true;
    const exited = Promise.all([gate.exited, once(child, 'close')]);

    // the drain mocks setTimeout, so a disabled runner timeout needs its own real clock.
    const watchdog =
      task.timeout > 0 && Number.isFinite(task.timeout)
        ? signal
        : AbortSignal.timeout(3000);

    await drainShell(session.close(), exited, 3000, watchdog);

    assert.deepEqual(session.takeUnreadContext!(), [
      `<bash-input>${command}</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>partial-output\n[Request interrupted by user]</bash-stderr>`,
    ]);

    assert.equal((await shell).status, 'interrupted');
    assert.deepEqual(session.takeUnreadContext!(), []);
  } finally {
    await allow(cwd, 'go');
    await session.close();

    if (shell) await within(shell, 3000, 'the interrupted command');

    if (started)
      await written(
        done,
        async () => (await readFile(done, 'utf8')) === 'done\n',
      );
  }
});

for (const fails of [false, true]) {
  test(`close waits for the final shell report to ${fails ? 'reject' : 'finish'} before clearing the native process`, async () => {
    const reporting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reports: string[] = [];
    const { connect, children } = await launcher();

    const session = await connect({
      onShell: async (pid) => {
        if (pid !== undefined) return;

        reporting.resolve();
        await release.promise;
        reports.push('shell');

        if (fails) throw new Error('shell report failed');
      },
      onProcess: async (pid) => {
        if (pid === undefined) reports.push('native');
      },
    });

    const nativeClosed = once(children[0]!, 'close');
    const shell = session.shell('printf reported');

    const result = fails
      ? assert.rejects(shell, /shell report failed/)
      : shell.then((result) => assert.equal(result.status, 'completed'));

    try {
      await within(reporting.promise, 3000, 'the final shell report');
      const closing = session.close();
      await within(nativeClosed, 3000, 'the native process exit');
      await tick();
      assert.deepEqual(reports, []);
      release.resolve();
      await within(Promise.all([closing, result]), 3000, 'session close');
      assert.deepEqual(reports, ['shell', 'native']);
    } finally {
      release.resolve();
      await session.close();
      await result;
    }
  });
}

test("a shell command reports its shell's pid as it starts and undefined once it ends, after the start's report settles", async () => {
  const done = Promise.withResolvers<void>();
  const texts: string[] = [];
  const reports: string[] = [];
  const { connect } = await launcher();

  const session = await connect({
    onEvent: (event) => {
      if (event.type !== 'tool') return;

      texts.push(event.text);

      if (event.done) done.resolve();
    },
    onShell: async (pid) => {
      reports.push(`report ${pid}`);

      if (pid === undefined) return;

      // throws once the shell is reaped
      process.kill(pid, 0);
      // still pending when the command ends, however fast it runs
      await done.promise;
      reports.push('settled');
    },
  });

  try {
    await within(session.shell('echo $$'), 3000, 'the command');
    const pid = Number(texts.join('').trim());
    assert.deepEqual(reports, [`report ${pid}`, 'settled', 'report undefined']);
  } finally {
    await session.close();
  }
});

test('a shell report that rejects fails the command once it ends, without an unhandled rejection', async () => {
  const texts: string[] = [];
  const { connect, cwd } = await launcher();
  const pipe = await shellGate(cwd);
  onTestFinished(pipe.close);

  const session = await connect({
    onEvent: (event) => {
      if (event.type === 'tool') texts.push(event.text);
    },
    onShell: async (pid) => {
      if (pid === undefined) return;

      pipe.onSpawn(pid);

      throw new Error('no shell record');
    },
  });

  try {
    const rejected = assert.rejects(
      session.shell('read -r answer <go; echo ended'),
      /no shell record/,
    );

    const finished = settled(rejected);
    assert.equal(pipe.groups.size, 1);
    await tick();
    assert.equal(finished(), false);
    await allow(cwd, 'go');
    await within(rejected, 3000, 'rejected shell report');
    assert.equal(pipe.groups.size, 0);
    assert.equal(texts.join(''), 'ended\n');
  } finally {
    await session.close();
  }
});

test('missing shell events and file writes release the waiting test before teardown', async () => {
  const file = join(await scratch('witch-missing-event-'), 'output');
  await writeFile(file, '');
  const log = eventLog<string>();
  const matches = vi.fn(() => false);
  const ended = new AbortController();
  follow(ended.signal);
  const event = assert.rejects(log.received(matches), /timed out/);

  const output = assert.rejects(
    written(file, async () => false),
    /output timed out/,
  );

  ended.abort();
  await Promise.all([event, output]);
  log.record('late');
  await tick();
  assert.equal(matches.mock.calls.length, 0);
});

test('an already cancelled wait skips the file watch and the first read', async () => {
  const file = join(await scratch('witch-cancelled-'), 'missing');
  const reason = new Error('cancelled');
  const ready = vi.fn(async () => true);

  await assert.rejects(
    written(file, ready, AbortSignal.abort(reason)),
    (error) => error === reason,
  );

  assert.equal(ready.mock.calls.length, 0);
});

test('a cancelled event wait releases the subscription and a completed wait drops its abort listener', async () => {
  const stop = new AbortController();
  const source = new EventTarget();

  const waiting = onChange(
    (notify) => {
      source.addEventListener('change', notify);

      return () => source.removeEventListener('change', notify);
    },
    () => false,
    stop.signal,
  );

  assert.equal(getEventListeners(source, 'change').length, 1);
  const log = eventLog<string>();
  log.record('ready');
  await log.received((event) => event === 'ready', stop.signal);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 1);
  stop.abort(new Error('cancelled'));
  await assert.rejects(waiting, /cancelled/);
  assert.equal(getEventListeners(source, 'change').length, 0);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
});

/** what a session reports, for the commands steered after a reply. */
function observe() {
  const { record, received } = eventLog<AgentEvent>();
  const texts: string[] = [];
  const tools: Extract<AgentEvent, { type: 'tool' }>[] = [];
  const skills: string[] = [];
  const notices: string[] = [];

  const onEvent = (event: AgentEvent) => {
    if (event.type === 'text') texts.push(event.text);
    else if (event.type === 'tool') tools.push(event);
    else if (event.type === 'skills')
      skills.push(...event.skills.map(({ name }) => name));
    else if (event.type === 'notice') notices.push(event.text);

    record(event);
  };

  const row = (command: string) => {
    const id = tools.find(({ title }) => title === command)?.id;

    return tools.filter((tool) => tool.id === id);
  };

  const ended = (command: string) => row(command).some((tool) => tool.done);

  const output = (command: string) =>
    row(command)
      .map(({ text }) => text)
      .join('');

  return { texts, skills, notices, onEvent, ended, output, received };
}

/** the blocks a steered command's reply goes as, its record first. */
const replyBlocks = (command: string, stdout: string) => [
  {
    type: 'text',
    text: `<bash-input>${command}</bash-input>\n<bash-stdout>${stdout}</bash-stdout><bash-stderr></bash-stderr>`,
  },
  { type: 'text', text: 'reply' },
];

const allow = (cwd: string, ...names: string[]) =>
  Promise.all(
    names.map((name) =>
      name === 'go'
        ? writeFile(join(cwd, name), 'yes\n')
        : writeMarker(cwd, name),
    ),
  );

const gated = 'read -r answer <go; echo held';
const waiting = 'echo $$ >shell.pid; echo started; read -r answer <go';

async function shellStarted(seen: ReturnType<typeof observe>, cwd: string) {
  await seen.received(() => seen.output(waiting).includes('started\n'));
  const pid = Number(await readFile(join(cwd, 'shell.pid'), 'utf8'));
  process.kill(pid, 0);

  return pid;
}

async function gatedFixture(seen: ReturnType<typeof observe>) {
  const { cwd, children, connect } = await launcher();
  const gate = await shellGate(cwd);
  onTestFinished(gate.close);

  const session = await connect({
    onEvent: seen.onEvent,
    onShell: async (pid) => {
      if (pid !== undefined) gate.onSpawn(pid);
    },
  });

  const flushShellInput = async () => {
    await seen.received(() => seen.ended(gated));
    // let a released reply reach stdin before the control request. the row ends before the shell reports settle.
    await tick();
    assert.equal(await session.contextUsage(), 12.5);
  };

  return { session, cwd, child: children[0]!, gate, flushShellInput };
}

test('a model change waits while a foreground shell command runs outside a turn', async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const command = session.shell(gated);

    await seen.received(
      (event) => event.type === 'tool' && event.title === gated,
    );

    assert.equal(session.shellRunning, true);
    assert.equal(session.canSelectModel('claude-b'), false);

    await assert.rejects(
      session.selectModel('claude-b'),
      /Stop the current turn/,
    );

    await allow(cwd, 'go');
    await within(command, 2000, 'the shell command');
    assert.equal(session.shellRunning, false);
    await session.selectModel('claude-b');
    assert.equal(session.info.model, 'claude-b');
  } finally {
    await allow(cwd, 'go');
    await session.close();
  }
});

test('a command steered after the result runs, refuses other prompts while it runs, then steers its record and reply', async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const turn = session.send('background familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: gated }), true);

    await seen.received(
      (event) => event.type === 'tool' && event.title === gated,
    );

    assert.equal(session.shellRunning, true);
    assert.equal(session.replied, false);
    assert.equal(await session.steer('more'), false);
    assert.equal(session.takesModel, false);

    await assert.rejects(
      session.selectModel('claude-b'),
      /Stop the current turn/,
    );

    await allow(cwd, 'go');
    const steered = join(cwd, 'steered.jsonl');
    const expected = [replyBlocks(gated, 'held\n')];
    await seen.received(() => seen.texts.includes('Answered.'));
    assert.equal(session.shellRunning, false);
    await allow(cwd, 'allow-idle');
    assert.equal((await within(turn, 2000, 'turn')).status, 'completed');
    assert.deepEqual(await jsonLines(steered), expected);
  } finally {
    await session.close();
  }
});

test("a turn whose familiar reports while a steered command runs stays open through Claude Code's idle until the command's reply is answered", async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    let finished = false;

    const turn = session.send('reporting familiar').then((result) => {
      finished = true;

      return result;
    });

    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: gated }), true);
    await allow(cwd, 'allow-report', 'allow-idle');
    await seen.received(() => seen.skills.includes('after-idle'));
    assert.equal(finished, false);
    await allow(cwd, 'go');
    assert.equal((await within(turn, 3000, 'turn')).status, 'completed');
    assert.deepEqual(await content(cwd), replyBlocks(gated, 'held\n'));
  } finally {
    await session.close();
  }
});

test("a command that ends while Claude Code answers the familiar's report sends its reply only once Claude Code is idle", async () => {
  const seen = observe();
  const { session, cwd, flushShellInput } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: gated }), true);
    await allow(cwd, 'allow-report');
    await seen.received(() => seen.texts.includes('Reported.'));
    await allow(cwd, 'go');
    await flushShellInput();
    await allow(cwd, 'allow-idle');
    assert.equal((await within(turn, 3000, 'turn')).status, 'completed');
    assert.deepEqual(await content(cwd), replyBlocks(gated, 'held\n'));
    await assert.rejects(access(join(cwd, 'early.jsonl')), { code: 'ENOENT' });
  } finally {
    await session.close();
  }
});

test('a command that ends while Claude Code runs again after idle sends its reply only once Claude Code is idle again', async () => {
  const seen = observe();
  const { session, cwd, flushShellInput } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: gated }), true);
    await allow(cwd, 'allow-report', 'allow-idle');
    await seen.received(() => seen.skills.includes('after-idle'));
    await allow(cwd, 'allow-run');
    await seen.received(() => seen.texts.includes('Brewed.'));
    await allow(cwd, 'go');
    await flushShellInput();
    await allow(cwd, 'allow-rest');
    assert.equal((await within(turn, 3000, 'turn')).status, 'completed');
    assert.deepEqual(await content(cwd), replyBlocks(gated, 'held\n'));
    await assert.rejects(access(join(cwd, 'early.jsonl')), { code: 'ENOENT' });
  } finally {
    await session.close();
  }
});

test("a reply waiting for Claude Code's idle goes once Claude Code starts another familiar", async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: gated }), true);
    await allow(cwd, 'allow-report');
    await seen.received(() => seen.texts.includes('Reported.'));
    await allow(cwd, 'go');
    await seen.received(() => seen.ended(gated));
    await allow(cwd, 'allow-second');
    assert.equal((await within(turn, 3000, 'turn')).status, 'completed');

    assert.deepEqual(await jsonLines(join(cwd, 'early.jsonl')), [
      replyBlocks(gated, 'held\n'),
    ]);
  } finally {
    await session.close();
  }
});

test('an interrupt during a steered command after Claude Code is idle kills it and ends the turn interrupted, sending the idle CLI no interrupt and no reply', async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: waiting }), true);
    const pid = await shellStarted(seen, cwd);
    await allow(cwd, 'allow-report', 'allow-idle');
    await seen.received(() => seen.skills.includes('after-idle'));
    await within(session.interrupt(), 3000, 'interrupt');
    assert.equal((await within(turn, 2000, 'turn')).status, 'interrupted');
    await assert.rejects(access(join(cwd, 'interrupts.log')));
    assert.equal(await content(cwd), 'reporting familiar');
    await seen.received(() => seen.ended(waiting));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    await session.close();
  }
});

test('an interrupt after the reply while a familiar holds the turn open ends the turn interrupted, though Claude Code sends no fresh result', async () => {
  const seen = observe();
  const { session } = await fixture(seen.onEvent);

  try {
    const turn = session.send('background familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    await within(session.interrupt(), 2000, 'interrupt');

    assert.deepEqual(await within(turn, 2000, 'turn'), {
      status: 'interrupted',
      text: 'Finished.',
    });
  } finally {
    await session.close();
  }
});

test('a model change reaches Claude during a turn before and after its reply', async () => {
  const busy = working();
  const seen = observe();

  const { session, cwd, child } = await fixture((event) => {
    busy.onEvent(event);
    seen.onEvent(event);
  });

  const models: string[] = [];
  const write = child.stdin.write;

  child.stdin.write = (...args) => {
    const frame = JSON.parse(String(args[0])) as
      SDKControlRequest | SDKUserMessage;

    if (
      frame.type === 'control_request' &&
      frame.request.subtype === 'set_model'
    )
      models.push(frame.request.model!);

    return Reflect.apply(write, child.stdin, args) as boolean;
  };

  try {
    const first = session.send('steerable');
    await within(busy.seen, 2000, 'first output');
    assert.equal(session.replied, false);
    await session.selectModel('claude-b');
    assert.deepEqual(models, ['claude-b']);
    assert.equal(session.info.model, 'claude-b');
    assert.equal(await session.steer('wrap up'), true);
    await within(first, 2000, 'the first turn');
    const second = session.send('background familiar');
    await seen.received(() => seen.skills.includes('result-2'));
    assert.equal(session.replied, true);
    await session.selectModel('claude-c');
    assert.deepEqual(models, ['claude-b', 'claude-c']);
    assert.equal(session.info.model, 'claude-c');
    assert.equal(await session.steer('meanwhile'), true);
    await allow(cwd, 'allow-idle');
    assert.equal((await within(second, 2000, 'turn')).status, 'completed');
  } finally {
    await session.close();
  }
});

for (const mode of [undefined, 'first-reply-read']) {
  test(
    mode
      ? 'an interrupt recovers only command records named by its receipt'
      : 'an interrupt returns unread command records separately from ordinary prompts',
    async () => {
      const seen = observe();
      const { session, cwd } = await fixture(seen.onEvent, mode);
      const steered = join(cwd, 'steered.jsonl');

      const records = [
        "<bash-input>printf 'alpha\\n'</bash-input>\n<bash-stdout>alpha\n</bash-stdout><bash-stderr></bash-stderr>",
        "<bash-input>printf 'beta\\n' >&2; exit 7</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>beta\nExit code 7</bash-stderr>",
      ];

      try {
        await writeFile(steered, '');
        const turn = session.send('reporting familiar');
        await seen.received(() => seen.skills.includes('result-1'));
        const first = "printf 'alpha\\n'";

        assert.equal(
          await session.steer(`!${first}\n\nReply without running it again.`, {
            command: first,
          }),
          true,
        );

        await written(
          steered,
          async () => (await jsonLines(steered)).length === 1,
        );

        assert.equal(await session.steer('between'), true);
        const second = "printf 'beta\\n' >&2; exit 7";

        assert.equal(
          await session.steer(`!${second}\n\nReply without running it again.`, {
            command: second,
          }),
          true,
        );

        await written(
          steered,
          async () => (await jsonLines(steered)).length === 3,
        );

        await within(session.interrupt(), 3000, 'interrupt');
        const result = await within(turn, 2000, 'turn');
        assert.equal(result.status, 'interrupted');
        assert.deepEqual(result.unread, ['between']);
        assert.deepEqual(result.unreadContext, mode ? [records[1]] : records);
        assert.deepEqual(session.takeUnreadContext!(), []);
        assert.equal(session.closed, true);
      } finally {
        await session.close();
      }
    },
  );
}

test('an interrupt recovers a completed idle command from its initial reply', async () => {
  const { session, cwd } = await fixture(undefined, 'hold-initial');
  const command = "printf 'once\\n' >> executions; printf 'initial-output\\n'";
  const record = `<bash-input>${command}</bash-input>\n<bash-stdout>initial-output\n</bash-stdout><bash-stderr></bash-stderr>`;

  try {
    assert.equal((await session.shell(command)).status, 'completed');
    const prompt = `!${command}\n\nReply without running it again.`;
    const held = join(cwd, 'held.json');
    await writeFile(held, '');
    const turn = session.send(prompt);
    await written(held, async () => (await jsonLines(held)).length === 1);

    const input = JSON.parse(await readFile(held, 'utf8')) as {
      message: { content: unknown };
    };

    assert.deepEqual(input.message.content, [
      { type: 'text', text: record },
      { type: 'text', text: prompt },
    ]);

    await within(session.interrupt(), 3000, 'interrupt');
    const result = await within(turn, 2000, 'turn');
    assert.equal(result.status, 'interrupted');
    assert.deepEqual(result.unread, []);
    assert.deepEqual(result.unreadContext, [record]);
    assert.deepEqual(session.takeUnreadContext!(), []);
    assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');
    assert.equal(session.closed, true);
  } finally {
    await session.close();
  }
});

for (const steers of [[], ['a steer']])
  test(`an interrupt before Claude Code reads an ordinary prompt reports it unread (${steers.length} steered)`, async () => {
    const { session, cwd } = await fixture(undefined, 'hold-initial');

    try {
      const held = join(cwd, 'held.json');
      await writeFile(held, '');
      const turn = session.send('an ordinary prompt');
      await written(held, async () => (await jsonLines(held)).length === 1);

      for (const steer of steers)
        assert.equal(await session.steer(steer), true);

      await within(session.interrupt(), 3000, 'interrupt');
      const result = await within(turn, 2000, 'turn');
      assert.equal(result.status, 'interrupted');
      assert.equal(result.inputUnread, true);
      assert.equal(result.inputUnsent, undefined);
      assert.deepEqual(result.unread, steers);
    } finally {
      await session.close();
    }
  });

test("a turn stays open while a steered command's end report is still settling", async () => {
  const seen = observe();
  const settled = Promise.withResolvers<void>();
  const { cwd, connect } = await launcher();

  const session = await connect({
    onEvent: seen.onEvent,
    onShell: async (pid) => {
      if (pid === undefined) await settled.promise;
    },
  });

  try {
    let finished = false;

    const turn = session.send('reporting familiar').then((result) => {
      finished = true;

      return result;
    });

    await seen.received(() => seen.skills.includes('result-1'));

    assert.equal(
      await session.steer('reply', { command: 'echo settled' }),
      true,
    );

    await seen.received(() => seen.ended('echo settled'));
    await allow(cwd, 'allow-report', 'allow-idle');
    await seen.received(() => seen.skills.includes('after-idle'));
    assert.equal(finished, false);
    settled.resolve();
    assert.equal((await within(turn, 3000, 'turn')).status, 'completed');

    assert.deepEqual(
      await content(cwd),
      replyBlocks('echo settled', 'settled\n'),
    );
  } finally {
    settled.resolve();
    await session.close();
  }
});

test('a steered command that fails posts its error and sends no reply', async () => {
  const seen = observe();
  const { cwd, connect } = await launcher();

  const session = await connect({
    onEvent: seen.onEvent,
    onShell: async (pid) => {
      if (pid !== undefined) throw new Error('no shell record');
    },
  });

  try {
    const turn = session.send('background familiar');
    await seen.received(() => seen.skills.includes('result-1'));

    assert.equal(
      await session.steer('reply', { command: 'echo failed' }),
      true,
    );

    await seen.received(() =>
      seen.notices.some((text) => /no shell record/.test(text)),
    );

    assert.equal(await session.steer('meanwhile'), true);
    await allow(cwd, 'allow-idle');
    assert.equal((await within(turn, 2000, 'turn')).status, 'completed');

    assert.equal(
      await readFile(join(cwd, 'steered.jsonl'), 'utf8'),
      '"meanwhile"\n',
    );
  } finally {
    await session.close();
  }
});

test('a held turn fails when the CLI dies after idle, and its steered command stops', async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: waiting }), true);
    const pid = await shellStarted(seen, cwd);
    await allow(cwd, 'allow-report', 'allow-idle');
    await seen.received(() => seen.skills.includes('after-idle'));
    await allow(cwd, 'allow-die');
    const result = await within(turn, 3000, 'turn');
    assert.equal(result.status, 'failed');
    // only end() adds the stderr tail
    assert.match(result.error ?? '', /grandchild line/);
    await seen.received(() => seen.ended(waiting));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    await session.close();
  }
});

test('a shell command run with no turn open keeps running when the CLI dies', async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    await allow(cwd, 'allow-report', 'allow-idle');
    assert.equal((await within(turn, 2000, 'turn')).status, 'completed');
    const shell = session.shell(gated);

    await seen.received(
      (event) => event.type === 'tool' && event.title === gated,
    );

    await allow(cwd, 'allow-die');
    await seen.received((event) => event.type === 'closed');
    assert.ok(session.closed);
    await allow(cwd, 'go');
    assert.equal((await within(shell, 3000, 'command')).status, 'completed');
    assert.match(seen.output(gated), /held/);
  } finally {
    await session.close();
  }
});

test('an interrupt while a command that ended waits for idle sends no reply', async () => {
  const seen = observe();
  const { session, cwd } = await gatedFixture(seen);

  try {
    const turn = session.send('reporting familiar');
    await seen.received(() => seen.skills.includes('result-1'));
    assert.equal(await session.steer('reply', { command: gated }), true);
    await allow(cwd, 'allow-report');
    await seen.received(() => seen.texts.includes('Reported.'));
    await allow(cwd, 'go');
    await seen.received(() => seen.ended(gated));
    await within(session.interrupt(), 3000, 'interrupt');
    assert.equal((await within(turn, 2000, 'turn')).status, 'interrupted');
    await assert.rejects(access(join(cwd, 'early.jsonl')));
    assert.equal(await content(cwd), 'reporting familiar');
  } finally {
    await session.close();
  }
});

const mark = { environment: { WITCH_JOBS: '/x/jobs' }, script: '/x/jobs/env' };

/** runs `body` with another instance's mark in Witch's environment, as when Witch runs inside an agent's command. */
async function insideAnotherWitch(body: () => Promise<void>) {
  const outer = process.env.WITCH_JOBS;
  process.env.WITCH_JOBS = '/outer/jobs/1';

  try {
    await body();
  } finally {
    if (outer === undefined) delete process.env.WITCH_JOBS;
    else process.env.WITCH_JOBS = outer;
  }
}

test("Claude Code gets the mark's script as CLAUDE_ENV_FILE, and the CLI doesn't get the mark", async () => {
  await insideAnotherWitch(async () => {
    const { envs, connect } = await launcher();
    const session = await connect({ mark });

    try {
      assert.equal(envs[0]!.CLAUDE_ENV_FILE, '/x/jobs/env');
      assert.equal(envs[0]!.WITCH_JOBS, '/outer/jobs/1');
    } finally {
      await session.close();
    }
  });
});

test("a ! command's shell gets the mark's environment over Witch's", async (t) => {
  const temporary = await scratch('witch-shell-environment-');
  const previous = process.env.TMPDIR;

  t.onTestFinished(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });

  process.env.TMPDIR = temporary;

  await insideAnotherWitch(async () => {
    const texts: string[] = [];
    const { connect } = await launcher();

    const session = await connect({
      mark,
      onEvent: (event) => {
        if (event.type === 'tool') texts.push(event.text);
      },
    });

    try {
      await within(
        session.shell('printf "%s|%s" "$WITCH_JOBS" "$TMPDIR"'),
        3000,
        'the command',
      );

      assert.equal(texts.join(''), `/x/jobs|${temporary}`);
    } finally {
      await session.close();
    }
  });
});
