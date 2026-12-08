import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { test } from 'vitest';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { pushInitialInput } from '../../../src/agents/claude/initial-input.js';
import {
  createTurn,
  unreadInput,
  unwrittenInput,
} from '../../../src/agents/claude/turn.js';
import type { AgentEvent } from '../../../src/agents/types.js';
import {
  fixture,
  frameWriter,
  jsonLines,
} from '../../fixtures/claude-adapter.js';
import {
  background,
  lifecycle,
  result,
  runInit,
  state,
} from '../../fixtures/claude-background.js';
import { until, within } from '../../fixtures/within.js';
import { join } from 'node:path';

const human = { kind: 'human' };

const readInputs = async (cwd: string) =>
  (await jsonLines(join(cwd, 'inputs.jsonl'))) as SDKUserMessage[];

test('a typed send with context sends the context unstamped and unqueried, then the prompt as human', async () => {
  const { session, cwd } = await fixture();

  try {
    const outcome = await session.send('What is next?', {
      context: 'Witch context',
      typed: true,
    });

    assert.equal(outcome.status, 'completed');
    const [context, typed] = await readInputs(cwd);
    assert.equal(context!.message.content, 'Witch context');
    assert.equal(context!.origin, undefined);
    assert.equal(context!.shouldQuery, false);
    assert.equal(context!.client_composed, true);
    assert.equal(typed!.message.content, 'What is next?');
    assert.deepEqual(typed!.origin, human);
    assert.equal(typed!.shouldQuery, undefined);
  } finally {
    await session.close();
  }
});

test('a typed send with nothing ahead of it goes alone as human', async () => {
  const { session, cwd } = await fixture();

  try {
    await session.send('Just this', { typed: true });
    const inputs = await readInputs(cwd);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]!.message.content, 'Just this');
    assert.deepEqual(inputs[0]!.origin, human);
  } finally {
    await session.close();
  }
});

test('a typed send with command records and no Witch context puts the records in a context message', async () => {
  const { session, cwd } = await fixture();

  try {
    await session.shell('printf alpha');
    await session.send('Ask', { typed: true });
    const [context, typed] = await readInputs(cwd);

    assert.equal(
      context!.message.content,
      '<bash-input>printf alpha</bash-input>\n<bash-stdout>alpha</bash-stdout><bash-stderr></bash-stderr>',
    );

    assert.equal(context!.shouldQuery, false);
    assert.equal(context!.origin, undefined);
    assert.equal(typed!.message.content, 'Ask');
    assert.deepEqual(typed!.origin, human);
  } finally {
    await session.close();
  }
});

for (const purpose of ['user', 'pr-review'] as const)
  test(`an untyped ${purpose} send goes as one message with no origin`, async () => {
    const { session, cwd } = await fixture();

    try {
      await session.send('Work', { context: 'Witch context', purpose });
      const inputs = await readInputs(cwd);
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0]!.origin, undefined);
      assert.equal(inputs[0]!.shouldQuery, undefined);

      assert.equal(
        inputs[0]!.message.content,
        `Witch context\n\n${purpose === 'user' ? 'User' : 'Witch'} request:\nWork`,
      );
    } finally {
      await session.close();
    }
  });

test("the context message's zero-turn result doesn't finish the turn, and the typed answer is its text", async () => {
  const { session } = await fixture(undefined, undefined, {
    sessionState: false,
  });

  try {
    const outcome = await session.send('Ask', {
      context: 'Witch context',
      typed: true,
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.text, 'Finished.');
  } finally {
    await session.close();
  }
});

test('familiar reports on a typed send are consumed once the context result names them', async () => {
  const events: AgentEvent[] = [];
  const f = await fixture((event) => events.push(event), 'hold-initial');

  const emit = frameWriter(
    f.cwd,
    (name) =>
      events.some((e) => e.type === 'skills' && e.skills[0]?.name === name),
    f.child,
  );

  try {
    const sending = f.session.send('Ask', {
      typed: true,
      familiarReports: ['a report'],
    });

    await until(
      'both messages written',
      async () => (await readInputs(f.cwd)).length === 2,
    );

    const [context] = await readInputs(f.cwd);
    await emit(result('', [context!.uuid!]));
    f.child.kill();
    const outcome = await within(sending, 2000, 'the split turn');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.familiarReportDelivery, 'consumed');
  } finally {
    await f.session.close();
  }
});

