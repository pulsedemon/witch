import assert from 'node:assert/strict';
import { Workspace } from '../../../src/memory/workspace.js';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import {
  readRequestBinding,
  requestBindingLost,
} from '../../../src/core/review/request-binding.js';
import { router } from '../../../src/core/runtime/router.js';
import { defaultPolicy } from '../../../src/core/runtime/routing.js';
import * as files from '../../../src/persistence/open-file.js';
import * as checks from '../../../src/core/review/review-checks.js';
import { callControl } from '../../../src/persistence/control.js';
import type { ControlOutcome } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  coordinationFixture,
  git,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import {
  claudeRoute,
  followUps,
  gatedReview,
  gatedReviewers,
  harness,
  names,
  reported,
  requestAndContinue,
  resolved,
  reviewedDigests,
  settled,
  queueBehindReview,
} from '../../fixtures/review-harness.js';
import { scratch } from '../../fixtures/scratch.js';

test('a review notice keeps the local model label without another connection reading', async (t) => {
  const h = await harness(t);

  h.state.routes = () => [
    { runtime: 'local', model: 'poolside/laguna-s-2.1', reason: 'local rule' },
  ];

  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.match(h.notice('Review round 1')!, /local · Laguna S 2\.1/);
  const command = h.rounds[0]!.reviewers[0]!.command;
  assert.match(command, /--familiar-local /);
  assert.doesNotMatch(command, /--effort/);
});

type Harness = Awaited<ReturnType<typeof harness>>;

const patch = 'diff --git a/plan.md b/plan.md\n@@ -15 +15 @@\n-a\n+b\n';
const author = ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid'];

const run = async (h: Harness, ...args: string[]) =>
  (await git('-C', h.cwd, ...author, ...args)).stdout.trim();

/** the plan committed on the requesting branch, with `other` at the same commit, so a switch leaves the same paths and bytes in place. */
async function committed(
  t: Parameters<typeof harness>[0],
  createFixture?: Parameters<typeof harness>[2],
) {
  const h = await harness(t, {}, createFixture);
  await run(h, 'add', 'plan.md');
  await run(h, 'commit', '--quiet', '-m', 'base');
  await run(h, 'branch', 'other');

  return h;
}

/** a `Work` turn whose agent requests the review and stays open until the gate does. `prompts` are what the agent does on each later prompt. */
async function request(
  h: Harness,
  prompts: Record<string, () => Promise<unknown>> = {},
  outgoingPatch?: string,
) {
  const binding = await h.binding();
  const gate = new TurnGate();
  h.claude.gate = gate;
  h.claude.refuseSteer = true;
  let reply: ControlOutcome | undefined;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work')
      reply = await callControl(binding, {
        kind: 'review',
        files: 'plan.md',
        outgoingPatch,
      });
    else await prompts[prompt]?.();
  };

  void h.coordinator.send('Work');
  await gate.entered;
  assert.equal(reply?.kind === 'review' && reply.admitted, true);

  return gate;
}

const noticed = (h: Harness, start: string) =>
  when(h.coordinator, () =>
    h.notices().some((notice) => notice.startsWith(start)),
  );

const left = 'the checkout left ';

test('a patch review reports an unreadable target even when HEAD was captured', async (t) => {
  const h = await committed(t);
  await writeFile(join(h.cwd, 'plan.md'), Buffer.of(0xff));
  const gate = await request(h, {}, patch);
  gate.open();
  await when(h.coordinator, () => followUps(h).length === 1);
  await settled(h);
  assert.equal(h.rounds.length, 0);
  assert.match(reported(h), /Review target must use UTF-8: plan\.md/);
  assert.doesNotMatch(reported(h), /could not capture the checked-out commit/);
});

