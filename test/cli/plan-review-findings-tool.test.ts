import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Server } from 'node:net';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import { startReviewTool } from '../../src/cli/familiar-run.js';
import { createPlanReview } from '../../src/cli/plan-review.js';
import { findingsDelivery } from '../../src/core/review/review.js';
import {
  draft,
  finding,
  followUps,
  launch,
  model,
  planSha256,
} from '../fixtures/plan-review-launch.js';
import type { Runtime } from '../fixtures/plan-review-launch.js';
import { exists } from '../fixtures/within.js';

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const) {
  for (const fault of [
    'report-tool',
    'report-tool-retry',
    'report-tool-empty',
  ] as const) {
    test(`the ${runtime} reviewer's accepted findings call completes the review (${fault})`, async (t) => {
      const { checkout, outcome } = await launch(t, runtime, fault);

      assert.deepEqual(await outcome(0), {
        planSha256,
        runtime,
        model: model[runtime],
        status: 'completed',
        findings: [finding],
      });

      assert.deepEqual(await followUps(runtime, checkout), []);

      const replies = (
        await readFile(join(checkout, 'tool-replies.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).result);

      assert.deepEqual(
        replies.map((reply) => reply.isError === true),
        fault === 'report-tool-retry' ? [true, false] : [false],
      );

      assert.match(replies.at(-1).content[0].text, /^Recorded\./);
    });
  }
}

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const)
  test(`the ${runtime} reviewer's findings call that its own turn never confirmed leaves the fenced answer standing`, async (t) => {
    const { checkout, outcome } = await launch(t, runtime, 'report-tool-lost');

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime,
      model: model[runtime],
      status: 'completed',
      findings: [finding],
    });

    assert.deepEqual(await followUps(runtime, checkout), []);
  });

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const)
  test(`the ${runtime} reviewer keeps its confirmed findings call when a later call is recorded but its reply is lost`, async (t) => {
    const { outcome } = await launch(t, runtime, 'report-tool-lost-later');

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime,
      model: model[runtime],
      status: 'completed',
      findings: [finding],
    });
  });

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const)
  test(`the ${runtime} reviewer keeps a different acknowledged report over an identical resubmission whose reply is lost`, async (t) => {
    const { outcome } = await launch(t, runtime, 'report-tool-lost-duplicate');

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime,
      model: model[runtime],
      status: 'completed',
      findings: [{ ...finding, summary: 'a different report' }],
    });
  });

test('a Claude plan review launches with the findings tool as its only MCP server', async (t) => {
  const { checkout, outcome } = await launch(t, 'claude', 'report-tool');
  await outcome(0);

  const { argv } = JSON.parse(
    await readFile(join(checkout, 'launched.json'), 'utf8'),
  );

  const { mcpServers } = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(mcpServers), ['witch']);
  assert.match(mcpServers.witch.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.match(mcpServers.witch.headers.Authorization, /^Bearer \S+$/);
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.ok(argv.includes('mcp__witch__report_findings'));
});

test('a Codex plan review passes the MCP check with the findings server listed alone', async (t) => {
  const { outcome } = await launch(t, 'codex', 'report-tool-listed');

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [finding],
  });
});

test('a Codex plan review keeps a configured server named witch disabled and gives its findings tool the next free name', async (t) => {
  const { checkout, outcome } = await launch(
    t,
    'codex',
    'report-tool-collision',
  );

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [finding],
  });

  const { mcp_servers } = JSON.parse(
    await readFile(join(checkout, 'connect.json'), 'utf8'),
  ).params.config;

  assert.deepEqual(mcp_servers.witch, {
    command: 'configured',
    enabled: false,
  });

  assert.match(mcp_servers.witch_2.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal('command' in mcp_servers.witch_2, false);
  assert.deepEqual(await followUps('codex', checkout), []);
});

for (const fault of [
  'report-tool-extra',
  'report-tool-other-server',
  'report-tool-wrong-endpoint',
] as const)
  test(`a Codex plan review fails when its MCP listing holds more than the findings tool at its endpoint (${fault})`, async (t) => {
    const { outcome } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /Codex exposed MCP tools/);
  });

