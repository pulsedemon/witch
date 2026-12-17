import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { test, vi } from 'vitest';
import { AbortError } from '@anthropic-ai/claude-agent-sdk';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { skillCall } from '../../../src/core/prompts.js';
import type {
  AgentEvent,
  Skill,
  Usage,
  UserRequest,
} from '../../../src/agents/types.js';
import {
  content,
  fixture,
  jsonLines,
  launcher,
  working,
} from '../../fixtures/claude-adapter.js';
import { eventLog, settled, within, written } from '../../fixtures/within.js';
import { untimed } from '../../fixtures/limits.js';
import { writeMarker } from '../../fixtures/codex-markers.js';

vi.mock('node:timers/promises', { spy: true });

test('a stored effort reaches Claude Code on connect and shows before any model change', async () => {
  const { args, connect } = await launcher();
  const session = await connect({ effort: 'high' });

  try {
    assert.ok(args[0]!.includes('--effort=high'), JSON.stringify(args[0]));
    assert.equal(session.info.effort, 'high');
  } finally {
    await session.close();
  }
});

test("a thinking block reports that the agent reasoned, without its text and without a familiar's", async () => {
  const events: AgentEvent[] = [];
  const { session } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('think')).status, 'completed');

    assert.equal(
      events.filter(({ type }) => type === 'reasoned').length,
      2,
      JSON.stringify(events),
    );

    assert.ok(!JSON.stringify(events).includes('secret plan'));
  } finally {
    await session.close();
  }
});

test('refresh consumes a fresh native catalog without replacing the default system prompt', async () => {
  const { session, cwd } = await fixture();

  try {
    assert.deepEqual(
      (await session.models()).map((model) => model.id),
      ['claude-a'],
    );

    assert.deepEqual(
      (await session.models(true)).map((model) => model.id),
      ['claude-b'],
    );

    const initialize = JSON.parse(
      await readFile(join(cwd, 'initialize.json'), 'utf8'),
    );

    assert.equal(initialize.systemPrompt, undefined);
  } finally {
    await session.close();
  }
});

test('skills preserve built-in precedence, aliases and text routing before and after a native change', async () => {
  const events: AgentEvent[] = [];
  const { session } = await fixture((event) => events.push(event));

  const nativeCommands = [
    { name: 'autocompact' },
    { name: 'config', aliases: ['settings'], sendAsText: true },
    { name: 'output-style' },
    { name: 'rename', aliases: ['name'], sendAsText: true },
    { name: 'clear', aliases: ['reset', 'new'], sendAsText: true },
    { name: 'advisor' },
    { name: 'auto-mode-setup' },
  ].map((command) => ({
    ...command,
    description: 'Native command',
    builtin: true,
  }));

  try {
    assert.deepEqual(await session.skills(), [
      {
        name: 'compact',
        description: 'Compact the conversation',
        builtin: true,
        aliases: ['squash'],
      },
      {
        name: 'effort',
        description: 'Set the effort level',
        argumentHint: '[low|high]',
        builtin: true,
        sendAsText: true,
      },
      ...nativeCommands,
      {
        name: 'review',
        description: 'Review changes',
        argumentHint: '<target>',
      },
    ]);

    assert.equal((await session.send('add skill')).status, 'completed');

    assert.deepEqual(
      events.filter((event) => event.type === 'skills'),
      [
        {
          type: 'skills',
          skills: [
            ...nativeCommands,
            { name: 'later', description: 'Added later' },
          ],
        },
      ],
    );
  } finally {
    await session.close();
  }
});

test("a built-in the turn's init lists as a skill is marked bundled through a native change", async () => {
  const { events, record, received } = eventLog<AgentEvent>();
  const { session } = await fixture(record, 'init-skills');

  const named = (skills: Skill[], name: string) =>
    skills.find((skill) => skill.name === name);

  const listed = () =>
    events.flatMap((event) => (event.type === 'skills' ? [event.skills] : []));

  try {
    assert.equal(
      named(await session.skills(), 'autocompact')?.bundled,
      undefined,
    );

    // prompts matching Object.prototype names still select the default skill list.
    assert.equal((await session.send('__proto__')).status, 'completed');
    await received((event) => event.type === 'skills' && listed().length > 0);

    assert.deepEqual(named(listed()[0]!, 'autocompact'), {
      name: 'autocompact',
      description: 'Native command',
      builtin: true,
      bundled: true,
    });

    assert.equal(named(listed()[0]!, 'compact')?.bundled, undefined);
    // the second init names the same skills, so only the native change relists them
    assert.equal((await session.send('add skill')).status, 'completed');
    await received((event) => event.type === 'skills' && listed().length > 1);
    assert.equal(listed().length, 2);
    assert.ok(named(listed()[1]!, 'later'));
    assert.equal(named(listed()[1]!, 'autocompact')?.bundled, true);
    // as many names as before, but different ones
    assert.equal((await session.send('swap skills')).status, 'completed');
    await received((event) => event.type === 'skills' && listed().length > 2);
    assert.equal(named(listed()[2]!, 'advisor')?.bundled, true);
    assert.equal(named(listed()[2]!, 'autocompact')?.builtin, true);
    assert.equal(named(listed()[2]!, 'autocompact')?.bundled, undefined);
    // a repeated name doesn't make the same set look new
    assert.equal((await session.send('repeat skills')).status, 'completed');
    assert.equal((await session.send('toString')).status, 'completed');
    await received((event) => event.type === 'skills' && listed().length > 3);
    assert.equal(listed().length, 4);
    assert.equal(named(listed()[3]!, 'autocompact')?.bundled, true);
  } finally {
    await session.close();
  }
});

