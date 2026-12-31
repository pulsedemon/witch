import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setImmediate } from 'node:timers';
import { test, vi, type MockInstance } from 'vitest';
import { TurnGate } from '../../fixtures/agent.js';
import type { FixtureAgent } from '../../fixtures/agent.js';
import { notices } from '../../fixtures/coordinator.js';
import {
  exhaustion,
  exhaustWithQueue,
  fableLimited,
  fableUsedUp,
  liveReading,
  reading,
  slowRead,
} from '../../fixtures/coordinator-exhaustion.js';
import { setup } from '../../fixtures/review-exhaustion.js';
import { follow, settled } from '../../fixtures/review-harness.js';
import { onChange, until, within } from '../../fixtures/within.js';
import {
  lateReading,
  readingPoll,
  readingWait,
} from '../../../src/core/late-reading.js';

const continued = 'Continue the task where it stopped.';
const onOpus = `${fableUsedUp}. Continuing on Claude Code · Opus 5.5: Claude Code 7D 10% has room`;

const alsoUsedUp =
  "Claude Code's Fable 7D limit is also used up (resets in 2d3h; credits unavailable: out of credits). The conversation stays on Claude Code.";

const prompts = (agent: FixtureAgent) =>
  agent.inputs.map(({ prompt }) => prompt);

const noReading = 'Claude Code has no current reading';

/** a Fable limit on a Claude whose window has room, beside a Codex that has none, with efforts listed for every model. */
function onlyClaudeHasRoom(claude: FixtureAgent, codex: FixtureAgent) {
  fableLimited(claude);

  claude.catalog.splice(
    0,
    Infinity,
    ...['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'].map(
      (id) => ({ id, label: id, efforts: ['medium', 'high'] }),
    ),
  );

  codex.accountRead = reading(100);
}

test('a joined compact retries on the fallback model before the held prompt', async (t) => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
      effort: 'medium',
    });

    liveReading(claude, 10);
    const { session } = claude.sessions.at(-1)!;
    const compactions: string[] = [];
    const compact = session.compact.bind(session);

    vi.spyOn(session, 'compact').mockImplementation(async (...args) => {
      compactions.push(session.info.model!);

      return compact(...args);
    });

    vi.spyOn(session, 'contextUsage')
      .mockResolvedValueOnce(90)
      .mockResolvedValue(0);

    claude.exhaustCompaction = true;
    claude.gate = gate;
    const sending = coordinator.send('Migrate');
    await gate.entered;
    const joined = coordinator.compact();
    gate.open();
    await sending;
    assert.equal(await joined, true);

    await onChange(
      coordinator.subscribe,
      () =>
        prompts(claude).includes('Migrate') &&
        coordinator.snapshot.phase === 'idle',
      t.signal,
    );

    assert.equal(claude.sessions.at(-1)!.session, session);
    assert.deepEqual(compactions, ['claude-fable-5-2', 'claude-opus-5-5']);
    assert.equal(prompts(claude).filter((p) => p === 'Migrate').length, 1);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a model limit with no other runtime continues on another model of the session before queued input', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
      effort: 'medium',
    });

    liveReading(claude, 10);
    const sessions = claude.sessions.length;
    const idleWithQueue: number[] = [];

    coordinator.subscribe(() =>
      setImmediate(() => {
        const { phase, queue } = coordinator.snapshot;

        if (phase === 'idle' && queue.length) idleWithQueue.push(queue.length);
      }),
    );

    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await sending;
    assert.deepEqual(prompts(claude), ['First', continued, 'Queued']);
    assert.deepEqual(idleWithQueue, []);
    assert.equal(claude.sessions.length, sessions);
    assert.equal(codex.inputs.length, 0);
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(coordinator.snapshot.queue, []);
    const saved = coordinator.snapshot.conversation!.sessions.claude!;
    assert.equal(saved.model, 'claude-opus-5-5');

    assert.deepEqual(saved.automatic, {
      priorModel: 'claude-fable-5-2',
      model: 'claude-opus-5-5',
      effort: 'medium',
    });

    assert.ok(
      notices(coordinator).includes(onOpus),
      notices(coordinator).join('\n'),
    );
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a model limit before the session has an account reading waits for its read and continues on another model', async () => {
  const claudeRead = Promise.withResolvers<void>();
  let sessionReads = 0;

  const { coordinator, claude, codex } = await exhaustion((claude, codex) => {
    onlyClaudeHasRoom(claude, codex);

    claude.sessionRead = async () => {
      sessionReads++;
      await claudeRead.promise;

      return reading(10)();
    };
  });

  const codexRead = Promise.withResolvers<void>();
  const switching = Promise.withResolvers<void>();

  codex.accountRead = async () => {
    switching.resolve();
    await codexRead.promise;

    return reading(100)();
  };

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    claude.exhaust = (prompt) => prompt === 'First';
    const sending = coordinator.send('First');
    await switching.promise;
    // the other runtime's read settles a full turn first, so the room is found only by waiting for this runtime's read
    codexRead.resolve();
    await new Promise(setImmediate);
    claudeRead.resolve();
    await sending;
    assert.equal(sessionReads, 1);
    assert.deepEqual(prompts(claude), ['First', continued]);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );

    assert.ok(
      notices(coordinator).includes(onOpus),
      notices(coordinator).join('\n'),
    );
  } finally {
    claudeRead.resolve();
    codexRead.resolve();
    await coordinator.close();
  }
});

