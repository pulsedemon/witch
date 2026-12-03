import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import type { AgentEvent, AgentSession } from '../../../src/agents/types.js';
import type { SessionLink } from '../../../src/core/session-link.js';
import { RunInputs } from '../../../src/agents/claude/run-inputs.js';
import { fixture, frameWriter } from '../../fixtures/claude-adapter.js';
import { settled, until, within } from '../../fixtures/within.js';
import {
  background,
  lifecycle,
  result,
  state,
} from '../../fixtures/claude-background.js';

const failed = (uuids: string[] = []) => ({
  ...result('Failed.'),
  subtype: 'error_during_execution',
  is_error: true,
  errors: ['Failed.'],
  user_message_uuids: uuids,
});

const rejection = {
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'rejected',
    rateLimitType: 'seven_day',
    resetsAt: Date.now() / 1000 + 3600,
  },
};

/** the CLI reads stdin in order, so once it logs input pushed now, it has read any interrupt Witch sent before it. */
async function assertNoInterrupt(
  f: Awaited<ReturnType<typeof background>>,
  text: string,
) {
  // a turn's input goes on the same stdin, and a run that ran out of usage takes no more run input
  void f.session.send(text);

  await until('later input', async () =>
    (await f.inputs()).some((input) => input.message.content === text),
  );

  assert.equal(existsSync(join(f.cwd, 'interrupts.log')), false);
}

/**
 * a session whose first turn has ended and that Claude Code then started running on its own. `automatic` ends an
 * automatic turn first, so only the user's run input can make a usage rejection count.
 */
async function running({ automatic = false } = {}) {
  const f = await background();

  try {
    await f.emit(state('idle'));
    await within(f.turn, 2000, 'first turn');

    if (automatic) {
      const turn = f.session.send('Review feedback.', { purpose: 'pr-review' });

      await until(
        'automatic input',
        async () => (await f.inputs()).length === 2,
      );

      const uuid = (await f.inputs())[1]!.uuid!;
      await f.emit(result('Reviewed.', [uuid]), state('idle'));
      await within(turn, 2000, 'automatic turn');
    }

    await f.emit(state('running'));
  } catch (error) {
    await f.session.close();

    throw error;
  }

  /** pushes `text` into the run and returns its outcome and the uuid the CLI received it under. */
  const push = async (text: string, options?: { contextOnly?: true }) => {
    const outcome = f.session.steerRun!(text, options);
    assert.ok(outcome, `${text} refused`);
    let uuid = '';

    await until('run input', async () => {
      uuid =
        (await f.inputs()).find((input) => input.message.content === text)
          ?.uuid ?? '';

      return !!uuid;
    });

    return { outcome, uuid };
  };

  const ends = () =>
    f.events.flatMap((e) => (e.type === 'running' && e.run ? [e.run] : []));

  return { ...f, push, ends };
}

