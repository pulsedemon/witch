import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  admit,
  blockReviewBatch,
  feedbackStateSchema,
  observeReviews,
  reconcileReviews,
  retryable,
  reviewInstruction,
  reviewResultSchema,
} from '../../../src/core/review/feedback-receipts.js';
import type {
  ReviewBatch,
  ReviewResult,
} from '../../../src/core/review/feedback-receipts.js';
import {
  clearConversationContext,
  conversationRecordSchema,
} from '../../../src/core/state.js';
import { StateStore } from '../../../src/persistence/store.js';
import { renderReply, reviewSource } from '../../fixtures/github-reviews.js';
import { scratch } from '../../fixtures/scratch.js';

function fixture(body?: string) {
  const source = reviewSource();

  if (body) source.reviews[0]!.body = body;

  const state = observeReviews(undefined, source);

  const batch: ReviewBatch = {
    id: randomUUID(),
    claim: randomUUID(),
    owner: 'conversation',
    pullRequest: source.pullRequest,
    items: state.items.map(({ id, version }) => ({ id, version })),
    packet: '/scratch/review-input.json',
    result: '/scratch/review-result.json',
  };

  state.batch = batch;

  for (const item of state.items) item.status = 'attempted';

  const commit = 'b'.repeat(40);

  const response = {
    id: 'response-1',
    body: `fixed in https://github.com/team/project/commit/${commit}`,
    url: `${source.pullRequest.url}#discussion_r2`,
    author: { __typename: 'User', login: 'owner' },
    authorAssociation: 'OWNER',
    createdAt: '2026-10-30T23:01:00Z',
    updatedAt: '2026-10-30T23:01:00Z',
    state: 'SUBMITTED' as const,
    pullRequestReview: null,
  };

  source.threads[0]!.comments.push(response);

  const result: ReviewResult = {
    batch: batch.id,
    items: [
      {
        ...batch.items[0]!,
        disposition: 'covered',
        threads: ['thread-1'],
        reason: 'the summary repeats its inline finding',
      },
      { ...batch.items[1]!, disposition: 'fixed', reply: response.url, commit },
    ],
  };

  return { source, state, batch, result, response, commit };
}

test('a changed reply blocks only its receipt and retains an unrelated verified fix', async () => {
  const f = fixture();
  const review = f.source.reviews[0]!;

  const reply = {
    ...f.response,
    id: 'summary-reply',
    url: f.source.pullRequest.url + '#issuecomment-3',
    body: review.url,
  };

  f.source.comments.push(reply);

  f.result.items[0] = {
    ...f.batch.items[0]!,
    disposition: 'declined',
    reason: 'addressed separately',
    reply: reply.url,
  };

  const state = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    async (candidate) =>
      candidate.id === reply.id ? undefined : renderReply(candidate),
  );

  assert.equal(state.items[1]!.status, 'handled');
  assert.equal(retryable(state.items[0]!), true);
  assert.match(state.items[0]!.reason!, /reply changed or disappeared/);
});

test('a pushed fix and its thread reply cover a summary without another response', async () => {
  const f = fixture();

  const result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async (commit) => commit === 'b'.repeat(40),
    renderReply,
  );

  assert.deepEqual(
    result.items.map(({ id, status }) => [id, status]),
    [
      ['review-1', 'handled'],
      ['thread-1', 'handled'],
    ],
  );

  assert.equal(result.batch, undefined);
  assert.equal(f.state.items[0]!.status, 'attempted');
  assert.equal(result.items[1]!.receipts[0]!.disposition, 'fixed');
});

test('a summary claiming no open issues stays pending while it has its own inline finding', () => {
  const source = reviewSource();
  source.reviews[0]!.body = '**No open issues** 🎉';

  assert.deepEqual(
    observeReviews(undefined, source).items.map(({ id, status }) => [
      id,
      status,
    ]),
    [
      ['review-1', 'pending'],
      ['thread-1', 'pending'],
    ],
  );
});

test('a summary claiming no open issues stays pending while it lists a previously missed issue', () => {
  const source = reviewSource();
  source.threads = [];

  source.reviews[0]!.body = [
    '**No open issues** 🎉',
    '<details>',
    '<summary><strong>1 previously missed issue</strong></summary>',
    "In code that hasn't changed since last review",
    '`src/core/coordinator.ts:507`',
    'Schedule a follow-up stop pass for pauses received during an in-flight stop.',
    '</details>',
  ].join('\n\n');

  assert.equal(observeReviews(undefined, source).items[0]!.status, 'pending');
});

test('a summary with no open issues stays pending when its verdict asks for a closer look', () => {
  const observe = (verdict: string) => {
    const source = reviewSource();
    source.threads = [];

    source.reviews[0]!.body = [
      '<!-- ccr-overview-v2 -->',
      verdict,
      'A short paragraph explaining the verdict.',
      '**No open issues** 🎉',
    ].join('\n\n');

    return observeReviews(undefined, source).items[0]!;
  };

  const look = observe('### 🔵 Needs a closer look');
  assert.equal(look.status, 'pending');
  assert.deepEqual(look.receipts, []);
  const approval = observe('### 🟢 Approval recommended');
  assert.equal(approval.status, 'handled');
  assert.equal(approval.receipts[0]!.disposition, 'covered');
});

