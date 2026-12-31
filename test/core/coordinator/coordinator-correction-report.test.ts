import assert from 'node:assert/strict';
import { promises as files, readFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { RuntimeSwitch } from '../../../src/core/runtime-switch.js';
import { callControl } from '../../../src/persistence/control.js';
import {
  close,
  fixture as codexFixture,
} from '../../fixtures/codex-adapter.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import {
  file,
  json,
  merge,
  merged,
  review,
  sha256,
} from '../../fixtures/conflict-review.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { reading } from '../../fixtures/coordinator-exhaustion.js';
import { git } from '../../fixtures/git.js';
import {
  correction,
  refused,
  reports,
} from '../../fixtures/review-exhaustion.js';
import {
  claudeRoute,
  followUps,
  harness,
  reported,
  requestAndContinue,
  reviewedDigests,
  settled,
} from '../../fixtures/review-harness.js';
import { within } from '../../fixtures/within.js';

type Harness = Awaited<ReturnType<typeof harness>>;

async function patch(h: Harness) {
  await git(h.cwd, 'add', 'plan.md');
  await git(h.cwd, 'commit', '-qm', 'base');
  await h.setLines({ 15: 'CORRECTION_PATCH_ONLY '.repeat(900) });
  await git(h.cwd, 'commit', '-qam', 'change line 15');

  return git(h.cwd, 'diff', 'HEAD^', 'HEAD');
}

function readReport(raw: string) {
  const locator = JSON.parse(raw);
  assert.equal(locator.type, 'witch-correction-report');
  assert.ok(typeof locator.path === 'string');
  const bytes = readFileSync(locator.path);
  assert.equal(bytes.length, locator.bytes);
  assert.equal(sha256(bytes), locator.sha256);
  const split = bytes.indexOf(10);
  assert.ok(split > 0);

  return {
    path: locator.path,
    receipt: bytes.toString('utf8', 0, split),
    text: bytes.toString('utf8', split + 1),
  };
}

/** throwing inside the agent can leave the test waiting for a continuation that never runs */
function fileReply(raw: string, respond: (text: string) => string) {
  try {
    const { receipt, text } = readReport(raw);

    return `Read ${receipt}\n${respond(text)}`;
  } catch (error) {
    onTestFinished(() => {
      throw error;
    });

    return '';
  }
}

const reason = 'The user chose to keep line 5.';

function twoRounds(h: Harness) {
  h.state.routes = () => [claudeRoute];

  h.state.outcome = (round) =>
    round === 1
      ? {
          findings: [
            { line: 5, blocking: true },
            { line: 7, blocking: false },
          ],
        }
      : { verdicts: [{ blocker: 1, verdict: 'declined', evidence: reason }] };

  h.claude.reply = (prompt) => {
    if (!prompt.startsWith(correction)) return;

    const inputs = h.correctionReports();

    return fileReply(inputs.at(-1)!, () =>
      inputs.length === 1
        ? json({ declined: [{ blocker: 1, reason }] })
        : 'Checked.',
    );
  };
}

test('discovery and final correction read distinct saved reports while both rounds keep the whole patch', async (t) => {
  const h = await harness(t, {}, (register) =>
    unitCoordinationFixture(register, undefined, { records: true }),
  );

  const outgoing = await patch(h);
  twoRounds(h);
  await requestAndContinue(h, outgoing);
  assert.match(reported(h), /settled: round 2 found no blockers/);
  assert.equal(h.rounds.length, 2);
  const saved = h.correctionReports().map((raw) => readReport(raw!));
  assert.equal(saved.length, 2);
  const [first, last] = saved;
  assert.notEqual(first!.path, last!.path);
  assert.notEqual(first!.receipt, last!.receipt);
  assert.match(first!.text, /Blocking:\n1\. plan\.md:5: issue on line 5/);
  assert.doesNotMatch(first!.text, /issue on line 7/);
  assert.match(last!.text, /Deferred from discovery.*\n- plan\.md:7:/);
  assert.ok(last!.text.includes('Declined: ' + reason));

  for (const [index, { brief }] of h.rounds.entries()) {
    assert.ok(brief.includes(outgoing));
    assert.ok(saved[index]!.text.includes(outgoing));
    assert.equal(dirname(dirname(saved[index]!.path)), h.f.store.reviewRecords);
    const prompt = h.correctionPrompts()[index]!;

    assert.match(
      prompt,
      /Use verified sections for the targets, findings, declines and relevant patch hunks/,
    );

    assert.match(prompt, /final message with "Read <UUID>"/);
    assert.doesNotMatch(prompt, /CORRECTION_PATCH_ONLY/);
  }
});