test('a stalled target open after HEAD reports the screening timeout', async (t) => {
  const h = await committed(t);
  const deadline = new AbortController();
  const release = Promise.withResolvers<void>();

  h.claude.onSend = async (prompt) => {
    if (prompt !== 'Work') return;

    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);

    vi.spyOn(files, 'openWithoutSymlinks').mockImplementationOnce(
      async (path) => {
        assert.equal(path, join(h.cwd, 'plan.md'));
        deadline.abort(new DOMException('deadline', 'TimeoutError'));
        await release.promise;

        throw new Error('late open');
      },
    );

    try {
      await h.coordination.requestReview!('plan.md', undefined, {
        outgoingPatch: patch,
      });
    } finally {
      release.resolve();
    }
  };

  await h.coordinator.send('Work');
  await when(h.coordinator, () => followUps(h).length === 1);
  await settled(h);
  assert.equal(h.rounds.length, 0);

  assert.match(
    reported(h),
    /Screening the review inputs timed out.*fresh review/,
  );

  assert.doesNotMatch(reported(h), /could not capture the checked-out commit/);
});

test('a patch review checks which file each name resolves to before mechanical correction', async (t) => {
  const h = await committed(t);
  const plan = 'Read [guide](missing.md).\n';
  const named = join(h.cwd, 'plan.md');
  const other = join(h.cwd, 'other.md');
  await rename(named, join(h.cwd, 'first.md'));
  await writeFile(join(h.cwd, 'first.md'), plan);
  await writeFile(join(h.cwd, 'second.md'), plan);
  await symlink('first.md', named);
  await symlink('second.md', other);
  const check = checks.checkTargets;

  vi.spyOn(checks, 'checkTargets').mockImplementationOnce(async (...args) => {
    const failures = await check(...args);
    const tmp = join(h.cwd, 'tmp');
    await rename(named, tmp);
    await rename(other, named);
    await rename(tmp, other);

    return failures;
  });

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work')
      await h.coordination.requestReview!('plan.md other.md', undefined, {
        outgoingPatch: patch,
      });
  };

  await h.coordinator.send('Work');
  await when(h.coordinator, () => followUps(h).length === 1);
  await settled(h);
  assert.equal(h.correctionInputs().length, 0);
  assert.equal(h.rounds.length, 0);
  assert.match(reported(h), /working tree changed.*fresh review/);
});

test('restoring the outgoing blob after reviewers saw a working-tree edit requires fresh review', async (t) => {
  const h = await committed(t);
  const file = join(h.cwd, 'plan.md');
  await writeFile(file, 'for publication\n');
  await run(h, 'commit', '--quiet', '-am', 'prepare change');
  const tip = await run(h, 'rev-parse', 'HEAD');
  const outgoing = (await git('-C', h.cwd, 'diff', 'other', tip)).stdout;

  const blob = (await git('-C', h.cwd, 'cat-file', 'blob', tip + ':plan.md'))
    .stdout;

  const digest = createHash('sha256').update(blob).digest('hex');
  const edit = 'seen only in the review\r\n';
  await writeFile(file, edit);

  const gate = await request(
    h,
    { restore: () => writeFile(file, blob) },
    outgoing,
  );

  h.state.during = queueBehindReview(h, 'restore');
  gate.open();
  await when(h.coordinator, () => followUps(h).length === 1);
  await settled(h);
  assert.equal(await readFile(file, 'utf8'), blob);
  assert.ok(h.rounds[0]!.brief.includes(edit));
  const { prompt, author } = followUps(h)[0]!;
  assert.equal(author, 'witch');
  assert.match(prompt, /verify the outgoing Git blobs/);

  assert.match(
    prompt,
    /Missing or mismatched evidence requires a fresh review/,
  );

  assert.ok(prompt.includes(`outside the targets from commit ${tip}.`));
  const reviewed = reviewedDigests(prompt, 'checkout');

  assert.equal(
    reviewed['plan.md'],
    createHash('sha256').update(edit).digest('hex'),
  );

  assert.notEqual(reviewed['plan.md'], digest);
  assert.doesNotMatch(reported(h), /SHA-256/);
  h.state.during = undefined;
  const fresh = await request(h, {}, outgoing);
  fresh.open();
  await when(h.coordinator, () => followUps(h).length === 2);
  await settled(h);
  assert.ok(h.rounds[1]!.brief.includes(blob));

  assert.deepEqual(reviewedDigests(followUps(h)[1]!.prompt, 'checkout'), {
    'plan.md': digest,
  });
});