/** an overview with the given verdict and no inline threads, in an attempted batch awaiting reconciliation. */
function overview(verdict: string, reviewer?: string) {
  const source = reviewSource();
  source.threads = [];

  if (reviewer) {
    source.reviews[0]!.author = { __typename: 'User', login: reviewer };
    source.reviews[0]!.authorAssociation = 'MEMBER';
  }

  source.reviews[0]!.body = [
    '<!-- ccr-overview-v2 -->',
    verdict,
    'A timing-sensitive interaction may allow a turn against dirty notes.',
    '**No open issues** 🎉',
  ].join('\n\n');

  const state = observeReviews(undefined, source);
  const item = state.items[0]!;
  item.receipts = [];

  const batch: ReviewBatch = {
    id: randomUUID(),
    claim: randomUUID(),
    owner: 'conversation',
    pullRequest: source.pullRequest,
    items: admit(state, [item], source),
    packet: '/scratch/review-input.json',
    result: '/scratch/review-result.json',
  };

  state.batch = batch;
  item.status = 'attempted';

  const covered: ReviewResult = {
    batch: batch.id,
    items: [
      {
        id: item.id,
        version: item.version,
        disposition: 'covered',
        threads: [],
        reason: 'the summary has no findings',
      },
    ],
  };

  return { source, state, batch, covered };
}

test.each([
  {
    verdict: '### 🔵 Needs a closer look',
    by: 'Copilot',
    reviewer: undefined,
    status: 'blocked',
  },
  {
    verdict: '### 🟢 Approval recommended',
    by: 'Copilot',
    reviewer: undefined,
    status: 'handled',
  },
  {
    verdict: '### 🔵 Needs a closer look',
    by: 'a teammate',
    reviewer: 'teammate',
    status: 'handled',
  },
])(
  'a covered result for a "$verdict" summary from $by settles as $status',
  async ({ verdict, reviewer, status }) => {
    const f = overview(verdict, reviewer);

    const result = await reconcileReviews(
      f.state,
      f.batch,
      f.covered,
      f.source,
      async () => true,
      renderReply,
    );

    assert.equal(result.items[0]!.status, status);

    if (status === 'blocked')
      assert.equal(
        result.items[0]!.reason,
        'A closer-look verdict needs a reply on its concern.',
      );
  },
);

test.each([
  {
    verdict: '### 🔵 Needs a closer look',
    change: 'blanked',
    body: '',
    status: 'blocked',
  },
  {
    verdict: '### 🔵 Needs a closer look',
    change: 'edited',
    body: 'A different summary.',
    status: 'blocked',
  },
  {
    verdict: '### 🟢 Approval recommended',
    change: 'blanked',
    body: '',
    status: 'handled',
  },
  {
    verdict: '### 🟢 Approval recommended',
    change: 'edited',
    body: 'A different summary.',
    status: 'handled',
  },
])(
  'a covered "$verdict" summary settles as $status when its body is $change during reconciliation',
  async ({ verdict, body, status }) => {
    const f = overview(verdict);
    // the controller reconciles a batch reloaded from saved state
    const batch = feedbackStateSchema.parse(f.state).batch!;
    const original = f.source.reviews[0]!.body;
    f.source.reviews[0]!.body = body;

    const result = await reconcileReviews(
      observeReviews(f.state, f.source),
      batch,
      f.covered,
      f.source,
      async () => true,
      renderReply,
    );

    const receipt = result.items[0]!.receipts.find(
      ({ version }) => version === f.batch.items[0]!.version,
    )!;

    const submitted = f.covered.items[0]!;

    assert.deepEqual(
      receipt,
      status === 'handled'
        ? submitted
        : {
            id: submitted.id,
            version: submitted.version,
            disposition: 'blocked',
            reason: 'A closer-look verdict needs a reply on its concern.',
            retry: true,
          },
    );

    f.source.reviews[0]!.body = original;
    assert.equal(observeReviews(result, f.source).items[0]!.status, status);
  },
);

test.each([
  {
    body: undefined,
    reason: 'A closer-look verdict needs a reply on its concern.',
  },
  {
    body: '',
    reason:
      'The admitted summary is unavailable, so a closer-look verdict cannot be ruled out.',
  },
])(
  'a covered closer-look summary in a batch saved without the flag stays blocked: $reason',
  async ({ body, reason }) => {
    const f = overview('### 🔵 Needs a closer look');
    delete f.batch.items[0]!.closerLook;
    const original = f.source.reviews[0]!.body;

    if (body !== undefined) f.source.reviews[0]!.body = body;

    const result = await reconcileReviews(
      observeReviews(f.state, f.source),
      f.batch,
      f.covered,
      f.source,
      async () => true,
      renderReply,
    );

    assert.equal(result.items[0]!.reason, reason);
    f.source.reviews[0]!.body = original;
    assert.equal(observeReviews(result, f.source).items[0]!.status, 'blocked');
  },
);