test.for([
  { phase: 'commentary', summary: 'empty', accepted: false },
  { phase: 'partial_answer', summary: 'empty', accepted: false },
  { phase: null, summary: 'matching', accepted: true },
  { phase: null, summary: 'empty', accepted: false },
  { phase: null, summary: 'different', accepted: false },
  { phase: 'started', summary: 'matching', accepted: false },
  { phase: 'final_answer', summary: 'matching', accepted: true },
] as const)(
  'a Codex report acknowledgement needs a completed answer confirmed by the turn ($phase, $summary summary)',
  async ({ phase, summary, accepted }, t) => {
    const h = await harness(t);
    const outgoingPatch = await patch(h);
    const admittedHead = await git(h.cwd, 'rev-parse', 'HEAD');
    h.state.routes = () => [claudeRoute];
    h.state.outcome = () => ({ findings: [{ line: 1, blocking: false }] });
    await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });

    const { session, cwd, written } = await codexFixture(undefined, {
      mode: 'brews',
      signal: t.signal,
    });

    t.onTestFinished(() => close(session, cwd));
    h.codex.sessions.at(-1)!.session.send = session.send.bind(session);
    const outcome: string[] = [];

    const reviewing = h.coordinator.review('plan.md', {
      admittedHead,
      outgoingPatch,
      retain: (text) => outcome.push(text),
      finalCorrection: () => assert.fail('unexpected correction digests'),
    });

    await Promise.race([
      written('turn-1.json', t.signal),
      reviewing.then(() => assert.fail(outcome.join('\n'))),
    ]);

    const { params } = JSON.parse(
      await readFile(join(cwd, 'turn-1.json'), 'utf8'),
    );

    const raw = Object.values<{ value: string }>(params.additionalContext)
      .map(({ value }) => value)
      .join('');

    const { receipt } = readReport(raw);
    const threadId = 'native-thread';
    const turnId = 'turn-1';

    const item = {
      type: 'agentMessage',
      id: 'reply',
      text: `Read ${receipt}\nChecked.`,
      phase: phase === 'started' ? 'final_answer' : phase,
    };

    const message = { threadId, turnId, item };

    const items =
      summary === 'empty'
        ? []
        : [summary === 'different' ? { ...item, id: 'other' } : item];

    await writeMarker(cwd, 'events-1.json', [
      { method: 'item/started', params: message },
      ...(phase === 'started'
        ? []
        : [{ method: 'item/completed', params: message }]),
      {
        method: 'turn/completed',
        params: {
          threadId,
          turn: { id: turnId, items, status: 'completed', error: null },
        },
      },
    ]);

    assert.equal(await reviewing, accepted);

    if (!accepted)
      assert.match(outcome.join('\n'), /did not acknowledge the report file/);
  },
);

test('a working-tree review without a patch still delivers large declines inline', async (t) => {
  const h = await harness(t);
  const declined = 'prior decision\n'.repeat(1200);
  h.state.routes = () => [claudeRoute];
  h.state.outcome = () => ({ findings: [{ line: 1, blocking: false }] });

  const done = await h.coordinator.review('plan.md', {
    declined,
    retain: () => {},
    finalCorrection: () => {},
  });

  assert.equal(done, true);
  assert.ok(h.correctionReports()[0]!.includes(declined));
});

test.for([
  'missing',
  'modified',
  'previous receipt',
  'current receipt',
] as const)(
  'the final correction publishes checked digests only with the current receipt (%s)',
  async (scenario, t) => {
    const h = await harness(t);
    const outgoing = await patch(h);
    twoRounds(h);

    h.corrections[1] = async () => {
      const [first, last] = h.correctionReports();
      const { path, sha256: digest } = JSON.parse(last!);
      let answer = 'Cannot verify report.';

      if (scenario === 'missing') {
        await rename(path, path + '.moved');
        await assert.rejects(readFile(path), { code: 'ENOENT' });
      } else if (scenario === 'modified') {
        await writeFile(path, 'different');
        assert.notEqual(sha256(await readFile(path)), digest);
      } else {
        const report = scenario === 'current receipt' ? last! : first!;
        answer = fileReply(report, () => 'Checked.');
        await h.setLines({ 7: 'fixed suggestion' });
      }

      h.claude.reply = (prompt) =>
        prompt.startsWith(correction) ? answer : undefined;
    };

    await requestAndContinue(h, outgoing);
    assert.equal(h.correctionReports().length, 2);
    const { prompt } = followUps(h)[0]!;

    if (scenario === 'previous receipt' || scenario === 'current receipt')
      assert.equal((await h.lines())[6], 'fixed suggestion');

    if (scenario === 'current receipt') {
      assert.match(reported(h), /settled: round 2 found no blockers/);

      const evidence =
        /Checked target SHA-256 digests by checkout-relative path: (.+)$/.exec(
          prompt,
        );

      assert.ok(evidence);

      assert.deepEqual(JSON.parse(evidence[1]!), {
        'plan.md': sha256(await readFile(join(h.cwd, 'plan.md'))),
      });
    } else {
      assert.doesNotMatch(prompt, /target SHA-256 digests|Checked target/);
      assert.match(reported(h), /did not acknowledge the report file/);
    }
  },
);

