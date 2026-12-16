import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import * as commands from '../../../src/core/repository/command.js';
import { callControl } from '../../../src/persistence/control.js';
import { selectionTurn } from '../../fixtures/task-selection.js';
import type { GitHubReviews } from '../../../src/core/review/github-reviews.js';
import {
  unitCoordinationFixture,
  git,
  holdLedger,
  pauseDiscovery,
} from '../../fixtures/coordination.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { repositoryRead } from '../../fixtures/repository.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import type { Bound } from '../../../src/core/repository/review-ownership.js';

type Fixture = Awaited<ReturnType<typeof unitCoordinationFixture>>;

type Client = Awaited<ReturnType<Fixture['start']>>;

async function attach(f: Fixture, client: Client, source: GitHubReviews) {
  const cwd = client.coordinator.snapshot.conversation!.cwd;

  await git(
    '-C',
    cwd,
    'symbolic-ref',
    'HEAD',
    `refs/heads/${source.pullRequest.branch}`,
  );

  const project = (await f.memory.scopePaths(cwd)).project;

  client.coordination.updateRepository(
    repositoryRead({
      branch: source.pullRequest.branch,
      pullRequest: source.pullRequest,
      pullRequestProject: project,
    }),
  );

  return cwd;
}

test('binding an issue claim adds the PR alias and records assignment without replacing its identity', async (t) => {
  const f = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
    async (references) => ({ assigned: references }),
  );

  const a = await f.start('A');
  const source = reviewSource();
  await attach(f, a, source);
  const claimed = await a.claim(source.closingIssues[0]!, 'finish the fix');
  assert.equal(claimed.kind, 'claimed');

  if (claimed.kind !== 'claimed') assert.fail();

  const result = await a.coordination.reviews.bind(
    source.pullRequest,
    source.closingIssues,
  );

  assert.equal(result!.claim.id, claimed.claim.id);
  assert.equal(result!.claim.summary, 'finish the fix');

  assert.deepEqual(result!.claim.references, [
    'github:team/project#4',
    'github:team/project#12',
  ]);

  assert.deepEqual(result!.claim.assigned, [
    'github:team/project#4',
    'github:team/project#12',
  ]);

  assert.equal(
    await a.coordination.reviews.owns(result!.claim.id, source.pullRequest),
    true,
  );

  await a.coordination.reviews.bind(source.pullRequest, source.closingIssues);

  const saved = (await f.registry.claims()).find(
    ({ id }) => id === claimed.claim.id,
  )!;

  assert.deepEqual(saved.references, [
    'github:team/project#4',
    'github:team/project#12',
  ]);
});

test('binding refuses a stale summary and retries with the current claim', async (t) => {
  const f = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
    async (references) => ({ assigned: references }),
  );

  const a = await f.start('A');
  const source = reviewSource();
  await attach(f, a, source);
  await a.claim(source.closingIssues[0]!, 'old summary');
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const run = commands.runCommand;
  let held = false;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options) => {
      if (command === 'git' && args.includes('symbolic-ref') && !held) {
        held = true;
        entered.resolve();
        await released.promise;
      }

      return run(command, args, options);
    },
  );

  const binding = a.coordination.reviews.bind(
    source.pullRequest,
    source.closingIssues,
  );

  const rejected = assert.rejects(binding, /ownership changed/);
  await entered.promise;

  try {
    await a.claim(source.closingIssues[0]!, 'new summary');
  } finally {
    released.resolve();
  }

  await rejected;
  const saved = (await f.registry.claims())[0]!;
  assert.equal(saved.summary, 'new summary');
  assert.deepEqual(saved.references, ['github:team/project#4']);

  const fresh = await a.coordination.reviews.bind(
    source.pullRequest,
    source.closingIssues,
  );

  assert.equal(fresh!.claim.summary, 'new summary');

  assert.deepEqual(fresh!.claim.references, [
    'github:team/project#4',
    'github:team/project#12',
  ]);
});

test('another PR owner refuses alias binding without transfer or loss of either claim', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const b = await f.start('B');
  const source = reviewSource();
  await attach(f, a, source);
  const issue = await a.claim(source.closingIssues[0]!);
  const owner = await b.claim(source.pullRequest.url);
  assert.equal(issue.kind, 'claimed');
  assert.equal(owner.kind, 'claimed');

  await assert.rejects(
    a.coordination.reviews.bind(source.pullRequest, source.closingIssues),
    /already reserved/,
  );

  const claims = await f.registry.claims();
  assert.equal(claims.length, 2);

  assert.deepEqual(claims.map(({ references }) => references).sort(), [
    ['github:team/project#12'],
    ['github:team/project#4'],
  ]);

  assert.ok(
    claims.every(
      ({ transfer, automaticTransfer }) => !transfer && !automaticTransfer,
    ),
  );
});