test('a closer-look summary stays blocked when its covered disposition lists its settled thread', async () => {
  const f = fixture(
    [
      '<!-- ccr-overview-v2 -->',
      '### 🔵 Needs a closer look',
      'Check the retry deadline.',
    ].join('\n\n'),
  );

  f.batch.items = admit(f.state, f.state.items, f.source);
  assert.equal(f.batch.items[0]!.closerLook, true);

  const result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  const [summary, thread] = result.items;
  assert.equal(thread!.status, 'handled');
  assert.equal(summary!.status, 'blocked');

  assert.equal(
    summary!.reason,
    'A closer-look verdict needs a reply on its concern.',
  );
});

test('a declined closer-look concern settles through a pr comment linking its summary', async () => {
  const f = overview('### 🔵 Needs a closer look');

  const reply = {
    id: 'comment-reply',
    body: `declined: ${f.source.reviews[0]!.url} admission already waits for the run`,
    url: `${f.source.pullRequest.url}#issuecomment-1`,
    author: { __typename: 'User', login: 'owner' },
    authorAssociation: 'OWNER',
    createdAt: '2026-10-30T23:01:00Z',
    updatedAt: '2026-10-30T23:01:00Z',
  };

  f.source.comments.push(reply);

  const result = await reconcileReviews(
    f.state,
    f.batch,
    {
      batch: f.batch.id,
      items: [
        {
          ...f.batch.items[0]!,
          disposition: 'declined',
          reply: reply.url,
          reason: 'admission already waits for the native run',
        },
      ],
    },
    f.source,
    async () => true,
    renderReply,
  );

  assert.equal(result.items[0]!.status, 'handled');
  assert.equal(result.items[0]!.receipts[0]!.disposition, 'declined');
});

test('a handled finding stays handled through rereads, head updates and human replies', async () => {
  const f = fixture();

  const handled = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  f.source.pullRequest.commit = 'c'.repeat(40);
  f.source.threads[0]!.isResolved = true;

  f.source.threads[0]!.comments.push({
    ...f.response,
    id: 'response-2',
    body: 'checked again',
  });

  const observed = observeReviews(handled, f.source);

  assert.deepEqual(
    observed.items.map(({ status }) => status),
    ['handled', 'handled'],
  );

  assert.equal(observed.items[1]!.version, handled.items[1]!.version);
});

test.each(['edit', 'new comment'])(
  'new reviewer content queues work and retains the prior disposition: %s',
  async (kind) => {
    const f = fixture();

    const handled = await reconcileReviews(
      f.state,
      f.batch,
      f.result,
      f.source,
      async () => true,
      renderReply,
    );

    if (kind === 'edit')
      f.source.threads[0]!.comments[0]!.body =
        'The deadline check still runs too late.';
    else
      f.source.threads[0]!.comments.push({
        ...f.source.threads[0]!.comments[0]!,
        id: 'followup',
        body: 'Check the final response too.',
        author: { __typename: 'User', login: 'teammate' },
        authorAssociation: 'COLLABORATOR',
      });

    const observed = observeReviews(handled, f.source);
    assert.equal(observed.items[1]!.status, 'pending');
    assert.notEqual(observed.items[1]!.version, handled.items[1]!.version);
    assert.equal(observed.items[1]!.receipts[0]!.disposition, 'fixed');
  },
);

test('a result for an older content version cannot handle a finding edited during its turn', async () => {
  const f = fixture();
  f.source.threads[0]!.comments[0]!.body = 'New evidence after dispatch.';
  const changed = observeReviews(f.state, f.source);

  const result = await reconcileReviews(
    changed,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  assert.equal(result.items[1]!.status, 'pending');

  assert.equal(
    result.items[1]!.receipts[0]!.version,
    f.batch.items[1]!.version,
  );

  assert.equal(result.items[0]!.status, 'handled');
});

test.each([
  [true, 'handled'],
  [false, 'blocked'],
] as const)(
  'a repeated content version retains its verified disposition (pushed: %s)',
  async (pushed, expected) => {
    const f = fixture();

    const settled = await reconcileReviews(
      f.state,
      f.batch,
      f.result,
      f.source,
      async () => pushed,
      renderReply,
    );

    f.source.threads[0]!.comments[0]!.body = 'A revised finding.';
    const edited = observeReviews(settled, f.source);
    assert.equal(edited.items[1]!.status, 'pending');
    f.source.threads[0]!.comments[0]!.body = 'The retry crosses the deadline.';
    const repeated = observeReviews(edited, f.source);
    assert.equal(repeated.items[1]!.status, expected);
    assert.equal(repeated.items[1]!.receipts.length, 1);

    if (!pushed) assert.match(repeated.items[1]!.reason!, /not on the remote/);
  },
);

test.each([
  'not pushed',
  'no commit link',
  'wrong author',
  'wrong thread',
  'review response',
])('an unverifiable fix remains blocked: %s', async (kind) => {
  const f = fixture();

  if (kind === 'no commit link') f.response.body = 'fixed';

  if (kind === 'wrong author') f.response.author.login = 'someone-else';

  if (kind === 'wrong thread') {
    f.source.threads[0]!.comments.pop();
    f.source.comments.push(f.response);
  }

  if (kind === 'review response') {
    f.source.threads[0]!.comments.pop();
    f.response.url = `${f.source.pullRequest.url}#pullrequestreview-2`;

    f.result.items[1] = {
      ...f.batch.items[1]!,
      disposition: 'fixed',
      reply: f.response.url,
      commit: f.commit,
    };

    f.source.reviews.push({ ...f.source.reviews[0]!, ...f.response });
  }

  const result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => kind !== 'not pushed',
    renderReply,
  );

  assert.deepEqual(
    result.items.map(({ status }) => status),
    ['blocked', 'blocked'],
  );

  assert.ok(result.items[1]!.reason);
});

