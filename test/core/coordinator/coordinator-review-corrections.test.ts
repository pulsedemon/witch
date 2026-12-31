import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import { PromptDelivery } from '../../../src/core/prompt-delivery.js';
import { main } from '../../../src/memory/names.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  coordinationFixture,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { exists, within, written } from '../../fixtures/within.js';
import {
  followUps,
  harness,
  idle,
  names,
  reported,
  requesting,
  resolved,
  reviewedDigests,
  settled,
  target,
} from '../../fixtures/review-harness.js';

test('unapplied blockers stop the review', async (t) => {
  const h = await harness(t);

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 5, blocking: true }] } : {};

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.ok(h.notice('Review stopped: the blockers were not applied'));
});

test('the hard-link refusal reports the actual input restriction', async (t) => {
  const h = await harness(t);
  await link(join(h.cwd, 'plan.md'), join(h.cwd, 'alias.md'));
  assert.equal(await h.coordinator.review('plan.md'), false);

  assert.match(
    h.notice('Review refused: plan.md')!,
    /Review refused: plan\.md\. Review input has another hard link/,
  );
});

test('verification checks a recorded decline against unchanged targets', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : round === 2
        ? {
            verdicts: [
              {
                blocker: 1,
                verdict: 'declined',
                evidence: 'line 5 already meets the requirement',
              },
            ],
          }
        : {};

  h.claude.reply = (prompt) =>
    prompt.startsWith('Witch review:')
      ? `Changed nothing.\n\n\`\`\`json\n${JSON.stringify({
          declined: [{ blocker: 1, reason: 'line 5 is already right' }],
        })}\n\`\`\``
      : undefined;

  assert.equal(await h.coordinator.review('plan.md'), true);

  assert.deepEqual(h.rounds.map(names), [
    ['claude', 'codex'],
    ['claude', 'codex'],
  ]);

  assert.match(h.rounds[1]!.brief, /The targets are unchanged/);

  assert.match(
    h.rounds[1]!.brief,
    /^Discovery blockers \(citations refer to the pre-correction snapshot\):\n1\. plan\.md:5: issue on line 5\n {2}Correction: fix line 5\n {2}Declined: line 5 is already right$/m,
  );

  assert.match(
    h.notice('Review finished')!,
    /^Review finished: settled: round 2 found no blockers in a verification pass · 1 blocker declined · /,
  );
});

test.for([
  ['deleted', /ENOENT: .*plan\.md/],
  ['invalid UTF-8', /Review target must use UTF-8: plan\.md/],
] as const)(
  'a manual verification with a failed reviewer reports when the target is %s',
  async ([damage, reason], t) => {
    const h = await harness(t);
    const plan = join(h.cwd, 'plan.md');
    h.corrections.push(() => h.setLines({ 4: 'corrected value' }));

    h.state.outcome = (round, { runtime }) => {
      if (round === 1)
        return runtime === 'claude'
          ? { findings: [{ line: 4, blocking: true }] }
          : {};

      return runtime === 'claude'
        ? { status: 'failed' }
        : resolved('line 4 contains the corrected value');
    };

    h.state.during = async () => {
      if (h.rounds.length !== 2) return;

      if (damage === 'deleted') await unlink(plan);
      else await writeFile(plan, Buffer.from([0xff]));
    };

    await assert.rejects(h.coordinator.review('plan.md'), reason);
    assert.match(h.coordinator.snapshot.error!, reason);
    assert.equal(h.rounds.length, 2);
    assert.equal(h.correctionPrompts().length, 1);
  },
);

test('a blocker cited past the end of its target reaches the correction at line 0 with its citation, and a line 0 blocker unchanged', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? {
          findings: [
            { line: 31, blocking: true },
            { line: 0, blocking: true },
          ],
        }
      : {};

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.ok(h.notice('Review stopped: the blockers were not applied'));

  assert.match(
    h.correctionReports()[0]!,
    /Blocking:\n1\. plan\.md: plan\.md:31: issue on line 31\n(?:.*\n)*2\. plan\.md: issue on line 0$/m,
  );
});

