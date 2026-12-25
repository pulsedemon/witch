import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Server } from 'node:net';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { claudeFamiliar } from '../fixtures/claude-familiar.js';
import { startReviewTool } from '../../src/cli/familiar-run.js';
import { findingsDelivery } from '../../src/core/review/review.js';
import {
  finding,
  followUps,
  launch,
  model,
  planSha256,
} from '../fixtures/plan-review-launch.js';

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