test('an existing thread response can be acknowledged without another post', async () => {
  const f = fixture();

  f.result.items[1] = {
    ...f.batch.items[1]!,
    disposition: 'already-addressed',
    reply: f.response.url,
    reason: 'the pushed code and earlier reply already address it',
  };

  const result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => {
      throw new Error('no new fix');
    },
    renderReply,
  );

  assert.equal(result.items[1]!.status, 'handled');
  assert.equal(result.items[1]!.receipts[0]!.disposition, 'already-addressed');
});

test('a reply settles a finding only when it links every issue its disposition records', async () => {
  const f = fixture();
  // GitHub links a URL glued to text, and an autolink inside bold text
  const glued = 'https://github.com/team/project/issues/70';
  const bold = 'https://github.com/team/project/issues/71';
  const markdown = 'https://github.com/team/project/issues/72';
  const unlinked = 'https://github.com/team/project/issues/8';
  // these appear only as the prefix of a longer path, inside another link's destination, as another link's label, in code or in an image's alt text
  const prefixed = 'https://github.com/team/project/issues/7';
  const nested = 'https://github.com/team/project/issues/9';
  const label = 'https://github.com/team/project/issues/10';
  const code = 'https://github.com/team/project/issues/11';
  const alt = 'https://github.com/team/project/issues/13';
  f.response.body += ` and the rest is in fixed:${glued}, **${bold}**, [#72](${markdown}), ${glued}abc, [a search](https://example.com/?u=${nested}), [${label}](https://example.com), \`${code}\` and ![see [the issue](${alt})](image.png).`;

  for (const [issues, status] of [
    [[glued, bold, markdown], 'handled'],
    [[glued, unlinked], 'blocked'],
    [[prefixed], 'blocked'],
    [[alt], 'blocked'],
    [[nested], 'blocked'],
    [[label], 'blocked'],
    [[code], 'blocked'],
  ] as const) {
    const result = await reconcileReviews(
      structuredClone(f.state),
      f.batch,
      {
        ...f.result,
        items: [
          f.result.items[0]!,
          {
            ...f.batch.items[1]!,
            disposition: 'fixed',
            reply: f.response.url,
            commit: f.commit,
            issues: [...issues],
          },
        ],
      },
      f.source,
      async () => true,
      renderReply,
    );

    assert.equal(result.items[1]!.status, status, issues.join(' '));
  }
});

test('a fix receipt requires an anchor in the rendered reply', async () => {
  const f = fixture();
  const anchor = `<a href="https://github.com/team/project/commit/${f.commit}">fix</a>`;

  for (const [html, expected] of [
    [`<?note ${anchor} ?>`, 'blocked'],
    [`<svg><![CDATA[${anchor}]]></svg>`, 'blocked'],
    [anchor, 'handled'],
  ] as const) {
    const result = await reconcileReviews(
      structuredClone(f.state),
      f.batch,
      f.result,
      f.source,
      async () => true,
      async () => html,
    );

    assert.equal(result.items[1]!.status, expected);
  }
});

test('a reply url whose anchor names no reply blocks instead of waiting to appear', async () => {
  const reply = async (url: string) => {
    const f = fixture();

    f.result.items[0] = {
      ...f.batch.items[0]!,
      disposition: 'declined',
      reply: url,
      reason: 'current code already guards this path',
    };

    return reconcileReviews(
      f.state,
      f.batch,
      f.result,
      f.source,
      async () => true,
      renderReply,
    );
  };

  const pr = fixture().source.pullRequest.url;
  const pending = await reply(`${pr}#issuecomment-9`);
  assert.equal(pending.batch?.verifying, true);
  assert.equal(pending.items[0]!.status, 'attempted');

  for (const anchor of ['#', '#conversation']) {
    const unnamed = await reply(`${pr}${anchor}`);
    assert.equal(unnamed.batch, undefined);
    assert.equal(unnamed.items[0]!.status, 'blocked');
  }
});