test('a model limit whose Claude read outlasts its bound continues on another model when the reading lands', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
      effort: 'medium',
    });

    const read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    assert.equal(read.joins, 1);
    assert.equal(coordinator.snapshot.phase, 'switching');
    assert.deepEqual(prompts(claude), ['First']);

    assert.ok(
      !notices(coordinator).some((text) => text.includes(noReading)),
      notices(coordinator).join('\n'),
    );

    read.land(10);
    await within(sending, 2000, 'the switch after the reading landed');
    assert.deepEqual(prompts(claude), ['First', continued, 'Queued']);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );

    assert.ok(
      notices(coordinator).includes(onOpus),
      notices(coordinator).join('\n'),
    );
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('Escape ends the wait for a slow account read', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    await coordinator.interrupt();
    await within(sending, 2000, 'the interrupted switch');
    assert.equal(coordinator.snapshot.phase, 'idle');
    read.land(10);
    await new Promise(setImmediate);
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(prompts(claude), ['First']);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-fable-5-2',
    );

    assert.ok(!notices(coordinator).includes(onOpus));
  } finally {
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a model chosen during the wait for a slow account read ends the wait', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');

    const choosing = assert.rejects(
      within(
        coordinator.selectModel({ agent: 'claude', id: 'claude-sonnet-5-5' }),
        2000,
        'the model chosen during the wait',
      ),
      /Model change canceled/,
    );

    await until('the choice', () => !!coordinator.snapshot.pendingModel);
    pollNow(interval);
    await choosing;
    await within(sending, 2000, 'the switch the choice ended');
    assert.equal(coordinator.snapshot.phase, 'idle');

    assert.ok(
      !notices(coordinator).some((text) => text.includes(noReading)),
      notices(coordinator).join('\n'),
    );

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-fable-5-2',
    );
  } finally {
    interval.mockRestore();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a reading that lands as a model is chosen leaves the choice to settle', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;
  let landed = false;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');

    coordinator.subscribe(() => {
      if (landed || !coordinator.snapshot.pendingModel) return;

      landed = true;
      read?.land(10);
    });

    await assert.rejects(
      within(
        coordinator.selectModel({ agent: 'claude', id: 'claude-sonnet-5-5' }),
        2000,
        'the model chosen during the wait',
      ),
      /Model change canceled/,
    );

    await within(sending, 2000, 'the switch the choice superseded');
    assert.ok(landed);
    assert.deepEqual(prompts(claude), ['First']);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-fable-5-2',
    );

    assert.ok(!notices(coordinator).includes(onOpus));
  } finally {
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a runtime that gains room during the wait for a slow account read takes the conversation', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    coordinator.accountUsage.report('codex', await reading(10)());
    pollNow(interval);
    await within(sending, 2000, 'the switch to the runtime with room');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.ok(codex.inputs.length > 0);
    assert.deepEqual(prompts(claude), ['First']);
  } finally {
    interval.mockRestore();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a pending command ends the wait for a slow account read', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;
  let release: (() => void) | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    release = coordinator.holdPromptDelivery();
    pollNow(interval);
    await within(sending, 2000, 'the switch the command ended');

    assert.ok(
      notices(coordinator).some((text) =>
        text.includes("Witch won't switch while commands are pending"),
      ),
      notices(coordinator).join('\n'),
    );

    assert.deepEqual(prompts(claude), ['First']);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-fable-5-2',
    );
  } finally {
    interval.mockRestore();
    release?.();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a standalone compaction leaves the wait for a slow account read open', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;
  let release: (() => void) | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    // the command view holds delivery for a lone /compact before the request exists
    release = coordinator.holdPromptDelivery(() => true);
    void coordinator.compact().catch(() => {});
    pollNow(interval);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(coordinator.snapshot.phase, 'switching');
    await staysOpen(coordinator, read);
  } finally {
    interval.mockRestore();
    release?.();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a command batch that registers while a compaction is pending leaves the wait open', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;
  const releases: (() => void)[] = [];

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    void coordinator.compact().catch(() => {});
    releases.push(coordinator.holdPromptDelivery(() => true));
    await new Promise((resolve) => setImmediate(resolve));

    // the command view builds a batch's hold before the batch exists, so its callback can't run while it registers
    const batch: { next: number; release: () => void } = {
      next: 0,
      release: coordinator.holdPromptDelivery(() => batch.next === 0),
    };

    releases.push(batch.release);
    pollNow(interval);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(coordinator.snapshot.phase, 'switching');
    await staysOpen(coordinator, read);
  } finally {
    interval.mockRestore();

    for (const release of releases) release();

    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

/** the wait ended nothing: no yield or blocker notice, and the reading it waits for still takes the fallback. */
async function staysOpen(
  coordinator: Awaited<ReturnType<typeof exhaustion>>['coordinator'],
  read: ReturnType<typeof slowRead>,
) {
  const posted = (text: string) =>
    notices(coordinator).some((line) => line.includes(text));

  assert.equal(posted('no other model can continue'), false);
  assert.equal(posted('commands are pending'), false);
  read.land(10);
  await until('the fallback', () => notices(coordinator).includes(onOpus));
}

/** runs the wait's poll now, as its interval would, so a test needn't sit through the interval. */
function pollNow(interval: MockInstance<typeof setInterval>) {
  const call = interval.mock.calls.findLast(
    ([, delay]) => delay === readingPoll,
  );

  assert.ok(call, 'the wait polls');
  (call[0] as () => void)();
}

/** the wait's deadline among the timers `set` saw: its callback, which ends the wait, and the handle that must be cleared. */
function readingDeadline(set: MockInstance<typeof setTimeout>) {
  const at = set.mock.calls.findIndex(
    ([, delay]) =>
      delay !== undefined &&
      delay > readingWait - 10_000 &&
      delay <= readingWait,
  );

  return at < 0
    ? undefined
    : {
        fire: set.mock.calls[at]![0] as () => void,
        handle: set.mock.results[at]!.value as unknown,
      };
}

test('Escape clears the deadline and the poll of the wait for a slow account read', async () => {
  const set = vi.spyOn(globalThis, 'setTimeout');
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  const interval = vi.spyOn(globalThis, 'setInterval');
  const clearedInterval = vi.spyOn(globalThis, 'clearInterval');
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    const deadline = readingDeadline(set);
    assert.ok(deadline, 'the wait sets a deadline');

    const clearedHandle = () =>
      cleared.mock.calls.some(([handle]) => handle === deadline.handle);

    const pollAt = interval.mock.calls.findLastIndex(
      ([, delay]) => delay === readingPoll,
    );

    const poll = interval.mock.results[pollAt]!.value as unknown;

    const pollCleared = () =>
      clearedInterval.mock.calls.some(([handle]) => handle === poll);

    assert.equal(clearedHandle(), false);
    assert.equal(pollCleared(), false);
    await coordinator.interrupt();
    await within(sending, 2000, 'the interrupted switch');
    assert.equal(clearedHandle(), true);
    assert.equal(pollCleared(), true);
  } finally {
    set.mockRestore();
    cleared.mockRestore();
    interval.mockRestore();
    clearedInterval.mockRestore();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a slow account read that outlasts the wait leaves the fallback with the readings it has', async () => {
  const set = vi.spyOn(globalThis, 'setTimeout');
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    const deadline = readingDeadline(set);
    assert.ok(deadline, 'the wait sets a deadline');
    deadline.fire();
    await within(sending, 2000, 'the switch the deadline ended');

    assert.ok(
      notices(coordinator).some(
        (text) =>
          text.includes('no other model can continue') &&
          text.includes(noReading),
      ),
      notices(coordinator).join('\n'),
    );

    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-fable-5-2',
    );
  } finally {
    set.mockRestore();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a refusal that replaces the switch during the wait for a slow account read ends the wait', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  const gate = new TurnGate();
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    read = slowRead(claude);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    gate.open();
    await within(read.waiting, 2000, 'the read the switch waits for');
    claude.sessions.at(-1)!.options.onEvent({ type: 'exhausted' });
    pollNow(interval);
    await within(sending, 2000, 'the switch the refusal replaced');
    assert.equal(read.joins, 1);

    assert.ok(
      !notices(coordinator).some((text) =>
        text.includes('no other model can continue'),
      ),
      notices(coordinator).join('\n'),
    );
  } finally {
    interval.mockRestore();
    read?.landed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a later account-wide refusal ends the wait of a background switch that named a model', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    await coordinator.send('Review schema changes');
    read = slowRead(claude);
    const { options } = claude.sessions.at(-1)!;
    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'exhausted', limit: claude.exhaustLimit });
    options.onEvent({ type: 'running', running: false });
    await within(read.waiting, 2000, 'the read the switch waits for');
    options.onEvent({ type: 'exhausted', limit: { window: '7D' } });
    pollNow(interval);

    await until('the blocker', () =>
      notices(coordinator).some((text) =>
        text.includes('no other runtime can continue'),
      ),
    );

    await until(
      'the switch ending',
      () => coordinator.snapshot.phase === 'idle',
    );
  } finally {
    interval.mockRestore();
    read?.landed.resolve();
    await coordinator.close();
  }
});