test.for([
  ['an ordinary request', undefined],
  ['a request with a patch', patch],
] as const)(
  '%s is dropped when a queued prompt switches branch before it runs',
  async ([, outgoingPatch], t) => {
    const h = await committed(t);
    const branch = await run(h, 'branch', '--show-current');
    const before = await readFile(join(h.cwd, 'plan.md'), 'utf8');

    const gate = await request(
      h,
      { queued: () => run(h, 'switch', '--quiet', 'other') },
      outgoingPatch,
    );

    await h.coordinator.send('queued');
    gate.open();
    const why = `${left}${branch}, the branch that requested the review`;
    await noticed(h, `Witch did not run /review plan.md: ${why}`);
    await settled(h);
    assert.equal(h.rounds.length, 0);
    assert.equal(followUps(h).length, 0);
    assert.equal(await run(h, 'branch', '--show-current'), 'other');
    assert.equal(await readFile(join(h.cwd, 'plan.md'), 'utf8'), before);
    assert.equal(await run(h, 'status', '--porcelain', 'plan.md'), '');
  },
);

test.for([
  ['an ordinary request', undefined],
  ['a request with a patch', patch],
] as const)(
  "%s's continuation is stopped when a prompt queued during the review switches branch",
  async ([, outgoingPatch], t) => {
    const h = await committed(t);
    const branch = await run(h, 'branch', '--show-current');

    const gate = await request(
      h,
      { during: () => run(h, 'switch', '--quiet', 'other') },
      outgoingPatch,
    );

    h.state.during = queueBehindReview(h, 'during');
    gate.open();

    await noticed(
      h,
      `Witch stopped /review plan.md before its continuation: ${left}${branch}, the branch that requested the review`,
    );

    await settled(h);
    assert.equal(h.rounds.length, 1);
    assert.equal(followUps(h).length, 0);
    assert.equal(await run(h, 'status', '--porcelain', 'plan.md'), '');
    // the outcome still reaches the agent, on a turn that leaves corrections to the user
    const delivery = h.claude.inputs.at(-1)!;

    assert.match(
      delivery.prompt,
      /^Present any completed file review findings to the user\. Leave corrections/,
    );

    assert.match(
      delivery.familiarReports!.join('\n'),
      /^Outcome of \/review plan\.md:/,
    );
  },
);

test('a request runs and continues when queued prompts leave its branch and return', async (t) => {
  const h = await committed(t);
  const branch = await run(h, 'branch', '--show-current');

  const gate = await request(h, {
    away: () => run(h, 'switch', '--quiet', 'other'),
    back: () => run(h, 'switch', '--quiet', branch),
  });

  await h.coordinator.send('away');
  await h.coordinator.send('back');
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 1);
});

test('a request runs when a queued prompt commits on its branch', async (t) => {
  const h = await committed(t);

  const gate = await request(h, {
    queued: () => run(h, 'commit', '--quiet', '--allow-empty', '-m', 'more'),
  });

  await h.coordinator.send('queued');
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 1);
});

test('a request from a detached HEAD runs when a queued prompt commits on top of it', async (t) => {
  const h = await committed(t);
  await run(h, 'switch', '--quiet', '--detach');

  const gate = await request(h, {
    queued: () => run(h, 'commit', '--quiet', '--allow-empty', '-m', 'more'),
  });

  await h.coordinator.send('queued');
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 1);
});

test('a request from a detached HEAD is dropped when a queued prompt checks out another commit', async (t) => {
  const h = await committed(t);
  await run(h, 'commit', '--quiet', '--allow-empty', '-m', 'requesting');
  await run(h, 'switch', '--quiet', '--detach');
  const commit = await run(h, 'rev-parse', 'HEAD');

  const gate = await request(h, {
    queued: () => run(h, 'switch', '--quiet', '--detach', 'HEAD~1'),
  });

  await h.coordinator.send('queued');
  gate.open();

  await noticed(
    h,
    `Witch did not run /review plan.md: ${left}${commit}, the detached commit that requested the review`,
  );

  await settled(h);
  assert.equal(h.rounds.length, 0);
});

test('a request from a detached HEAD continues after its correction turn commits the fix', async (t) => {
  const h = await committed(t);
  await run(h, 'switch', '--quiet', '--detach');
  const commit = await run(h, 'rev-parse', 'HEAD');

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? { findings: [{ line: 4, blocking: true }] }
        : {}
      : resolved('line 4 contains the corrected value');

  h.corrections.push(async () => {
    await h.setLines({ 4: 'corrected value' });
    await run(h, 'commit', '--quiet', '--all', '-m', 'fix');
  });

  await requestAndContinue(h);
  assert.equal(h.rounds.length, 2);
  assert.notEqual(await run(h, 'rev-parse', 'HEAD'), commit);
});