test('an init that relists skills after close emits nothing', async () => {
  const events: AgentEvent[] = [];
  let closing: Promise<void> | undefined;

  const { session } = await fixture((event) => {
    events.push(event);

    // close() marks the session closed before the relisting settles
    if (event.type === 'info') closing ??= session.close();
  }, 'init-skills');

  try {
    await session.send('hello').catch(() => {});
    await closing;
    const info = events.findIndex((event) => event.type === 'info');
    assert.ok(info !== -1);

    assert.deepEqual(
      events.slice(info).filter((event) => event.type === 'skills'),
      [],
    );
  } finally {
    await session.close();
  }
});

test('initial slash prompts go as text unless a native command was selected', async () => {
  const { session, cwd } = await fixture();

  try {
    for (const prompt of ['/config autoCompact=false', '  /rename audit'])
      assert.equal((await session.send(prompt)).status, 'completed');

    assert.equal(
      (
        await session.send('context', {
          skill: { name: 'autocompact', args: '200k' },
        })
      ).status,
      'completed',
    );

    assert.deepEqual(
      ((await jsonLines(join(cwd, 'inputs.jsonl'))) as SDKUserMessage[]).map(
        (input) => [input.message.content, input.client_composed],
      ),
      [
        ['/config autoCompact=false', true],
        ['  /rename audit', true],
        [
          [
            { type: 'text', text: 'context' },
            { type: 'text', text: '/autocompact 200k' },
          ],
          undefined,
        ],
      ],
    );
  } finally {
    await session.close();
  }
});

test('discovered aliases use native routing while text aliases stay text on initial and steered input', async () => {
  const { record, received } = eventLog<AgentEvent>();
  const { session, cwd, child } = await fixture(record);
  const skills = await session.skills();
  const prompts = ['/squash 42', '/settings x', '/name audit', '/reset'];

  try {
    for (const prompt of prompts)
      assert.equal(
        (
          await session.send(prompt, {
            context: 'Witch context',
            skill: skillCall(prompt, skills),
          })
        ).status,
        'completed',
      );

    const held = session.send('reporting familiar');
    await received((event) => event.type === 'skills' && session.replied);
    assert.equal(session.replied, true);

    for (const prompt of prompts)
      assert.equal(
        await session.steer(prompt, { skill: skillCall(prompt, skills) }),
        true,
      );

    const inputs = await child.inputs(9);

    assert.deepEqual(inputs[0]!.message.content, [
      { type: 'text', text: 'Witch context\n\nUser request:\n/squash 42' },
      { type: 'text', text: '/squash 42' },
    ]);

    assert.equal(inputs[0]!.client_composed, undefined);

    for (const [index, prompt] of prompts.slice(1).entries()) {
      assert.equal(
        inputs[index + 1]!.message.content,
        `Witch context\n\nUser request:\n${prompt}`,
      );

      assert.equal(inputs[index + 1]!.client_composed, true);
    }

    assert.deepEqual(
      inputs
        .slice(5)
        .map((input) => [input.message.content, input.client_composed]),
      prompts.map((prompt, index) => [prompt, index ? true : undefined]),
    );

    for (const name of ['allow-report', 'allow-idle'])
      await writeMarker(cwd, name);

    assert.equal(
      (await within(held, 2000, 'the held turn')).status,
      'completed',
    );
  } finally {
    await session.close();
  }
});

test('a skill goes last after its context, and a plain prompt stays a string', async () => {
  const { session, cwd } = await fixture();

  try {
    await session.send('context', { skill: { name: 'review', args: 'main' } });

    assert.deepEqual(await content(cwd), [
      { type: 'text', text: 'context' },
      { type: 'text', text: '/review main' },
    ]);

    await session.send('plain');
    assert.equal(await content(cwd), 'plain');
  } finally {
    await session.close();
  }
});

test('invalid effort preserves the displayed and native model', async () => {
  const { session, cwd } = await fixture();

  try {
    await session.selectModel('claude-a', 'low');
    await assert.rejects(session.selectModel('claude-b', 'invalid'));
    assert.equal(session.info.model, 'claude-a');
    assert.equal((await session.send('report model')).status, 'completed');
    assert.equal(session.info.model, 'claude-a');

    assert.deepEqual(
      JSON.parse(await readFile(join(cwd, 'settings.json'), 'utf8')),
      { effortLevel: 'low' },
    );
  } finally {
    await session.close();
  }
});