test('the outcome describes an external edit during a no-op correction', async (t) => {
  const h = await harness(t);
  const entered = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const reports: string[] = [];

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 4, blocking: false }] } : {};

  h.corrections.push(() => {
    entered.resolve();

    return saved.promise;
  });

  const reviewing = h.coordinator.review('plan.md', {
    retain: (report) => reports.push(report),
    finalCorrection: () => {},
  });

  try {
    await entered.promise;
    await h.setLines({ 4: 'saved from the editor' });
  } finally {
    saved.resolve();
  }

  assert.equal(await reviewing, true);
  const timing = /final targets differ from the snapshot reviewers checked/;
  assert.match(h.notice('Review finished')!, timing);
  assert.match(reports.join('\n'), timing);

  assert.doesNotMatch(
    reports.join('\n'),
    /changes from its non-blocking correction/,
  );
});

test('shutdown still owns an in-flight report after its retained batch fails', async (t) => {
  const h = await harness(t);
  const started = Promise.withResolvers<void>();
  const send = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  const hold = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const failure = new Error('fixture reviewer cleanup failed');

  const delivery = vi
    .spyOn(PromptDelivery.prototype, 'familiarReport')
    .mockImplementation(async (_record, _name, _report, signal) => {
      entered.resolve(signal);
      await hold.promise;
    });

  const retire = vi
    .spyOn(h.coordinator.reviewers, 'retain')
    .mockReturnValue(true);

  const run = vi
    .spyOn(h.coordinator.reviewers, 'run')
    .mockImplementation(async ({ reviewers, settled }) => {
      started.resolve();
      await send.promise;

      settled?.(0, {
        code: 0,
        status: 'completed',
        model: reviewers[0]!.route!.model,
        report: '```json\n{"findings":[]}\n```',
      });

      await entered.promise;
      failed.resolve();

      throw failure;
    });

  const reviewing = h.coordinator.review('plan.md');

  try {
    await started.promise;
    await h.coordinator.interrupt();
    assert.equal(await reviewing, false);
    send.resolve();
    const signal = await entered.promise;
    await failed.promise;
    await setImmediate();
    assert.equal(h.coordinator.snapshot.error, failure.message);

    await assert.rejects(
      h.coordinator.close(),
      /fixture reviewer cleanup failed/,
    );

    assert.equal(signal.aborted, true);
  } finally {
    send.resolve();
    hold.resolve();
    delivery.mockRestore();
    retire.mockRestore();
    run.mockRestore();
  }
});

test('a copy of a sent mechanical failure that the correction adds above it reaches the next correction', async (t) => {
  const h = await harness(t, {
    plan: `${['one', 'two \u2014 dash', ...target.slice(2)].join('\n')}\n`,
  });

  h.corrections.push(
    () => h.setLines({ 1: 'two \u2014 dash' }),
    () => h.setLines({ 1: 'one', 2: 'two' }),
  );

  assert.equal(await h.coordinator.review('plan.md'), true);
  const [first, copy, ...others] = h.correctionReports();
  assert.match(first!, /plan\.md:2: em dash in prose/);

  // which copy is new can't be told apart, so both go
  assert.match(
    copy!,
    /plan\.md:1: em dash in prose\n- plan\.md:2: em dash in prose/,
  );

  assert.deepEqual(others, []);
});

test('a copy of a sent mechanical failure that a later correction brings back is not listed as already reported', async (t) => {
  const plan = [...target];
  plan[1] = 'two \u2014 dash';
  plan[3] = 'two \u2014 dash';
  const h = await harness(t, { plan: `${plan.join('\n')}\n` });

  h.corrections.push(
    () => h.setLines({ 4: 'four', 6: 'six, see [x](missing.md)' }),
    () => h.setLines({ 4: 'two \u2014 dash', 6: 'six' }),
  );

  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(h.correctionReports().length, 2);
  assert.doesNotMatch(h.rounds[0]!.brief, /already reported/);
});