test('a steer carries human origin only when typed', async () => {
  const f = await background();

  try {
    const stamped = await f.steer('typed words', { typed: true });
    const plain = await f.steer('witch words');

    const context = await f.steer('resent context', {
      contextOnly: true,
      typed: undefined,
    });

    const inputs = await f.inputs();

    const origin = (uuid: string) =>
      inputs.find((input) => input.uuid === uuid)!.origin;

    assert.deepEqual(origin(stamped), human);
    assert.equal(origin(plain), undefined);
    assert.equal(origin(context), undefined);
  } finally {
    await f.session.close();
  }
});

test('a typed send keeps command records on the context message alone, so unsent or unread input returns them once', () => {
  const turn = createTurn();
  const pushed: string[] = [];

  pushInitialInput(
    turn,
    () => {
      pushed.push(randomUUID());

      return pushed.at(-1)!;
    },
    {
      prompt: 'look',
      options: { context: 'Witch context', typed: true },
      records: ['ran ls'],
      blocks: [],
    },
  );

  const [context, typed] = pushed;
  assert.equal(turn.context, context);
  assert.equal(turn.initialInput, typed);
  assert.deepEqual(unwrittenInput(turn).unreadContext, ['ran ls']);

  assert.deepEqual(unreadInput(turn, [context!, typed!]).unreadContext, [
    'ran ls',
  ]);

  // the CLI took the context message but not the typed one
  turn.commandRecords.get(context!)!.writeAttempted = true;
  const unsent = unwrittenInput(turn);
  assert.equal(unsent.inputUnsent, true);
  assert.equal(unsent.unreadContext, undefined);
});

test("a typed send's reports go unread only when the context message carrying them does", () => {
  const split = () => {
    const turn = createTurn();
    turn.initialReportDelivery = 'unconfirmed';
    const pushed: string[] = [];

    pushInitialInput(
      turn,
      () => {
        pushed.push(randomUUID());

        return pushed.at(-1)!;
      },
      {
        prompt: 'look',
        options: { typed: true },
        records: [],
        blocks: [],
        reports: ['a report'],
      },
    );

    return { turn, context: pushed[0]!, typed: pushed[1]! };
  };

  const written = split();
  written.turn.commandRecords.get(written.context)!.writeAttempted = true;
  assert.equal(unwrittenInput(written.turn).inputUnsent, true);
  assert.equal(written.turn.initialReportDelivery, 'unconfirmed');
  const unsent = split();
  unwrittenInput(unsent.turn);
  assert.equal(unsent.turn.initialReportDelivery, 'unread');
  const typedQueued = split();
  unreadInput(typedQueued.turn, [typedQueued.typed]);
  assert.equal(typedQueued.turn.initialReportDelivery, 'unconfirmed');
  const bothQueued = split();
  unreadInput(bothQueued.turn, [bothQueued.context, bothQueued.typed]);
  assert.equal(bothQueued.turn.initialReportDelivery, 'unread');
});

test('a typed send puts records, reports and Witch context in the context message, and the spell and its images in the typed one', async () => {
  const { session, cwd } = await fixture();
  const shot = join(cwd, 'shot.png');

  try {
    await writeFile(shot, 'png bytes');
    await session.shell('printf alpha');

    await session.send('/review main', {
      typed: true,
      context: 'Witch context',
      skill: { name: 'review', args: 'main' },
      images: [shot],
      familiarReports: ['worker report'],
    });

    const [context, typed] = await readInputs(cwd);

    assert.deepEqual(context!.message.content, [
      {
        type: 'document',
        source: {
          type: 'text',
          media_type: 'text/plain',
          data: 'worker report',
        },
      },
      {
        type: 'text',
        text: '<bash-input>printf alpha</bash-input>\n<bash-stdout>alpha</bash-stdout><bash-stderr></bash-stderr>',
      },
      { type: 'text', text: 'Witch context' },
    ]);

    assert.equal(context!.origin, undefined);

    assert.deepEqual(typed!.message.content, [
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: Buffer.from('png bytes').toString('base64'),
        },
      },
      { type: 'text', text: '/review main' },
    ]);

    assert.deepEqual(typed!.origin, human);
  } finally {
    await session.close();
  }
});