test('a model chosen without an effort keeps the effort in force and sends none', async () => {
  const { session, cwd } = await fixture();

  try {
    await session.selectModel('claude-a', 'high');
    await session.selectModel('claude-b');
    assert.equal(session.info.effort, 'high');

    assert.deepEqual(await jsonLines(join(cwd, 'settings.jsonl')), [
      { effortLevel: 'high' },
    ]);
  } finally {
    await session.close();
  }
});

test('a null effort clears the effort in force', async () => {
  const { session, cwd } = await fixture();

  try {
    await session.selectModel('claude-a', 'high');
    await session.selectModel('claude-b', null);
    assert.equal(session.info.effort, undefined);

    assert.deepEqual(
      JSON.parse(await readFile(join(cwd, 'settings.json'), 'utf8')),
      { effortLevel: null },
    );
  } finally {
    await session.close();
  }
});

test('a new session has history and the native permission mode once its first prompt starts', async () => {
  const { session } = await fixture();

  try {
    assert.equal(session.info.hasHistory, false);
    await session.send('hello');
    assert.equal(session.info.hasHistory, true);
    assert.equal(session.info.permissionMode, 'default');
  } finally {
    await session.close();
  }
});

test('a stored session resumes by its id instead of starting a new one', async () => {
  const { args, connect } = await launcher();
  const session = await connect({ resume: 'stored-session' });

  try {
    assert.ok(args[0]!.includes('--resume=stored-session'));
    assert.ok(!args[0]!.some((arg) => arg.startsWith('--session-id')));
  } finally {
    await session.close();
  }
});

test(
  'a result followed by running and requires_action waits for native idle',
  { timeout: 3000 },
  async () => {
    const progress = new Map(
      ['running', 'requires_action'].map((state) => [
        state,
        Promise.withResolvers<void>(),
      ]),
    );

    const { session, cwd } = await fixture((event) => {
      if (event.type === 'text') progress.get(event.text)?.resolve();
    });

    try {
      let completed = false;

      const turn = session.send('wait for idle').then((value) => {
        completed = true;

        return value;
      });

      for (const [state, observed] of progress) {
        await writeMarker(cwd, `allow-${state}`);
        await observed.promise;
        assert.equal(completed, false, `turn completed at ${state}`);
      }

      await writeMarker(cwd, 'allow-idle');
      assert.deepEqual(await turn, { status: 'completed', text: 'Finished.' });
    } finally {
      await session.close();
    }
  },
);

for (const decision of ['accept', 'decline'] as const) {
  test(`Claude approval ${decision} returns the matching tool decision`, async () => {
    const { session, cwd } = await fixture((event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision });
    });

    try {
      assert.equal((await session.send('approval')).status, 'completed');

      if (decision === 'accept')
        assert.equal(
          await readFile(join(cwd, 'approved.txt'), 'utf8'),
          'accepted',
        );
      else await assert.rejects(access(join(cwd, 'approved.txt')));
    } finally {
      await session.close();
    }
  });
}

test('a Claude question lists its choices and returns a multiple choice joined', async () => {
  const requests: UserRequest[] = [];

  const { session, cwd } = await fixture((event) => {
    if (event.type !== 'request') return;

    requests.push(event.request);

    session.respond(event.request.id, {
      decision: 'accept',
      answers: { 'Colors?': ['red', 'green'] },
    });
  });

  try {
    assert.equal((await session.send('question')).status, 'completed');
    assert.equal(requests[0]?.kind, 'question');

    assert.deepEqual(requests[0]?.questions, [
      {
        id: 'Colors?',
        title: 'Colors?',
        options: ['red', 'green', 'blue'],
        multiple: true,
      },
    ]);

    const response = JSON.parse(
      await readFile(join(cwd, 'response.json'), 'utf8'),
    );

    assert.equal(response.behavior, 'allow');

    assert.deepEqual(response.updatedInput.answers, {
      'Colors?': 'red, green',
    });
  } finally {
    await session.close();
  }
});

test('a Claude elicitation returns the accepted content', async () => {
  const requests: UserRequest[] = [];

  const { session, cwd } = await fixture((event) => {
    if (event.type !== 'request') return;

    requests.push(event.request);

    session.respond(event.request.id, {
      decision: 'accept',
      content: { project: 'witch' },
    });
  });

  try {
    assert.equal((await session.send('elicit')).status, 'completed');
    assert.equal(requests[0]?.kind, 'elicitation');
    assert.equal(requests[0]?.title, 'Which project?');

    assert.deepEqual(requests[0]?.schema, {
      type: 'object',
      properties: { project: { type: 'string' } },
    });

    assert.deepEqual(
      JSON.parse(await readFile(join(cwd, 'response.json'), 'utf8')),
      { action: 'accept', content: { project: 'witch' } },
    );
  } finally {
    await session.close();
  }
});