test('input pushed into a run Claude Code started on its own is answered by the result naming it', async () => {
  const f = await running();

  try {
    const { outcome, uuid } = await f.push('Also check the README.');

    await f.emit(
      lifecycle(uuid, 'queued'),
      lifecycle(uuid, 'started'),
      result('Checked.', [uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(outcome, 2000, 'outcome'), {
      outcome: 'answered',
      status: 'completed',
    });

    assert.deepEqual(f.ends(), ['completed']);
  } finally {
    await f.session.close();
  }
});

test('a prompt shaped like a slash command goes to Claude Code marked as composed text', async () => {
  const f = await running();

  try {
    await f.push('/clear the cache first');

    assert.equal(
      (await f.inputs()).find(
        (input) => input.message.content === '/clear the cache first',
      )?.client_composed,
      true,
    );
  } finally {
    await f.session.close();
  }
});

test('input is refused outside a run Claude Code started on its own', async () => {
  const f = await background();

  try {
    // the first turn is still open
    assert.equal(f.session.steerRun!('during the turn'), undefined);
    await f.emit(state('idle'));
    await within(f.turn, 2000, 'first turn');
    assert.equal(f.session.steerRun!('while idle'), undefined);
  } finally {
    await f.session.close();
  }

  const unreported = await background(false);

  try {
    await unreported.emit(result('Done.', [unreported.initial]));
    await within(unreported.turn, 2000, 'first turn');

    assert.equal(
      unreported.session.steerRun!('without session state'),
      undefined,
    );
  } finally {
    await unreported.session.close();
  }

  const events: AgentEvent[] = [];
  const unacknowledged = await fixture((e) => events.push(e), 'compaction');

  const emit = frameWriter(
    unacknowledged.cwd,
    (name) =>
      events.some((e) => e.type === 'skills' && e.skills[0]?.name === name),
    unacknowledged.child,
  );

  try {
    await emit(state('idle'), state('running'));

    assert.equal(
      unacknowledged.session.steerRun!('without acknowledgements'),
      undefined,
    );
  } finally {
    await unacknowledged.session.close();
  }
});

test("input is refused while the user's `!` command runs and while its output is unread", async () => {
  const f = await running();

  try {
    const shell = f.session.shell('printf done');
    assert.equal(f.session.steerRun!('during the command'), undefined);
    assert.equal((await within(shell, 2000, 'command')).status, 'completed');
    assert.equal(f.session.steerRun!('before its output is read'), undefined);
  } finally {
    await f.session.close();
  }
});

test('turn steering still refuses input while Claude Code runs on its own', async () => {
  const f = await running();

  try {
    assert.equal(await f.session.steer('not into the run'), false);
  } finally {
    await f.session.close();
  }
});

test('a failed result answers the input as failed and ends the run unfinished', async () => {
  const f = await running();

  try {
    const { outcome, uuid } = await f.push('Run the tests.');
    await f.emit(lifecycle(uuid, 'started'), failed([uuid]), state('idle'));

    assert.deepEqual(await within(outcome, 2000, 'outcome'), {
      outcome: 'answered',
      status: 'failed',
    });

    assert.deepEqual(f.ends(), ['unfinished']);
  } finally {
    await f.session.close();
  }
});

for (const acknowledgement of ['cancelled', 'discarded', 'refused'])
  test(`input Claude Code ${acknowledgement} is taken back once no result names it by idle`, async () => {
    const f = await running();

    try {
      const { outcome, uuid } = await f.push('Never mind.');
      const isSettled = settled(outcome);

      // Claude Code refuses input before queueing it
      await f.emit(
        ...(acknowledgement === 'refused' ? [] : [lifecycle(uuid, 'queued')]),
        lifecycle(uuid, acknowledgement),
      );

      assert.equal(isSettled(), false);
      await f.emit(state('idle'));

      assert.deepEqual(await within(outcome, 2000, 'outcome'), {
        outcome: 'taken-back',
      });
    } finally {
      await f.session.close();
    }
  });

test('input Claude Code cancels is answered by a failed result that names it', async () => {
  const f = await running();

  try {
    const { outcome, uuid } = await f.push('Folded in.');

    // as Claude Code reports input a turn took in when the turn hits a hard failure
    await f.emit(
      lifecycle(uuid, 'queued'),
      lifecycle(uuid, 'cancelled'),
      failed([uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(outcome, 2000, 'outcome'), {
      outcome: 'answered',
      status: 'failed',
    });
  } finally {
    await f.session.close();
  }
});

test('a close takes back input Claude Code has not taken and leaves input it took unconfirmed', async () => {
  const f = await running();

  try {
    const { outcome } = await f.push('Taken.');
    const kept = f.session.steerRun!('Not taken.')!;
    // the queue hands input over asynchronously, so a close in the same step withdraws it first
    const closed = f.session.close();

    assert.deepEqual(await within(kept, 2000, 'withdrawn'), {
      outcome: 'taken-back',
    });

    await closed;

    assert.deepEqual(await within(outcome, 2000, 'taken'), {
      outcome: 'unconfirmed',
    });

    assert.equal(
      (await f.inputs()).some(
        (input) => input.message.content === 'Not taken.',
      ),
      false,
    );
  } finally {
    await f.session.close();
  }
});

test('an error ending the cycle leaves started input unconfirmed and queued input waiting', async () => {
  const f = await running();

  try {
    const started = await f.push('Started.');
    const queued = await f.push('Queued.', { contextOnly: true });
    const queuedSettled = settled(queued.outcome);

    await f.emit(
      lifecycle(started.uuid, 'started'),
      lifecycle(queued.uuid, 'queued'),
      failed(),
      state('idle'),
    );

    assert.deepEqual(await within(started.outcome, 2000, 'started'), {
      outcome: 'unconfirmed',
    });

    assert.equal(queuedSettled(), false);

    await f.emit(
      state('running'),
      lifecycle(queued.uuid, 'started'),
      result('Read it.', [queued.uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(queued.outcome, 2000, 'queued'), {
      outcome: 'answered',
      status: 'completed',
    });
  } finally {
    await f.session.close();
  }
});

test('input Claude Code refuses after the cycle went idle is taken back at once', async () => {
  const f = await running();

  try {
    const { outcome, uuid } = await f.push('Refused.');
    await f.emit(state('idle'));
    await f.emit(lifecycle(uuid, 'refused'));

    assert.deepEqual(await within(outcome, 2000, 'refused'), {
      outcome: 'taken-back',
    });
  } finally {
    await f.session.close();
  }
});

test('a turn the exhausted listener opens is left to its own result', async () => {
  const f = await running();
  let opened: Promise<unknown> | undefined;

  f.listen((event) => {
    if (event.type === 'exhausted') opened = f.session.send('After the limit.');
  });

  try {
    await f.push('Keep going.');
    await f.emit(rejection, failed());
    assert.ok(opened, 'exhausted reached the listener');
    let uuid = '';

    await until('opened input', async () => {
      uuid =
        (await f.inputs()).find(
          (input) => input.message.content === 'After the limit.',
        )?.uuid ?? '';

      return !!uuid;
    });

    await f.emit(
      lifecycle(uuid, 'started'),
      result('Done.', [uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(opened, 2000, 'opened turn'), {
      status: 'completed',
      text: 'Done.',
    });

    assert.equal(existsSync(join(f.cwd, 'interrupts.log')), false);
  } finally {
    await f.session.close();
  }
});

test('a result naming only run input leaves a turn opened after idle to its own result', async () => {
  const f = await running();

  try {
    const steered = await f.push('Steered.');
    await f.emit(lifecycle(steered.uuid, 'queued'), state('idle'));
    const turn = f.session.send('Witch turn.');
    let uuid = '';

    await until('turn input', async () => {
      uuid =
        (await f.inputs()).find(
          (input) => input.message.content === 'Witch turn.',
        )?.uuid ?? '';

      return !!uuid;
    });

    const turnSettled = settled(turn);

    await f.emit(
      state('running'),
      lifecycle(steered.uuid, 'started'),
      lifecycle(uuid, 'started'),
      result('Steer reply.', [steered.uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(steered.outcome, 2000, 'steered'), {
      outcome: 'answered',
      status: 'completed',
    });

    assert.equal(turnSettled(), false);

    await f.emit(
      state('running'),
      result('Turn reply.', [uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(turn, 2000, 'turn'), {
      status: 'completed',
      text: 'Turn reply.',
    });
  } finally {
    await f.session.close();
  }
});

test('a result naming both run input and the turn answers each', async () => {
  const f = await running();

  try {
    const steered = await f.push('Steered.');
    await f.emit(lifecycle(steered.uuid, 'queued'), state('idle'));
    const turn = f.session.send('Witch turn.');
    let uuid = '';

    await until('turn input', async () => {
      uuid =
        (await f.inputs()).find(
          (input) => input.message.content === 'Witch turn.',
        )?.uuid ?? '';

      return !!uuid;
    });

    await f.emit(
      state('running'),
      lifecycle(steered.uuid, 'started'),
      lifecycle(uuid, 'started'),
      result('Both.', [steered.uuid, uuid]),
      state('idle'),
    );

    assert.deepEqual(await within(steered.outcome, 2000, 'steered'), {
      outcome: 'answered',
      status: 'completed',
    });

    assert.deepEqual(await within(turn, 2000, 'turn'), {
      status: 'completed',
      text: 'Both.',
    });
  } finally {
    await f.session.close();
  }
});

test('a closed session refuses run input', async () => {
  const f = await running();
  await f.session.close();
  assert.equal(f.session.steerRun!('After close.'), undefined);
});

test('a throwing exhausted listener still leaves the rejected input answered', async () => {
  const f = await running();
  let thrown = 0;

  f.listen((event) => {
    if (event.type !== 'exhausted') return;

    thrown++;

    throw new Error('listener failed');
  });

  try {
    const { outcome, uuid } = await f.push('Keep going.');

    // the throw ends the session, so the frames' barrier never arrives
    void f
      .emit(lifecycle(uuid, 'started'), rejection, failed([uuid]))
      .catch(() => {});

    assert.deepEqual(await within(outcome, 2000, 'rejected'), {
      outcome: 'answered',
      status: 'failed',
      exhausted: true,
    });

    assert.equal(thrown, 1);
  } finally {
    await f.session.close();
  }
});

test('a native exit after a rejection confirms exhaustion for unresolved input after an automatic turn', async () => {
  const f = await running({ automatic: true });

  try {
    assert.ok(f.session.steerRun!('Keep going.'));
    await f.emit(rejection);
    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 0);
    f.child.kill();

    await until('native closure', () =>
      f.events.some((event) => event.type === 'closed'),
    );

    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 1);
  } finally {
    await f.session.close();
  }
});

test('started input a result leaves off its capped list resolves unconfirmed at idle', async () => {
  const f = await running();

  try {
    const named = await f.push('Named.');
    const omitted = await f.push('Omitted.', { contextOnly: true });
    const omittedSettled = settled(omitted.outcome);

    await f.emit(
      lifecycle(named.uuid, 'started'),
      lifecycle(omitted.uuid, 'started'),
      lifecycle(omitted.uuid, 'completed'),
      result('Both done.', [named.uuid]),
    );

    assert.equal(omittedSettled(), false);
    await f.emit(state('idle'));

    assert.deepEqual(await within(omitted.outcome, 2000, 'omitted'), {
      outcome: 'unconfirmed',
    });
  } finally {
    await f.session.close();
  }
});

test('started input Claude Code then cancels resolves unconfirmed when no result names it', async () => {
  const f = await running();

  try {
    const { outcome, uuid } = await f.push('Read, then cancelled.');

    await f.emit(
      lifecycle(uuid, 'started'),
      lifecycle(uuid, 'cancelled'),
      failed(),
      state('idle'),
    );

    assert.deepEqual(await within(outcome, 2000, 'outcome'), {
      outcome: 'unconfirmed',
    });
  } finally {
    await f.session.close();
  }
});

test('a usage rejection naming the input after an automatic turn confirms exhaustion without stopping the session', async () => {
  const f = await background();

  try {
    await f.emit(state('idle'));
    await within(f.turn, 2000, 'first turn');

    const automatic = f.session.send('Review feedback.', {
      purpose: 'pr-review',
    });

    await until('automatic input', async () => (await f.inputs()).length === 2);
    const uuid = (await f.inputs())[1]!.uuid!;
    await f.emit(result('Reviewed.', [uuid]), state('idle'));
    await within(automatic, 2000, 'automatic turn');
    await f.emit(state('running'));
    const outcome = f.session.steerRun!('Keep going.')!;
    let steered = '';

    await until('run input', async () => {
      steered =
        (await f.inputs()).find(
          (input) => input.message.content === 'Keep going.',
        )?.uuid ?? '';

      return !!steered;
    });

    await f.emit(lifecycle(steered, 'started'), rejection, failed([steered]));

    assert.deepEqual(await within(outcome, 2000, 'outcome'), {
      outcome: 'answered',
      status: 'failed',
      exhausted: true,
    });

    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 1);
    await assertNoInterrupt(f, 'Still open.');
  } finally {
    await f.session.close();
  }
});

test('a run that ran out of usage takes no more input', async () => {
  const f = await running();

  try {
    const first = await f.push('Before the rejection.');

    await f.emit(
      lifecycle(first.uuid, 'started'),
      rejection,
      failed([first.uuid]),
    );

    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 1);
    assert.equal(f.session.steerRun!('After the rejection.'), undefined);
  } finally {
    await f.session.close();
  }
});

test('a rejection that names no input confirms exhaustion while input is unresolved and leaves it to a later result', async () => {
  const f = await running({ automatic: true });

  try {
    const answered = await f.push('Answered later.');
    const answeredSettled = settled(answered.outcome);
    await f.emit(lifecycle(answered.uuid, 'queued'), rejection, failed());
    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 1);
    assert.equal(answeredSettled(), false);

    await f.emit(
      state('idle'),
      state('running'),
      lifecycle(answered.uuid, 'started'),
      result('Answered.', [answered.uuid]),
    );

    assert.deepEqual(await within(answered.outcome, 2000, 'answered'), {
      outcome: 'answered',
      status: 'completed',
    });

    await assertNoInterrupt(f, 'Still open.');
  } finally {
    await f.session.close();
  }
});

test('the settled listener fires once the last workflow ends after idle', async () => {
  const f = await running();
  let settledCount = 0;

  const stop = f.session.onBackgroundSettled!(() => {
    settledCount++;
  });

  const workflow = (id: string) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: id,
    description: id,
    task_type: 'local_workflow',
  });

  const done = (id: string) => ({
    type: 'system',
    subtype: 'task_notification',
    task_id: id,
    status: 'completed',
    output_file: '',
    summary: `${id} completed`,
  });

  try {
    await f.emit(
      workflow('first'),
      workflow('second'),
      result('Started.'),
      state('idle'),
    );

    await f.emit(done('first'));
    assert.equal(settledCount, 0);
    await f.emit(done('second'));
    assert.equal(settledCount, 1);
    stop();
    await f.emit(state('running'), workflow('third'), done('third'));
    assert.equal(settledCount, 1);
  } finally {
    await f.session.close();
  }
});

test('a rejection while a turn is open neither confirms exhaustion for the input nor interrupts the turn', async () => {
  const f = await background();

  try {
    await f.emit(state('idle'));
    await within(f.turn, 2000, 'first turn');

    const automatic = f.session.send('Review feedback.', {
      purpose: 'pr-review',
    });

    await until('automatic input', async () => (await f.inputs()).length === 2);
    const uuid = (await f.inputs())[1]!.uuid!;
    await f.emit(result('Reviewed.', [uuid]), state('idle'));
    await within(automatic, 2000, 'automatic turn');
    await f.emit(state('running'));
    const steered = f.session.steerRun!('Keep going.')!;
    const isSettled = settled(steered);
    const next = f.session.send('Next.', { purpose: 'pr-review' });
    await until('next input', async () => (await f.inputs()).length === 4);
    const nextUuid = (await f.inputs())[3]!.uuid!;
    await f.emit(rejection, failed());
    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 0);
    assert.equal(isSettled(), false);
    // the turn's own steer goes on the same stdin after any interrupt Witch sent
    assert.equal(await f.session.steer('Marker.'), true);
    let marker = '';

    await until('marker input', async () => {
      marker =
        (await f.inputs()).find((input) => input.message.content === 'Marker.')
          ?.uuid ?? '';

      return !!marker;
    });

    assert.equal(existsSync(join(f.cwd, 'interrupts.log')), false);

    await f.emit(
      lifecycle(nextUuid, 'started'),
      lifecycle(marker, 'started'),
      result('Next done.', [nextUuid, marker]),
      state('idle'),
    );

    assert.deepEqual(await within(next, 2000, 'next turn'), {
      status: 'completed',
      text: 'Next done.',
    });
  } finally {
    await f.session.close();
  }
});

test('a settled listener that registers itself again runs once per settlement', async () => {
  const f = await running();
  let calls = 0;

  const listen = () => {
    const stop = f.session.onBackgroundSettled!(() => {
      calls++;
      stop();
      listen();
    });
  };

  listen();

  try {
    await f.emit(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'workflow',
        description: 'workflow',
        task_type: 'local_workflow',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'workflow',
        status: 'completed',
        output_file: '',
        summary: 'done',
      },
    );

    assert.equal(calls, 1);

    await f.emit(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'again',
        description: 'again',
        task_type: 'local_workflow',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'again',
        status: 'completed',
        output_file: '',
        summary: 'done',
      },
    );

    assert.equal(calls, 2);
  } finally {
    await f.session.close();
  }
});

test("context-only input alone doesn't make a rejection after an automatic turn confirm exhaustion", async () => {
  const f = await background();

  try {
    await f.emit(state('idle'));
    await within(f.turn, 2000, 'first turn');

    const automatic = f.session.send('Review feedback.', {
      purpose: 'pr-review',
    });

    await until('automatic input', async () => (await f.inputs()).length === 2);
    const uuid = (await f.inputs())[1]!.uuid!;
    await f.emit(result('Reviewed.', [uuid]), state('idle'));
    await within(automatic, 2000, 'automatic turn');
    await f.emit(state('running'));
    assert.ok(f.session.steerRun!('Witch context.', { contextOnly: true }));
    await f.emit(rejection, failed());
    assert.equal(f.events.filter((e) => e.type === 'exhausted').length, 0);
  } finally {
    await f.session.close();
  }
});

test("a confirmed rejection takes back input Claude Code hasn't taken and leaves the rest open", async () => {
  const withdrawn: string[][] = [];

  const inputs = new RunInputs((uuids) => {
    withdrawn.push([...uuids]);

    return ['queued'];
  });

  const rejected = inputs.add('rejected');
  const queued = inputs.add('queued');
  const taken = inputs.add('taken', true);
  const isSettled = settled(taken);
  inputs.resulted(['rejected'], { success: false, exhausted: true });

  assert.deepEqual(await rejected, {
    outcome: 'answered',
    status: 'failed',
    exhausted: true,
  });

  assert.deepEqual(await within(queued, 1000, 'queued'), {
    outcome: 'taken-back',
  });

  assert.deepEqual(withdrawn, [['queued', 'taken']]);
  await Promise.resolve();
  assert.equal(isSettled(), false);
});

test('a listener added after the last workflow ended hears nothing until another one ends', async () => {
  const f = await running();
  let calls = 0;

  const workflow = (id: string) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: id,
    description: id,
    task_type: 'local_workflow',
  });

  const done = (id: string) => ({
    type: 'system',
    subtype: 'task_notification',
    task_id: id,
    status: 'completed',
    output_file: '',
    summary: 'done',
  });

  try {
    await f.emit(workflow('earlier'), done('earlier'));

    f.session.onBackgroundSettled!(() => {
      calls++;
    });

    // Claude Code follows a task notification with a registry update
    await f.emit({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [],
    });

    assert.equal(calls, 0);
    await f.emit(workflow('later'));
    assert.equal(calls, 0);
    await f.emit(done('later'));
    assert.equal(calls, 1);
  } finally {
    await f.session.close();
  }
});

