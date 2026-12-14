import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { notices } from '../../fixtures/coordinator.js';
import { exhaustion } from '../../fixtures/coordinator-exhaustion.js';

test('a reading from before a runtime ran out does not qualify it', async () => {
  const before = Date.now() - 1000;

  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => ({
      limits: [{ window: '7D', percent: 10, observedAt: before }],
    });
  });

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).includes(
        'codex is out of usage and no other runtime can continue: claude has no reading since it ran out. The conversation stays on codex.',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(claude.inputs.length, 1);
  } finally {
    await coordinator.close();
  }
});

test('a reading requested before a runtime ran out does not qualify it, even when observed after', async () => {
  const realNow = Date.now.bind(Date);
  let skew = 0;
  let requestStartedAt: number | undefined;

  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => {
      // the read after the refusal is observed past it but was requested before it
      if (requestStartedAt !== undefined) skew++;

      return {
        limits: [
          {
            window: '7D',
            percent: 10,
            observedAt: Date.now(),
            ...(requestStartedAt !== undefined && { requestStartedAt }),
          },
        ],
      };
    };
  });

  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);

  try {
    const requested = Date.now();
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    requestStartedAt = requested;

    await coordinator.accountUsage.refresh(
      'claude',
      coordinator.snapshot.conversation!.cwd,
      { force: true },
    );

    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).includes(
        'codex is out of usage and no other runtime can continue: claude has no reading since it ran out. The conversation stays on codex.',
      ),
      notices(coordinator).join('\n'),
    );
  } finally {
    vi.restoreAllMocks();
    await coordinator.close();
  }
});

test('a newer refusal for another model does not hide the reading taken after the one that blocks the comparable model', async () => {
  const realNow = Date.now.bind(Date);
  let skew = 0;
  let stamp = false;
  let observedAt: number | undefined;

  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => {
      // the read after the refusal is stamped past it, and later reads repeat that reading
      if (stamp && observedAt === undefined) observedAt = realNow() + ++skew;

      return {
        limits: [
          { window: '7D', percent: 100, observedAt: observedAt ?? Date.now() },
        ],
      };
    };
  });

  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    const cwd = coordinator.snapshot.conversation!.cwd;
    stamp = true;
    await coordinator.accountUsage.refresh('claude', cwd, { force: true });
    assert.notEqual(observedAt, undefined);
    skew += 1000;

    coordinator.accountUsage.exhausted('claude', cwd, {
      window: '7D',
      model: 'Sonnet',
    });

    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).some((text) =>
        /no other runtime can continue: claude 7D 100% has no room since it ran out\./.test(
          text,
        ),
      ),
      notices(coordinator).join('\n'),
    );
  } finally {
    vi.restoreAllMocks();
    await coordinator.close();
  }
});

test('a runtime that ran out does not qualify on later readings that keep its credit balance', async () => {
  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => {
      const observedAt = Date.now();

      return {
        limits: [{ window: '7D', percent: 100, observedAt }],
        funding: {
          kind: 'credits',
          unlimited: false,
          available: true,
          observedAt,
        },
        creditBalance: { amount: '20.58', observedAt },
        creditAccess: { state: 'available', observedAt },
      };
    };
  });

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).some((text) =>
        /no other runtime can continue: claude .* has no room since it ran out\./.test(
          text,
        ),
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(claude.inputs.length, 1);
  } finally {
    await coordinator.close();
  }
});

test('a /model summary that runs out of usage also requires a later reading before switching back', async () => {
  const before = Date.now() - 1000;

  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => ({
      limits: [{ window: '7D', percent: 10, observedAt: before }],
    });
  });

  try {
    await coordinator.send('First');
    claude.exhaust = (prompt) => prompt.includes('handoff summary');
    await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).includes(
        'codex is out of usage and no other runtime can continue: claude has no reading since it ran out. The conversation stays on codex.',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
  } finally {
    await coordinator.close();
  }
});