test('a permission prompt the CLI withdraws leaves the queue', async () => {
  const events: AgentEvent[] = [];
  const { session } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('withdrawn')).status, 'completed');

    assert.deepEqual(
      events
        .map((event) => event.type)
        .filter((type) => type.startsWith('request')),
      ['request', 'request-resolved'],
    );
  } finally {
    await session.close();
  }
});

test('a mid-turn interrupt ends the turn with the native result', async () => {
  const { seen, onEvent } = working();
  const { session } = await fixture(onEvent);

  try {
    const turn = session.send('wait');
    await within(seen, 2000, 'first output');
    await within(session.interrupt(), 2000, 'interrupt');

    assert.deepEqual(await within(turn, 2000, 'turn'), {
      status: 'interrupted',
      text: 'Finished.',
    });
  } finally {
    await session.close();
  }
});

test('a connection cancellation keeps its native abort diagnostic', async () => {
  const { connect } = await launcher();
  const { seen, onEvent } = working();
  const controller = new AbortController();
  const session = await connect({ signal: controller.signal, onEvent });

  try {
    const turn = session.send('wait');
    await within(seen, 2000, 'first output');
    controller.abort();
    const result = await within(turn, 3000, 'connection cancellation');
    assert.equal(result.status, 'failed');

    assert.match(
      result.error ?? '',
      /^(Operation aborted|Claude Code process aborted by user)$/,
    );
  } finally {
    await session.close();
  }
});

test('an interrupt that leaves the prompt queued closes the session', async () => {
  const { seen, onEvent } = working();
  const { session, child } = await fixture(onEvent);

  try {
    const exited = once(child, 'exit');
    const turn = session.send('still queued');
    await within(seen, 2000, 'first output');
    await within(session.interrupt(), 2000, 'interrupt');
    assert.equal(session.closed, true);

    assert.deepEqual(await turn, {
      status: 'interrupted',
      text: 'Working.',
      unread: [],
    });

    await within(exited, 1000, 'CLI exit');
  } finally {
    await session.close();
  }
});

test('a prompt steered into a turn reaches Claude Code, and none is taken with no turn open or once the turn has its result with no familiar running', async () => {
  const { seen, onEvent } = working();
  // the fixture sends this text after the result, while the turn waits for native idle
  const awaitingIdle = Promise.withResolvers<void>();

  const { session, cwd } = await fixture((event) => {
    onEvent(event);

    if (event.type === 'text' && event.text === 'running')
      awaitingIdle.resolve();
  });

  try {
    assert.equal(await session.steer('too early'), false);
    const turn = session.send('steerable');
    await within(seen, 2000, 'first output');
    assert.equal(await session.steer('also this'), true);
    assert.equal(await session.steer('wrap up'), true);
    assert.equal((await within(turn, 2000, 'turn')).status, 'completed');

    assert.deepEqual(await jsonLines(join(cwd, 'steered.jsonl')), [
      'also this',
      'wrap up',
    ]);

    const waiting = session.send('wait for idle');
    await writeMarker(cwd, 'allow-running');
    await within(awaitingIdle.promise, 2000, 'the result');
    assert.equal(await session.steer('too late'), false);

    for (const state of ['requires_action', 'idle'])
      await writeMarker(cwd, `allow-${state}`);

    await within(waiting, 2000, 'idle');
  } finally {
    await session.close();
  }
});

test('without message lifecycle a command steer is refused until the turn has replied', async () => {
  const { seen, onEvent } = working();
  const { record, received } = eventLog<AgentEvent>();

  const { session, cwd } = await fixture((event) => {
    onEvent(event);
    record(event);
  });

  const steered = join(cwd, 'steered.jsonl');
  const skill = { name: 'review', args: 'now' };

  try {
    const first = session.send('steerable');
    await within(seen, 2000, 'first output');
    assert.equal(await session.steer('/review now', { skill }), false);
    assert.equal(await session.steer('plain'), true);
    assert.equal(await session.steer('wrap up'), true);
    assert.equal((await within(first, 2000, 'turn')).status, 'completed');
    assert.deepEqual(await jsonLines(steered), ['plain', 'wrap up']);
    const second = session.send('reporting familiar');
    await received((event) => event.type === 'skills' && session.replied);
    assert.equal(session.replied, true);
    assert.equal(await session.steer('/review now', { skill }), true);

    await written(
      steered,
      async () => (await jsonLines(steered)).at(-1) === '/review now',
    );

    for (const file of ['allow-report', 'allow-idle'])
      await writeMarker(cwd, file);

    assert.equal((await within(second, 2000, 'turn')).status, 'completed');
  } finally {
    await session.close();
  }
});