test('a task subagent holds settlement, and a listener its ending events add waits for the next', async () => {
  const f = await running();
  let settledCount = 0;
  let late = 0;
  let adding = true;

  f.session.onBackgroundSettled!(() => {
    settledCount++;
  });

  f.listen((event) => {
    if (event.type !== 'subagent' || event.subagent.status === 'running')
      return;

    if (adding)
      f.session.onBackgroundSettled!(() => {
        late++;
      });

    adding = false;
  });

  const agent = (id: string) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: id,
    description: id,
    task_type: 'local_agent',
    subagent_type: 'general-purpose',
  });

  const listed = (...ids: string[]) => ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: ids.map((id) => ({
      task_id: id,
      task_type: 'local_agent',
      description: id,
    })),
  });

  try {
    await f.emit(agent('first'));
    assert.equal(settledCount, 0);

    await f.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'first',
      status: 'completed',
      output_file: '',
      summary: 'done',
    });

    assert.deepEqual([settledCount, late], [1, 0]);
    adding = true;
    await f.emit(agent('second'), listed('second'));
    assert.deepEqual([settledCount, late], [1, 0]);
    // a registry removal can end a task subagent with no notification
    await f.emit(listed());
    assert.deepEqual([settledCount, late], [2, 1]);
  } finally {
    await f.session.close();
  }
});

