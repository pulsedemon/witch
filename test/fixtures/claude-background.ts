import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent } from '../../src/agents/types.js';
import {
  fixture,
  frameWriter,
  jsonLines,
  reportsMarker,
} from './claude-adapter.js';
import { eventLog, written } from './within.js';

export const state = (state: string) => ({
  type: 'system',
  subtype: 'session_state_changed',
  state,
});

export const lifecycle = (
  uuid: string,
  state: string,
  session_id?: string,
) => ({
  type: 'command_lifecycle',
  command_uuid: uuid,
  state,
  ...(session_id ? { session_id } : {}),
});

export const result = (text: string, uuids?: string[]) => ({
  type: 'result',
  result: text,
  ...(uuids ? { user_message_uuids: uuids } : {}),
});

export async function runInit(
  session_id: string,
  user_message_uuids?: string[],
  run = 0,
) {
  const trace = (await jsonLines(
    fileURLToPath(new URL('./native/claude/basic-0.jsonl', import.meta.url)),
  )) as { message: SDKMessage }[];

  const init = trace
    .map(({ message }) => message)
    .filter(
      (message) => message.type === 'system' && message.subtype === 'init',
    )[run];

  assert.ok(init);

  return { ...init, session_id, user_message_uuids };
}

export async function background(sessionState = true, signal?: AbortSignal) {
  const { events, record, received } = eventLog<AgentEvent>();
  let listener: ((event: AgentEvent) => void) | undefined;

  const f = await fixture(
    (e) => {
      record(e);
      listener?.(e);
    },
    'background',
    { sessionState },
  );

  const emit = frameWriter(
    f.cwd,
    (name) => events.some(reportsMarker(name)),
    f.child,
    signal,
  );

  let completions = 0;

  const turn = f.session.send('initial').then((outcome) => {
    completions++;

    return outcome;
  });

  await received(
    sessionState
      ? reportsMarker('result-1')
      : (e) => e.type === 'text' && e.text === 'Working.',
    signal,
  );

  const inputs = async () =>
    (await jsonLines(join(f.cwd, 'inputs.jsonl'))) as SDKUserMessage[];

  // Claude Code's result names the input it answers; one naming none is a run Claude Code started on its own
  const initial = (await inputs())[0]!.uuid!;

  const steer = async (
    text: string,
    options?: Parameters<typeof f.session.steer>[1],
  ) => {
    const before = (await inputs()).length;
    assert.equal(await f.session.steer(text, options), true);
    let uuid = '';

    await written(
      join(f.cwd, 'inputs.jsonl'),
      async () => {
        uuid =
          (await inputs())
            .slice(before)
            .find((input) => input.message.content === text)?.uuid ?? '';

        return !!uuid;
      },
      signal,
    );

    return uuid;
  };

  return {
    ...f,
    events,
    received,
    /** runs `next` on each later event, as the session's caller would. */
    listen: (next: (event: AgentEvent) => void) => {
      listener = next;
    },
    emit,
    turn,
    initial,
    steer,
    inputs,
    completions: () => completions,
  };
}
