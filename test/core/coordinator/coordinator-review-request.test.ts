import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'vitest';
import { Refusal } from '../../../src/errors.js';
import { callControl } from '../../../src/persistence/control.js';
import type { ControlOutcome } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import { readRecord, when } from '../../fixtures/coordinator.js';
import { harness } from '../../fixtures/review-harness.js';

const follow = 'Continue the task that requested /review';

const idle = (h: Awaited<ReturnType<typeof harness>>) =>
  when(
    h.coordinator,
    () =>
      h.coordinator.snapshot.phase === 'idle' &&
      !h.coordinator.snapshot.automatic,
  );

const followUps = (h: Awaited<ReturnType<typeof harness>>) =>
  h.claude.inputs.filter(({ prompt }) => prompt.startsWith(follow));

/** the follow-up's outcome, sent as an untrusted report since it quotes reviewer output. */
const reported = (h: Awaited<ReturnType<typeof harness>>) =>
  followUps(h)[0]!.familiarReports!.join('\n');

const rows = (h: Awaited<ReturnType<typeof harness>>, text: string) =>
  h.coordinator.snapshot.items.filter(
    (item) => item.kind === 'user' && item.text === text,
  );

/** a `Work` turn whose agent issues the request, held open so the test controls when it ends. */
async function requesting(
  t: Parameters<typeof harness>[0],
  files: string,
  options: Parameters<typeof harness>[1] = {},
) {
  const h = await harness(t, options);
  const binding = await h.binding();
  const gate = new TurnGate();
  h.claude.gate = gate;
  h.claude.refuseSteer = true;
  let reply: ControlOutcome | undefined;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work')
      reply = await callControl(binding, { kind: 'review', files });
  };

  const working = h.coordinator.send('Work');
  await gate.entered;

  return { h, binding, gate, working, reply: () => reply };
}

test('a request runs after its turn and the queued prompt, as the /review operation, and one Witch follow-up turn carries the outcome', async (t) => {
  const { h, gate, reply } = await requesting(t, 'plan.md');
  const outcome = reply();
  assert.equal(outcome?.kind, 'review');
  assert.equal(outcome?.kind === 'review' && outcome.admitted, true);
  assert.ok(h.notices().includes('Pending: /review plan.md'));
  let roundsWhenQueued: number | undefined;

  h.claude.onSend = (prompt) => {
    if (prompt === 'queued') roundsWhenQueued = h.rounds.length;

    return Promise.resolve();
  };

  await h.coordinator.send('queued');
  assert.deepEqual(h.coordinator.snapshot.queue, ['queued']);
  assert.equal(h.rounds.length, 0);
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);
  assert.equal(roundsWhenQueued, 0);
  assert.equal(h.rounds.length, 1);
  assert.equal(rows(h, '/review plan.md').length, 1);

  assert.deepEqual(
    h.claude.inputs.map(({ prompt }) => prompt),
    ['Work', 'queued', `${follow}, using its outcome in the attached report.`],
  );

  assert.deepEqual(
    h.claude.inputs.map(({ typed, author }) => [typed, author]),
    [
      [true, undefined],
      [true, undefined],
      [undefined, 'witch'],
    ],
  );

  assert.match(
    reported(h),
    /Witch ran \/review plan\.md: settled: round 1 found no blockers in a full pass · 1 rounds · 0 blockers sent for correction · 0 declined · 0 non-blocking findings sent · 0 mechanical failures remain · reports in /,
  );
});

test('a request the review refuses at run time still starts the follow-up turn, with the reason', async (t) => {
  const { h, gate } = await requesting(t, '../outside.md');
  gate.open();
  await idle(h);
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);
  assert.equal(h.rounds.length, 0);
  assert.equal(followUps(h).length, 1);

  assert.match(
    reported(h),
    /Witch did not run \/review \.\.\/outside\.md: Review refused: \.\.\/outside\.md is not a file in /,
  );
});

test('a request whose operation is refused still starts the follow-up turn, with the reason', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');

  const internals = h.coordinator as unknown as {
    operate: () => Promise<void>;
  };

  const operate = internals.operate.bind(h.coordinator);
  let refused = false;

  internals.operate = (...args: unknown[]) => {
    if (refused)
      return (operate as (...a: unknown[]) => Promise<void>)(...args);

    refused = true;

    return Promise.reject(new Refusal('Stop the current operation first'));
  };

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);
  assert.equal(h.rounds.length, 0);
  assert.equal(followUps(h).length, 1);

  assert.match(
    reported(h),
    /Witch did not run \/review plan\.md: Stop the current operation first/,
  );
});

test('Escape before the request starts drops it with a notice and a line for the agent', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  await h.coordinator.interrupt();
  gate.open();
  await idle(h);

  assert.ok(
    h
      .notices()
      .includes('Witch did not run /review plan.md: the work was stopped'),
  );

  assert.equal(h.rounds.length, 0);
  assert.equal(followUps(h).length, 0);
  await h.coordinator.send('next');
  await idle(h);
  assert.equal(h.rounds.length, 0);

  // the agent's argument stays out of what Witch tells the agent in its own voice
  assert.ok(
    h.claude.inputs
      .at(-1)!
      .context!.includes(
        'Witch did not run the requested /review: the work was stopped',
      ),
  );
});