test('an exhausted result naming no input takes back what the agent has not taken', async () => {
  const inputs = new RunInputs((uuids) => [...uuids]);
  const queued = inputs.add('queued');
  inputs.resulted([], { success: false, exhausted: true });

  assert.deepEqual(await within(queued, 1000, 'queued'), {
    outcome: 'taken-back',
  });
});

test('input acknowledged only as completed is unconfirmed at idle', async () => {
  const inputs = new RunInputs(() => []);
  const completed = inputs.add('completed');
  const isSettled = settled(completed);
  inputs.acknowledge('completed', 'completed', false);
  await Promise.resolve();
  // a result can still name it until idle
  assert.equal(isSettled(), false);
  inputs.idle();

  assert.deepEqual(await within(completed, 1000, 'completed'), {
    outcome: 'unconfirmed',
  });
});

test('a settled listener its own frame removes is not called', async () => {
  const f = await running();
  let calls = 0;

  const stop = f.session.onBackgroundSettled!(() => {
    calls++;
  });

  f.listen((event) => {
    if (event.type === 'subagent' && event.subagent.status !== 'running')
      stop();
  });

  try {
    await f.emit(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'agent',
        description: 'agent',
        task_type: 'local_agent',
        subagent_type: 'general-purpose',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent',
        status: 'completed',
        output_file: '',
        summary: 'done',
      },
    );

    assert.equal(calls, 0);
  } finally {
    await f.session.close();
  }
});