test('a directory outside a Git work tree binds alone, so its review still runs', async () => {
  const cwd = await scratch('witch-review-binding-');
  const { signal } = new AbortController();
  const bound = await readRequestBinding(cwd, signal);
  assert.deepEqual(bound, { cwd, head: undefined });
  assert.equal(await requestBindingLost(bound, cwd, signal), undefined);

  assert.equal(
    await requestBindingLost(bound, join(cwd, 'elsewhere'), signal),
    'the conversation left the directory that requested the review',
  );
});

test("a request whose branch can't be read at admission does not run and says so", async (t) => {
  const h = await committed(t);
  const head = join(h.cwd, '.git/HEAD');
  const ref = await readFile(head, 'utf8');
  // Git answers "No such ref: HEAD", which is neither a branch, a detached HEAD nor a directory outside a repository
  await writeFile(head, 'ref: refs/heads/../x\n');
  const gate = await request(h);
  await writeFile(head, ref);
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 0);

  assert.match(
    reported(h),
    /Witch could not read the requesting checkout's branch\./,
  );
});

test('patch and typed Git reviews route from the staging directory with the checkout denied, also when they keep records', async (t) => {
  const h = await committed(t, (register) =>
    unitCoordinationFixture(register, undefined, { records: true }),
  );

  const route = h.coordination.router!;
  const launched: (string | undefined)[] = [];

  h.coordination.router = (action, signal, directory, denied) => {
    assert.deepEqual(denied, [h.cwd, join(h.cwd, '.git')]);
    launched.push(directory);

    return route(action, signal);
  };

  (await request(h, {}, patch)).open();
  await settled(h);
  assert.equal(h.rounds.length, 1);
  assert.notEqual(h.rounds[0]!.cwd, h.cwd);
  assert.deepEqual(launched, [dirname(h.rounds[0]!.cwd)]);
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.notEqual(h.rounds[1]!.cwd, h.cwd);
  assert.deepEqual(launched.slice(1), [dirname(h.rounds[1]!.cwd)]);
});