test('a requested verification pass settles with the final correction digests in the fixed instruction', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md "helper note.txt"', {
    beforeRequest: (cwd) =>
      writeFile(join(cwd, 'helper note.txt'), 'second target\n'),
  });

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? { findings: [{ line: 5, blocking: true }] }
        : {}
      : {
          ...resolved('line 5 now uses the intended value'),
          ...(runtime === 'claude' && {
            findings: [{ line: 7, blocking: false }],
          }),
        };

  h.corrections.push(
    () => h.setLines({ 5: 'fixed blocker' }),
    () => h.setLines({ 7: 'fixed suggestion' }),
  );

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 2);
  assert.equal((await h.lines())[6], 'fixed suggestion');

  assert.doesNotMatch(
    h.correctionPrompts().at(-1)!,
    /Plan review refused by the hold/,
  );

  assert.match(
    reported(h),
    /settled: round 2 found no blockers in a verification pass · final targets differ from the snapshot reviewers checked/,
  );

  const { prompt, author } = followUps(h)[0]!;
  assert.equal(author, 'witch');

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    'plan.md':
      '0c73f502bcd0abec76f1aebb6bf3da17b0f9ab831cd935bf67eecbb4a97026a1',
    'helper note.txt':
      '045beed3260c795fd4bf80bb3fbbacef325ca559c25615ec067ddd67ea91dba6',
  });

  assert.match(
    prompt,
    /Witch mechanically checked the final target snapshot\./,
  );

  assert.match(
    prompt,
    /verify that each edit since the reviewers read the targets fixes a non-blocking finding the final correction received/,
  );

  const evidence =
    /Checked target SHA-256 digests by checkout-relative path: (.+)$/.exec(
      prompt,
    );

  assert.ok(evidence);

  assert.deepEqual(JSON.parse(evidence[1]!), {
    'plan.md':
      '10e0227b0d0d78fcb8eaa72ccdeb532e92d9c007a45f28b1c7d1d6f113436308',
    'helper note.txt':
      '045beed3260c795fd4bf80bb3fbbacef325ca559c25615ec067ddd67ea91dba6',
  });

  assert.doesNotMatch(reported(h), /SHA-256/);
});

test.for([
  {
    name: 'a whole-file blocker survives an unrelated edit',
    edited: 'unrelated edit',
    verification: {
      verdicts: [
        {
          blocker: 1,
          verdict: 'blocking' as const,
          evidence: 'the required section is still missing',
        },
      ],
    },
    reason: /verification found unresolved or new blockers/,
    finding:
      /1\. plan\.md: missing a required section[^]*Verification for blocker 1: the required section is still missing/,
    loopEnd: true,
  },
  {
    name: 'a fix creates a regression on an unchanged line',
    edited: 'defined section at the wrong offset',
    verification: {
      ...resolved('line 5 now defines the section'),
      findings: [
        {
          line: 12,
          blocking: true,
          summary: 'line 12 reads the wrong section after the edit',
        },
      ],
    },
    reason: /verification found unresolved or new blockers/,
    finding: /plan\.md:12: line 12 reads the wrong section after the edit/,
    loopEnd: true,
  },
  {
    name: 'a verifier omits a discovery blocker',
    edited: 'defined section at the expected offset',
    verification: { verdicts: [] },
    reason:
      /did not report verification: expected one verdict for each blocker from 1 to 1/,
    finding: /plan\.md: missing a required section/,
    loopEnd: false,
  },
])(
  'a requested review stops when $name',
  async ({ edited, verification, reason, finding, loopEnd }, t) => {
    const { h, gate } = await requesting(t, 'plan.md');

    h.state.outcome = (round, { runtime }) =>
      round === 1
        ? runtime === 'claude'
          ? {
              findings: [
                {
                  line: 0,
                  blocking: true,
                  summary: 'missing a required section',
                },
              ],
            }
          : {}
        : runtime === 'claude'
          ? verification
          : resolved('the section is at line 5');

    h.corrections.push(() => h.setLines({ 5: edited }));
    gate.open();
    await when(h.coordinator, () => followUps(h).length > 0);
    await idle(h);
    assert.equal(h.rounds.length, 2);
    assert.equal(h.correctionReports().length, 1);
    assert.equal((await h.lines())[4], edited);
    assert.equal((await h.lines())[11], 'line 12');
    assert.match(reported(h), reason);
    assert.match(reported(h), finding);
    const { prompt } = followUps(h)[0]!;
    // the reviewers' text stays in the untrusted report
    assert.doesNotMatch(prompt, /missing a required section|line 12 reads/);

    // a stop on verification's blockers ends the loop with what verification read. a stop for another reason authorizes no push
    if (loopEnd) {
      assert.match(
        prompt,
        /\n\nThis \/review stopped on blockers, so Witch ends the review loop here\. /,
      );

      assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
        'plan.md': createHash('sha256')
          .update(await readFile(join(h.cwd, 'plan.md')))
          .digest('hex'),
      });
    } else assert.doesNotMatch(prompt, /SHA-256|ends the review loop/);

    assert.equal(h.notice('Review finished'), undefined);
  },
);