test('an unrelated task is never replaced by the branch PR', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const source = reviewSource();
  await attach(f, a, source);
  await a.claim('task:unrelated');

  assert.equal(
    await a.coordination.reviews.bind(source.pullRequest, source.closingIssues),
    undefined,
  );

  assert.equal((await f.registry.claims()).length, 1);
  assert.match((await f.registry.claims())[0]!.references[0]!, /:unrelated$/);
});

test('fresh Git state rejects a changed branch even while the displayed status is stale', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const source = reviewSource();
  const cwd = await attach(f, a, source);
  await a.claim(source.pullRequest.url);
  const bound = await a.coordination.reviews.bind(source.pullRequest, []);
  await git('-C', cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other-work');

  assert.equal(
    await a.coordination.reviews.owns(bound!.claim.id, source.pullRequest),
    false,
  );

  assert.equal(
    await a.coordination.reviews.bind(source.pullRequest, []),
    undefined,
  );
});

test('failed GitHub assignment leaves usable ownership and retries only on an explicit claim', async (t) => {
  let writes = 0;

  const f = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
    async (references) => {
      writes++;

      return references.includes('github:team/project#12')
        ? { assigned: [], failure: 'GitHub unavailable' }
        : { assigned: references };
    },
  );

  const a = await f.start('A');
  const source = reviewSource();
  await attach(f, a, source);
  await a.claim(source.closingIssues[0]!);

  const result = await a.coordination.reviews.bind(
    source.pullRequest,
    source.closingIssues,
  );

  assert.match(result!.warning!, /GitHub unavailable/);

  assert.equal(
    await a.coordination.reviews.owns(result!.claim.id, source.pullRequest),
    true,
  );

  assert.deepEqual(result!.claim.assigned, ['github:team/project#4']);
  const before = writes;

  const reread = await a.coordination.reviews.bind(
    source.pullRequest,
    source.closingIssues,
  );

  assert.equal(reread!.warning, undefined);
  assert.equal(writes, before);
  assert.equal((await a.claim(source.pullRequest.url)).kind, 'claimed');
  assert.equal(writes, before + 1);
});

test('closed PRs do not bind even if the local status still says open', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const source = reviewSource();
  await attach(f, a, source);
  await a.claim(source.closingIssues[0]!);

  assert.equal(
    await a.coordination.reviews.bind(
      { ...source.pullRequest, state: 'CLOSED' },
      source.closingIssues,
    ),
    undefined,
  );

  assert.deepEqual((await f.registry.claims())[0]!.references, [
    'github:team/project#4',
  ]);
});

test('a solo PR suggestion binds only after the requested claim promotion', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);

  const f = await unitCoordinationFixture(cleanup, async (references) => ({
    assigned: references,
  }));

  const a = await f.start('A');
  const source = reviewSource();
  await attach(f, a, source);
  const selecting = await selectionTurn(cleanup, a);
  const { ticket } = await selecting.select();

  const suggested = await callControl(await a.binding(), {
    kind: 'recommend',
    selection: ticket.id,
    input: { reference: source.pullRequest.url, summary: 'Review this PR' },
  });

  assert.equal(suggested.kind, 'claimed');
  await selecting.finish();
  const context = await a.coordination.context();
  assert.deepEqual(context.snapshot.peers, []);
  assert.ok(context.snapshot.ownClaim!.suggestion);

  assert.match(
    context.context,
    /Open pull requests still need an active claim/,
  );

  assert.match(
    context.instructions,
    /Promote its suggestion to an active claim for review watching/,
  );

  assert.equal(
    await a.coordination.reviews.bind(source.pullRequest, []),
    undefined,
  );

  assert.equal((await a.claim(source.pullRequest.url)).kind, 'claimed');
  const bound = await a.coordination.reviews.bind(source.pullRequest, []);
  assert.equal(bound!.claim.id, context.snapshot.ownClaim!.id);
  assert.equal(bound!.claim.suggestion, undefined);
});