test('a function registered again during its settlement waits for the next one', async () => {
  const f = await running();
  let calls = 0;

  const listener = (): undefined => {
    calls++;
  };

  const stop = f.session.onBackgroundSettled!(listener);
  let again = true;

  f.listen((event) => {
    if (
      !again ||
      event.type !== 'subagent' ||
      event.subagent.status === 'running'
    )
      return;

    again = false;
    stop();
    f.session.onBackgroundSettled!(listener);
  });

  const agent = (id: string) => [
    {
      type: 'system',
      subtype: 'task_started',
      task_id: id,
      description: id,
      task_type: 'local_agent',
      subagent_type: 'general-purpose',
    },
    {
      type: 'system',
      subtype: 'task_notification',
      task_id: id,
      status: 'completed',
      output_file: '',
      summary: 'done',
    },
  ];

  try {
    await f.emit(...agent('first'));
    assert.equal(calls, 0);
    await f.emit(...agent('second'));
    assert.equal(calls, 1);
  } finally {
    await f.session.close();
  }
});

test('settle and compaction listeners must return nothing', () => {
  // an async listener's rejection would go unhandled
  const settle = (session: AgentSession) =>
    // @ts-expect-error async listeners are refused
    session.onBackgroundSettled!(async () => {});

  const compacted = (link: SessionLink) =>
    // @ts-expect-error async listeners are refused
    link.onCompacted(async () => {});

  assert.deepEqual([typeof settle, typeof compacted], ['function', 'function']);
});