for (const [kind, reply, report] of [
  ['familiar', 'result-2', 'result-4'],
  ['workflow', 'result-1', 'result-3'],
] as const)
  test(`a background ${kind} admits a steer after the reply until it reports`, async () => {
    const { events, record, received } = eventLog<AgentEvent>();
    const { session, cwd } = await fixture(record);

    const reported = (name: string) =>
      received(
        (event) =>
          event.type === 'skills' &&
          event.skills.some((skill) => skill.name === name),
        name,
      );

    try {
      // completed familiars from an earlier turn must not hold the new one open
      if (kind === 'familiar')
        assert.equal((await session.send('familiars')).status, 'completed');

      const turn = session.send(`background ${kind}`);
      const finished = settled(turn);
      await reported(reply);
      assert.equal(await session.steer('meanwhile'), true);

      await received(
        (event) => event.type === 'text' && event.text === 'Answered.',
      );

      assert.equal(
        await readFile(join(cwd, 'steered.jsonl'), 'utf8'),
        '"meanwhile"\n',
      );

      await reported(report);
      assert.equal(finished(), false);
      assert.equal(await session.steer('after the report'), false);
      await writeMarker(cwd, 'allow-idle');
      assert.equal((await within(turn, 2000, 'turn')).status, 'completed');

      if (kind === 'workflow')
        assert.ok(!events.some((event) => event.type === 'subagent'));
    } finally {
      await session.close();
    }
  });

test('a background familiar, workflow or brew that leaves the live set with no notification ends stopped, and the turn no longer holds open for the familiar or workflow, while a foreground familiar the live set never listed keeps running', async () => {
  const subagents: [string, string][] = [];
  const commands: [string, string][] = [];
  const { record, received } = eventLog<AgentEvent>();

  const { session, cwd } = await fixture((event) => {
    record(event);

    if (event.type === 'subagent')
      subagents.push([event.subagent.id, event.subagent.status]);

    if (event.type === 'command')
      commands.push([event.command.id, event.command.status]);
  });

  try {
    const turn = session.send('dropped tasks');

    await received(
      (event) =>
        event.type === 'skills' &&
        event.skills.some((skill) => skill.name === 'result-1'),
    );

    await writeMarker(cwd, 'allow-drop');

    await received(
      (event) =>
        event.type === 'subagent' &&
        event.subagent.id === 'helper' &&
        event.subagent.status === 'stopped',
    );

    assert.equal(await session.steer('after the drop'), false);
    await writeMarker(cwd, 'allow-idle');
    assert.equal((await within(turn, 2000, 'turn')).status, 'completed');

    assert.deepEqual(subagents, [
      ['fore', 'running'],
      ['helper', 'running'],
      ['fore', 'completed'],
      ['helper', 'stopped'],
    ]);

    assert.deepEqual(commands, [
      ['serve', 'running'],
      ['serve', 'stopped'],
    ]);
  } finally {
    await session.close();
  }
});

test('no prompt is steered into a turn once it is interrupted or its session closes', async () => {
  const { seen, onEvent } = working();
  const { session } = await fixture(onEvent);

  try {
    const turn = session.send('steerable');
    await within(seen, 2000, 'first output');
    const interrupting = session.interrupt();
    assert.equal(await session.steer('after the interrupt'), false);
    await within(interrupting, 2000, 'interrupt');
    assert.equal((await turn).status, 'interrupted');
    const next = session.send('wait');
    const closing = session.close();
    assert.equal(await session.steer('after the close'), false);
    await within(closing, 2000, 'close');
    assert.equal((await next).status, 'failed');
  } finally {
    await session.close();
  }
});

test('an interrupt that leaves steered prompts queued closes the session and reports only those unread, one with an image as its text', async () => {
  const { seen, onEvent } = working();
  const { session, child, cwd } = await fixture(onEvent);

  try {
    const exited = once(child, 'exit');
    await writeFile(join(cwd, 'shot.png'), 'png bytes');
    const turn = session.send('steerable');
    await within(seen, 2000, 'first output');
    assert.equal(await session.steer('also this'), true);

    assert.equal(
      await session.steer('and this', { images: [join(cwd, 'shot.png')] }),
      true,
    );

    await child.reached('both-steered');
    assert.equal((await jsonLines(join(cwd, 'steered.jsonl'))).length, 2);
    await within(session.interrupt(), 2000, 'interrupt');
    assert.equal(session.closed, true);

    assert.deepEqual(await turn, {
      status: 'interrupted',
      text: 'Working.',
      unread: ['and this'],
    });

    await within(exited, 1000, 'CLI exit');
  } finally {
    await session.close();
  }
});

test('a dispatch failure reports its transport cause', async () => {
  const { session, child } = await fixture();

  try {
    assert.equal(child.kill('SIGTERM'), true);

    assert.deepEqual(await within(session.send('hello'), 3000, 'dispatch'), {
      status: 'failed',
      text: '',
      error: 'Cannot write to terminated process',
      inputUnsent: true,
    });
  } finally {
    await session.close();
  }
});