test('a background switch deferred during its wait rejoins the read instead of polling it again', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);
  const interval = vi.spyOn(globalThis, 'setInterval');
  let read: ReturnType<typeof slowRead> | undefined;

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    await coordinator.send('Review schema changes');
    read = slowRead(claude);
    const { options } = claude.sessions.at(-1)!;
    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'exhausted', limit: claude.exhaustLimit });
    options.onEvent({ type: 'running', running: false });
    await within(read.waiting, 2000, 'the read the switch waits for');
    const polled = read.polls;
    // native work restarts, which defers the switch, and its end retries it
    options.onEvent({ type: 'running', running: true });
    pollNow(interval);
    options.onEvent({ type: 'running', running: false });

    await until(
      'the retry waiting',
      () =>
        interval.mock.calls.filter(([, delay]) => delay === readingPoll)
          .length === 2,
    );

    assert.equal(read.polls, polled);
  } finally {
    interval.mockRestore();
    read?.landed.resolve();
    await coordinator.close();
  }
});

test('a wait for a slow account read asks again on its own and ends once nothing holds it', async () => {
  const interval = vi.spyOn(globalThis, 'setInterval');
  const never = new Promise<void>(() => {});
  let holds = true;
  let over = false;

  try {
    const waited = lateReading(never, {}, never, () => holds).then(() => {
      over = true;
    });

    pollNow(interval);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(over, false);
    // nothing was published, as when a refusal's reset time passes
    holds = false;
    pollNow(interval);
    await within(waited, 2000, 'the wait');
  } finally {
    interval.mockRestore();
  }
});

