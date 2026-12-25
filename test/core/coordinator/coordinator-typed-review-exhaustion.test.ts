import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import * as binding from '../../../src/core/review/request-binding.js';
import { when } from '../../fixtures/coordinator.js';
import { pullRequest } from '../../fixtures/merged.js';
import { repositoryRead } from '../../fixtures/repository.js';
import { reading } from '../../fixtures/coordinator-exhaustion.js';
import {
  correction,
  holdSwitchForMemory,
  refused,
  reports,
  usageStop,
} from '../../fixtures/review-exhaustion.js';
import { settled } from '../../fixtures/review-harness.js';

type RefusedReview = Awaited<ReturnType<typeof refused>>;

async function typed(h: RefusedReview) {
  const release = h.coordinator.holdPromptDelivery();

  try {
    return await h.coordinator.review('plan.md');
  } finally {
    release();
  }
}

function queueDuringCorrection(h: RefusedReview) {
  h.claude.refuseSteer = true;

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(correction)) await h.coordinator.send('Queued');
  };
}

function checkOutcome(
  h: RefusedReview,
  input: RefusedReview['claude']['inputs'][number],
) {
  const report = reports(input);
  const original = h.correctionReports()[0]!;
  assert.ok(original);
  assert.ok(report.includes(usageStop));
  assert.ok(report.includes(original));

  for (const line of [usageStop, original]) {
    assert.ok(!input.prompt.includes(line));

    if (input.purpose !== 'review-continuation')
      assert.ok(!input.context?.includes(line));
  }
}

test('an unfinished native run that drops a parked typed refusal keeps the queue off the exhausted source', async (t) => {
  const h = await refused(t);
  queueDuringCorrection(h);
  const emit = h.claude.sessions.at(-1)!.options.onEvent;
  const release = h.coordinator.holdPromptDelivery();

  try {
    assert.equal(await h.coordinator.review('plan.md'), 'parked');
    emit({ type: 'running', running: true });
  } finally {
    release();
  }

  emit({ type: 'running', running: false, run: 'unfinished' });
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
  assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
  assert.equal(h.coordinator.snapshot.queueOwned, false);
});

test('an unfinished native run that drops a parked typed refusal holds its report for the next prompt', async (t) => {
  const h = await refused(t);
  const emit = h.claude.sessions.at(-1)!.options.onEvent;
  const release = h.coordinator.holdPromptDelivery();

  try {
    assert.equal(await h.coordinator.review('plan.md'), 'parked');
    emit({ type: 'running', running: true });
  } finally {
    release();
  }

  const sent = h.claude.inputs.length;
  emit({ type: 'running', running: false, run: 'unfinished' });
  await settled(h);
  assert.equal(h.claude.inputs.length, sent);
  assert.equal(h.codex.inputs.length, 0);
  await h.coordinator.send('Next');
  await settled(h);
  const next = h.claude.inputs.at(-1)!;
  assert.equal(next.prompt, 'Next');
  assert.ok(reports(next).includes(h.correctionReports()[0]!));
});

test('a typed review hands the refused correction to Codex once without requesting another review', async (t) => {
  const h = await refused(t);
  assert.equal(await typed(h), 'parked');
  await settled(h);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'codex');
  assert.equal(h.codex.inputs.length, 1);
  const input = h.codex.inputs[0]!;
  assert.equal(input.purpose, 'review-continuation');
  assert.match(input.prompt, /^Continue the \/review the user typed/);
  assert.ok(input.prompt.includes(h.correctionPrompts()[0]!));
  assert.match(input.prompt, /reply requirements no longer apply/);
  assert.match(input.prompt, /tell the user what you fixed and declined/);
  assert.match(input.prompt, /did not re-review the corrections/);

  assert.doesNotMatch(
    input.prompt,
    /request a fresh \/review|neither does any clause against starting a review/i,
  );

  assert.equal(h.rounds.length, 1);
  checkOutcome(h, input);
  await h.coordinator.send('Next');
  await settled(h);
  const next = h.codex.inputs.at(-1)!;
  assert.equal(next.prompt, 'Next');

  for (const line of [usageStop, h.correctionReports()[0]!]) {
    assert.ok(!next.context?.includes(line));
    assert.ok(!reports(next).includes(line));
  }
});

test('a prompt queued during a typed correction runs on the destination before the continuation', async (t) => {
  const h = await refused(t);
  queueDuringCorrection(h);
  await typed(h);
  await settled(h);
  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));

  assert.deepEqual(
    h.codex.inputs.map(({ prompt, purpose }) =>
      purpose === 'review-continuation' ? purpose : prompt,
    ),
    ['Queued', 'review-continuation'],
  );
});