test('only a review summary can be marked covered', async () => {
  const f = fixture();
  const thread = f.batch.items[1]!;

  // a block that needs the user must not stop the turn from correcting its disposition
  f.state.items.find(({ id }) => id === thread.id)!.receipts = [
    { ...thread, disposition: 'blocked', reason: 'needs a product decision' },
  ];

  f.result.items[1] = {
    ...thread,
    disposition: 'covered',
    threads: [thread.id],
    reason: 'repeats another finding',
  };

  const result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  assert.equal(result.items[1]!.status, 'blocked');
  assert.equal(result.items[1]!.reason, "A thread can't be marked covered.");

  assert.deepEqual(result.items[1]!.receipts.at(-1), {
    ...thread,
    disposition: 'blocked',
    reason: "A thread can't be marked covered.",
    retry: true,
  });
});

test('a summary response must link its own source, even when the reply is on the same PR', async () => {
  const f = fixture();

  const top = {
    ...f.response,
    url: `${f.source.pullRequest.url}#issuecomment-1`,
    body: 'see another review',
  };

  f.source.comments.push(top);

  f.result.items[0] = {
    ...f.batch.items[0]!,
    disposition: 'declined',
    reply: top.url,
    reason: 'current code already guards this path',
  };

  let result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  assert.equal(result.items[0]!.status, 'blocked');
  top.body = `declined: ${f.source.reviews[0]!.url} is already guarded`;

  result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  assert.equal(result.items[0]!.status, 'handled');
});

test.each([
  { login: 'owner', status: 'handled' },
  { login: 'someone-else', status: 'blocked' },
])(
  'a submitted review response by $login settles as $status',
  async ({ login, status }) => {
    const f = fixture();

    const response = {
      ...f.source.reviews[0]!,
      id: 'response-review',
      body: `acknowledged: ${f.source.reviews[0]!.url}`,
      url: `${f.source.pullRequest.url}#pullrequestreview-2`,
      author: { __typename: 'User', login },
    };

    f.source.reviews.push(response);

    f.result.items[0] = {
      ...f.batch.items[0]!,
      disposition: 'acknowledged',
      reply: response.url,
      reason: 'the summary has a submitted review response',
    };

    const result = await reconcileReviews(
      f.state,
      f.batch,
      f.result,
      f.source,
      async () => true,
      renderReply,
    );

    assert.equal(result.items[0]!.status, status);

    assert.equal(
      result.items[0]!.receipts[0]!.disposition,
      status === 'handled' ? 'acknowledged' : 'blocked',
    );

    assert.equal(result.batch, undefined);
  },
);

test.each(['another batch', 'unknown item', 'duplicate item'])(
  'foreign or ambiguous results refuse settlement: %s',
  async (kind) => {
    const f = fixture();

    if (kind === 'another batch') f.result.batch = randomUUID();

    if (kind === 'unknown item') f.result.items[0]!.id = 'unrelated';

    if (kind === 'duplicate item') f.result.items.push(f.result.items[1]!);

    await assert.rejects(
      reconcileReviews(
        f.state,
        f.batch,
        f.result,
        f.source,
        async () => true,
        renderReply,
      ),
      /another batch|duplicate or unknown/,
    );

    assert.ok(f.state.items.every(({ status }) => status === 'attempted'));
  },
);

test('partial results retain missing findings as visible blockers', async () => {
  const f = fixture();
  f.result.items = [f.result.items[1]!];

  const result = await reconcileReviews(
    f.state,
    f.batch,
    f.result,
    f.source,
    async () => true,
    renderReply,
  );

  assert.deepEqual(
    result.items.map(({ status }) => status),
    ['blocked', 'handled'],
  );

  assert.match(result.items[0]!.reason!, /did not return/);
  assert.equal(result.items[0]!.receipts[0]!.disposition, 'blocked');
  f.source.reviews[0]!.body = 'A revised summary.';
  const edited = observeReviews(result, f.source);
  f.source.reviews[0]!.body = reviewSource().reviews[0]!.body;
  assert.equal(observeReviews(edited, f.source).items[0]!.status, 'blocked');
});

test('an omitted disposition retains its admitted version when the finding changes mid-turn', async () => {
  const f = fixture();
  const original = f.source.threads[0]!.comments[0]!.body;
  f.source.threads[0]!.comments[0]!.body = 'Edited during the review turn.';
  const edited = observeReviews(f.state, f.source);

  const settled = await reconcileReviews(
    edited,
    f.batch,
    { batch: f.batch.id, items: [] },
    f.source,
    async () => true,
    renderReply,
  );

  assert.equal(settled.items[1]!.status, 'pending');

  assert.equal(
    settled.items[1]!.receipts[0]!.version,
    f.batch.items[1]!.version,
  );

  assert.equal(settled.items[1]!.receipts[0]!.disposition, 'blocked');
  f.source.threads[0]!.comments[0]!.body = original;
  const restored = observeReviews(settled, f.source);
  assert.equal(restored.items[1]!.status, 'blocked');
  assert.match(restored.items[1]!.reason!, /did not return/);
});