test('a switch waits for a slow account read for at most the wait in all', async () => {
  const set = vi.spyOn(globalThis, 'setTimeout');
  const interval = vi.spyOn(globalThis, 'setInterval');
  const now = vi.spyOn(performance, 'now');
  const never = new Promise<void>(() => {});
  const switching = {};
  let holds = true;

  const delayOfWait = async (at: number, after: number) => {
    now.mockReturnValue(at);
    holds = true;
    const from = set.mock.calls.length;
    const waited = lateReading(never, switching, never, () => holds);
    holds = false;
    pollNow(interval);
    await waited;

    return set.mock.calls
      .slice(from)
      .map(([, delay]) => delay)
      .find((delay) => delay !== undefined && delay > after);
  };

  try {
    assert.equal(await delayOfWait(1_000, 100_000), readingWait);
    // a retry after the switch was deferred keeps what is left of the same wait
    assert.equal(await delayOfWait(91_000, 100_000), readingWait - 90_000);
    // once it ran out, a retry has none left
    assert.equal(await delayOfWait(1_000 + readingWait + 5, -1), 0);
  } finally {
    set.mockRestore();
    interval.mockRestore();
    now.mockRestore();
  }
});

test('a 1M conversation keeps its window on the model it falls back to', async () => {
  const { coordinator, claude } = await exhaustion(onlyClaudeHasRoom);

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2[1m]',
    });

    liveReading(claude, 10);
    claude.exhaust = (prompt) => prompt === 'First';
    await coordinator.send('First');
    assert.deepEqual(prompts(claude), ['First', continued]);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.automatic!.model,
      'claude-opus-5-5[1m]',
    );
  } finally {
    await coordinator.close();
  }
});