test.for(['Escape', 'no destination'] as const)(
  'a typed refusal keeps the report and queued input on the source after %s',
  async (reason, t) => {
    const h = await refused(t);
    queueDuringCorrection(h);

    if (reason === 'no destination') h.codex.accountRead = reading(100);

    const release = h.coordinator.holdPromptDelivery();
    assert.equal(await h.coordinator.review('plan.md'), 'parked');

    if (reason === 'Escape') await h.coordinator.interrupt();

    release();
    await settled(h);
    assert.equal(h.codex.inputs.length, 0);
    assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
    assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
    assert.equal(h.coordinator.snapshot.queueOwned, false);
    assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
    h.claude.exhaust = undefined;
    await h.coordinator.send('Next');
    await settled(h);
    const next = h.claude.inputs.at(-1)!;
    assert.equal(next.prompt, 'Queued\nNext');
    checkOutcome(h, next);

    assert.match(
      next.context!,
      /Witch did not continue after the \/review the user typed/,
    );
  },
);

test('a typed refusal cannot replace a parked requested review', async (t) => {
  const h = await refused(t);
  const finding = h.state.outcome;
  let release!: () => void;
  h.state.outcome = () => ({});

  h.state.during = async () => {
    release = h.coordinator.holdPromptDelivery();
  };

  await h.coordinator.send('Work');
  await settled(h);
  h.state.during = undefined;
  h.state.outcome = (_, reviewer) => finding(1, reviewer);
  assert.equal(await h.coordinator.review('plan.md'), false);
  release();
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  h.claude.exhaust = undefined;
  await h.coordinator.send('Next');
  await settled(h);
  const next = h.claude.inputs.at(-1)!;
  assert.match(reports(next), /settled: round 1 found no blockers/);
  assert.ok(!reports(next).includes(h.correctionReports()[0]!));
  assert.match(next.context!, /round 1 did not complete/);
});

test('a busy typed review refuses before reading the checkout', async (t) => {
  const h = await refused(t);
  const read = vi.spyOn(binding, 'readRequestBinding');
  let refusal: unknown;

  h.claude.onSend = async () => {
    refusal = await h.coordinator
      .review('plan.md')
      .catch((error: unknown) => error);
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.match(String(refusal), /Stop the current operation first/);
  assert.equal(read.mock.calls.length, 0);
  assert.equal(h.rounds.length, 0);
});

test('an unrelated unfinished native run leaves a typed checkout read active', async (t) => {
  const h = await refused(t);
  const emit = h.claude.sessions.at(-1)!.options.onEvent;
  const read = binding.readRequestBinding;

  vi.spyOn(binding, 'readRequestBinding').mockImplementationOnce(
    (cwd, signal) => {
      emit({ type: 'running', running: true });
      emit({ type: 'running', running: false, run: 'unfinished' });

      return read(cwd, signal);
    },
  );

  assert.equal(await typed(h), 'parked');
  await settled(h);
  checkOutcome(h, h.codex.inputs[0]!);
});

test('Models uses the loaded catalog during a typed checkout read', async (t) => {
  const h = await refused(t);
  const models = h.coordinator.snapshot.models;
  assert.ok(models.length);
  const read = binding.readRequestBinding;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  vi.spyOn(binding, 'readRequestBinding').mockImplementationOnce(
    async (...args) => {
      entered.resolve();
      await release.promise;

      return read(...args);
    },
  );

  const reviewing = typed(h);
  await entered.promise;

  try {
    assert.equal(await h.coordinator.refreshModels(), true);
    assert.equal(h.coordinator.snapshot.phase, 'running');
    assert.equal(h.coordinator.snapshot.models, models);
  } finally {
    release.resolve();
    await reviewing;
    await settled(h);
  }

  checkOutcome(h, h.codex.inputs[0]!);
});

test('Escape releases a typed review and its queue before checkout cleanup', async (t) => {
  const h = await refused(t);
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<binding.RequestBinding>();

  vi.spyOn(binding, 'readRequestBinding').mockImplementationOnce(
    (_, signal) => {
      entered.resolve(signal);

      return release.promise;
    },
  );

  const resume = h.coordinator.holdPromptDelivery();
  const reviewing = h.coordinator.review('plan.md');
  const signal = await entered.promise;
  await h.coordinator.send('Queued');
  const native = Promise.withResolvers<void>();
  const { session } = h.claude.sessions.at(-1)!;

  const interrupted = vi
    .spyOn(session, 'interrupt')
    .mockReturnValueOnce(native.promise);

  const stopping = h.coordinator.interrupt();
  resume();

  try {
    assert.ok(signal.aborted);
    assert.equal(await reviewing, false);
    assert.equal(interrupted.mock.calls.length, 1);
    native.resolve();
    release.reject(new Error('checkout cleanup failed'));
    // the stop joins the cleanup and reports its failure
    await assert.rejects(stopping, /checkout cleanup failed/);
    await settled(h);
    assert.equal(h.rounds.length, 0);
    assert.equal(h.claude.inputs.length, 0);
    assert.equal(h.codex.inputs.length, 0);
    assert.equal(h.coordinator.snapshot.queueOwned, false);

    await h.coordinator['delivery'].familiarReport(
      h.coordinator.snapshot.conversation!,
      'scout',
      'found it',
      new AbortController().signal,
      'Familiar report',
    );

    // the next typed review continues through the hold, which keeps the queue and the report for the user
    assert.equal(await typed(h), 'parked');
    await settled(h);

    assert.deepEqual(
      h.codex.inputs.map(({ purpose }) => purpose),
      ['review-continuation'],
    );

    assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
    assert.equal(h.coordinator.snapshot.queueOwned, false);

    assert.ok(
      ![...h.claude.inputs, ...h.codex.inputs].some((input) =>
        reports(input).includes('found it'),
      ),
    );
  } finally {
    native.resolve();
    release.reject(new Error('checkout cleanup failed'));
  }
});

/** a typed correction whose source runs out in the background and exits with the correction unread, switched once delivery resumes. */
async function exitExhaustedSource(h: RefusedReview) {
  const { session, options } = h.claude.sessions.at(-1)!;
  const send = session.send.bind(session);

  vi.spyOn(session, 'send').mockImplementationOnce(async (...args) => {
    const result = await send(...args);
    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'exhausted', limit: result.limit });
    await session.close();

    return {
      ...result,
      inputUnread: true,
      limit: undefined,
      familiarReportDelivery: 'unread',
    };
  });

  const release = h.coordinator.holdPromptDelivery();
  const reviewing = h.coordinator.review('plan.md');

  await when(h.coordinator, () =>
    h.notices().some((line) => line.includes(usageStop)),
  );

  options.onEvent({ type: 'closed' });
  assert.equal(await reviewing, 'parked');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  release();
  await settled(h);
}