/** any launchable path installs opencode for routing, which never runs it here. */
function installOpencode(t: Parameters<typeof harness>[0]) {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

/** Codex over the mark at which an unruled review hands its seat to opencode, with the policy that routes it. */
async function codexOverHalf(h: Harness) {
  // a versioned model on each fixture runtime, which a family resolves to and which runs the review effort
  for (const agent of [h.claude, h.codex])
    agent.catalog.splice(0, 2, {
      id: `${agent.id}-2-big`,
      label: `${agent.id}-2-big`,
      efforts: ['high'],
    });

  await h.coordinator.refreshModels();

  h.coordinator.accountUsage.report('codex', {
    limits: [{ window: '7D', percent: 60, observedAt: Date.now() }],
  });

  return {
    ...defaultPolicy,
    families: { ...defaultPolicy.families, claude: 'big', codex: 'big' },
  };
}

test("a working-tree review from a directory where opencode can't launch keeps the seat opencode would take on its runtime", async (t) => {
  installOpencode(t);
  const h = await harness(t);
  const policy = await codexOverHalf(h);
  const refused = "opencode can't start in this directory";
  const checked: string[] = [];

  const routeWith = (refusal?: string) =>
    router(
      h.coordinator,
      { read: async () => policy },
      (deadline) => h.coordination.routingDemand(deadline),
      async () => ({ opencode: true }),
      undefined,
      async (directory, _signal, denied) => {
        assert.deepEqual(denied, [h.cwd, join(h.cwd, '.git')]);
        checked.push(directory);

        return refusal;
      },
    );

  h.coordination.router = routeWith();
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.deepEqual(names(h.rounds[0]!), ['claude', 'opencode']);
  h.coordination.router = routeWith(refused);
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.deepEqual(names(h.rounds[1]!), ['claude', 'codex']);
  assert.ok(h.notice(`Left opencode out of review: ${refused}`));

  assert.deepEqual(
    checked,
    h.rounds.map(({ cwd }) => dirname(cwd)),
  );
});

test('an opencode reviewer refused for credits marks opencode, so the next review route keeps its seat on Codex', async (t) => {
  installOpencode(t);

  const { h, reviewing, workers } = await gatedReview(t, [
    claudeRoute,
    { runtime: 'opencode', model: 'z-ai/glm-5.3', reason: 'test' },
  ]);

  await workers[1]!.publish(
    'failed',
    'This request would exceed your available credits given your current in-flight requests.',
    {},
  );

  await Promise.all(workers.map(({ exit }) => exit()));
  assert.equal(await reviewing, false);
  await settled(h);
  const policy = await codexOverHalf(h);

  const outcome = await router(
    h.coordinator,
    { read: async () => policy },
    (deadline) => h.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
  )({ kind: 'route', work: 'review' });

  assert.ok(outcome.kind === 'route', JSON.stringify(outcome));

  assert.deepEqual(
    outcome.routes.map(({ runtime }) => runtime),
    ['claude', 'codex'],
  );

  assert.deepEqual(outcome.dropped, [
    { runtime: 'opencode', reason: 'opencode ran out of usage' },
  ]);
});

test('Escape during routing preserves the incomplete round summary', async (t) => {
  const h = await harness(t);
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<ControlOutcome>();

  h.coordination.router = () => {
    entered.resolve();

    return reply.promise;
  };

  const reviewing = h.coordinator.review('plan.md');
  await entered.promise;
  await h.coordinator.interrupt();
  assert.equal(await reviewing, false);
  reply.resolve({ kind: 'error', message: 'late reply' });
  await h.coordinator.send('next');

  assert.match(
    h.claude.inputs.at(-1)!.context!,
    /round 1 did not complete · 0 rounds/,
  );
});

for (const interrupt of [false, true]) {
  test(
    interrupt
      ? 'Escape retains the replacement without attributing the credit refusal to it'
      : 'a credit refusal returns only the handed-over seat to Codex in the same review',
    async (t) => {
      installOpencode(t);

      const { h, registerRound } = await gatedReviewers(t, [], (register) =>
        unitCoordinationFixture(register, undefined, { records: true }),
      );

      const policy = await codexOverHalf(h);

      h.coordination.router = router(
        h.coordinator,
        { read: async () => policy },
        (deadline) => h.coordination.routingDemand(deadline),
        async () => ({ opencode: true }),
      );

      const reviewing = h.coordinator.review('plan.md');
      const { workers, brief } = await registerRound(1);
      assert.deepEqual(names(h.rounds[0]!), ['claude', 'opencode']);
      const clean = 'Report.\n\n```json\n{"findings":[]}\n```';
      await workers[0]!.publish('completed', clean);
      await workers[1]!.publish('failed', 'Insufficient credits.', {});
      await Promise.all([workers[0]!.exit(), workers[1]!.exit(1)]);
      const replacement = await registerRound(2);
      assert.deepEqual(names(h.rounds[1]!), ['codex']);
      assert.equal(replacement.brief, brief);
      assert.equal(h.rounds[1]!.cwd, h.rounds[0]!.cwd);

      assert.match(
        h.notices().join('\n'),
        /Review round 1 · Codex · codex-2-big replaces opencode/i,
      );

      if (interrupt) await h.coordinator.interrupt();

      await replacement.workers[0]!.publish('completed', clean);
      await replacement.workers[0]!.exit();
      assert.equal(await reviewing, !interrupt);
      assert.equal(h.rounds.length, 2);
      const [record] = await readdir(h.f.store.reviewRecords);

      // the summary is appended in the background
      await vi.waitFor(async () =>
        assert.match(
          await readFile(
            join(h.f.store.reviewRecords, record!, 'summary.txt'),
            'utf8',
          ),
          /^Review round 1 · full: claude:[^,]+, opencode:[^\n]+\nReview round 1 · codex:codex-2-big high replaces opencode after a credit refusal for brief 1\n/,
        ),
      );

      if (interrupt) {
        const { name } = replacement.workers[0]!;
        await noticed(h, `File review received from ${name}`);
        assert.equal(h.notice(`Review stopped: ${name}`), undefined);
      }
    },
  );
}

for (const killed of [true, false]) {
  test(
    killed
      ? 'a killed wrapper cannot turn its credit report into a retry'
      : 'a failed peer prevents a credit retry',
    async (t) => {
      const { h, reviewing, workers } = await gatedReview(t, [
        claudeRoute,
        {
          runtime: 'opencode',
          model: 'z-ai/glm-5.3',
          reason: 'test',
          from: 'codex',
        },
      ]);

      const peer = workers[0]!;
      const refused = workers[1]!;
      const clean = 'Report.\n\n```json\n{"findings":[]}\n```';

      await peer.publish(
        killed ? 'completed' : 'failed',
        killed ? clean : 'crashed',
      );

      await refused.publish('failed', 'Insufficient credits.', {});
      await peer.exit(killed ? 0 : 1);

      if (killed) process.kill(refused.pid, 'SIGKILL');
      else await refused.exit(1);

      assert.equal(await reviewing, false);
      assert.equal(h.actions.length, 1);
    },
  );
}

test('a credit refusal stops the review when Codex has since run out, and a served local model takes no seat', async (t) => {
  installOpencode(t);
  vi.stubEnv('WITCH_LOCAL_EXECUTABLE', process.execPath);
  const { h, registerRound } = await gatedReviewers(t, []);
  const policy = await codexOverHalf(h);

  h.coordination.router = router(
    h.coordinator,
    { read: async () => policy },
    (deadline) => h.coordination.routingDemand(deadline),
    async () => ({ opencode: true, local: ['qwen/qwen4-35b-a3b'] }),
  );

  const reviewing = h.coordinator.review('plan.md');
  const { workers } = await registerRound(1);
  assert.deepEqual(names(h.rounds[0]!), ['claude', 'opencode']);

  await workers[0]!.publish(
    'completed',
    'Report.\n\n```json\n{"findings":[]}\n```',
  );

  await workers[0]!.exit();
  h.coordinator.accountUsage.exhausted('codex', h.cwd);
  await workers[1]!.publish('failed', 'Insufficient credits.', {});
  await workers[1]!.exit(1);

  // a second launch means another reviewer took the refused seat
  assert.equal(
    await Promise.race([registerRound(2), reviewing]),
    false,
    h.notices().join('\n'),
  );

  assert.match(
    h.notice('Route refused')!,
    /codex ran out of usage.*the round already used claude and opencode$/,
  );
});

async function publishAgentNote(
  h: Awaited<ReturnType<typeof harness>>,
  text: string,
) {
  const directory = join(h.f.root, 'state', 'conversations', 'outsider');
  await mkdir(directory, { recursive: true });
  const other = h.f.memory.workspace(directory, 'outsider');
  await other.ensureWorktree();
  const { project } = await other.scope(h.cwd);
  const note = join(other.root, project, 'notes.md');
  await mkdir(dirname(note), { recursive: true });
  await writeFile(note, text);

  await other.commit(
    'chore(memory): save codex notes\n\nconversation: outsider\nturn: ' +
      (await other.revision()),
  );

  assert.equal(await other.publish(), 'published');
}

test('a review requested before a memory conflict runs through continuation and accepts the next prompt', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);

  h.f.memory.reconcile = async ([part]) => {
    assert.equal(part?.accepted, 'Use Node 24.\n');
    assert.equal(part?.mine, 'Check before commit.\n');

    return ['Check with Node 24 before commit.'];
  };

  const [, project] = await h.coordinator.memoryDirectories();
  const note = join(project!, 'notes.md');

  await requestAndContinue(h, undefined, async () => {
    await publishAgentNote(h, 'Use Node 24.\n');
    await writeFile(note, 'Check before commit.\n');
  });

  assert.equal(h.rounds.length, 1);
  assert.equal(followUps(h).length, 1);

  assert.equal(
    await readFile(note, 'utf8'),
    'Check with Node 24 before commit.\n',
  );

  await h.coordinator.send('Next');
  assert.equal(h.claude.inputs.at(-1)?.prompt, 'Next');

  assert.ok(
    !h.coordinator.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );
});