test('a successful result never takes back input', async () => {
  const inputs = new RunInputs(() => ['queued']);
  const queued = settled(inputs.add('queued'));
  // @ts-expect-error a successful result can't confirm exhaustion
  inputs.resulted([], { success: true, exhausted: true });
  await Promise.resolve();
  assert.equal(queued(), false);
});

test("a throwing exhausted listener at native exit joins the session's exit notice", async () => {
  const f = await running({ automatic: true });

  f.listen((event) => {
    if (event.type === 'exhausted') throw new Error('listener failed');
  });

  try {
    assert.ok(f.session.steerRun!('Keep going.'));
    await f.emit(rejection);
    f.child.kill();

    await until('native closure', () =>
      f.events.some((event) => event.type === 'closed'),
    );

    assert.ok(
      f.events.some(
        (event) =>
          event.type === 'notice' &&
          // the exit's own error leads, then the listener's
          /terminated by signal SIGTERM.*: listener failed/.test(event.text),
      ),
    );
  } finally {
    await f.session.close();
  }
});

test('a caller changing a published subagent row leaves settlement intact', async () => {
  const f = await running();
  let calls = 0;

  f.session.onBackgroundSettled!(() => {
    calls++;
  });

  f.listen((event) => {
    if (event.type === 'subagent') event.subagent.status = 'completed';
  });

  try {
    await f.emit(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'agent',
        description: 'agent',
        task_type: 'local_agent',
        subagent_type: 'general-purpose',
      },
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'agent', task_type: 'local_agent', description: 'agent' },
        ],
      },
    );

    assert.equal(calls, 0);

    await f.emit({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [],
    });

    assert.equal(calls, 1);
  } finally {
    await f.session.close();
  }
});