for (const escaped of [false, true])
  test(`an unread typed correction keeps its report through the exhausted source exit${escaped ? ' after an Escape' : ''}`, async (t) => {
    const h = await refused(t);

    // an earlier Escape holds automatic work, but not the typed review's background refusal
    if (escaped) await h.coordinator.interrupt();

    await exitExhaustedSource(h);

    assert.deepEqual(
      h.codex.inputs.map(({ purpose }) => purpose),
      ['review-continuation'],
    );

    checkOutcome(h, h.codex.inputs[0]!);
  });

test("a typed correction's handoff after a background refusal checks the checkout only as automatic work", async (t) => {
  const h = await refused(t);
  const check = binding.reviewCheckoutLost;
  const seen: string[] = [];

  vi.spyOn(binding, 'reviewCheckoutLost').mockImplementation(
    async (...args) => {
      const { phase, automatic } = h.coordinator.snapshot;
      seen.push(automatic ? `${phase}, automatic` : phase);

      return check(...args);
    },
  );

  await exitExhaustedSource(h);

  // each check runs at idle, and an operation that takes the phase during a switch's check fails the switch
  assert.deepEqual(seen, [
    'idle, automatic',
    'idle, automatic',
    'idle, automatic',
  ]);

  assert.deepEqual(
    h.codex.inputs.map(({ purpose }) => purpose),
    ['review-continuation'],
  );
});

test("a merge seen during a typed correction's switch checkout check cleans up after the continuation", async (t) => {
  const h = await refused(t);
  const check = binding.reviewCheckoutLost;
  const during: number[] = [];
  let cleaned: { continued: number; automatic?: boolean } | undefined;
  let cleaning: Promise<boolean> | undefined;
  let stop: (() => void) | undefined;
  t.onTestFinished(() => stop?.());

  // the fixture checkout has no commit, so the cleanup takes the cleaning phase without its Git work
  const cleanups = vi
    .spyOn(h.coordinator, 'cleanUpMerge')
    .mockImplementation(() => {
      cleaned ??= {
        continued: h.codex.inputs.length,
        automatic: h.coordinator.snapshot.automatic,
      };

      return (cleaning ??= h.coordinator.cleaning(async () => true));
    });

  const repository = {
    snapshot: repositoryRead({ pullRequest: pullRequest('0'.repeat(40)) }),
    subscribe: () => () => {},
    unfollow: () => {},
  };

  vi.spyOn(binding, 'reviewCheckoutLost').mockImplementation(
    async (...args) => {
      stop ??= watchMerges(repository, h.coordinator);
      // the watch runs its pass from a setImmediate
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      during.push(cleanups.mock.calls.length);

      return check(...args);
    },
  );

  await exitExhaustedSource(h);
  assert.ok(during.length > 0);
  assert.ok(during.every((calls) => calls === 0));

  assert.deepEqual(
    h.codex.inputs.map(({ purpose }) => purpose),
    ['review-continuation'],
  );

  await when(h.coordinator, () => cleaning !== undefined);
  assert.deepEqual(cleaned, { continued: 1, automatic: false });
  assert.equal(await cleaning, true);
});