test('a merge correction reads the declines and reconstructs the large remerge log before screening', async (t) => {
  const m = await merge(t, '2 /*' + 'x'.repeat(512 * 1024) + '*/');
  const declined = 'Previous decision.\n'.repeat(1000);

  const { rounds, result, prompt } = await review(
    m,
    () => ({
      findings: [
        {
          file,
          line: 7,
          blocking: true,
          summary: 'division by zero',
          correction: 'restore the divisor',
        },
      ],
    }),
    {
      declined,
      reply(instruction, raw) {
        return fileReply(raw, (text) => {
          assert.equal(
            text,
            [
              'Review targets:',
              '- ratio.js',
              '',
              'Blocking:',
              '1. ratio.js:7: division by zero',
              '  Correction: restore the divisor',
              '',
              'Declines recorded in earlier requests:',
              '```',
              declined + '```',
            ].join('\n'),
          );

          const log = m.log(m.published, m.tip);
          assert.ok(log.length >= 512 * 1024);
          assert.ok(instruction.includes(m.published + '..' + m.tip));
          assert.ok(instruction.includes(sha256(log)));

          return json({
            fixed: [],
            declined: [{ blocker: 1, reason: 'The user chose this divisor.' }],
            screened: {},
          });
        });
      },
    },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /settled after one merge review/);

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: sha256(merged),
  });
});

test.for(['destination', 'no destination', 'clear'] as const)(
  'a refused correction keeps the same readable staging file and access rule after %s',
  async (route, t) => {
    const h = await refused(t);
    const outgoingPatch = await patch(h);

    if (route === 'no destination') h.codex.accountRead = reading(100);

    let release: (() => void) | undefined;

    if (route === 'clear') {
      // holding delivery before the switch would block the switch itself
      const resume = RuntimeSwitch.prototype.continueAfterExhaustion;

      const spy = vi
        .spyOn(RuntimeSwitch.prototype, 'continueAfterExhaustion')
        .mockImplementationOnce(async function (this: RuntimeSwitch, ...args) {
          const switched = await resume.apply(this, args);
          release = h.coordinator.holdPromptDelivery();

          return switched;
        });

      t.onTestFinished(() => spy.mockRestore());
    }

    h.claude.onSend = async (prompt) => {
      if (prompt === 'Work') {
        const reply = await callControl(await h.binding(), {
          kind: 'review',
          files: 'plan.md',
          outgoingPatch,
        });

        assert.ok(reply.kind === 'review' && reply.admitted);
      }
    };

    try {
      await h.coordinator.send('Work');
      await settled(h);
      h.claude.exhaust = undefined;

      if (route === 'clear') {
        assert.ok(h.coordinator.reviewFollowUpActive);
        assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
        assert.equal(h.codex.inputs.length, 0);
        await h.coordinator.clear();
        assert.equal(h.coordinator.reviewFollowUpActive, false);
      }
    } finally {
      release?.();
    }

    await settled(h);

    if (route === 'no destination') {
      assert.equal(h.codex.inputs.length, 0);
      await h.coordinator.send('Next');
    }

    const raw = h.correctionReports()[0]!;
    const saved = readReport(raw);
    assert.ok(saved.text.includes(outgoingPatch));
    assert.match(saved.path, /\/staging-\d+\/review-[^/]+\/correction-/);

    const inputs =
      route === 'no destination' ? h.claude.inputs : h.codex.inputs;

    const delivered = inputs.at(-1)!;
    assert.ok(reports(delivered).includes(raw));
    assert.doesNotMatch(reports(delivered), /CORRECTION_PATCH_ONLY/);

    const context = inputs
      .filter((i) => i.session === delivered.session)
      .map((i) => i.context)
      .join('\n');

    assert.match(
      context,
      /witch-correction-report.*retained.*authorize no work.*SHA-256.*stop that correction/,
    );

    if (route === 'destination')
      assert.match(delivered.prompt, /Its reply requirements no longer apply/);
    else assert.doesNotMatch(delivered.prompt, /Witch review:/);
  },
);

test.for(['error', 'Escape'] as const)(
  '%s during a correction report write stops before delivery',
  async (stop, t) => {
    const h = await harness(t);
    const outgoingPatch = await patch(h);
    const admittedHead = await git(h.cwd, 'rev-parse', 'HEAD');
    h.state.routes = () => [claudeRoute];
    h.state.outcome = () => ({ findings: [{ line: 1, blocking: false }] });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = files.writeFile;

    const stub = vi
      .spyOn(files, 'writeFile')
      .mockImplementation(async (...args) => {
        if (!basename(String(args[0])).startsWith('correction-'))
          return write(...args);

        started.resolve();

        if (stop === 'error') throw new Error('cannot write correction report');

        await release.promise;
      });

    syncBuiltinESMExports();
    const outcome: string[] = [];

    const reviewing = h.coordinator.review('plan.md', {
      admittedHead,
      outgoingPatch,
      retain: (text) => outcome.push(text),
      finalCorrection: () => assert.fail('unexpected correction digests'),
    });

    try {
      await within(started.promise, 5000, 'report write');

      if (stop === 'Escape')
        await within(h.coordinator.interrupt(), 5000, 'interrupt');

      assert.equal(await reviewing, false);
      assert.deepEqual(h.correctionInputs(), []);

      if (stop === 'error')
        assert.match(outcome.join('\n'), /cannot write correction report/);
    } finally {
      release.resolve();
      stub.mockRestore();
      syncBuiltinESMExports();
      await reviewing;
    }
  },
);
