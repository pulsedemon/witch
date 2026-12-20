import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import {
  readRequestBinding,
  requestBindingLost,
} from '../../../src/core/review/request-binding.js';
import { router } from '../../../src/core/runtime/router.js';
import { defaultPolicy } from '../../../src/core/runtime/routing.js';
import { callControl } from '../../../src/persistence/control.js';
import type { ControlOutcome } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import { git } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import {
  followUps,
  harness,
  names,
  reported,
  reviewedDigests,
  settled,
} from '../../fixtures/review-harness.js';
import { scratch } from '../../fixtures/scratch.js';

type Harness = Awaited<ReturnType<typeof harness>>;

const patch = 'diff --git a/plan.md b/plan.md\n@@ -15 +15 @@\n-a\n+b\n';
const author = ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid'];

const run = async (h: Harness, ...args: string[]) =>
  (await git('-C', h.cwd, ...author, ...args)).stdout.trim();

/** the plan committed on the requesting branch, with `other` at the same commit, so a switch leaves the same paths and bytes in place. */
async function committed(t: Parameters<typeof harness>[0]) {
  const h = await harness(t);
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

test('restoring the outgoing blob after reviewers saw a queued edit requires fresh review', async (t) => {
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

  const gate = await request(
    h,
    { edit: () => writeFile(file, edit), restore: () => writeFile(file, blob) },
    outgoing,
  );

  await h.coordinator.send('edit');

  h.state.during = async () => {
    void h.coordinator.send('restore');
  };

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

    h.state.during = () => {
      void h.coordinator.send('during');

      return Promise.resolve();
    };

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

test('a request from a detached HEAD is dropped when a queued prompt checks out another commit', async (t) => {
  const h = await committed(t);
  await run(h, 'switch', '--quiet', '--detach');
  const commit = await run(h, 'rev-parse', 'HEAD');

  const gate = await request(h, {
    queued: () => run(h, 'commit', '--quiet', '--allow-empty', '-m', 'more'),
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

test('a request with a patch routes for the staging directory its reviewers launch under, and an ordinary one for the checkout', async (t) => {
  const h = await committed(t);
  const route = h.coordination.router!;
  const launched: (string | undefined)[] = [];

  h.coordination.router = (action, signal, directory) => {
    launched.push(directory);

    return route(action, signal);
  };

  (await request(h, {}, patch)).open();
  await settled(h);
  assert.equal(h.rounds.length, 1);
  assert.notEqual(h.rounds[0]!.cwd, h.cwd);
  assert.deepEqual(launched, [dirname(h.rounds[0]!.cwd)]);
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(h.rounds[1]!.cwd, h.cwd);
  assert.deepEqual(launched.slice(1), [h.cwd]);
});

test("a working-tree review from a directory where opencode can't launch keeps the seat opencode would take on its runtime", async (t) => {
  // any launchable path installs opencode for routing, which never runs it here
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const h = await harness(t);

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

  const policy = {
    ...defaultPolicy,
    families: { ...defaultPolicy.families, claude: 'big', codex: 'big' },
  };

  const refused = "opencode can't start in this directory";
  const checked: string[] = [];

  const routeWith = (refusal?: string) =>
    router(
      h.coordinator,
      { read: async () => policy },
      (deadline) => h.coordination.routingDemand(deadline),
      async () => true,
      undefined,
      async (directory) => {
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
  assert.deepEqual(checked, [h.cwd, h.cwd]);
});