test('input steered while a workflow runs is answered', async () => {
  const f = await running();

  try {
    await f.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'workflow',
      description: 'workflow',
      task_type: 'local_workflow',
    });

    const { outcome, uuid } = await f.push('Also this.');
    await f.emit(lifecycle(uuid, 'started'), result('Done.', [uuid]));

    assert.deepEqual(await within(outcome, 2000, 'outcome'), {
      outcome: 'answered',
      status: 'completed',
    });
  } finally {
    await f.session.close();
  }
});

test("run input's success clears an earlier rejection for a turn opened after idle", async () => {
  const f = await running();

  try {
    const steered = await f.push('Steered.');
    await f.emit(lifecycle(steered.uuid, 'queued'), rejection, state('idle'));
    const turn = f.session.send('Witch turn.');
    let uuid = '';

    await until('turn input', async () => {
      uuid =
        (await f.inputs()).find(
          (input) => input.message.content === 'Witch turn.',
        )?.uuid ?? '';

      return !!uuid;
    });

    await f.emit(
      state('running'),
      lifecycle(steered.uuid, 'started'),
      lifecycle(uuid, 'started'),
      result('Steer reply.', [steered.uuid]),
      failed([uuid]),
      state('idle'),
    );

    const outcome = await within(turn, 2000, 'turn');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.exhausted, undefined);
  } finally {
    await f.session.close();
  }
});