test('an interrupted batch retains its identity and does not consume later feedback', () => {
  const f = fixture();

  f.source.comments.push({
    ...f.source.threads[0]!.comments[0]!,
    id: 'late-comment',
  });

  const result = blockReviewBatch(
    observeReviews(f.state, f.source),
    'interrupted',
  );

  assert.equal(result.batch?.id, f.batch.id);

  assert.equal(
    result.items.find(({ id }) => id === 'late-comment')!.status,
    'pending',
  );

  assert.equal(
    result.items.find(({ id }) => id === 'thread-1')!.status,
    'blocked',
  );
});

test('reopen and context clear retain receipts from legacy single-PR records', async (t) => {
  const root = await scratch('witch-review-record-');
  const store = await StateStore.open(root);
  const f = fixture();

  const record = conversationRecordSchema.parse({
    id: 'review-owner',
    title: 'review',
    cwd: '/checkout',
    agent: 'codex',
    sessions: {},
    createdAt: '2026-10-30T00:00:00Z',
  });

  assert.equal(record.copilotReviews, undefined);
  const files = await store.create(record);
  t.onTestFinished(() => files.close());

  record.copilotReviews = [
    await reconcileReviews(
      f.state,
      f.batch,
      f.result,
      f.source,
      async () => true,
      renderReply,
    ),
  ];

  clearConversationContext(record);
  await files.save(record);
  await files.close();

  await writeFile(
    join(root, 'conversations', record.id, 'state.json'),
    JSON.stringify(
      { ...record, copilotReviews: record.copilotReviews![0] },
      (key, value: unknown) => (key === 'present' ? undefined : value),
    ),
  );

  const reopened = await store.claim(record.id);
  t.onTestFinished(() => reopened.close());

  assert.deepEqual(
    reopened.record.copilotReviews![0]!.items.map(({ status }) => status),
    ['handled', 'handled'],
  );

  assert.ok(
    reopened.record.copilotReviews![0]!.items.every(({ present }) => present),
  );

  assert.equal(reopened.record.sessions.codex!.hasHistory, false);
});

test('blocked receipts with blank errors survive save and reopen', async (t) => {
  const root = await scratch('witch-blank-review-error-');
  const store = await StateStore.open(root);

  for (const error of ['', ' \n']) {
    const f = fixture();
    const id = randomUUID();
    f.batch.owner = id;
    f.state.claim = f.batch.claim;

    const record = conversationRecordSchema.parse({
      id,
      title: 'review',
      cwd: root,
      agent: 'codex',
      sessions: {},
      createdAt: '2026-10-30T00:00:00Z',
    });

    const files = await store.create(record);
    t.onTestFinished(() => files.close());
    record.copilotReviews = [blockReviewBatch(f.state, error)];
    await files.save(record);
    await files.close();
    const reopened = await store.claim(id);
    t.onTestFinished(() => reopened.close());
    const saved = reopened.record.copilotReviews![0]!;
    assert.ok(saved.batch!.reason!.trim());
    assert.equal(saved.items.length, 2);

    assert.ok(
      saved.items.every(
        ({ status, receipts }) =>
          status === 'blocked' &&
          receipts.some(
            (receipt) =>
              receipt.disposition === 'blocked' && !!receipt.reason.trim(),
          ),
      ),
    );

    await reopened.close();
  }
});

test('the result schema and instruction keep source bodies out of native input', () => {
  const f = fixture();
  assert.ok(reviewResultSchema.safeParse(f.result).success);

  assert.equal(
    reviewResultSchema.safeParse({
      batch: f.batch.id,
      items: [
        { ...f.batch.items[0], disposition: 'fixed', reply: f.response.url },
      ],
    }).success,
    false,
  );

  const prompt = reviewInstruction(f.batch);
  assert.ok(prompt.includes(f.batch.packet));
  assert.ok(prompt.includes(f.batch.result));

  assert.match(
    prompt,
    /verdict reads "Needs a closer look" is a finding in itself[^.]*: check the concern[^.]*\. Never mark it covered\./,
  );

  assert.match(
    prompt,
    /fix it or decline it with the evidence, replying in a pr comment that links the review\./,
  );

  assert.match(
    prompt,
    /check the concern its verdict states against the current code/,
  );

  assert.ok(!prompt.includes(f.source.reviews[0]!.body));
  assert.ok(!prompt.includes(f.source.threads[0]!.comments[0]!.body));
});

test('the instruction defers the push and result to the outcome of a required /review', () => {
  const prompt = reviewInstruction(fixture().batch);

  for (const direction of [
    /When the push review rule needs a \/review first, request it and end this turn without writing the result file\./,
    /from the turn that holds the outcome, re-check that the pull request is open, its branch is checked out and your claim still holds it, and push, reply and write the result there\./,
    /A refused or incomplete review records the affected findings as blocked, unless a Witch-authored instruction continues it after a usage refusal in its correction turn\./,
  ])
    assert.match(prompt, direction);
});