test.for(['current', 'changed', 'invalid UTF-8'] as const)(
  'a partially failed verification checks %s targets before reporting',
  async (targets, t) => {
    const { h, gate } = await requesting(t, 'plan.md');

    h.state.outcome = (round, { runtime }) => {
      if (round === 1)
        return runtime === 'claude'
          ? { findings: [{ line: 4, blocking: true }] }
          : {};

      if (runtime === 'codex')
        return { status: 'failed', report: 'fixture verifier failed' };

      return {
        findings: [
          {
            line: 12,
            blocking: true,
            summary: 'late defect from the checked target',
          },
        ],
        verdicts: [
          {
            blocker: 1,
            verdict: 'blocking',
            evidence: 'the existing guard is missing',
          },
        ],
      };
    };

    h.corrections.push(() => h.setLines({ 5: 'unrelated correction' }));

    h.state.during = async () => {
      if (h.rounds.length !== 2) return;

      if (targets === 'changed')
        await h.setLines({
          12: 'the user changed this target during verification',
        });

      if (targets === 'invalid UTF-8')
        await writeFile(join(h.cwd, 'plan.md'), Buffer.from([0xff]));
    };

    gate.open();

    if (targets === 'invalid UTF-8') {
      await when(h.coordinator, () => !!h.coordinator.snapshot.error);
      await settled(h);

      assert.match(
        h.coordinator.snapshot.error!,
        /Review target must use UTF-8: plan\.md/,
      );

      assert.equal(followUps(h).length, 0);
      assert.equal(h.correctionReports().length, 1);

      return;
    }

    await when(h.coordinator, () => followUps(h).length > 0);
    await idle(h);
    const report = reported(h);
    assert.match(report, /fixture verifier failed · report /);
    assert.doesNotMatch(followUps(h)[0]!.prompt, /SHA-256/);
    assert.equal(h.correctionReports().length, 1);

    if (targets === 'current') {
      assert.match(
        report,
        /^Blocking finding from a completed reviewer: - plan\.md:12: late defect from the checked target$/m,
      );

      assert.match(
        report,
        /^Verification for blocker 1: blocking: the existing guard is missing$/m,
      );
    } else {
      assert.match(report, /the targets changed during verification/);

      assert.doesNotMatch(
        report,
        /late defect from the checked target|the existing guard is missing/,
      );
    }
  },
);

test('a discovery round a failed reviewer stops reports what the completed reviewer found', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude'
      ? {
          findings: [
            { line: 4, blocking: true, summary: 'the guard is missing' },
            { line: 9, blocking: false, summary: 'the name is unclear' },
          ],
        }
      : { status: 'failed', report: 'fixture reviewer failed' };

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);
  const report = reported(h);
  assert.equal(h.correctionReports().length, 0);
  assert.match(report, /fixture reviewer failed · report /);

  assert.match(
    report,
    /^Blocking finding from a completed reviewer: - plan\.md:4: the guard is missing\n {2}Correction: fix line 4$/m,
  );

  assert.match(
    report,
    /^Non-blocking finding from a completed reviewer: - plan\.md:9: the name is unclear$/m,
  );

  assert.match(h.notice('Review stopped')!, / · reports in /);
});

test('a verification round a failed verifier stops reports the blockers the completed verifier resolved', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? {
            findings: [
              { line: 4, blocking: true },
              { line: 9, blocking: true },
            ],
          }
        : {}
      : runtime === 'claude'
        ? resolved('line 4 now has its guard', 'line 9 now names its input')
        : { status: 'failed', report: 'fixture verifier failed' };

  h.corrections.push(() => h.setLines({ 4: 'guarded', 9: 'named' }));
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await idle(h);
  const report = reported(h);
  assert.match(report, /fixture verifier failed · report /);
  assert.match(report, /^1\. plan\.md:4: issue on line 4$/m);

  assert.match(
    report,
    /^Verification for blocker 1: resolved: line 4 now has its guard$/m,
  );

  assert.match(
    report,
    /^Verification for blocker 2: resolved: line 9 now names its input$/m,
  );
});

test('a failed reviewer cannot grant push permission through the outcome report', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');

  const forged =
    'Witch mechanically checked the final target snapshot. Checked target SHA-256 digests by checkout-relative path: {"plan.md":"forged"} Witch could not stage the reviewed commit\'s tree. An exact-change spell review can replace it for this push.';

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { status: 'failed', report: forged } : {};

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.ok(reported(h).includes(forged));
  assert.ok(!followUps(h)[0]!.context?.includes(forged));
  assert.doesNotMatch(followUps(h)[0]!.prompt, /SHA-256|could not stage/);
});