test('the Codex plan review prompt asks for the findings through the tool', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', 'drifted-keys');
  await outcome(0);

  const [first] = (await readFile(join(checkout, 'prompts.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { text: string }[]);

  assert.ok(first![0]!.text.includes(findingsDelivery));
});

test('a file reviewer whose loopback listener cannot bind starts without the findings tool, and an ordinary familiar never has one', async () => {
  const targets = { reviewTargets: ['a.md'] };
  const tool = await startReviewTool(undefined, targets);
  await tool?.close();
  assert.ok(tool);
  assert.equal(await startReviewTool(undefined, {}), undefined);

  const listen = vi
    .spyOn(Server.prototype, 'listen')
    .mockImplementation(function (this: Server) {
      queueMicrotask(() => this.emit('error', new Error('EPERM')));

      return this;
    });

  try {
    assert.equal(await startReviewTool(undefined, targets), undefined);
  } finally {
    listen.mockRestore();
  }
});

test('a Claude file reviewer whose terminal update Witch rejects still saves its accepted findings', async ({
  onTestFinished,
}) => {
  const call = {
    findings: [
      {
        file: 'plan.md',
        line: 1,
        blocking: true,
        summary: 'a',
        correction: 'b',
      },
    ],
  };

  const f = await claudeFamiliar(
    'success',
    async ({ action }) =>
      action.kind === 'familiar-register'
        ? {
            kind: 'familiar-registered',
            readOnlyReview: true,
            reviewTargets: ['plan.md'],
          }
        : action.kind === 'familiar-update' &&
            action.progress.status !== 'running'
          ? { kind: 'error', message: 'publish error' }
          : { kind: 'familiar-updated' },
    undefined,
    [],
    {
      files: {
        'review-reply.txt': 'The findings went through the tool.',
        'review-tool-calls.json': JSON.stringify([call]),
      },
    },
  );

  onTestFinished(f.close);
  assert.equal(await f.closed, 1, f.output().stderr);
  const saved = await readFile(join(f.root, 'report.txt'), 'utf8');
  assert.ok(saved.includes(JSON.stringify(call)), saved);
  assert.match(saved, /publish error/);
});

for (const numbered of [true, false]) {
  test(`the findings tool selects the advertised revision schema before preparation (numbered: ${numbered})`, async (t) => {
    const review = createPlanReview(
      'claude',
      {
        plan: 'plan.md',
        brief: 'brief.md',
        previous: 'earlier.md',
        ...(numbered && { findings: 'blockers.json' }),
        model: model.claude,
      },
      'control/familiars',
    );

    const tool = await startReviewTool(review, {});
    assert.ok(tool);
    t.onTestFinished(tool.close);

    const response = await fetch(tool.url, {
      method: 'POST',
      headers: {
        authorization: tool.authorization,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.tools[0].name, 'report_findings');

    assert.equal(
      result.tools[0].inputSchema.required.includes('verdicts'),
      numbered,
    );

    assert.equal(
      Object.hasOwn(result.tools[0].inputSchema.properties, 'verdicts'),
      numbered,
    );
  });
}

test('a revision completes using a verdict acknowledged by the findings tool', async (t) => {
  const verdicts = [
    {
      blocker: 1,
      verdict: 'resolved',
      evidence: 'Line 3 requires checking the bytes',
    },
  ];

  const { checkout, outcome } = await launch(
    t,
    'claude',
    undefined,
    undefined,
    {
      ...boundRevision(
        '# Review probe\n',
        JSON.stringify({
          findings: [
            { summary: 'No check', correction: 'Check the exact bytes' },
          ],
        }),
      ),
      answer: { findings: [] },
      tool: { findings: [finding], verdicts },
    },
  );

  assert.partialDeepStrictEqual(await outcome(0), {
    findings: [finding],
    verdicts,
  });

  assert.deepEqual(await followUps('claude', checkout), []);

  const reply = JSON.parse(
    (await readFile(join(checkout, 'tool-replies.jsonl'), 'utf8')).trim(),
  );

  assert.match(reply.result.content[0].text, /^Recorded\./);
});

const earlierDraft = '# Review probe\n\nSkip the check.\n';

const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');

const earlierSha256 = digest(earlierDraft);
const planId = 'f72ccd80-4d9f-450d-90d7-e440e494062f';

function boundRevision(
  previous: string,
  blockers?: string,
  round = 2,
  attempt = 1,
) {
  const bindings =
    blockers === undefined ? '' : ` findings-sha256=${digest(blockers)}`;

  return {
    previous,
    blockers,
    rounds: true as const,
    brief: `Review round ${round} plan=${planId} attempt=${attempt} previous-sha256=${digest(previous)}${bindings}\nThe brief requires this title.\n`,
  };
}

const numberedBlockers = JSON.stringify({
  findings: [
    {
      ...finding,
      summary: 'The check is missing',
      correction: 'Add the check.\n2. An example item\n```',
    },
    {
      summary: 'Rename the heading',
      correction: 'Use a new heading',
      declined: 'The brief requires this title',
    },
  ],
});

const addedFinding = {
  ...finding,
  line: 3,
  summary: 'The check needs an expected result',
};

const verdicts = [
  {
    blocker: 1,
    verdict: 'resolved',
    evidence: 'Line 3 now asks for the check',
  },
  {
    blocker: 2,
    verdict: 'declined',
    evidence: 'The brief requires this title',
  },
];

for (const rounds of [true, undefined] as const) {
  test(`a first-read receipt records its round when the host advertises support (${rounds})`, async (t) => {
    const { outcome } = await launch(t, 'codex', undefined, undefined, {
      brief: `Review round 1 plan=${planId} attempt=1\nUse only the authorized files.\n`,
      rounds,
    });

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime: 'codex',
      model: model.codex,
      status: 'completed',
      findings: [finding],
      ...(rounds && { round: 1, planId, attempt: 1 }),
    });
  });
}

async function revisionPrompt(
  runtime: Runtime,
  checkout: string,
): Promise<string> {
  if (runtime === 'claude')
    return JSON.parse(await readFile(join(checkout, 'launched.json'), 'utf8'))
      .prompt;

  if (runtime === 'codex')
    return JSON.parse(await readFile(join(checkout, 'prompt.json'), 'utf8'))
      .params.input[0].text;

  const requests = (
    await readFile(join(checkout, 'opencode-requests.jsonl'), 'utf8')
  )
    .trim()
    .split('\n');

  return JSON.parse(requests[2]!).body.text;
}

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const) {
  test(`${runtime} reviews a revision with numbered blockers and records which cited lines changed`, async (t) => {
    const { checkout, outcome, reviewInputs, root, updates } = await launch(
      t,
      runtime,
      undefined,
      undefined,
      {
        ...boundRevision(earlierDraft, numberedBlockers),
        answer: {
          findings: [finding, addedFinding, { ...finding, line: 0 }],
          verdicts: [verdicts[1], { ...verdicts[0], causeOnly: true }],
        },
      },
    );

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime,
      model: model[runtime],
      status: 'completed',
      round: 2,
      planId,
      attempt: 1,
      previousSha256: earlierSha256,
      findingsSha256: digest(numberedBlockers),
      findings: [
        finding,
        { ...addedFinding, revised: true },
        { ...finding, line: 0 },
      ],
      verdicts,
    });

    assert.partialDeepStrictEqual(reviewInputs(), {
      previous: join(root, 'earlier.md'),
      findings: join(root, 'blockers.json'),
    });

    assert.partialDeepStrictEqual(
      updates.find(({ reviewDigests }) => reviewDigests)?.reviewDigests,
      {
        previousSha256: earlierSha256,
        findingsSha256: digest(numberedBlockers),
      },
    );

    assert.deepEqual(await followUps(runtime, checkout), []);
    const prompt = await revisionPrompt(runtime, checkout);

    assert.match(
      prompt,
      /^Review the frozen plan draft below, which revises an earlier draft\./,
    );

    assert.match(
      prompt,
      /For each numbered blocker give exactly one verdict with evidence/,
    );

    assert.match(prompt, /introduces the defect or makes it worse/);

    assert.match(
      prompt,
      /"verdicts":\[\{"blocker":1,"verdict":"resolved","evidence":/,
    );

    assert.match(
      prompt,
      /Revision diff:\n```diff[\s\S]*\n-Skip the check\.\n\+Check exact bytes\.\n```/,
    );

    const list = /Numbered blockers:\n(`{3,})json\n([\s\S]*?)\n\1\n/.exec(
      prompt,
    );

    assert.ok(list);

    assert.deepEqual(JSON.parse(list[2]!), [
      {
        blocker: 1,
        summary: 'The check is missing',
        correction: 'Add the check.\n2. An example item\n```',
      },
      {
        blocker: 2,
        summary: 'Rename the heading',
        correction: 'Use a new heading',
        declined: 'The brief requires this title',
      },
    ]);

    assert.ok(prompt.endsWith(`Frozen plan draft:\n${draft}`));
  });
}