test('the instruction hands undone finding work to issues and resolves only settled threads', () => {
  const prompt = reviewInstruction(fixture().batch);

  for (const direction of [
    /Fix valid findings, verify them, and commit and push before replying with the full commit link\. A finding that fails this bar is not valid: A finding must show that the reviewed text would mislead or slow a reader[^\n]* is not a finding\. Decline it in one line and hand nothing from it to an issue, even when it names remaining work outside this pull request\./,
    /A summary containing only its inline findings is covered by those thread dispositions, naming the summary's inline thread ids from the packet in threads; a summary with no findings needs only a covered disposition, a reason and an empty threads array\./,
    /When a declined, acknowledged or partly fixed finding names concrete remaining work outside this pull request that meets the filing threshold in the issue workflow, hand it to an issue/,
    /search open and closed issues before creating one/,
    /Link every issue in the reply and record them as the issues of that thread's one disposition, which is fixed, declined or acknowledged when it hands work off, since the other dispositions have no issues field; omit the field when nothing was handed off, recording a partly fixed finding as fixed\. Explain remaining work below the threshold in the reply\. A thread stays open while below-threshold work in it is neither fixed nor handed to an issue the user asked for\./,
    /File it in the pull request's repository, or in pulsedemon\/witch [^.]*defect of Witch itself\./,
    /Comment the remaining work on a reused issue that doesn't already record it\./,
    /needs no separate user confirmation/,
    /Link every issue in the reply and record them as the issues of that thread's one disposition/,
    /Resolve a thread only when every finding in it was fixed, already addressed or handed to issues[^.]*before writing the result file, using GitHub's resolveReviewThread mutation/,
    /Just before resolving, re-read the thread[^.]*leave it open if a finding isn't among those posts/,
    /reopen it with unresolveReviewThread/,
    /can't be completed or confirmed, record the finding blocked naming the failed step, leave its thread open/,
    /only create, comment on or reopen these issues and resolve or reopen these threads/,
    /When a required issue search, creation, comment or reopening, or a thread mutation, can't be completed or confirmed, record the finding blocked/,
    /Add "retry": true to a blocked disposition when the step that failed[^.]*may succeed on a later attempt without new authorization or a decision/,
    /Leave it out when the finding needs new authorization, a product decision or anything else from the user, and record such a finding as blocked rather than leaving it out of the result\./,
  ])
    assert.match(prompt, direction);
});

test.each(['fixed', 'declined', 'acknowledged'] as const)(
  'the %s disposition keeps the issues it hands work to',
  (disposition) => {
    const f = fixture();

    const issues = [
      'https://github.com/team/project/issues/12',
      'https://github.com/pulsedemon/witch/issues/345',
    ];

    const entry = {
      ...f.batch.items[1]!,
      disposition,
      reply: f.response.url,
      ...(disposition === 'fixed' ? { commit: f.commit } : { reason: 'later' }),
    };

    const parse = (value: unknown) =>
      reviewResultSchema.safeParse({
        batch: f.batch.id,
        items: [{ ...entry, issues: value }],
      });

    assert.deepEqual(parse(issues).data?.items[0], { ...entry, issues });

    for (const refused of [
      [],
      ['https://github.com/team/project/pull/12'],
      [`https://github.com/team/project/commit/${f.commit}`],
    ])
      assert.equal(parse(refused).success, false);

    const saved = feedbackStateSchema.parse({
      ...f.state,
      items: f.state.items.map((item) =>
        item.id === entry.id
          ? { ...item, receipts: [{ ...entry, issues }] }
          : item,
      ),
    });

    assert.deepEqual(
      saved.items.find(({ id }) => id === entry.id)?.receipts[0],
      { ...entry, issues },
    );
  },
);

for (const disposition of ['handled', 'blocked']) {
  test(`temporarily absent review bodies preserve their ${disposition} receipts`, async () => {
    const f = fixture();

    const result =
      disposition === 'handled'
        ? f.result
        : {
            batch: f.batch.id,
            items: f.batch.items.map((item) => ({
              ...item,
              disposition: 'blocked' as const,
              reason: 'Needs authorization.',
            })),
          };

    const settled = await reconcileReviews(
      f.state,
      f.batch,
      result,
      f.source,
      async () => true,
      renderReply,
    );

    const before = settled.items.find(({ id }) => id === 'review-1')!;
    const body = f.source.reviews[0]!.body;
    f.source.reviews[0]!.body = '';
    const absent = observeReviews(settled, f.source);

    assert.equal(
      absent.items.find(({ id }) => id === 'review-1')!.present,
      false,
    );

    f.source.reviews[0]!.body = body;

    const restored = observeReviews(absent, f.source).items.find(
      ({ id }) => id === 'review-1',
    )!;

    assert.deepEqual(restored, before);
  });
}

test('an omitted thread retains its attempted version and batch for reconciliation', () => {
  const f = fixture();
  const threads = f.source.threads;
  f.source.threads = [];
  const absent = observeReviews(f.state, f.source);
  const item = absent.items.find(({ id }) => id === 'thread-1')!;
  assert.equal(item.present, false);
  assert.equal(item.status, 'attempted');
  assert.equal(absent.batch!.id, f.batch.id);
  f.source.threads = threads;
  const restored = observeReviews(absent, f.source);

  assert.deepEqual(
    restored.items.find(({ id }) => id === 'thread-1'),
    f.state.items.find(({ id }) => id === 'thread-1'),
  );

  assert.equal(restored.batch!.id, f.batch.id);
});