test("an ownership check given the turn's project reads no scope", async (t) => {
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const source = reviewSource();
  const cwd = await attach(f, a, source);
  const claimed = await a.claim(source.pullRequest.url, 'review fixes');
  assert.equal(claimed.kind, 'claimed');

  if (claimed.kind !== 'claimed') assert.fail();

  const { project } = await f.memory.scopePaths(cwd);
  const reads = vi.spyOn(f.memory, 'scopePaths');
  const { reviews } = a.coordination;

  assert.equal(
    await reviews.owns(claimed.claim.id, source.pullRequest, project),
    true,
  );

  assert.equal(reads.mock.calls.length, 0);
  assert.equal(await reviews.owns(claimed.claim.id, source.pullRequest), true);

  assert.deepEqual(
    reads.mock.calls.map(([directory]) => directory),
    [cwd],
  );
});

test('an ownership check answers from the standing claim while the ledger lock is held past its read', async (t) => {
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const source = reviewSource();
  const cwd = await attach(f, a, source);
  const claimed = await a.claim(source.pullRequest.url, 'review fixes');

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  const { project } = await f.memory.scopePaths(cwd);
  const release = await holdLedger(f.registry);

  try {
    assert.equal(
      await a.coordination.reviews.owns(
        claimed.claim.id,
        source.pullRequest,
        project,
      ),
      true,
    );

    assert.match(
      a.coordination['failures'].get('ledger')?.message ?? '',
      /expired/,
    );
  } finally {
    await release();
  }
});

for (const [change, past] of [
  ['promote', 'promoted'],
  ['replace', 'replaced'],
  ['cancel', 'cancelled'],
] as const)
  test(`review binding stays on the active claim beside a suggestion and after it is ${past}`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);

    const f = await unitCoordinationFixture(cleanup, async (references) => ({
      assigned: references,
    }));

    const a = await f.start('A');
    const source = reviewSource();
    await attach(f, a, source);
    const [issue] = source.closingIssues as [string];
    const claimed = await a.claim(issue, 'finish the fix');

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    const turn = await selectionTurn(cleanup, a);
    const { ticket } = await turn.select();
    const suggestion = await turn.recommend(ticket.id);
    await turn.finish();

    const bound = await a.coordination.reviews.bind(
      source.pullRequest,
      source.closingIssues,
    );

    assert.equal(bound!.claim.id, claimed.claim.id);

    assert.ok(
      (await f.registry.claims()).some(({ id }) => id === suggestion.id),
    );

    const binding = await a.binding();

    const outcome =
      change === 'promote'
        ? await a.claim(
            'https://github.com/acme/queue/issues/17',
            'fix and issue 17',
          )
        : change === 'replace'
          ? await callControl(binding, {
              kind: 'claim',
              withClaim: issue,
              input: { reference: 'task:other', summary: 'fix and other' },
            })
          : await callControl(binding, {
              kind: 'release',
              claim: suggestion.id,
            });

    assert.ok(
      ['claimed', 'released'].includes(outcome.kind),
      JSON.stringify(outcome),
    );

    const [kept, ...rest] = await f.registry.claims();
    assert.deepEqual(rest, []);
    assert.equal(kept!.id, claimed.claim.id);
    assert.ok(kept!.references.includes('github:team/project#12'));

    assert.equal(
      await a.coordination.reviews.owns(kept!.id, source.pullRequest),
      true,
    );
  });

/** a claimed open pull request on its branch, the binding a bound review's recheck checks, and a way to publish a view. */
async function recheck(t: {
  onTestFinished: Parameters<typeof orderedCleanup>[0];
}) {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start('A');
  const source = reviewSource();
  const cwd = await attach(f, a, source);
  const claimed = await a.claim(source.pullRequest.url, 'review fixes');

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  const { project } = await f.memory.scopePaths(cwd);
  const { reviews } = a.coordination;
  const conversation = a.coordinator.snapshot.conversation!.id;
  const { branch } = source.pullRequest;

  return {
    a,
    cwd,
    memory: f.memory,
    source,
    claim: claimed.claim.id,
    reviews,
    publish: (fields: Partial<Repository> = {}) =>
      a.coordination.updateRepository(repositoryRead({ branch, ...fields })),
    bound: { pullRequest: source.pullRequest, pullRequestProject: project },
    lost: (
      claim = claimed.claim.id,
      owner = conversation,
      bound: Bound = 'repair',
    ) =>
      reviews.lost(
        { owner, claim, pullRequest: source.pullRequest },
        bound,
        conversation,
        new AbortController().signal,
      ),
  };
}