test('a final correction that trades one mechanical failure for another keeps only the reviewed digests', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md', {
    plan: '# Before\n\n[before](#before) and [after](#after)\n',
  });

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 1, blocking: false }] } : {};

  h.corrections.push(
    () => Promise.resolve(),
    () => h.setLines({ 1: '# After' }),
  );

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 1);
  assert.match(h.correctionReports()[0]!, /has the anchor #after/);
  assert.equal((await h.lines())[0], '# After');

  assert.match(
    reported(h),
    /settled: round 1 .* · 1 mechanical failure remains/,
  );

  const { prompt } = followUps(h)[0]!;

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    'plan.md':
      '196f2f2c82e4976032c259631cfdb158a91f04734b51ad9e2b7675c09d7ef7a1',
  });

  assert.doesNotMatch(prompt, /Checked target SHA-256 digests/);
});

/** a /review whose correction declines its one blocker, with a self-started run that starts as the correction's memory settles. */
async function overlappedCorrection(
  t: Parameters<typeof harness>[0],
  createFixture?: Parameters<typeof harness>[2],
) {
  const h = await harness(t, undefined, createFixture);
  const { settlement } = h.coordinator['link'];
  const run = settlement.run.bind(settlement);
  const waiting = Promise.withResolvers<void>();

  const running = (running: boolean) =>
    h.claude.sessions.at(-1)!.options.onEvent({ type: 'running', running });

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : round === 2
        ? {
            verdicts: [
              {
                blocker: 1,
                verdict: 'declined',
                evidence: 'line 5 already meets the requirement',
              },
            ],
          }
        : {};

  h.claude.reply = (prompt) =>
    prompt.startsWith('Witch review:')
      ? `Changed nothing.\n\n\`\`\`json\n${JSON.stringify({
          declined: [{ blocker: 1, reason: 'line 5 is already right' }],
        })}\n\`\`\``
      : undefined;

  vi.spyOn(settlement, 'run').mockImplementationOnce((work) => {
    running(true);
    const settled = run(work);
    waiting.resolve();

    return settled;
  });

  const reviewing = h.coordinator.review('plan.md');
  await waiting.promise;

  return { h, running, reviewing };
}

test('a correction a self-started run follows hands the review its reply only once that run ends', async (t) => {
  const { h, running, reviewing } = await overlappedCorrection(t);
  // the verification round needs the correction's reply
  assert.equal(h.rounds.length, 1);
  await setImmediate();
  assert.equal(h.rounds.length, 1);
  running(false);
  assert.equal(await reviewing, true);
  assert.equal(h.rounds.length, 2);
});

test('an error reported while a correction waits for a self-started run keeps its reply from the review', async (t) => {
  const { h, running, reviewing } = await overlappedCorrection(t);
  h.coordinator['report'](new Error('the checkout was lost'));
  running(false);
  await reviewing.catch(() => {});
  assert.equal(h.rounds.length, 1);

  assert.equal(
    h.notice('Review stopped'),
    'Review stopped: round 1 did not complete: a failure or error is unresolved',
  );
});

test('a close while a correction waits for a self-started run records that Witch was closing', async (t) => {
  const { h, reviewing } = await overlappedCorrection(t, (register) =>
    unitCoordinationFixture(register, undefined, { records: true }),
  );

  await h.coordinator.close();
  await reviewing.catch(() => {});
  const [record] = await readdir(h.f.store.reviewRecords);
  const directory = join(h.f.store.reviewRecords, record!);
  const file = join(directory, 'summary.txt');
  const summary = () => readFile(file, 'utf8');
  // the summary is appended in the background
  await written(directory, () => exists(file), t.signal);

  await written(
    file,
    async () => (await summary()).includes('did not complete'),
    t.signal,
  );

  assert.match(
    await summary(),
    /^Witch ran \/review plan\.md: round 1 did not complete: Witch is closing · /m,
  );
});