test('a background refusal taken through an Escape hold switches nothing when the correction completes', async (t) => {
  const h = await refused(t);
  await h.coordinator.interrupt();
  h.claude.exhaust = () => false;
  const { session, options } = h.claude.sessions.at(-1)!;
  const send = session.send.bind(session);

  vi.spyOn(session, 'send').mockImplementationOnce(async (...args) => {
    options.onEvent({ type: 'exhausted', limit: { window: '7D' } });

    return send(...args);
  });

  await typed(h);
  await settled(h);
  assert.equal(h.coordinator['runtimes'].backgroundPending, false);
  await h.coordinator.send('Next');
  await settled(h);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
  assert.equal(h.claude.inputs.at(-1)!.prompt, 'Next');
  assert.equal(h.codex.inputs.length, 0);
});

test('queued input waits for the typed switch to recheck the checkout after memory recovery', async (t) => {
  const h = await refused(t, { memory: true });
  holdSwitchForMemory(h);
  await typed(h);

  await when(
    h.coordinator,
    () =>
      h.coordinator.snapshot.phase === 'recovery' &&
      !h.coordinator.snapshot.automatic,
  );

  const check = binding.reviewCheckoutLost;

  vi.spyOn(binding, 'reviewCheckoutLost').mockImplementationOnce(
    async (...args) => {
      await h.coordinator.send('Queued');

      return check(...args);
    },
  );

  await h.coordinator.recoverMemory('accept');
  await settled(h);

  assert.deepEqual(
    h.codex.inputs.map(({ prompt, purpose }) =>
      purpose === 'review-continuation' ? purpose : prompt,
    ),
    ['Queued', 'review-continuation'],
  );

  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
});

test('an unfinished native run cancels the deferred switch and leaves queued input for the user', async (t) => {
  const h = await refused(t);
  queueDuringCorrection(h);
  const check = binding.reviewCheckoutLost;
  const emit = h.claude.sessions.at(-1)!.options.onEvent;

  vi.spyOn(binding, 'reviewCheckoutLost').mockImplementationOnce(
    async (...args) => {
      emit({ type: 'running', running: true });

      return check(...args);
    },
  );

  await typed(h);
  await settled(h);
  assert.equal(h.coordinator.snapshot.queueOwned, true);
  emit({ type: 'running', running: false, run: 'unfinished' });
  await settled(h);
  assert.equal(h.coordinator.snapshot.queueOwned, false);
  assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
  assert.equal(h.codex.inputs.length, 0);
  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
});

test.for(['native run', 'source reservation'] as const)(
  'a %s starting during the checkout check delays the typed switch',
  async (hold, t) => {
    const h = await refused(t);
    const check = binding.reviewCheckoutLost;
    let release!: () => void;

    vi.spyOn(binding, 'reviewCheckoutLost').mockImplementationOnce(
      async (...args) => {
        if (hold === 'source reservation')
          release = h.coordinator.reserveSource();
        else {
          const emit = h.claude.sessions.at(-1)!.options.onEvent;
          emit({ type: 'running', running: true });

          release = () =>
            emit({ type: 'running', running: false, run: 'completed' });
        }

        return check(...args);
      },
    );

    await typed(h);
    await settled(h);
    assert.equal(h.codex.inputs.length, 0);
    assert.equal(h.claude.sessions.at(-1)!.session.closed, false);
    release();
    await when(h.coordinator, () => h.codex.inputs.length > 0);
    await settled(h);

    assert.deepEqual(
      h.codex.inputs.map(({ purpose }) => purpose),
      ['review-continuation'],
    );
  },
);

test('an empty typed review reads no checkout', async (t) => {
  const h = await refused(t);
  const read = vi.spyOn(binding, 'readRequestBinding');

  for (const argument of ['', '""', "''"]) {
    const before = h.notices().length;
    assert.equal(await h.coordinator.review(argument), false);
    assert.ok(h.notices().slice(before).includes('Use /review <files>.'));
  }

  assert.equal(read.mock.calls.length, 0);
});