type Recheck = Awaited<ReturnType<typeof recheck>>;

test("a bound review's recheck keeps a binding whose claim, branch and pull request match", async (t) => {
  const p = await recheck(t);
  assert.equal(await p.lost(), undefined);
});

test.for([
  [
    'no confirmed pull request read',
    () => ({}),
    () => 'the repository status has no confirmed pull request for its branch',
  ],
  [
    "a refresh error with no pull request kept, whose recorded failure can quote gh's answer",
    () => ({ pullRequestFailure: 'Unexpected token < in JSON at position 0' }),
    () =>
      'this checkout has no confirmed pull request and its last refresh reported an error',
  ],
  [
    'an absence whose project lookup then failed',
    () => ({ pullRequestAbsent: true, pullRequestFailure: 'gh: timed out' }),
    () =>
      'this checkout has no confirmed pull request and its last refresh reported an error',
  ],
  [
    'a closed pull request',
    (p) => ({
      ...p.bound,
      pullRequest: { ...p.source.pullRequest, state: 'CLOSED' },
    }),
    () => 'its pull request is no longer open',
  ],
  [
    'a confirmed absence',
    () => ({ pullRequestAbsent: true }),
    () => 'the repository status shows no pull request for its branch',
  ],
  [
    'another pull request',
    (p) => ({
      ...p.bound,
      pullRequest: { ...p.source.pullRequest, url: 'https://x.test/9' },
    }),
    () => 'the repository status shows another pull request for its branch',
  ],
  [
    'the same pull request read under another project',
    (p) => ({ ...p.bound, pullRequestProject: 'projects/other' }),
    () => 'its pull request was read under another project',
  ],
  [
    'another branch while the checkout is on the bound one',
    (p) => ({ ...p.bound, branch: 'other-work' }),
    () => "the repository status shows another branch than its pull request's",
  ],
] as [string, (p: Recheck) => Partial<Repository>, () => string][])(
  'a recheck on a repository status with %s refuses with that reason',
  async ([, fields, reason], t) => {
    const p = await recheck(t);
    p.publish(fields(p));
    assert.equal(await p.lost(), reason());
    // the yes or no is the one an admission check gives
    assert.equal(await p.reviews.owns(p.claim, p.source.pullRequest), false);
    assert.equal(await p.reviews.bind(p.source.pullRequest, []), undefined);
  },
);

test('a recheck with no repository status says the status could not be read', async (t) => {
  const p = await recheck(t);
  p.a.coordination.updateRepository(undefined);
  assert.equal(await p.lost(), "the checkout's status could not be read");
});

