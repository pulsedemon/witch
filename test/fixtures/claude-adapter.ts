import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAdapter } from '../../src/agents/claude/adapter.js';
import type { AgentEvent, SessionOptions } from '../../src/agents/types.js';
import { writeMarker } from './codex-markers.js';
import { scratch } from './scratch.js';
import { eventLog, onChange, written } from './within.js';

const claude = fileURLToPath(new URL('./claude.mjs', import.meta.url));

export function stubClaudeSideQueries(adapter: ClaudeAdapter): void {
  vi.spyOn(adapter, 'latest').mockResolvedValue({});

  vi.spyOn(adapter, 'accountUsage').mockImplementation((_, previous) =>
    Promise.resolve(previous),
  );
}

export interface Control {
  type: string;
  request_id: string;
  request: { subtype: string; skip_behaviors?: boolean };
}

function launch(
  executable: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
) {
  const child = spawn(executable, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    signal,
  }) as ChildProcessWithoutNullStreams;

  const markers = eventLog<string>();
  const requests = eventLog<Control>();

  child.on('message', (message: string | Control) => {
    if (typeof message === 'string') markers.record(message);
    else requests.record(message);
  });

  const reached = (name: string, signal?: AbortSignal) =>
    markers.received((event) => event === name, signal ?? name);

  return Object.assign(child, {
    reached,
    finished: new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    ),
    async pending(subtype: 'get_usage' | 'get_context_usage', previous = '') {
      const latest = () =>
        requests.events.findLast(
          (message) => message.request.subtype === subtype,
        );

      await requests.received(
        (message) => message === latest() && message.request_id !== previous,
        subtype,
      );

      return latest()!;
    },
    /** wait for the first append before subscribing to the file's inode. reconnects share the log. */
    async inputs(count: number, signal?: AbortSignal) {
      await reached('inputs.jsonl', signal);
      const path = join(cwd, 'inputs.jsonl');
      let messages: SDKUserMessage[] = [];

      await written(
        path,
        async () => {
          messages = (await jsonLines(path)) as SDKUserMessage[];

          return messages.length >= count;
        },
        signal,
      );

      assert.equal(messages.length, count);

      return messages;
    },
  });
}

export type ClaudeChild = ReturnType<typeof launch>;