test('one result can answer two run inputs', async () => {
  const f = await running();

  try {
    const first = await f.push('First.');
    const second = await f.push('Second.', { contextOnly: true });

    await f.emit(
      lifecycle(first.uuid, 'started'),
      lifecycle(second.uuid, 'started'),
      result('Both.', [first.uuid, second.uuid]),
    );

    for (const { outcome } of [first, second])
      assert.deepEqual(await within(outcome, 2000, 'outcome'), {
        outcome: 'answered',
        status: 'completed',
      });
  } finally {
    await f.session.close();
  }
});

test('a throwing settled listener ends the session', async () => {
  const f = await running();

  f.session.onBackgroundSettled!(() => {
    throw new Error('settle failed');
  });

  try {
    // the throw ends the session, so the frames' barrier never arrives
    void f
      .emit(
        {
          type: 'system',
          subtype: 'task_started',
          task_id: 'workflow',
          description: 'workflow',
          task_type: 'local_workflow',
        },
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'workflow',
          status: 'completed',
          output_file: '',
          summary: 'done',
        },
      )
      .catch(() => {});

    await until('session closed', () => f.session.closed);
  } finally {
    await f.session.close();
  }
});

test('a listener added while another holder still runs hears the settlement that frame ends', async () => {
  const f = await running();
  let calls = 0;
  let adding = true;

  f.listen((event) => {
    if (
      !adding ||
      event.type !== 'subagent' ||
      event.subagent.status === 'running'
    )
      return;

    adding = false;

    f.session.onBackgroundSettled!(() => {
      calls++;
    });
  });

  const agent = (id: string) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: id,
    description: id,
    task_type: 'local_agent',
    subagent_type: 'general-purpose',
  });

  const listed = (...ids: string[]) => ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: ids.map((id) => ({
      task_id: id,
      task_type: 'local_agent',
      description: id,
    })),
  });

  try {
    await f.emit(agent('first'), agent('second'), listed('first', 'second'));
    // one frame ends both: the listener the first ending adds still sees the second running
    await f.emit(listed());
    assert.equal(calls, 1);
  } finally {
    await f.session.close();
  }
});

test('a workflow leaving the live set with no notification settles', async () => {
  const f = await running();
  let calls = 0;

  f.session.onBackgroundSettled!(() => {
    calls++;
  });

  try {
    await f.emit(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'workflow',
        description: 'workflow',
        task_type: 'local_workflow',
      },
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          {
            task_id: 'workflow',
            task_type: 'local_workflow',
            description: 'workflow',
          },
        ],
      },
    );

    assert.equal(calls, 0);

    await f.emit({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [],
    });

    assert.equal(calls, 1);
  } finally {
    await f.session.close();
  }
});

test('the exhausted event at native exit finds the session closed', async () => {
  const f = await running({ automatic: true });
  let refused: unknown;

  f.listen((event) => {
    if (event.type === 'exhausted')
      f.session.send('After exit.').catch((error: unknown) => {
        refused = error;
      });
  });

  try {
    assert.ok(f.session.steerRun!('Keep going.'));
    await f.emit(rejection);
    f.child.kill();

    await until('native closure', () =>
      f.events.some((event) => event.type === 'closed'),
    );

    await until('send refused', () => refused !== undefined);
    assert.match(String(refused), /closed/);
  } finally {
    await f.session.close();
  }
});
