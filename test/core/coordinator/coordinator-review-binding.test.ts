import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  readRequestBinding,
  requestBindingLost,
} from '../../../src/core/review/request-binding.js';
import { callControl } from '../../../src/persistence/control.js';
import type { ControlOutcome } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import { git } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import {
  followUps,
  harness,
  reported,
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