test('prompts steered behind input a dead CLI never wrote come back unread', async () => {
  const { session, child } = await fixture();

  try {
    assert.equal(child.kill('SIGTERM'), true);
    const turn = session.send('hello');
    assert.equal(await session.steer('follow'), true);

    assert.deepEqual(await within(turn, 3000, 'dispatch'), {
      status: 'failed',
      text: '',
      error: 'Cannot write to terminated process',
      unread: ['follow'],
      inputUnsent: true,
    });
  } finally {
    await session.close();
  }
});

test('a CLI that exits mid-turn ends the turn only once its stderr is complete, and posts no notice', async () => {
  const { seen, onEvent } = working();
  const notices: AgentEvent[] = [];
  const closures = eventLog<AgentEvent>();

  const { session, child } = await fixture((event) => {
    onEvent(event);

    if (event.type === 'notice') notices.push(event);

    if (event.type === 'closed') closures.record(event);
  });

  try {
    const exited = once(child, 'exit');
    let finished = false;
    // observe admission closing before the final closed event, which waits for stderr
    const marked = Promise.withResolvers<void>();
    let closed = session.closed;

    Object.defineProperty(session, 'closed', {
      get: () => closed,
      set(value: boolean) {
        closed = value;

        if (value) marked.resolve();
      },
    });

    const turn = session.send('crash').then((result) => {
      finished = true;

      return result;
    });

    await within(seen, 2000, 'first output');
    await within(exited, 2000, 'CLI exit');
    await marked.promise;
    assert.ok(session.closed);
    assert.equal(finished, false);
    await assert.rejects(session.send('again'), /closed/);
    await within(session.interrupt(), 2000, 'interrupt');
    const result = await within(turn, 2000, 'turn');
    assert.equal(result.status, 'interrupted');
    assert.match(result.error ?? '', /fixture stderr text/);
    assert.match(result.error ?? '', /grandchild line/);
    assert.deepEqual(notices, []);
    await closures.received(() => true, 'closure notification');
  } finally {
    await session.close();
  }

  assert.equal(closures.events.length, 1);
});

test('an interrupt after the CLI died resolves and the turn ends', async () => {
  const { seen, onEvent } = working();
  const { session, child } = await fixture(onEvent);

  try {
    const exited = once(child, 'exit');
    const turn = session.send('die');
    await within(seen, 2000, 'first output');
    await within(exited, 2000, 'CLI exit');
    await within(session.interrupt(), 2000, 'interrupt');
    assert.equal((await within(turn, 2000, 'turn')).status, 'interrupted');
  } finally {
    await session.close();
  }
});

for (const [prompt, expected] of [
  ['execution error', { status: 'failed', text: '', error: 'tool crashed' }],
  [
    'api error',
    { status: 'failed', text: 'API Error: 500', error: 'API Error: 500' },
  ],
] as const)
  test(`an ${prompt} result fails the turn with its error`, async () => {
    const { session } = await fixture();

    try {
      assert.deepEqual(await session.send(prompt), expected);
    } finally {
      await session.close();
    }
  });

test('a CLI that exits cleanly before idle fails the turn with its stderr', async () => {
  const closures = eventLog<AgentEvent>();

  const { session } = await fixture((event) => {
    if (event.type === 'closed') closures.record(event);
  });

  try {
    const result = await within(
      session.send('quit early'),
      2000,
      'quit early turn',
    );

    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /exited before reporting idle/);
    assert.match(result.error ?? '', /quitting early/);
    await closures.received(() => true, 'closure notification');
  } finally {
    await session.close();
  }

  assert.equal(closures.events.length, 1);
});

test('a CLI that dies while idle posts its stderr as a notice', async () => {
  const notice = Promise.withResolvers<string>();
  const closures = eventLog<AgentEvent>();

  const { session } = await fixture((event) => {
    if (event.type === 'notice') notice.resolve(event.text);

    if (event.type === 'closed') closures.record(event);
  }, 'exit-when-idle');

  try {
    assert.equal((await session.send('hello')).status, 'completed');

    assert.match(
      await within(notice.promise, 2000, 'exit notice'),
      /grandchild line/,
    );

    await closures.received(() => true, 'closure notification');
  } finally {
    await session.close();
  }

  assert.equal(closures.events.length, 1);
});

test('a clean idle EOF reports closure once', async () => {
  const closures = eventLog<AgentEvent>();

  const { session, child } = await fixture((event) => {
    if (event.type === 'closed') closures.record(event);
  });

  try {
    assert.equal((await session.send('hello')).status, 'completed');
    const closed = once(child, 'close');
    child.stdin.end();
    await within(closed, 2000, 'clean idle exit');
    await closures.received(() => true, 'closure notification');
    assert.equal(child.exitCode, 0);
    assert.equal(session.closed, true);
  } finally {
    await session.close();
  }

  assert.equal(closures.events.length, 1);
});