test.each([
  { case: 'an omitted disposition', retry: true },
  { case: 'a reply outside the pull request', retry: true },
  { case: 'a fix commit missing from the remote head', retry: true },
  { case: 'an agent block without the marker', retry: false },
  { case: 'an agent block with the marker', retry: true },
])(
  '$case blocks the thread with retry $retry',
  async ({ case: name, retry }) => {
    const f = fixture();
    const [, fixed] = f.result.items;
    const thread = f.batch.items[1]!;

    const items: ReviewResult['items'] = {
      'an omitted disposition': [],
      'a reply outside the pull request': [
        { ...fixed!, reply: 'https://github.com/team/project/pull/99#r1' },
      ] as ReviewResult['items'],
      'a fix commit missing from the remote head': [fixed!],
      'an agent block without the marker': [
        {
          ...thread,
          disposition: 'blocked' as const,
          reason: 'Needs a decision.',
        },
      ],
      'an agent block with the marker': [
        {
          ...thread,
          disposition: 'blocked' as const,
          reason: 'The reply post failed.',
          retry: true,
        },
      ],
    }[name]!;

    const result = await reconcileReviews(
      f.state,
      f.batch,
      { batch: f.batch.id, items },
      f.source,
      async () => name !== 'a fix commit missing from the remote head',
      renderReply,
    );

    const item = result.items.find(({ id }) => id === 'thread-1')!;
    assert.equal(item.status, 'blocked');
    assert.equal(retryable(item), retry);
    assert.equal('retry' in item.receipts.at(-1)!, retry);
  },
);

/** a summary with its inline thread admitted, plus a second thread resolved before the batch. */
function linkedSummary() {
  const source = reviewSource();
  const resolved = structuredClone(source.threads[0]!);
  resolved.id = 'thread-2';
  resolved.isResolved = true;
  resolved.comments[0]!.id = 'comment-2';
  resolved.comments[0]!.url = `${source.pullRequest.url}#discussion_r3`;
  resolved.comments[0]!.body = 'The timeout is unbounded.';
  source.threads.push(resolved);
  const state = observeReviews(undefined, source);
  const admitted = state.items.filter(({ id }) => id !== 'thread-2');

  const batch: ReviewBatch = {
    id: randomUUID(),
    claim: randomUUID(),
    owner: 'conversation',
    pullRequest: source.pullRequest,
    items: admit(state, admitted, source),
    packet: '/scratch/review-input.json',
    result: '/scratch/review-result.json',
  };

  state.batch = batch;

  for (const item of admitted) item.status = 'attempted';

  const [summary, thread] = batch.items;

  const covered = {
    ...summary!,
    disposition: 'covered' as const,
    threads: ['thread-1'],
    reason: 'the inline finding covers the summary',
  };

  const blocked = (retry: boolean) => ({
    ...thread!,
    disposition: 'blocked' as const,
    reason: retry ? 'The reply post failed.' : 'Needs new authorization.',
    ...(retry ? { retry } : {}),
  });

  /** gives a thread an earlier block that a prompt can't retry. */
  const held = (id: string) => {
    const item = state.items.find((candidate) => candidate.id === id)!;
    item.status = 'blocked';
    item.reason = 'Needs new authorization.';

    item.receipts.push({
      id,
      version: item.version,
      disposition: 'blocked',
      reason: 'Needs new authorization.',
    });
  };

  return { source, state, batch, covered, blocked, held };
}

test.each([
  { case: 'its thread needs authorization', retry: false },
  { case: 'its thread failed a step', retry: true },
  { case: 'only an exempt resolved link needs authorization', retry: true },
  {
    case: 'only an exempt resolved link it lists needs authorization',
    retry: true,
  },
  { case: 'a thread entry claiming covered follows it', retry: true },
])(
  'a covered summary gets retry $retry when $case',
  async ({ case: name, retry }) => {
    const f = linkedSummary();

    const items: ReviewResult['items'] =
      name === 'its thread needs authorization'
        ? [f.covered, f.blocked(false)]
        : name === 'a thread entry claiming covered follows it'
          ? [
              f.covered,
              {
                ...f.batch.items[1]!,
                disposition: 'covered',
                threads: [],
                reason: 'the summary covers it',
              },
            ]
          : [f.covered, f.blocked(true)];

    if (name.startsWith('only an exempt resolved link')) f.held('thread-2');

    if (name === 'only an exempt resolved link it lists needs authorization')
      f.covered.threads.push('thread-2');

    // the thread's earlier receipt is stale once its own entry settles
    if (name === 'a thread entry claiming covered follows it')
      f.held('thread-1');

    const result = await reconcileReviews(
      f.state,
      f.batch,
      { batch: f.batch.id, items },
      f.source,
      async () => true,
      renderReply,
    );

    const summary = result.items.find(({ id }) => id === 'review-1')!;

    assert.equal(
      summary.reason,
      'The review summary still has findings without verified dispositions.',
    );

    assert.equal(retryable(summary), retry);
  },
);