test('a recheck names a live checkout on another branch the status has not caught up with', async (t) => {
  const p = await recheck(t);
  await git('-C', p.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other-work');

  assert.equal(
    await p.lost(),
    "the checkout is on another branch than its pull request's",
  );
});

test('a recheck tells a replaced claim, a claim without the pull request and a missing claim apart', async (t) => {
  const p = await recheck(t);

  assert.equal(
    await p.lost('another-claim'),
    "another claim replaced the review's own",
  );

  const { url } = p.source.pullRequest;

  await callControl(await p.a.binding(), {
    kind: 'claim',
    input: {
      reference: url,
      summary: 'review fixes',
      aliases: ['https://github.com/o/r/issues/1'],
    },
  });

  await callControl(await p.a.binding(), {
    kind: 'release-references',
    claim: p.claim,
    references: [url],
  });

  assert.equal(await p.lost(), 'its claim no longer holds its pull request');
  await p.a.coordination.releaseTask();

  assert.equal(
    await p.lost(),
    "this conversation has no active claim in this checkout's project",
  );
});

test('a recheck whose fresh project read differs from the one it started with says so while the claim still exists', async (t) => {
  const p = await recheck(t);
  const scopePaths = p.memory.scopePaths.bind(p.memory);

  vi.spyOn(p.memory, 'scopePaths').mockImplementationOnce(async (...args) => ({
    ...(await scopePaths(...args)),
    project: 'projects/other',
  }));

  assert.equal(
    await p.lost(),
    "this checkout's project differs from the one the check started with",
  );
});

test.for([
  [
    'conversation',
    (active) => ({ conversation: { ...active.conversation, id: 'another' } }),
    'the conversation changed during the check',
  ],
  [
    'project',
    () => ({ project: 'projects/other' }),
    "the conversation's project changed during the check",
  ],
] as [string, (active: { conversation: { id: string } }) => object, string][])(
  'a recheck whose %s changes while it reads the claim says so',
  async ([, change, reason], t) => {
    const p = await recheck(t);
    const active = p.a.coordination['active']!;
    const before = { ...active };
    const scopePaths = p.memory.scopePaths.bind(p.memory);

    vi.spyOn(p.memory, 'scopePaths').mockImplementationOnce(async (...args) => {
      const paths = await scopePaths(...args);
      Object.assign(active, change(active));

      return paths;
    });

    try {
      assert.equal(await p.lost(), reason);
    } finally {
      Object.assign(active, before);
    }
  },
);

test('a recheck for a review another conversation requested, or one whose check names nothing, says what it can', async (t) => {
  const p = await recheck(t);

  assert.equal(
    await p.lost(p.claim, 'another-conversation'),
    'it was requested in another conversation',
  );

  vi.spyOn(p.reviews, 'owns').mockResolvedValue(false);

  assert.equal(
    await p.lost(),
    "its pull request no longer holds this checkout's branch or task",
  );
});

/** the view a read leaves when a commit moved during it: no kept pull request, and the answer beside it. */
const dropped = (p: Recheck, change: Partial<Repository> = {}) => ({
  pullRequestDropped: p.source.pullRequest,
  pullRequestProject: p.bound.pullRequestProject,
  ...change,
});

test.for(['repair', 'feedback'] as Bound[])(
  "a %s's bound recheck passes on a read a moved commit dropped, which admits and binds nothing",
  async (bound, t) => {
    const p = await recheck(t);
    p.publish(dropped(p));
    assert.equal(await p.lost(undefined, undefined, bound), undefined);
    assert.equal(await p.reviews.owns(p.claim, p.source.pullRequest), false);
    assert.equal(await p.reviews.bind(p.source.pullRequest, []), undefined);
  },
);

test.for([
  [
    'closed',
    (p) => ({ ...p.source.pullRequest, state: 'CLOSED' }),
    {},
    'its pull request is no longer open',
  ],
  [
    'merged',
    (p) => ({ ...p.source.pullRequest, state: 'MERGED' }),
    {},
    'its pull request is no longer open',
  ],
  [
    'another pull request',
    (p) => ({ ...p.source.pullRequest, url: 'https://x.test/9' }),
    {},
    'the repository status shows another pull request for its branch',
  ],
  [
    'the same pull request under another project',
    (p) => p.source.pullRequest,
    { pullRequestProject: 'projects/other' },
    'its pull request was read under another project',
  ],
] as [
  string,
  (p: Recheck) => Repository['pullRequestDropped'],
  Partial<Repository>,
  string,
][])(
  'a bound recheck on a dropped read that answered %s refuses with that reason',
  async ([, answer, fields, reason], t) => {
    const p = await recheck(t);
    p.publish(dropped(p, { pullRequestDropped: answer(p), ...fields }));
    assert.equal(await p.lost(), reason);
  },
);

test('a bound recheck passes when its read is dropped while it reads the checked-out branch', async (t) => {
  const p = await recheck(t);
  const run = commands.runCommand;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options) => {
      if (command === 'git' && args.includes('symbolic-ref'))
        p.publish(dropped(p));

      return run(command, args, options);
    },
  );

  assert.equal(await p.lost(), undefined);
  assert.equal(p.a.coordination['repository']?.pullRequest, undefined);
});

test.for([
  [
    'kept',
    (p: Recheck, answer: PullRequest) => ({ ...p.bound, pullRequest: answer }),
  ],
  [
    'dropped',
    (p: Recheck, answer: PullRequest) =>
      dropped(p, { pullRequestDropped: answer }),
  ],
] as [string, (p: Recheck, answer: PullRequest) => Partial<Repository>][])(
  "a %s read with another base refuses a repair's bound recheck and not a feedback batch's",
  async ([, view], t) => {
    const p = await recheck(t);
    assert.notEqual(p.source.pullRequest.base, 'release');
    p.publish(view(p, { ...p.source.pullRequest, base: 'release' }));

    assert.equal(
      await p.lost(undefined, undefined, 'repair'),
      "its pull request's base changed",
    );

    assert.equal(await p.lost(undefined, undefined, 'feedback'), undefined);
  },
);