test('a failed Claude result keeps accumulated text in message order', async () => {
  const { session } = await fixture();

  try {
    assert.deepEqual(await session.send('text error'), {
      status: 'failed',
      text: 'alpha final\n\nbravo tail',
      error: 'fixture failure',
    });

    assert.deepEqual(await session.send('execution error'), {
      status: 'failed',
      text: '',
      error: 'tool crashed',
    });
  } finally {
    await session.close();
  }
});

test("Claude tool use and its result update one tool titled by what it acts on, relative to the session's directory, with a path field's path named for its link, a spell or familiar call titled by Witch's name with the native one kept for its expanded row, a text result shows as text, an image result arrives as an image, a streamed reply ends as its full message, and a subagent's text and tools stay out of the transcript", async () => {
  const events: AgentEvent[] = [];
  const { session, cwd } = await fixture((event) => events.push(event));

  try {
    assert.deepEqual(await session.send('tools'), {
      status: 'completed',
      text: 'Finished.',
    });

    assert.deepEqual(
      events
        .filter((event) => event.type === 'tool')
        .map(({ id, title, path, expandedTitle, text, done, images }) => [
          id,
          title,
          path,
          expandedTitle,
          text,
          done,
          images,
        ]),
      [
        [
          'tool-1',
          'Bash  List notes  $ ls …',
          undefined,
          undefined,
          '{\n  "command": "ls\\nwc -l a.md",\n  "description": "List notes"\n}',
          false,
          undefined,
        ],
        ['tool-1', '', undefined, undefined, 'a.md', true, undefined],
        [
          'tool-s',
          'Spell  handoff',
          undefined,
          'Spell (Skill)  handoff',
          '{\n  "skill": "handoff"\n}',
          false,
          undefined,
        ],
        [
          'tool-s',
          '',
          undefined,
          undefined,
          'Launching skill: handoff',
          true,
          undefined,
        ],
        [
          'tool-2',
          'Familiar  Find notes',
          undefined,
          'Familiar (Agent)  Find notes',
          '{\n  "description": "Find notes",\n  "prompt": "look"\n}',
          false,
          undefined,
        ],
        [
          'tool-2',
          '',
          undefined,
          undefined,
          'Found a.md.\nRead one file.',
          true,
          undefined,
        ],
        [
          'tool-3',
          // a path under the session's directory shows relative to it, after ./ so a bare name links
          'Read  ./shot.png',
          './shot.png',
          undefined,
          JSON.stringify({ file_path: join(cwd, 'shot.png') }, null, 2),
          false,
          undefined,
        ],
        [
          'tool-3',
          '',
          undefined,
          undefined,
          '',
          true,
          ['data:image/png;base64,iVBORw=='],
        ],
      ],
    );

    const texts = events.filter((event) => event.type === 'text');

    assert.deepEqual(
      texts.map(({ text, replace }) => [text, replace]),
      [
        ['Done.', undefined],
        ['Done.', true],
      ],
    );

    assert.equal(texts[0]!.id, texts[1]!.id);
  } finally {
    await session.close();
  }
});

test('a Claude edit or write arrives as the diff its result reports, at its path under the session, in place of the result text, while a failed edit, an empty patch or a staged write keeps its text', async () => {
  const events: AgentEvent[] = [];
  const { session, cwd } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('edits')).status, 'completed');

    assert.deepEqual(
      events
        .filter((event) => event.type === 'tool')
        .filter(({ done }) => done)
        .map(({ id, text, diff }) => [id, text, diff]),
      [
        [
          'edit-1',
          '',
          [
            {
              path: join(cwd, 'a.txt'),
              kind: 'update',
              hunks: [
                {
                  oldStart: 1,
                  newStart: 1,
                  lines: [' alpha', '-bravo', '+BRAVO', ' charlie'],
                },
              ],
            },
          ],
        ],
        [
          'write-1',
          '',
          [
            {
              path: join(cwd, 'b.txt'),
              kind: 'add',
              hunks: [{ oldStart: 0, newStart: 1, lines: ['+one', '+two'] }],
            },
          ],
        ],
        ['edit-2', 'Error: String to replace not found in file.', undefined],
        ['write-2', 'The file c.txt has been updated successfully.', undefined],
        ['write-3', 'Staged for review.', undefined],
      ],
    );
  } finally {
    await session.close();
  }
});

test('Claude edit and write diffs resolve home paths outside the session directory', async () => {
  const events: AgentEvent[] = [];
  const { session } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('home-edits')).status, 'completed');

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'tool' && event.done ? (event.diff ?? []) : [],
      ),
      [
        {
          path: join(homedir(), 'issue69-edit.txt'),
          kind: 'update',
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              lines: [' alpha', '-bravo', '+BRAVO', ' charlie'],
            },
          ],
        },
        {
          path: join(homedir(), 'issue69-write.txt'),
          kind: 'add',
          hunks: [{ oldStart: 0, newStart: 1, lines: ['+one', '+two'] }],
        },
      ],
    );
  } finally {
    await session.close();
  }
});