test('a reported error drops a waiting request with a notice that stays on screen', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  h.coordinator.report(new Error('boom'));
  await setImmediate();

  assert.ok(
    h
      .notices()
      .includes('Witch did not run /review plan.md: an error was reported'),
  );

  gate.open();
  await h.coordinator.send('next');
  assert.equal(h.rounds.length, 0);
});

test('Escape during the requested review starts no follow-up turn', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  h.state.hold = held.promise;

  h.state.during = () => {
    entered.resolve();

    return Promise.resolve();
  };

  gate.open();
  await entered.promise;
  const stopping = h.coordinator.interrupt();
  held.resolve();
  await stopping;
  await idle(h);
  assert.equal(h.rounds.length, 1);
  assert.equal(followUps(h).length, 0);
});

test('a second request is refused while one waits, and an empty or late one is refused', async (t) => {
  const { h, binding, gate } = await requesting(t, 'plan.md');

  const files = (files: string) =>
    callControl(binding, { kind: 'review', files });

  const waiting = await files('notes.md');
  assert.equal(waiting.kind, 'error');

  assert.equal(
    waiting.kind === 'error' && waiting.message,
    'A /review of plan.md is already waiting to run. That request stands.',
  );

  const empty = await files('');
  assert.equal(empty.kind, 'error');
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);
  const late = await files('plan.md');
  assert.equal(late.kind, 'error');

  assert.equal(
    late.kind === 'error' && late.message,
    'Request a /review during a turn. Witch drops requests that outlive one.',
  );
});

test('an agent in the review correction turn is refused while the review runs', async (t) => {
  const h = await harness(t);
  const binding = await h.binding();
  let refusal: ControlOutcome | undefined;

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : {};

  h.corrections.push(async () => {
    refusal = await callControl(binding, { kind: 'review', files: 'plan.md' });
    await h.setLines({ 5: 'fixed five' });
  });

  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(refusal?.kind, 'error');

  assert.equal(
    refusal?.kind === 'error' && refusal.message,
    'A /review is already running. Request another once it ends.',
  );
});

test('the outcome line counts rounds, blockers and non-blocking findings sent for correction', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? {
          findings: [
            { line: 5, blocking: true },
            { line: 6, blocking: true },
            { line: 25, blocking: false },
          ],
        }
      : {};

  h.corrections.push(() => h.setLines({ 5: 'fixed five', 6: 'fixed six' }));
  assert.equal(await h.coordinator.review('plan.md'), true);
  await h.coordinator.send('after');

  assert.match(
    h.claude.inputs.at(-1)!.context!,
    /Witch ran \/review plan\.md: [^\n]* · 3 rounds · 2 blockers sent for correction · 0 declined · 1 non-blocking findings sent · 0 mechanical failures remain · reports in /,
  );
});

test("a correction turn leaves the user's last turn and its completion in place", async (t) => {
  const h = await harness(t);
  await h.coordinator.send('hello');

  await when(
    h.coordinator,
    () =>
      h.coordinator.snapshot.phase === 'idle' &&
      !!h.coordinator.snapshot.completedTurn,
  );

  const id = h.coordinator.snapshot.conversation!.id;
  const { lastTurn } = await readRecord(h.f.root, id);
  assert.equal(h.coordinator.snapshot.completedTurn, lastTurn!.id);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : {};

  h.claude.reply = (prompt) =>
    prompt.includes('Witch review')
      ? `Changed nothing.\n\n\`\`\`json\n${JSON.stringify({
          declined: [{ blocker: 1, reason: 'line 5 is already right' }],
        })}\n\`\`\``
      : undefined;

  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(h.correctionPrompts().length, 1);
  assert.equal(h.coordinator.snapshot.completedTurn, lastTurn!.id);
  assert.deepEqual((await readRecord(h.f.root, id)).lastTurn, lastTurn);
});

test("a stopped review's outcome reaches the next turn only as a report", async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  h.state.hold = held.promise;

  h.state.during = () => {
    entered.resolve();

    return Promise.resolve();
  };

  gate.open();
  await entered.promise;
  const stopping = h.coordinator.interrupt();
  held.resolve();
  await stopping;
  await idle(h);
  await h.coordinator.send('next');
  await when(h.coordinator, () => h.claude.inputs.at(-1)?.prompt === 'next');
  await idle(h);
  const next = h.claude.inputs.at(-1)!;

  assert.match(
    next.familiarReports!.join('\n'),
    /^Outcome of \/review plan\.md:\nWitch ran \/review plan\.md: round 1 did not complete · /,
  );

  assert.doesNotMatch(next.context ?? '', /Witch (ran|did not run) \/review/);
});

test("a continuation whose report delivery can't be confirmed shows the outcome in a notice", async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');

  h.claude.onSend = (prompt) => {
    if (prompt.startsWith(follow)) h.claude.interruptNext = true;

    return Promise.resolve();
  };

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);

  assert.ok(
    h
      .notices()
      .some((text) =>
        text.startsWith(
          'Could not confirm delivery of the completed familiar reports.\nOutcome of /review plan.md:\nWitch ran /review plan.md: settled: round 1 found no blockers in a full pass · ',
        ),
      ),
  );
});