test('a model limit during background work continues in the same session and accepts the notes it writes', async () => {
  const { coordinator, memory, claude, codex, store } =
    await exhaustion(onlyClaudeHasRoom);

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    await coordinator.send('Review schema changes');
    liveReading(claude, 10);
    const { options } = claude.sessions.at(-1)!;

    claude.onSend = async (prompt) => {
      if (prompt === continued)
        await writeFile(
          join(options.memoryDirectories[1]!, 'notes.md'),
          'keep the unique index',
        );
    };

    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'exhausted', limit: claude.exhaustLimit });
    options.onEvent({ type: 'running', running: false });

    await until(
      'the background continuation',
      () => claude.inputs.length === 2 && coordinator.snapshot.phase === 'idle',
    );

    assert.deepEqual(prompts(claude), ['Review schema changes', continued]);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      await memory.read(
        'main',
        relative(
          coordinator['workspace']!.root,
          join(options.memoryDirectories[1]!, 'notes.md'),
        ),
      ),
      'keep the unique index',
    );

    assert.ok(
      !coordinator.snapshot.items.some(({ text }) =>
        text.includes('Using accepted memory.'),
      ),
    );

    assert.equal(
      (await store.records()).records.find(
        ({ id }) => id === coordinator.snapshot.conversation!.id,
      )!.activity,
      undefined,
    );

    assert.ok(
      notices(coordinator).includes(onOpus),
      notices(coordinator).join('\n'),
    );
  } finally {
    await coordinator.close();
  }
});

test('the model it falls back to running out too stops at one hop with a blocker', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    liveReading(claude, 10);
    claude.exhaust = (prompt) => prompt === 'First' || prompt === continued;
    await coordinator.send('First');
    assert.deepEqual(prompts(claude), ['First', continued]);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );

    assert.ok(
      notices(coordinator).includes(alsoUsedUp),
      notices(coordinator).join('\n'),
    );
  } finally {
    await coordinator.close();
  }
});

test('a fallback model that runs out of room while it is selected stops and says why', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    liveReading(claude, 10);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    claude.beforeCheck = async () => liveReading(claude, 100);
    gate.open();
    await sending;
    assert.deepEqual(prompts(claude), ['First']);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );

    assert.ok(
      notices(coordinator).includes(
        'The conversation is active on Claude Code · Opus 5.5. Continuation stopped because Claude Code 7D 100% has no room.',
      ),
      notices(coordinator).join('\n'),
    );
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a prompt whose pre-turn compaction hits a model limit reaches another model of the session once', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    liveReading(claude, 10);
    claude.turnUsage = { context: 80 };
    await coordinator.send('Seed');
    claude.exhaustCompaction = true;
    await coordinator.send('Migrate the store');
    // the refused compaction, then the one the same full session needs on the model it fell back to
    assert.equal(claude.compactions.length, 2);
    assert.deepEqual(prompts(claude), ['Seed', 'Migrate the store']);
    assert.equal(codex.inputs.length, 0);
    assert.deepEqual(coordinator.snapshot.queue, []);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );

    assert.ok(
      notices(coordinator).includes(onOpus),
      notices(coordinator).join('\n'),
    );
  } finally {
    await coordinator.close();
  }
});