test('Claude Edit creations keep their reported patch and staged creations keep their text', async () => {
  const events: AgentEvent[] = [];
  const { session, cwd } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('created-edits')).status, 'completed');

    assert.deepEqual(
      events
        .filter((event) => event.type === 'tool')
        .filter(({ done }) => done)
        .map(({ id, text, diff }) => [id, text, diff]),
      [
        [
          'create-edit',
          '',
          [
            {
              path: join(cwd, 'created.txt'),
              kind: 'add',
              hunks: [
                {
                  oldStart: 0,
                  newStart: 1,
                  lines: Array.from(
                    { length: 12 },
                    (_, index) => `+l${index + 1}`,
                  ),
                },
              ],
            },
          ],
        ],
        [
          'append-edit',
          '',
          [
            {
              path: join(cwd, 'append.txt'),
              kind: 'update',
              hunks: [{ oldStart: 1, newStart: 1, lines: [' base', '+next'] }],
            },
          ],
        ],
        ['staged-edit', 'Staged for review.', undefined],
      ],
    );
  } finally {
    await session.close();
  }
});

test('a CLI that exits during initialize fails the connect without a notice', async () => {
  const events: AgentEvent[] = [];
  const { connect } = await launcher('exit-on-init');

  await assert.rejects(
    within(
      connect({ onEvent: (event) => events.push(event) }),
      3000,
      'connect',
    ),
    /init exit text/,
  );

  assert.deepEqual(events, []);
});

test('an aborted connect rejects', async () => {
  const { children, connect } = await launcher('hang-on-init');
  const controller = new AbortController();
  const connecting = connect({ signal: controller.signal });
  controller.abort();

  try {
    await assert.rejects(
      within(connecting, 3000, 'connect'),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, 'AbortError');
        assert.match(error.message, /aborted/);
        assert.ok(error.cause instanceof AbortError);

        return true;
      },
    );
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
});

test('a failed initialize reports the CLI stderr even while the CLI lives', async () => {
  const { children, connect } = await launcher('init-error');
  const collecting = Promise.withResolvers<void>();
  const expire = Promise.withResolvers<void>();

  vi.mocked(delay).mockImplementationOnce(async (ms) => {
    assert.equal(ms, 1000);
    collecting.resolve();
    await expire.promise;
  });

  try {
    const failure = assert.rejects(connect(), {
      name: 'Error',
      message: /init failed text/,
    });

    const child = children[0]!;
    await Promise.all([collecting.promise, once(child.stderr, 'data')]);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    expire.resolve();
    await failure;
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
});

test('a process report that rejects fails the connect without an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);

  try {
    const { connect } = await launcher();

    await assert.rejects(
      connect({
        onProcess: async (pid) => {
          if (pid !== undefined) throw new Error('no process record');
        },
      }),
      /no process record/,
    );

    // node reports a rejection left unhandled once the microtasks after it have run
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
});

test('reports context, the 5H and 7D limits and lines once the session is idle', async () => {
  const { events: reported, record, received } = eventLog<Usage>();

  const { session } = await fixture((event) => {
    if (event.type === 'usage') record(event.usage);
  });

  try {
    await session.initialUsage;
    assert.ok(session.usage.account?.limits);
    assert.equal((await session.send('hello')).status, 'completed');
    await received((usage) => usage.lines?.added === 4);

    assert.deepEqual(
      {
        ...session.usage,
        account: { limits: untimed(session.usage.account?.limits) },
      },
      {
        context: 12.5,
        contextWindow: 200000,
        longContext: 'claude-a[1m]',
        lines: { added: 4, removed: 1 },
        account: {
          limits: [
            { window: '5H', percent: 23.5, resetsAt: 2000000000 },
            { window: '7D', percent: 61 },
          ],
        },
      },
    );

    assert.deepEqual(reported.at(-1), session.usage);
    assert.equal((await session.send('again')).status, 'completed');
    await received((usage) => usage.lines?.added === 8);
  } finally {
    await session.close();
  }
});

test('an explicit no-effort report stays distinct from the requested Claude effort', async () => {
  const { connect } = await launcher('no-effort');
  const session = await connect({ effort: 'high' });

  try {
    assert.equal(session.info.nativeEffort, undefined);
    await session.send('hello');
    assert.equal(session.info.effort, 'high');
    assert.equal(session.info.nativeEffort, null);
  } finally {
    await session.close();
  }
});

test('reports the effort Claude Code says it will send', async () => {
  const { session } = await fixture(() => {}, 'init-effort');

  try {
    assert.equal(session.info.nativeEffort, 'high');
    await session.send('hello');
    assert.equal(session.info.nativeEffort, 'max');
    await session.selectModel('claude-a', 'low');
    assert.equal(session.info.nativeEffort, 'low');
    await session.selectModel('claude-b', 'max');
    await session.send('omit effort');
    assert.equal(session.info.model, 'claude-b');
    assert.equal(session.info.effort, 'max');
    assert.equal(session.info.nativeEffort, 'high');
  } finally {
    await session.close();
  }
});