test('a rejected correction merge is archived while the review settles', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);
  const [, project] = await h.coordinator.memoryDirectories();
  const note = join(project!, 'notes.md');
  let calls = 0;

  h.f.memory.reconcile = async () => {
    calls++;

    return calls === 1 ? undefined : ['Unexpected merge.'];
  };

  h.state.outcome = (round, { runtime }) =>
    round === 2
      ? resolved('line 5 is corrected')
      : runtime === 'claude'
        ? { findings: [{ line: 5, blocking: true }] }
        : {};

  h.corrections.push(async () => {
    await h.setLines({ 5: 'corrected' });
    await publishAgentNote(h, 'Accepted.\n');
    await writeFile(note, 'Local.\n');
  });

  assert.equal(
    await h.coordinator.review('plan.md'),
    true,
    h.notices().join('\n'),
  );

  assert.equal(calls, 1);

  assert.ok(
    h.coordinator.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );

  assert.equal(await readFile(note, 'utf8'), 'Accepted.\n');
  const scope = await h.f.memory.scopePaths(h.cwd);

  assert.equal(
    await h.f.memory.read('main', join(scope.project, 'notes.md')),
    'Accepted.\n',
  );
});

test('memory editing archives an earlier agent conflict without reconciling it again', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);
  const { id } = h.coordinator.snapshot.conversation!;

  const mine = h.f.memory.workspace(
    join(h.f.root, 'state', 'conversations', id),
    id,
  );

  const [, project] = await h.coordinator.memoryDirectories();
  const note = join(project!, 'notes.md');
  await writeFile(note, 'Local.\n');

  await mine.commit(
    `chore(memory): save claude notes\n\nconversation: ${id}\nturn: previous`,
  );

  await publishAgentNote(h, 'Accepted.\n');
  let calls = 0;

  h.f.memory.reconcile = async () => {
    calls++;

    return ['Unexpected merge.'];
  };

  const reached = new Error('editor admission reached');

  vi.spyOn(Workspace.prototype, 'prepareNote').mockImplementationOnce(
    async () => {
      assert.equal(await readFile(note, 'utf8'), 'Accepted.\n');

      throw reached;
    },
  );

  await assert.rejects(h.coordinator.editMemory(), reached);
  assert.equal(calls, 0);

  assert.ok(
    h.coordinator.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );
});