test('a refused context message fails the typed turn and leaves its reports unread', async () => {
  const events: AgentEvent[] = [];
  const f = await fixture((event) => events.push(event), 'hold-initial');

  const emit = frameWriter(
    f.cwd,
    (name) =>
      events.some((e) => e.type === 'skills' && e.skills[0]?.name === name),
    f.child,
  );

  try {
    const sending = f.session.send('Ask', {
      typed: true,
      context: 'Witch context',
      familiarReports: ['a report'],
    });

    await until(
      'both messages written',
      async () => (await readInputs(f.cwd)).length === 2,
    );

    const [context, typed] = (await readInputs(f.cwd)).map(({ uuid }) => uuid!);

    await emit(
      state('running'),
      lifecycle(context!, 'refused'),
      lifecycle(typed!, 'started'),
      await runInit(f.session.info.id, [typed!]),
      result('Done', [typed!]),
      lifecycle(typed!, 'completed'),
      state('idle'),
    );

    const outcome = await within(sending, 2000, 'the split turn');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error, 'Claude refused a prompt');
    assert.equal(outcome.familiarReportDelivery, 'unread');
  } finally {
    await f.session.close();
  }
});

test("a failed result for the context message fails the typed turn, though the prompt's own result succeeds", async () => {
  const events: AgentEvent[] = [];
  const f = await fixture((event) => events.push(event), 'hold-initial');

  const emit = frameWriter(
    f.cwd,
    (name) =>
      events.some((e) => e.type === 'skills' && e.skills[0]?.name === name),
    f.child,
  );

  try {
    const sending = f.session.send('Ask', {
      typed: true,
      context: 'Witch context',
    });

    await until(
      'both messages written',
      async () => (await readInputs(f.cwd)).length === 2,
    );

    const [context, typed] = (await readInputs(f.cwd)).map(({ uuid }) => uuid!);
    const id = f.session.info.id;

    await emit(
      state('running'),
      lifecycle(context!, 'started'),
      await runInit(id, [context!]),
      lifecycle(context!, 'completed'),
      {
        ...result('', [context!]),
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['Context failure.'],
      },
      lifecycle(typed!, 'started'),
      await runInit(id, [typed!]),
      result('Done', [typed!]),
      lifecycle(typed!, 'completed'),
      state('idle'),
    );

    const outcome = await within(sending, 2000, 'the split turn');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error, 'Context failure.');
  } finally {
    await f.session.close();
  }
});

test('a split send keeps the run owned through both results', async () => {
  const events: AgentEvent[] = [];
  const f = await fixture((event) => events.push(event), 'hold-initial');

  const emit = frameWriter(
    f.cwd,
    (name) =>
      events.some((e) => e.type === 'skills' && e.skills[0]?.name === name),
    f.child,
  );

  try {
    const sending = f.session.send('Ask', {
      typed: true,
      context: 'Witch context',
    });

    await until(
      'both messages written',
      async () => (await readInputs(f.cwd)).length === 2,
    );

    const [context, typed] = (await readInputs(f.cwd)).map(({ uuid }) => uuid!);
    const id = f.session.info.id;

    await emit(
      state('running'),
      lifecycle(context!, 'started'),
      await runInit(id, [context!]),
      lifecycle(context!, 'completed'),
      result('', [context!]),
      lifecycle(typed!, 'started'),
      await runInit(id, [typed!]),
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          rateLimitType: 'seven_day',
          resetsAt: Date.now() / 1000 + 3600,
        },
      },
      {
        type: 'result',
        is_error: true,
        result: 'API Error: 429',
        user_message_uuids: [typed!],
      },
      state('idle'),
    );

    const outcome = await within(sending, 2000, 'the split turn');

    const start = events.find(
      (event) => event.type === 'running' && event.running,
    );

    assert.ok(start?.type === 'running');
    assert.equal(start.pendingTurnOwnership?.(), true);
    assert.equal(outcome.exhausted, true);
    assert.equal(outcome.mixedMemory, undefined);
  } finally {
    await f.session.close();
  }
});