export async function launcher(
  mode?: string,
  usageMode = 'background',
  { sessionState = true } = {},
) {
  const cwd = await scratch('witch-claude-');
  const children: ClaudeChild[] = [];
  const args: string[][] = [];
  const envs: NodeJS.ProcessEnv[] = [];

  const sideChildren: {
    child: ClaudeChild;
    cwd: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  }[] = [];

  const adapter = new ClaudeAdapter((options) => {
    // side queries include the latest-model read, which leaves every settings file out
    if (
      options.args.includes('--no-session-persistence') &&
      !options.args.includes('--tools=Read,Grep,Glob')
    ) {
      const directory = join(cwd, `usage-${sideChildren.length}`);
      mkdirSync(directory);

      const executable =
        usageMode === 'spawn-error'
          ? join(directory, 'missing-claude')
          : process.execPath;

      const child = launch(
        executable,
        [claude, usageMode],
        directory,
        options.signal,
      );

      sideChildren.push({
        child,
        cwd: directory,
        args: options.args,
        env: options.env,
      });

      return child;
    }

    assert.ok(options.args.some((arg) => arg.includes('user,project,local')));
    assert.equal(options.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
    args.push(options.args);
    envs.push(options.env);

    const child = launch(
      process.execPath,
      [
        claude,
        options.args.includes('--tools=Read,Grep,Glob')
          ? 'peer-answer'
          : (mode ?? ''),
        ...(!sessionState ? ['--no-session-state'] : []),
        ...options.args.filter((arg) => arg.startsWith('--session-id')),
      ],
      cwd,
      options.signal,
    );

    children.push(child);

    return child;
  });

  const connect = (options: Partial<SessionOptions> = {}) =>
    adapter.connect({
      cwd,
      executable: '/fake/claude',
      memoryDirectories: [],
      onEvent: () => {},
      onProcess: async () => {},
      ...options,
    });

  return { cwd, children, args, envs, sideChildren, adapter, connect };
}

export async function fixture(
  onEvent: (event: AgentEvent) => void = () => {},
  mode?: string,
  options: { sessionState?: boolean } = {},
) {
  const { cwd, children, connect } = await launcher(
    mode,
    'background',
    options,
  );

  const session = await connect({ onEvent });

  return { session, cwd, child: children[0]! };
}

export const reportsMarker = (name: string) => (event: AgentEvent) =>
  event.type === 'skills' && event.skills[0]?.name === name;

export async function scriptedFixture(
  mode: 'background' | 'compaction' | 'hold-initial',
  sessionState = true,
) {
  const { events, record, received } = eventLog<AgentEvent>();
  const f = await fixture(record, mode, { sessionState });
  const reported = (name: string) => received(reportsMarker(name), name);

  const emit = frameWriter(
    f.cwd,
    (name) => events.some(reportsMarker(name)),
    f.child,
  );

  return { ...f, events, received, reported, emit };
}

/** resolves on the fixture's `Working.` text, so an interrupt can't land ahead of the queued prompt. */
export function working() {
  const seen = Promise.withResolvers<void>();

  const onEvent = (event: AgentEvent) => {
    if (event.type === 'text' && event.text === 'Working.') seen.resolve();
  };

  return { seen: seen.promise, onEvent };
}

/** the JSON lines the fixture wrote, or none while the file is missing or half written. */
export async function jsonLines(file: string): Promise<unknown[]> {
  try {
    return (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
  } catch {
    return [];
  }
}

export const content = async (cwd: string) =>
  JSON.parse(await readFile(join(cwd, 'content.json'), 'utf8')) as unknown;

const textOf = (content: SDKUserMessage['message']['content']) =>
  typeof content === 'string'
    ? content
    : content
        .flatMap((block) => (block.type === 'text' ? block.text : []))
        .join('\n');

/** the last typed message the fixture received, and the text of the Witch context message sent ahead of it. */
export async function typedSend(cwd: string) {
  const log = join(cwd, 'inputs.jsonl');
  const inputs = (await jsonLines(log)) as SDKUserMessage[];
  const index = inputs.findLastIndex(({ origin }) => origin?.kind === 'human');
  assert.notEqual(index, -1, `could not read human-origin input from ${log}.`);
  const ahead = inputs[index - 1];

  return {
    prompt: textOf(inputs[index]!.message.content),
    context: ahead?.shouldQuery === false ? textOf(ahead.message.content) : '',
  };
}

export function frameWriter(
  cwd: string,
  received: (name: string) => boolean | Promise<boolean>,
  child: ChildProcessWithoutNullStreams,
  signal?: AbortSignal,
) {
  let stdout = '';
  let stderr = '';
  let closed = child.stdout.closed;

  const captureOut = (chunk: Buffer) => {
    stdout = (stdout + chunk.toString()).slice(-16384);
  };

  const captureErr = (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-16384);
  };

  child.stdout.on('data', captureOut);
  child.stderr.on('data', captureErr);

  child.once('close', () => {
    closed = true;
    child.stdout.off('data', captureOut);
    child.stderr.off('data', captureErr);
  });

  let sequence = 0;

  return async (...frames: object[]) => {
    const index = ++sequence;
    const expected = `barrier-${index}`;
    await writeMarker(cwd, `events-${index}.json`, frames);
    const started = performance.now();
    let wake = null as NodeJS.ErrnoException | null;

    try {
      // the child wakes on this message as well as on the append `writeMarker` just made.
      // it reads each frame file once, so a failed wake only matters when the barrier below fails too.
      if (child.connected)
        await new Promise<void>((resolve) => {
          child.send('frame-written', (error) => {
            wake = error;
            resolve();
          });
        });

      const closing = Promise.withResolvers<void>();

      await onChange(
        (notify) => {
          const finish = () => {
            closing.resolve(tick());
            notify();
          };

          child.stdout.on('data', notify);
          child.once('close', finish);

          return () => {
            child.stdout.off('data', notify);
            child.off('close', finish);
          };
        },
        async () => {
          // let the adapter consume the entire chunk before checking the barrier.
          await tick();
          const final = closed;

          // give a pending observer the final stdout without starting a second subscription.
          const delivered = await Promise.race([
            received(expected),
            final ? tick() : closing.promise,
          ]);

          if (delivered) return true;

          if (delivered === false && !final) return false;

          throw new Error(`scripted Claude closed before ${expected}`);
        },
        signal ?? 'native frame barrier',
      );
    } catch (cause) {
      throw new Error(
        JSON.stringify(
          {
            expected,
            file: join(cwd, `events-${index}.json`),
            frames,
            elapsedMs: performance.now() - started,
            child: {
              pid: child.pid,
              exitCode: child.exitCode,
              signalCode: child.signalCode,
            },
            wake: wake && { code: wake.code, message: wake.message },
            stdout,
            stderr,
          },
          null,
          2,
        ),
        { cause },
      );
    }
  };
}