test('a revision missing a verdict completes after one resend naming the blocker count', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', undefined, undefined, {
    ...boundRevision(earlierDraft, numberedBlockers),
    answer: { findings: [finding], verdicts: [verdicts[0]] },
    resend: { findings: [], verdicts },
  });

  assert.partialDeepStrictEqual(await outcome(0), { findings: [], verdicts });
  const requests = await followUps('codex', checkout);
  assert.equal(requests.length, 1);

  assert.match(
    requests[0]!,
    /Include one verdict with evidence for each blocker from 1 to 2\./,
  );
});

test('a revision resends an unsupported decline and retains the corrected verdict', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', undefined, undefined, {
    ...boundRevision(earlierDraft, numberedBlockers),
    answer: {
      findings: [],
      verdicts: [{ ...verdicts[0], verdict: 'declined' }, verdicts[1]],
    },
    resend: { findings: [], verdicts },
  });

  assert.partialDeepStrictEqual(await outcome(0), { verdicts });
  const requests = await followUps('codex', checkout);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /Blocker 1 has no recorded decline reason/);
});

test('a revision without numbered blockers uses the plain findings report', async (t) => {
  const { checkout, outcome } = await launch(
    t,
    'claude',
    undefined,
    undefined,
    boundRevision(earlierDraft),
  );

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'claude',
    model: model.claude,
    status: 'completed',
    round: 2,
    planId,
    attempt: 1,
    previousSha256: earlierSha256,
    findings: [finding],
  });

  const prompt = await revisionPrompt('claude', checkout);
  assert.match(prompt, /Revision diff:\n```diff/);
  assert.match(prompt, /"findings":\[\{"file":"path"/);
  assert.doesNotMatch(prompt, /Numbered blockers:|"verdicts":/);
});

for (const [description, previous, blockers, reason] of [
  ['an identical earlier draft', draft, undefined, /matches the earlier draft/],
  [
    'a malformed blocker entry',
    earlierDraft,
    '{"findings":[{"summary":"   ","correction":"Add a check"}]}',
    /Invalid plan review findings:.*findings\.0\.summary/,
  ],
  [
    'an empty blocker list',
    earlierDraft,
    '{"findings":[]}',
    /Invalid plan review findings:.*findings/,
  ],
] as const) {
  test(`a revision with ${description} fails before launching the reviewer`, async (t) => {
    const { checkout, outcome } = await launch(
      t,
      'claude',
      undefined,
      undefined,
      boundRevision(previous, blockers),
    );

    assert.match((await outcome(1)).reason, reason);
    assert.equal(await exists(join(checkout, 'launched.json')), false);
  });
}

for (const [description, scenario, reason] of [
  [
    'changed earlier bytes',
    { ...boundRevision(earlierDraft), previous: earlierDraft + '\n' },
    /does not match previous-sha256/,
  ],
  [
    'changed blocker bytes',
    {
      ...boundRevision(earlierDraft, numberedBlockers),
      blockers: numberedBlockers + '\n',
    },
    /do not match findings-sha256/,
  ],
  [
    'a bound blocker list without the findings flag',
    { ...boundRevision(earlierDraft, numberedBlockers), blockers: undefined },
    /Use --review-findings and findings-sha256 together/,
  ],
  [
    'an older host',
    { ...boundRevision(earlierDraft), rounds: undefined },
    /host cannot accept revision reviews/,
  ],
] as const) {
  test(`a revision refuses ${description} before launching the reviewer`, async (t) => {
    const { checkout, outcome } = await launch(
      t,
      'claude',
      undefined,
      undefined,
      scenario,
    );

    assert.match((await outcome(1)).reason, reason);
    assert.equal(await exists(join(checkout, 'launched.json')), false);
  });
}

test('a same-draft return can take a full read and records the resumed attempt', async (t) => {
  const { brief, rounds } = boundRevision(earlierDraft, numberedBlockers, 3, 2);

  const { checkout, outcome } = await launch(t, 'codex', undefined, undefined, {
    brief,
    rounds,
  });

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    round: 3,
    planId,
    attempt: 2,
    findings: [finding],
  });

  assert.match(
    await revisionPrompt('codex', checkout),
    /^Review the complete frozen plan/,
  );
});