test('a prompt the fallback model also refuses does not hop again', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);
  const gate = new TurnGate();

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    liveReading(claude, 10);
    const { sending } = await exhaustWithQueue(coordinator, claude, gate);
    claude.exhaust = (prompt) => prompt === 'First' || prompt === 'Queued';
    gate.open();
    await sending;
    assert.deepEqual(prompts(claude), ['First', continued, 'Queued']);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );

    assert.ok(
      notices(coordinator).includes(alsoUsedUp),
      notices(coordinator).join('\n'),
    );
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a prompt the refused model left unread reaches the session once after the continuation', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);

  try {
    await coordinator.send('Review schema changes');

    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    liveReading(claude, 10);
    const { session, options } = claude.sessions.at(-1)!;

    vi.spyOn(session, 'send').mockImplementationOnce(async () => {
      options.onEvent({ type: 'exhausted', limit: claude.exhaustLimit });

      return { status: 'failed', text: '', exhausted: true, inputUnread: true };
    });

    await coordinator.send('Recover this prompt');

    assert.deepEqual(prompts(claude), [
      'Review schema changes',
      continued,
      'Recover this prompt',
    ]);

    assert.equal(codex.inputs.length, 0);
    assert.deepEqual(coordinator.snapshot.queue, []);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );
  } finally {
    await coordinator.close();
  }
});

test('a second background refusal during the fallback continuation ends at one hop', async () => {
  const { coordinator, claude, codex } = await exhaustion(onlyClaudeHasRoom);

  try {
    await coordinator.selectModel({
      agent: 'claude',
      id: 'claude-fable-5-2',
    });

    await coordinator.send('Review schema changes');
    liveReading(claude, 10);
    const { onEvent } = claude.sessions.at(-1)!.options;

    claude.onSend = async (prompt) => {
      if (prompt !== continued) return;

      onEvent({ type: 'running', running: true });
      onEvent({ type: 'exhausted', limit: claude.exhaustLimit });
      onEvent({ type: 'running', running: false });
    };

    onEvent({ type: 'running', running: true });
    onEvent({ type: 'exhausted', limit: claude.exhaustLimit });
    onEvent({ type: 'running', running: false });

    await until(
      'the second refusal',
      () =>
        notices(coordinator).includes(alsoUsedUp) &&
        coordinator.snapshot.phase === 'idle',
    );

    assert.deepEqual(prompts(claude), ['Review schema changes', continued]);
    assert.equal(codex.inputs.length, 0);

    assert.equal(
      coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-opus-5-5',
    );
  } finally {
    await coordinator.close();
  }
});

test('a model limit during a review follow-up resends it on another model of the session', async (t) => {
  const h = await setup(t);
  let refusals = 0;
  h.codex.accountRead = reading(100);
  liveReading(h.claude, 10);
  h.claude.exhaust = (prompt) => prompt.startsWith(follow) && !refusals++;
  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);

  const followUps = h.claude.inputs.filter(
    ({ purpose }) => purpose === 'review-continuation',
  );

  assert.equal(followUps.length, 2);
  assert.match(followUps[1]!.prompt, /The previous model ran out of usage/);

  assert.equal(
    h.coordinator.snapshot.conversation!.sessions.claude!.model,
    'claude-opus-5-5',
  );
});

test('a review follow-up whose Claude read outlasts its bound stops at the bound', async (t) => {
  const h = await setup(t);
  h.codex.accountRead = reading(100);
  const read = slowRead(h.claude);

  try {
    await h.coordinator.send('Work');
    await settled(h);
    assert.equal(read.joins, 0);
    assert.equal(h.codex.inputs.length, 0);

    assert.ok(
      h.notices().some((line) => line.includes('no other model can continue')),
      h.notices().join('\n'),
    );

    assert.equal(
      h.coordinator.snapshot.conversation!.sessions.claude!.model,
      'claude-fable-5-2',
    );
  } finally {
    read.landed.resolve();
  }
});