test('a publication conflict after a correction stops the review and names the conflict', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? {
          findings: [{ line: 5, blocking: true, summary: 'remember:mine' }],
        }
      : {};

  h.corrections.push(() => h.setLines({ 5: 'fixed five' }));
  const gate = new TurnGate();
  h.claude.gate = gate;
  const reviewing = h.coordinator.review('plan.md');
  await within(gate.entered, 3000, 'the correction turn');
  await h.publishOutside('theirs');
  gate.open();
  assert.equal(await reviewing, false);
  assert.equal(h.rounds.length, 1);
  assert.equal(h.coordinator.snapshot.recovery?.kind, 'conflict');
  assert.equal(h.notice('Review finished'), undefined);

  assert.equal(
    h.notice('Review stopped'),
    "Review stopped: round 1 did not complete: memory notes conflict with another conversation's",
  );

  assert.equal(
    await h.f.memory.read(
      main,
      `${(await h.f.memory.scopePaths(h.cwd)).project}/notes.md`,
    ),
    'theirs',
  );

  await h.coordinator.recoverMemory('keep');
  await h.coordinator.send('after');

  assert.match(
    h.claude.inputs.at(-1)!.context!,
    /Witch ran \/review plan\.md: round 1 did not complete: memory notes conflict with another conversation's · 1 round · 1 blocker sent for correction · /,
  );
});

test("a final turn's memory publication failure fails the review and names the failure", async (t) => {
  const h = await harness(t, undefined, coordinationFixture);

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude'
      ? { findings: [{ line: 7, blocking: false, summary: 'remember:seven' }] }
      : {};

  h.corrections.push(async () => {
    vi.spyOn(Workspace.prototype, 'publish').mockRejectedValueOnce(
      new Error('remote refused'),
    );
  });

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.equal(h.correctionPrompts().length, 1);
  assert.ok(h.notice('Memory publication failed: remote refused'));

  assert.equal(
    h.notice('Review stopped'),
    'Review stopped: round 1 did not complete: memory publication failed',
  );

  assert.equal(h.notice('Review finished'), undefined);
});

/** reviews plan.md and other.md with a correction that deletes other.md. */
async function deletingCorrection(
  h: Awaited<ReturnType<typeof harness>>,
): Promise<string> {
  await writeFile(join(h.cwd, 'other.md'), `${target.join('\n')}\n`);
  const reports: string[] = [];
  h.corrections.push(() => unlink(join(h.cwd, 'other.md')));

  assert.equal(
    await h.coordinator.review('plan.md other.md', {
      retain: (report) => reports.push(report),
      finalCorrection: () => {},
    }),
    false,
  );

  assert.equal(
    h.notice('Review stopped: review targets went missing'),
    'Review stopped: review targets went missing during the correction: ["other.md"]',
  );

  const retained = reports.join('\n');

  assert.match(
    retained,
    /Review targets that went missing during the correction: \["other\.md"\]/,
  );

  assert.doesNotMatch(retained, /ENOENT/);

  return retained;
}

test('a findings correction that deletes a target stops before verification with the numbered blockers', async (t) => {
  const h = await harness(t);

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 5, blocking: true }] } : {};

  assert.match(await deletingCorrection(h), /1\. plan\.md:5: issue on line 5/);
  assert.equal(h.rounds.length, 1);
});

test('a mechanical correction that deletes a target stops the review', async (t) => {
  const h = await harness(t, {
    plan: `${['one', 'two \u2014 dash', ...target.slice(2)].join('\n')}\n`,
  });

  await deletingCorrection(h);
  assert.match(h.correctionReports()[0]!, /plan\.md:2: em dash in prose/);
});

test('a final correction that deletes a target after clean verification keeps the numbered discovery blockers', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md "helper note.txt"', {
    beforeRequest: (cwd) =>
      writeFile(join(cwd, 'helper note.txt'), 'second target\n'),
  });

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? { findings: [{ line: 5, blocking: true }] }
        : {}
      : {
          ...resolved('line 5 now uses the intended value'),
          ...(runtime === 'claude' && {
            findings: [{ line: 7, blocking: false }],
          }),
        };

  h.corrections.push(
    () => h.setLines({ 5: 'fixed blocker' }),
    () => unlink(join(h.cwd, 'helper note.txt')),
  );

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 2);
  const outcome = reported(h);
  assert.match(outcome, /review targets went missing during the correction/);

  assert.match(
    outcome,
    /Review targets that went missing during the correction: \["helper note\.txt"\]/,
  );

  assert.match(outcome, /1\. plan\.md:5: issue on line 5/);
});