test('archival refreshes to a newer accepted revision without retrying reconciliation', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);
  const [, project] = await h.coordinator.memoryDirectories();
  const note = join(project!, 'notes.md');
  let calls = 0;

  h.f.memory.reconcile = async () => {
    calls++;

    return undefined;
  };

  h.claude.onSend = async () => {
    await publishAgentNote(h, 'First.\n');
    await writeFile(note, 'Local.\n');
    const refresh = Workspace.prototype.refreshAccepted;

    vi.spyOn(Workspace.prototype, 'refreshAccepted').mockImplementationOnce(
      async function (this: Workspace) {
        await publishAgentNote(h, 'Second.\n');
        await refresh.call(this);
      },
    );
  };

  await h.coordinator.send('Work');
  assert.equal(calls, 1);
  assert.equal(await readFile(note, 'utf8'), 'Second.\n');

  assert.ok(
    h.coordinator.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );
});

test('Escape cancels publication and a new turn gets a fresh reconciliation signal', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);
  const [, project] = await h.coordinator.memoryDirectories();
  const note = join(project!, 'notes.md');
  const started = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<string[]>();

  h.f.memory.reconcile = async (_, signal) => {
    started.resolve(signal);

    return reply.promise;
  };

  h.claude.onSend = async () => {
    await publishAgentNote(h, 'First.\n');
    await writeFile(note, 'Local.\n');
  };

  const sending = h.coordinator.send('Work');
  const signal = await started.promise;
  const stopping = h.coordinator.interrupt();
  reply.resolve(['Late']);
  await Promise.all([sending, stopping]);
  assert.equal(signal.aborted, true);

  assert.ok(
    h.coordinator.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );

  assert.equal(await readFile(note, 'utf8'), 'First.\n');

  h.f.memory.reconcile = async (_, next) =>
    next.aborted ? undefined : ['Combined.'];

  h.claude.onSend = async () => {
    await publishAgentNote(h, 'Second.\n');
    await writeFile(note, 'New local.\n');
  };

  await h.coordinator.send('Again');
  assert.equal(await readFile(note, 'utf8'), 'Combined.\n');
});
