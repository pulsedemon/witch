import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentEvent, SessionOptions } from '../../src/agents/types.js';
import { frameWriter, jsonLines, launcher } from './claude-adapter.js';
import { written } from './within.js';

interface Registration {
  hookCallbackIds: string[];
}

/** sends hook callbacks to a scripted Claude through `emit`, the one frame writer its test numbers frames with. */
export async function hookCalls(
  cwd: string,
  emit: ReturnType<typeof frameWriter>,
) {
  const { hooks } = JSON.parse(
    await readFile(join(cwd, 'initialize.json'), 'utf8'),
  ) as { hooks: Record<string, Registration[] | undefined> };

  let requests = 0;

  const hook = async (event: string, matcher: number, input: object) => {
    const id = `hook-request-${++requests}`;

    await emit({
      type: 'control_request',
      request_id: id,
      request: {
        subtype: 'hook_callback',
        callback_id: hooks[event]![matcher]!.hookCallbackIds[0],
        input: {
          hook_event_name: event,
          session_id: 'session',
          transcript_path: '',
          cwd,
          tool_use_id: `tool-${requests}`,
          ...input,
        },
      },
    });

    let response: unknown;

    await written(join(cwd, 'wire.jsonl'), async () => {
      response = (
        (await jsonLines(join(cwd, 'wire.jsonl'))) as {
          type: string;
          response?: { request_id: string; response?: unknown };
        }[]
      ).find(
        (line) =>
          line.type === 'control_response' && line.response?.request_id === id,
      )?.response?.response;

      return response !== undefined;
    });

    return response;
  };

  return { emit, hooks, hook };
}

/** sends frames and hook callbacks to a scripted Claude as Claude Code would. `received` tells when a frame barrier arrived. */
export const hookDriver = (
  cwd: string,
  child: ChildProcessWithoutNullStreams,
  received: (name: string) => boolean | Promise<boolean>,
) => hookCalls(cwd, frameWriter(cwd, received, child));

/** a session whose test sends hook callbacks to it. */
export async function hookSession(options: Partial<SessionOptions>) {
  const events: AgentEvent[] = [];
  const { cwd, children, connect } = await launcher('background');

  const agent = await connect({
    ...options,
    onEvent: (event) => events.push(event),
  });

  const driver = await hookDriver(cwd, children[0]!, (name) =>
    events.some(
      (event) =>
        event.type === 'skills' &&
        event.skills.some((skill) => skill.name === name),
    ),
  );

  const preToolUse = (matcher: number, input: object) =>
    driver.hook('PreToolUse', matcher, input);

  return {
    ...driver,
    agent,
    cwd,
    events,
    matchers: driver.hooks.PreToolUse!,
    preToolUse,
  };
}
