import assert from 'node:assert/strict';
import { closeSync, openSync } from 'node:fs';
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { findingsDelivery } from '../../src/core/review/review.js';
import * as json from '../../src/persistence/json.js';
import {
  assertTerminalAnswer,
  draft,
  finding,
  followUps,
  launch,
  model,
  planSha256,
} from '../fixtures/plan-review-launch.js';
import { releaseClaude } from '../fixtures/claude-familiar.js';
import { scratch } from '../fixtures/scratch.js';
import { exists, within, written } from '../fixtures/within.js';

const signaled = (path: string, signal: AbortSignal) =>
  written(path, async () => (await readFile(path)).length > 0, signal);

test('an opencode usage write failure preserves the settled review receipt', async (t) => {
  const { errors, receipt, outcome, stdout, updates } = await launch(
    t,
    'opencode',
    'reject-usage',
  );

  const stderr = await errors(0);
  const saved = await readFile(receipt, 'utf8');

  assert.ok(
    stderr.includes(`usage write refused after ${JSON.stringify(saved)}`),
    stderr,
  );

  const staged = updates.at(-1);
  assert.equal(staged?.status, 'completed');
  assert.equal(staged.report, saved);

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'opencode',
    model: model.opencode,
    status: 'completed',
    findings: [finding],
  });

  assert.equal(
    stdout()
      .split('\n')
      .findLast((line) => line.startsWith('{')),
    saved,
  );
});

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const) {
  test(`${runtime} reviews the frozen draft with read-only settings and reports validated findings`, async (t) => {
    const { checkout, outcome, receipt, stdout, root } = await launch(
      t,
      runtime,
    );

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime,
      model: model[runtime],
      status: 'completed',
      findings: [finding],
    });

    const terminal = stdout()
      .split('\n')
      .findLast((line) => line.startsWith('{'));

    assert.equal(terminal, await readFile(receipt, 'utf8'));
    assert.deepEqual(await followUps(runtime, checkout), []);

    const launched = () =>
      readFile(join(checkout, 'launched.json'), 'utf8').then(JSON.parse);

    let prompt: string;

    if (runtime === 'claude') {
      const { argv, prompt: sent } = await launched();
      assert.equal(argv[argv.indexOf('--model') + 1], model[runtime]);
      assert.equal(argv[argv.indexOf('--effort') + 1], 'medium');
      assert.ok(argv.includes('--strict-mcp-config'));
      assert.ok(argv.includes('dontAsk'));
      const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
      const control = await realpath(join(root, 'control'));

      assert.deepEqual(settings.permissions.deny, [
        `Read(/${control})`,
        `Read(/${control}/**)`,
      ]);

      assert.deepEqual(
        argv.slice(argv.indexOf('--tools') + 1, argv.indexOf('--allowedTools')),
        ['Read', 'Grep', 'Glob'],
      );

      prompt = sent;
    } else if (runtime === 'codex') {
      const { argv } = await launched();
      assert.ok(argv.includes(`model="${model[runtime]}"`));
      assert.ok(argv.includes('model_reasoning_effort="medium"'));
      assert.ok(argv.includes('sandbox_mode="read-only"'));
      assert.ok(argv.includes('approval_policy="never"'));
      assert.ok(argv.includes('skills.include_instructions=false'));
      assert.ok(argv.includes('features.hooks=false'));
      assert.ok(argv.includes('notify=[]'));

      const { params } = JSON.parse(
        await readFile(join(checkout, 'connect.json'), 'utf8'),
      );

      const profile = params.config.permissions[params.permissions];
      assert.equal(profile.extends, ':read-only');
      assert.equal(profile.network.enabled, false);
      assert.equal(params.approvalPolicy, 'never');

      assert.deepEqual(profile.filesystem, {
        [await realpath(join(root, 'control'))]: { '.': 'deny' },
      });

      const turn = JSON.parse(
        await readFile(join(checkout, 'prompt.json'), 'utf8'),
      );

      prompt = turn.params.input[0].text;

      // the lean startup listing comes before thread/start; plan reviews skip the post-connect one
      await assert.rejects(access(join(checkout, 'skills-after-start.json')), {
        code: 'ENOENT',
      });
    } else {
      const served = (
        await readFile(join(checkout, 'opencode-requests.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      assert.deepEqual(served[1].body, {
        model:
          runtime === 'local'
            ? { id: model.local, providerID: 'lmstudio' }
            : {
                id: model.opencode,
                providerID: 'openrouter',
                variant: 'high',
              },
      });

      const { env } = JSON.parse(
        await readFile(join(checkout, 'opencode-launch.json'), 'utf8'),
      );

      if (runtime === 'local') {
        assert.equal(env.OPENROUTER_API_KEY, undefined);

        assert.deepEqual(
          (await readFile(join(checkout, 'studio-calls'), 'utf8'))
            .trim()
            .split('\n'),
          ['GET /api/v1/models', 'GET /api/v1/models'],
        );
      }

      assert.deepEqual(
        JSON.parse(env.OPENCODE_CONFIG_CONTENT).agents.witch.permissions.map(
          ({ action, effect }: { action: string; effect: string }) =>
            `${effect} ${action}`,
        ),
        [
          'deny *',
          'allow read',
          'allow grep',
          'allow glob',
          'allow witch_report_findings',
        ],
      );

      prompt = served[2].body.text;
    }

    assert.match(prompt, /Use only the authorized files/);
    assert.equal(prompt.split('Frozen plan draft:\n')[1], draft);

    assert.match(
      prompt,
      /asks the user for a decision.*\nA finding must show that the reviewed text would mislead or slow a reader.* is not a finding\.\nMark a finding blocking only when the plan, carried out as written, would act wrongly, miss a requirement of the request or get stuck\.\nA blocking scenario must be reachable on its own\. One that needs two or more independent failures to coincide is not blocking unless the request requires handling that combination; otherwise report it as non-blocking if at all\..*\nWhen an operation fails, .* the outcome the current code gives the same class of failure is not blocking, unless the request asks to change that outcome\. A plan that makes a supported path fail during normal operation stays eligible\.\nWhen the plan changes a shared default, helper or contract .* report one finding that names every affected caller you verified and recommends narrowing the change .* applied to the worst verified caller\.\nDetails an implementer .* are not blocking unless the plan prescribes them wrongly\.\nA gap in how the plan's verification is run, such as its environment, isolation, setup or what counts as a conclusive run, is not blocking unless following the plan as written would damage user state or let the check pass without testing what it claims\.\nHow a plan selects and aggregates its verification runs, such as pass-rate thresholds over repeated runs, sample sizes, load measurement and which runs count, is not blocking unless following the plan as written would damage user state, leave no counted run that exercises the claimed behavior, or let the check report success on a result the request, the plan or its brief identifies as wrong\.\nA decision the plan or brief records with its reason stands unless your finding shows the decision wrong on the merits .*\nTreat evidence the brief or plan reports from runs or reads you can't repeat as reported; .* when it doesn't establish what the plan relies on it for\.\nAn existing defect that the plan neither causes, worsens nor depends on, .* is not blocking\.\nAn obligation the brief lists as carried by the author's standing instructions is a finding only when a step contradicts it.*\nIn each finding.*Use line 0 for a finding about that file as a whole/,
    );
  });
}

for (const runtime of ['claude', 'codex', 'opencode', 'local'] as const) {
  test(`the ${runtime} reviewer that drifts from the finding keys completes after one resend request`, async (t) => {
    const write = json.writeJson;
    const { checkout, outcome } = await launch(t, runtime, 'drifted-keys');

    assert.deepEqual(await outcome(0), {
      planSha256,
      runtime,
      model: model[runtime],
      status: 'completed',
      findings: [finding],
    });

    assert.equal(json.writeJson, write);

    if (runtime === 'local')
      assert.deepEqual(
        (await readFile(join(checkout, 'studio-calls'), 'utf8'))
          .trim()
          .split('\n'),
        Array(3).fill('GET /api/v1/models'),
      );

    const [request, ...more] = await followUps(runtime, checkout);
    assert.deepEqual(more, []);
    assert.match(request!, /findings\.0\.summary/);
    assert.match(request!, /"summary":"what is wrong"/);
    assert.match(request!, /through the report_findings tool when you have it/);
  });
}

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

      assert.equal(replies.at(-1).content[0].text, 'Recorded.');
    });
  }
}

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

for (const runtime of ['claude', 'codex', 'opencode'] as const) {
  for (const [fault, reason] of [
    [
      'malformed',
      /^after one request to resend the findings block: no closed json block$/,
    ],
    [
      'trailing-failure',
      /^after one request to resend the findings block: the findings block must end the final answer$/,
    ],
  ] as const) {
    test(`the ${runtime} ${fault} review keeps each distinct answer in a failed receipt when the resend is also invalid`, async (t) => {
      const write = json.writeJson;
      const { checkout, outcome } = await launch(t, runtime, fault);
      const result = await outcome(1);
      assert.equal(json.writeJson, write);
      assert.equal(result.planSha256, planSha256);
      assert.equal(result.status, 'failed');
      assert.equal(result.findings, undefined);
      assert.match(result.reason, reason);
      const reply = await readFile(join(checkout, 'review-reply.txt'), 'utf8');

      if (fault === 'trailing-failure') {
        const resent = await readFile(
          join(checkout, 'review-resend.txt'),
          'utf8',
        );

        assert.notEqual(resent, reply);
        assert.equal(result.answer, `${reply}\n\n${resent}`);
      } else assert.equal(result.answer, reply);

      assert.equal((await followUps(runtime, checkout)).length, 1);
    });
  }

  test(`the ${runtime} reviewer gets no resend request for an empty answer`, async (t) => {
    const { checkout, outcome } = await launch(t, runtime, 'empty-reply');
    assert.equal((await outcome(1)).status, 'failed');
    assert.deepEqual(await followUps(runtime, checkout), []);
  });
}

test('a Claude plan review can request a resend after the send deadline', async (t) => {
  const { checkout, outcome } = await launch(t, 'claude', 'send-deadline');
  const result = await outcome(0);
  await access(join(checkout, 'send-deadline-fired'));
  const requests = await followUps('claude', checkout);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /no closed json block/);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.findings, [finding]);
});

for (const [fault, reason] of [
  ['model', /expected other-model/],
  ['lost-report', /host did not reply before the deadline/],
] as const) {
  test(`a ${fault} review leaves no completed receipt`, async (t) => {
    const { checkout, outcome } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.planSha256, planSha256);
    assert.equal(result.status, 'failed');
    assert.equal(result.findings, undefined);
    assert.match(result.reason, reason);

    assert.equal(
      result.answer,
      await readFile(join(checkout, 'review-reply.txt'), 'utf8'),
    );

    assert.deepEqual(await followUps('codex', checkout), []);

    if (fault === 'model') {
      const launched = JSON.parse(
        await readFile(join(checkout, 'launched.json'), 'utf8'),
      );

      assert.ok(launched.argv.includes('model="other-model"'));
    }
  });
}

test('a finding about the whole plan completes the review', async (t) => {
  const { outcome } = await launch(t, 'codex', 'whole-plan');

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [{ ...finding, line: 0 }],
  });
});

test("a finding past the plan's last line completes at line 0 with its citation", async (t) => {
  const { outcome } = await launch(t, 'codex', 'past-end');

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [
      { ...finding, line: 3 },
      { ...finding, line: 0, summary: `plan.md:4: ${finding.summary}` },
    ],
  });
});

test('an absolute citation of a draft below the working directory keeps its line', async (t) => {
  const { outcome } = await launch(t, 'codex', 'nested-draft');

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [finding],
  });
});

test('a finding with an extra key completes with only the schema keys', async (t) => {
  const { outcome } = await launch(t, 'codex', 'extra-key');

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [finding, { ...finding, line: 2 }],
  });
});

test('a finding citing the plan by another path completes on the plan', async (t) => {
  const { outcome } = await launch(t, 'codex', 'foreign-file');

  assert.deepEqual(await outcome(0), {
    planSha256,
    runtime: 'codex',
    model: model.codex,
    status: 'completed',
    findings: [
      {
        ...finding,
        line: 0,
        summary: `docs/plans/probe.md:999: ${finding.summary}`,
      },
    ],
  });
});

test('the Claude fallback settlement keeps the answer after the receipt saves fail', async (t) => {
  const { checkout, outcome } = await launch(t, 'claude', 'claude-retry-save');
  const result = await outcome(1);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Could not save the plan review receipt/);

  assert.equal(
    result.answer,
    await readFile(join(checkout, 'review-reply.txt'), 'utf8'),
  );
});

test('an unreadable brief leaves a failed receipt tied to the readable draft', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', 'missing-brief');
  const result = await outcome(1);
  assert.equal(result.planSha256, planSha256);
  assert.equal(result.model, null);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /brief\.md/);

  await assert.rejects(access(join(checkout, 'launched.json')), {
    code: 'ENOENT',
  });
});

for (const change of [
  'remove',
  'replace',
  'edit',
  'move outside scratch',
] as const) {
  test(`${change} after the wrapper exits prevents host completion`, async (t) => {
    const { end, outcome, receipt, status } = await launch(
      t,
      'codex',
      'hold-carrying-exit',
    );

    assert.equal((await outcome(0)).status, 'completed');
    assert.equal(status(), 'running');
    const original = await readFile(receipt);

    if (change === 'edit')
      await writeFile(receipt, Buffer.alloc(original.length, 65));
    else if (change === 'move outside scratch') {
      const outside = join(
        await scratch('witch-receipt-outside-'),
        'receipt.json',
      );

      await rename(receipt, outside);
      await symlink(outside, receipt);
    } else if (change === 'replace') {
      await rename(receipt, `${receipt}.original`);
      await writeFile(receipt, original);
    } else await unlink(receipt);

    await end(0);
    assert.equal(status(), 'failed');
  });
}

test('host receipt confirmation rejects a checkout replaced after the wrapper exits', async (t) => {
  const { checkout, end, outcome, receipt, status } = await launch(
    t,
    'codex',
    'hold-carrying-exit',
  );

  assert.equal((await outcome(0)).status, 'completed');
  assert.equal(status(), 'running');
  const contents = await readFile(receipt, 'utf8');
  const previous = `${checkout}-admitted`;
  await rename(checkout, previous);
  await mkdir(checkout);

  try {
    await end(0);
    assert.equal(status(), 'failed');
    assert.equal(await readFile(receipt, 'utf8'), contents);
  } finally {
    await rename(checkout, `${previous}-replacement`);
    await rename(previous, checkout);
  }
});

test('the plan wrapper refuses a scope whose admitted checkout identity is stale', async (t) => {
  const { checkout, outcome } = await launch(
    t,
    'codex',
    'stale-admission-identity',
  );

  const result = await outcome(1);
  assert.match(result.reason, /Review directory changed/);

  await assert.rejects(access(join(checkout, 'launched.json')), {
    code: 'ENOENT',
  });
});

test('a changed checkout after native connect prevents the draft dispatch', async (t) => {
  const { checkout, outcome } = await launch(
    t,
    'codex',
    'checkout-moved-at-start',
  );

  const previous = `${checkout}-native`;
  const result = await outcome(1);
  assert.match(result.reason, /Review directory changed/);
  await access(join(previous, 'connect.json'));

  await assert.rejects(access(join(previous, 'prompt.json')), {
    code: 'ENOENT',
  });

  await assert.rejects(access(join(checkout, 'prompt.json')), {
    code: 'ENOENT',
  });
});

for (const replaceOnRead of [1, 2, 3] as const) {
  test(`local plan review refuses a checkout replaced during model check ${replaceOnRead}`, async (t) => {
    const { checkout, outcome } = await launch(
      t,
      'local',
      replaceOnRead === 3 ? 'drifted-keys' : undefined,
      { replaceOnRead },
    );

    const admitted = `${checkout}-admitted`;
    const result = await outcome(1);
    assert.match(result.reason, /Review directory changed/);
    assert.equal(await exists(join(checkout, 'opencode-launch.json')), false);

    assert.deepEqual(
      (await readFile(join(admitted, 'studio-calls'), 'utf8'))
        .trim()
        .split('\n'),
      Array(replaceOnRead).fill('GET /api/v1/models'),
    );

    if (replaceOnRead === 1) {
      assert.equal(await exists(join(admitted, 'opencode-launch.json')), false);

      return;
    }

    const calls = await readFile(
      join(admitted, 'opencode-requests.jsonl'),
      'utf8',
    );

    assert.match(calls, /\/model"/);
    assert.equal(calls.match(/\/prompt"/g)?.length ?? 0, replaceOnRead - 2);
    await access(join(admitted, 'opencode-stopped'));
  });
}

for (const fault of ['stopped', 'host-lost'] as const) {
  test(`a local plan review exits with the model lock read pending when ${fault}`, async (t) => {
    const run = await launch(t, 'local', fault, { blockLock: true });

    t.onTestFinished(() =>
      closeSync(openSync(join(run.root, 'blocked'), 'r+')),
    );

    await signaled(join(run.root, 'directory-check-stalled'), t.signal);

    if (run.witch) await run.witch.kill();

    assert.ok(run.child.kill(run.witch ? 'SIGUSR2' : 'SIGTERM'));

    const result = await within(
      run.outcome(run.witch ? 1 : 130),
      20_000,
      'the wrapper exit',
    );

    assert.equal(result.status, run.witch ? 'failed' : 'stopped');

    if (run.witch) assert.match(result.reason, /Witch exited/);

    assert.equal(await readFile(join(run.root, 'stdin-state'), 'utf8'), 'open');
    assert.equal(await exists(join(run.root, 'exit-ran')), false);

    assert.equal(
      await exists(join(run.checkout, 'opencode-launch.json')),
      false,
    );
  });
}

test('a stalled initial checkout lookup fails at the Codex startup deadline', async (t) => {
  const { root, checkout, outcome } = await launch(
    t,
    'codex',
    'stalled-initial-check',
  );

  const result = await outcome(1);

  assert.match(
    result.reason,
    /did not send its turn .*waiting for the plan draft and brief/,
  );

  await access(join(root, 'directory-check-stalled'));

  await assert.rejects(access(join(checkout, 'launched.json')), {
    code: 'ENOENT',
  });
});

for (const fault of ['stalled-mailbox', 'stalled-receipt-open'] as const)
  test(`a ${fault} fails at the Codex startup deadline`, async (t) => {
    const { root, checkout, errors } = await launch(t, 'codex', fault);

    assert.match(
      await errors(1),
      /did not send its turn .*waiting for the plan review to open its receipt file/,
    );

    await access(join(root, 'directory-check-stalled'));

    await assert.rejects(access(join(checkout, 'launched.json')), {
      code: 'ENOENT',
    });
  });

test('stopping a Claude review releases a stalled mailbox lookup', async (t) => {
  const run = await launch(t, 'claude', 'stalled-mailbox-stop');
  await signaled(join(run.root, 'directory-check-stalled'), t.signal);
  run.child.kill('SIGTERM');
  await run.errors(130);
});

const startupDeadline = /Claude plan review inputs were not ready within/;

for (const [fault, marker] of [
  ['stalled-mailbox', 'directory-check-stalled'],
  ['stalled-checkout', 'git-started'],
  ['stalled-draft-read', 'directory-check-stalled'],
  ['stalled-brief-read', 'directory-check-stalled'],
  ['stalled-verify', 'directory-check-stalled'],
] as const)
  test(`a Claude ${fault} fails at the startup deadline without launching`, async (t) => {
    const run = await launch(t, 'claude', fault);
    const stderr = await within(run.errors(1), 20_000, 'deadline exit');
    assert.match(stderr, startupDeadline);
    await access(join(run.root, marker));

    // the settings lookup stalls before the receipt opens
    if (fault === 'stalled-mailbox')
      await assert.rejects(access(run.receipt), { code: 'ENOENT' });
    else {
      const result = JSON.parse(await readFile(run.receipt, 'utf8'));
      assert.equal(result.status, 'failed');
      assert.match(result.reason, startupDeadline);
    }

    if (fault === 'stalled-checkout') {
      const git = Number(await readFile(join(run.root, marker), 'utf8'));
      assert.ok(Number.isInteger(git) && git > 0);
      assert.throws(() => process.kill(git, 0), { code: 'ESRCH' });
    }

    for (const launched of [
      join(run.checkout, 'started'),
      join(run.root, 'native-spawned'),
    ])
      await assert.rejects(access(launched), { code: 'ENOENT' });
  });

for (const [fault, reason] of [
  ['stalled-draft-check', /Checking the plan review draft timed out/],
  ['stalled-receipt-check', /Verifying the plan review receipt timed out/],
] as const)
  test(`a ${fault} fails after native review without publishing success`, async (t) => {
    const { root, checkout, outcome, status } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.match(result.reason, reason);
    assert.equal(status(), 'failed');
    await access(join(root, 'directory-check-stalled'));
    await access(join(checkout, 'prompt.json'));
    // with no native request pending the wrapper takes Node's exit rather than replacing itself
    await access(join(root, 'exit-ran'));
  });

const backpressured = 1024 * 1024;

for (const fault of [
  'stalled-draft-check-native',
  'stalled-draft-check-late',
  'stalled-draft-check-unreplaced',
] as const)
  test(`a ${fault} read exits with the timeout status and complete output`, async (t) => {
    const run = await launch(t, 'codex', fault);
    const unreplaced = fault === 'stalled-draft-check-unreplaced';
    const exitRan = join(run.root, 'exit-ran');
    // a writer ends the blocked read, the only way out of a process stuck in its exit
    const release = () => closeSync(openSync(join(run.root, 'blocked'), 'r+'));
    t.onTestFinished(release);

    if (unreplaced) {
      await signaled(exitRan, t.signal);
      release();
    }

    const stderr = await within(run.errors(1), 20_000, 'the wrapper exit');
    assert.match(run.stdout(), /Checking the plan review draft timed out/);
    assert.ok(run.stdout().includes('o'.repeat(backpressured)));
    assert.ok(stderr.includes('e'.repeat(backpressured)));
    assert.equal(await exists(exitRan), unreplaced);

    assert.equal(
      await readFile(join(run.root, 'directory-check-stalled'), 'utf8'),
      'yes',
    );
  });

test('the report writer closes while receipt verification is still stalled', async (t) => {
  const { root, outcome, status } = await launch(
    t,
    'codex',
    'held-receipt-handle',
  );

  const result = await outcome(1);
  assert.match(result.reason, /Verifying the plan review receipt timed out/);
  assert.equal(status(), 'failed');
  await access(join(root, 'receipt-writer-closed'));
});

test('a stalled final directory check cannot hold the Codex startup deadline open', async (t) => {
  const { root, checkout, outcome } = await launch(
    t,
    'codex',
    'stalled-final-check',
  );

  const result = await outcome(1);

  assert.match(
    result.reason,
    /did not send its turn .*waiting for the admitted checkout/,
  );

  await access(join(root, 'directory-check-stalled'));
  await access(join(checkout, 'connect.json'));

  await assert.rejects(access(join(checkout, 'prompt.json')), {
    code: 'ENOENT',
  });
});

test('Codex startup timeout stops a stalled checkout lookup before launch', async (t) => {
  const { root, checkout, outcome } = await launch(
    t,
    'codex',
    'stalled-checkout',
  );

  const receipt = await outcome(1);
  assert.match(receipt.reason, /waiting for the plan draft and brief/);
  const pid = Number(await readFile(join(root, 'git-started'), 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

  await assert.rejects(access(join(checkout, 'launched.json')), {
    code: 'ENOENT',
  });
});

test('draft failure keeps its diagnostic when the receipt disappears too', async (t) => {
  const { root, checkout, receipt, pending, release, output, stdout, status } =
    await launch(t, 'codex', 'draft-and-receipt-removed');

  await pending;
  await unlink(join(root, 'plan.md'));
  await unlink(receipt);
  release();
  const log = await output(1);
  assert.match(log, /Could not reread the plan draft: ENOENT/);
  assert.match(log, /Could not verify the plan review receipt: ENOENT/);
  assert.doesNotMatch(log, /Saved report:/);
  assert.equal(status(), 'failed');
  await assertTerminalAnswer(stdout(), checkout);
});

test('an empty Claude result cannot borrow an earlier answer from a different model', async (t) => {
  const { outcome } = await launch(t, 'claude', 'claude-empty-turn');
  const result = await outcome(1);
  assert.equal(result.model, null);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /ran on an unreported model/);
});

for (const [fault, reason] of [
  ['invalid-draft', /must use UTF-8/],
  ['invalid-brief', /must use UTF-8/],
  ['outside-draft', /outside the allowed directories/],
  [
    'outside-cwd-input',
    /Launch the plan review from its admitted session directory/,
  ],
  ['fifo', /not a regular file/],
  ['large', /must fit within 2 MiB/],
  ['grow-on-read', /grew while being read/],
] as const) {
  test(`${fault} fails before the reviewer starts`, async (t) => {
    const { checkout, outcome } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, reason);

    await assert.rejects(access(join(checkout, 'launched.json')), {
      code: 'ENOENT',
    });
  });
}

for (const [fault, reason] of [
  ['stale', /Stale activation/],
  ['no-scope', /did not authorize the plan review inputs/],
  ['wrong-scratch', /bound Witch familiar mailbox/],
  ['wrong-mailbox', /bound Witch familiar mailbox/],
] as const) {
  test(`${fault} fails before creating a receipt or launching a reviewer`, async (t) => {
    const { checkout, receipt, output } = await launch(t, 'codex', fault);
    assert.match(await output(1), reason);
    await assert.rejects(access(receipt), { code: 'ENOENT' });

    await assert.rejects(access(join(checkout, 'launched.json')), {
      code: 'ENOENT',
    });
  });
}

test('an existing receipt refuses a new attempt before opening the inputs', async (t) => {
  const { root, output, status } = await launch(t, 'codex', 'existing-receipt');
  const log = await output(1);
  assert.match(log, /EEXIST:.*attempt\.json/);
  assert.equal(status(), 'failed');

  assert.equal(
    await readFile(join(root, 'attempt.json'), 'utf8'),
    'Earlier receipt.',
  );
});

test('the plan preset never sends input from the private control directory', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', 'private-input');
  const result = await outcome(1);
  assert.match(result.reason, /outside Witch control/);

  await assert.rejects(access(join(checkout, 'launched.json')), {
    code: 'ENOENT',
  });
});

test('the plan preset refuses a draft that another name links into Witch control', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', 'hard-linked-input');
  const result = await outcome(1);
  assert.match(result.reason, /another hard link/);

  await assert.rejects(access(join(checkout, 'launched.json')), {
    code: 'ENOENT',
  });
});

test('an empty plan moves any cited line to line 0', async (t) => {
  const { outcome } = await launch(t, 'codex', 'empty-draft');

  assert.deepEqual((await outcome(0)).findings, [
    { ...finding, line: 0, summary: `plan.md:1: ${finding.summary}` },
  ]);
});

test('unchanged scratch input cannot complete a review after its checkout is replaced', async (t) => {
  const { checkout, outcome, pending, release } = await launch(
    t,
    'codex',
    'pending-report',
  );

  await pending;
  const original = `${checkout}-admitted`;
  await rename(checkout, original);
  await mkdir(checkout);
  release();

  try {
    const result = await outcome(1);
    assert.match(result.reason, /Review directory changed/);
  } finally {
    await rename(checkout, `${original}-replacement`);
    await rename(original, checkout);
  }
});

test('a nested caller can review a file in the admitted checkout root', async (t) => {
  const { checkout, outcome } = await launch(t, 'codex', 'checkout-input');
  assert.equal((await outcome(0)).planSha256, planSha256);
  await access(join(checkout, 'launched.json'));
});

test('a native TMPDIR override preserves the admitted plan review scope', async (t) => {
  const { outcome } = await launch(t, 'claude', 'native-tmpdir');
  const receipt = await outcome(0);
  assert.equal(receipt.planSha256, planSha256);
  assert.deepEqual(receipt.findings, [finding]);
});

for (const [runtime, fault] of [
  ['codex', 'outside-receipt'],
  ['claude', 'aliased-receipt'],
] as const) {
  test(`${runtime} refuses the ${fault} path beyond session scratch`, async (t) => {
    const { output, receipt } = await launch(t, runtime, fault);
    assert.match(await output(1), /receipt must be in session scratch/);
    await assert.rejects(access(receipt), { code: 'ENOENT' });
  });
}

for (const [fault, reason] of [
  ['claude-unfinished-turn', /final review turn returned/],
  ['claude-started-turn', /final review turn returned/],
  ['claude-bad-state', /Invalid Claude task stream/],
  ['claude-missing-state-id', /did not identify the session for a state event/],
  ['claude-unreported-model', /ran on an unreported model/],
  ['claude-mismatched-answer', /ran on an unreported model/],
  [
    'claude-missing-answer-id',
    /did not identify the session for its assistant event/,
  ],
  ['claude-denied', /Permission denied: Read .*plan\.md/],
  ['claude-denied-then-result', /Permission denied: Read .*plan\.md/],
  ['claude-requires-action', /requested input during a read-only review/],
  ['claude-failed-then-success', /failed result during the review/],
  ['claude-closed-input', /Could not send the plan draft/],
] as const) {
  test(`${fault} prevents a Claude review from completing`, async (t) => {
    const { checkout, outcome, status } = await launch(t, 'claude', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.equal(status(), result.status);
    assert.match(result.reason, reason);
    assert.deepEqual(await followUps('claude', checkout), []);
  });
}

test('an unanswered Claude usage rejection invalidates the earlier plan review', async (t) => {
  const { outcome } = await launch(t, 'claude', 'claude-rate-after');
  const result = await outcome(1);
  assert.equal(result.status, 'failed');
  assert.equal(result.exhausted.window, '7D');
  assert.equal(result.findings, undefined);
});

for (const [fault, reason] of [
  ['question', /reviewer cannot request input/],
  ['bad-envelope', /could not read the Codex RPC message/],
  ['late-envelope', /could not read the Codex RPC message/],
  ['late-message', /could not read Codex’s completed agent message/],
  ['late-turn-start', /did not identify the started review thread and turn/],
  ['late-turn-status', /did not report a terminal review turn status/],
  ['late-no-start-status', /did not report an in-progress review turn status/],
  [
    'late-turn-restarted',
    /changed the outcome of an already completed review turn/,
  ],
  [
    'start-notification-error',
    /native error on a started review turn\. Native start error/,
  ],
  ['missing-start-status', /did not report an in-progress review turn status/],
  ['failed-start-status', /did not report an in-progress review turn status/],
  ['late-unknown-status', /did not report a terminal review turn status/],
  [
    'late-turn-failure',
    /changed the outcome of an already completed review turn\. Native late failure/,
  ],
  ['late-empty-thread', /could not read Codex’s completed agent message/],
  ['late-empty-turn', /could not read Codex’s completed agent message/],
  ['late-empty-message', /could not read Codex’s completed agent message/],
  ['turn-error', /native error on a completed review turn\. turn-error/],
  ['fractional-id', /could not read the Codex RPC message/],
  ['mixed-envelope', /could not read the Codex RPC message/],
  ['mixed-error', /could not read the Codex RPC message/],
  ['bad-rpc-error', /could not read the Codex RPC message/],
  ['unknown-request', /Unsupported native request: review\/unknown/],
  ['malformed-question', /could not read Codex's item\/completed questions/],
  ['bad-notification', /could not read Codex's item\/completed notification/],
  ['bad-final', /could not read Codex’s completed agent message/],
  ['bad-reroute', /could not read the model in Codex’s reroute/],
  ['missing-turn-reroute', /did not identify the thread and turn/],
  [
    'empty-completed-thread',
    /did not identify the completed review thread and turn/,
  ],
  [
    'empty-completed-turn',
    /did not identify the completed review thread and turn/,
  ],
  ['missing-thread', /could not read Codex’s completed agent message/],
  [
    'missing-start-notification',
    /did not report starting the dispatched review turn/,
  ],
  ['mismatched-start', /more than one dispatched review turn/],
  ['early-mismatched-start', /more than one dispatched review turn/],
  [
    'duplicate-error-reply',
    /replied to a request Witch did not send or had already settled/,
  ],
  [
    'unacknowledged-start',
    /did not acknowledge the review turn within 120 seconds/,
  ],
  [
    'error-before-completion',
    /native error during the review: Native final error/,
  ],
  ['late-error', /native error during the review: Native late error/],
  ['summary-mismatch', /different final answer than it sent/],
  ['empty-summary', /different final answer than it sent/],
  ['explicit-then-legacy', /different final answer than it sent/],
  ['explicit-then-legacy-summary', /different final answer than it sent/],
  [
    'completion-before-reply',
    /completed a turn before identifying the dispatched review turn/,
  ],
  ['malformed-summary', /could not read Codex’s completion summary/],
  ['extra-summary-item', /could not read Codex’s completion summary/],
  ['reused-summary-id', /different final answer than it sent/],
  ['string-retry', /did not say whether it retries the review error/],
  ['late-summary', /different final answer than it sent/],
  ['late-answer', /changed a completed review message/],
  ['late-retyped-answer', /changed a completed review message/],
] as const) {
  test(`a Codex plan review surfaces ${fault} without forwarding a request`, async (t) => {
    const { checkout, outcome, forwarded } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, reason);
    assert.deepEqual(forwarded, []);

    if (fault === 'unacknowledged-start') {
      const input = JSON.parse(
        await readFile(join(checkout, 'prompts.jsonl'), 'utf8'),
      );

      assert.equal(input[0].text.split('Frozen plan draft:\n')[1], draft);
    }
  });
}

for (const fault of [
  'missing-policy',
  'missing-profile',
  'wrong-profile',
  'writable-policy',
  'approval-policy',
  'network-policy',
] as const) {
  test(`${fault} prevents Codex from receiving the frozen draft`, async (t) => {
    const { checkout, outcome } = await launch(t, 'codex', fault);
    const receipt = await outcome(1);

    assert.match(
      receipt.reason,
      /did not (?:grant read-only permissions|confirm the required read-only review profile)/,
    );

    await assert.rejects(readFile(join(checkout, 'prompt.json')), {
      code: 'ENOENT',
    });
  });
}

test('a draft change during the receipt check leaves Witch and the receipt failed', async (t) => {
  const { root, checkout, outcome, pending, release, status } = await launch(
    t,
    'codex',
    'pending-report',
  );

  await pending;
  assert.equal(status(), 'running');
  assert.equal(await readFile(join(root, 'attempt.json'), 'utf8'), '');
  await writeFile(join(root, 'plan.md'), 'Edited before publication');
  release();
  const result = await outcome(1);
  assert.equal(result.status, 'failed');
  assert.equal(status(), result.status);
  assert.match(result.reason, /plan draft changed/);

  assert.equal(
    result.answer,
    await readFile(join(checkout, 'review-reply.txt'), 'utf8'),
  );
});

test('a missing draft at the receipt check leaves the reread error', async (t) => {
  const { root, outcome, pending, release } = await launch(
    t,
    'codex',
    'pending-report',
  );

  await pending;
  await unlink(join(root, 'plan.md'));
  release();
  const result = await outcome(1);
  assert.match(result.reason, /Could not reread the plan draft: ENOENT/);
});

test('a draft edit during receipt sync invalidates the staged findings', async (t) => {
  const { outcome, status } = await launch(t, 'codex', 'draft-after-save');
  const result = await outcome(1);
  assert.match(result.reason, /plan draft changed/);
  assert.equal(status(), 'failed');
  assert.equal(result.findings, undefined);
});

test('a lost reply after staging completion leaves Witch and the receipt failed', async (t) => {
  const { outcome, status } = await launch(t, 'codex', 'lost-after-stage');
  const result = await outcome(1);
  assert.match(result.reason, /host did not reply before the deadline/);
  assert.equal(result.status, 'failed');
  assert.equal(status(), 'failed');
});

test('a lost failure update retains the draft reread diagnostic', async (t) => {
  const { root, outcome, pending, release } = await launch(
    t,
    'codex',
    'missing-draft-and-reply',
  );

  await pending;
  await unlink(join(root, 'plan.md'));
  release();
  const result = await outcome(1);
  assert.match(result.reason, /Could not reread the plan draft: ENOENT/);
  assert.match(result.reason, /host did not reply before the deadline/);
});

for (const fault of [
  'commentary-only',
  'started-only',
  'different-turn',
  'partial-only',
] as const) {
  test(`Codex ${fault} cannot supply a completed review answer`, async (t) => {
    const { outcome } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.equal(result.model, model.codex);
    assert.match(result.reason, /without a final answer/);
    assert.equal(result.findings, undefined);
  });
}

for (const fault of [
  'legacy-answer',
  'legacy-then-blank',
  'model-after-answer',
  'partial-and-final',
  'different-turn-reroute',
  'different-turn-completion',
  'chunked-older-completion',
  'retry-then-completion',
] as const) {
  test(`${fault} retains the completed Codex answer and its model`, async (t) => {
    const { outcome } = await launch(t, 'codex', fault);
    const receipt = await outcome(0);
    assert.equal(receipt.model, model.codex);
    assert.deepEqual(receipt.findings, [finding]);
  });
}

test('a Codex review without an answer model fails with neither model nor effort and a null receipt model', async (t) => {
  const { outcome, updates } = await launch(t, 'codex', 'no-model');
  const result = await outcome(1);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /did not identify the model/);
  assert.equal(result.model, null);
  const failed = updates.findLast(({ status }) => status === 'failed')!;
  assert.equal('model' in failed, false);
  assert.equal('effort' in failed, false);
});

test('a reroute after the Codex answer leaves the answer model with its effort', async (t) => {
  const { outcome, updates } = await launch(t, 'codex', 'model-after-answer');
  const receipt = await outcome(0);
  assert.equal(receipt.model, model.codex);

  const checking = updates.find(
    ({ activity }) => activity === 'Checking plan review receipt',
  )!;

  for (const progress of [checking, updates.at(-1)!]) {
    assert.equal(progress.model, model.codex);
    assert.equal(progress.effort, 'low');
  }
});

test("a settings confirmation for another model after the Codex answer leaves the answer model without the other model's effort", async (t) => {
  const { outcome, updates } = await launch(
    t,
    'codex',
    'settings-after-answer',
  );

  const receipt = await outcome(0);
  assert.equal(receipt.model, model.codex);

  const checking = updates.find(
    ({ activity }) => activity === 'Checking plan review receipt',
  )!;

  for (const progress of [checking, updates.at(-1)!]) {
    assert.equal(progress.model, model.codex);
    assert.equal('effort' in progress, false);
  }
});

test('a reroute before the Codex answer attributes the answer to the new model', async (t) => {
  const { outcome } = await launch(t, 'codex', 'reroute-before-answer');
  const result = await outcome(1);
  assert.equal(result.model, 'later-model');
  assert.match(result.reason, /ran on later-model, expected model-a/);
});

test('a malformed Codex start reply cannot confirm a completed review', async (t) => {
  const { outcome } = await launch(t, 'codex', 'bad-start-reply');
  const receipt = await outcome(1);
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.reason, /expected string/);
  assert.equal(receipt.findings, undefined);
});

test("a Claude review's failed effort lookup reaches stderr while the review completes", async (t) => {
  const { outcome, errors } = await launch(
    t,
    'claude',
    'claude-settings-error',
  );

  assert.equal((await outcome(0)).status, 'completed');

  assert.match(
    await errors(0),
    /witch: Claude did not report its effort: unsupported/,
  );
});

test('a failed receipt write preserves the draft reread diagnostic on stderr', async (t) => {
  const { root, pending, release, errors } = await launch(
    t,
    'codex',
    'missing-draft-and-write',
  );

  await pending;
  await unlink(join(root, 'plan.md'));
  release();
  const log = await errors(1);
  assert.match(log, /Could not reread the plan draft: ENOENT/);

  assert.match(
    log,
    /Could not save the plan review receipt: Fixture receipt sync failed/,
  );
});

for (const [change, reason] of [
  ['remove', /Could not verify the plan review receipt: ENOENT/],
  ['replace', /plan review receipt was replaced/],
  ['edit', /plan review receipt contents changed/],
] as const) {
  test(`${change} during the host reply prevents receipt publication`, async (t) => {
    const { checkout, receipt, pending, release, output, stdout, status } =
      await launch(t, 'codex', 'receipt-at-publication');

    await pending;
    assert.equal(status(), 'running');
    const original = await readFile(receipt);

    if (change === 'edit')
      await writeFile(receipt, Buffer.alloc(original.length, 65));
    else {
      await unlink(receipt);

      if (change === 'replace') await writeFile(receipt, original);
    }

    release();
    const log = await output(1);
    assert.match(log, reason);
    assert.doesNotMatch(log, /Saved report:/);
    assert.equal(status(), 'failed');
    await assertTerminalAnswer(stdout(), checkout);
  });
}

test('editing the draft during the staged reply prevents publication', async (t) => {
  const { root, outcome, pending, release, status } = await launch(
    t,
    'codex',
    'edit-at-publication',
  );

  await pending;
  assert.equal(status(), 'running');
  await writeFile(join(root, 'plan.md'), 'Edited during the staged reply');
  release();
  const result = await outcome(1);
  assert.match(result.reason, /plan draft changed/);
  assert.equal(status(), 'failed');
});

test('editing the submitted draft invalidates its review', async (t) => {
  const { root, checkout, outcome } = await launch(t, 'claude', 'edited');
  await signaled(join(checkout, 'result-sent'), t.signal);
  await writeFile(join(root, 'plan.md'), 'Changed draft');
  await releaseClaude(checkout, 'exit');
  const result = await outcome(1);
  assert.equal(result.planSha256, planSha256);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /plan draft changed/);
});

for (const runtime of ['claude', 'codex'] as const) {
  test(`${runtime} reports both errors when receipt creation and reporting fail`, async (t) => {
    const { output, receipt } = await launch(
      t,
      runtime,
      'receipt-conflict-and-reply',
    );

    const log = await output(1);
    assert.match(log, /EEXIST:.*attempt\.json/);
    assert.match(log, /host did not reply before the deadline/);
    assert.equal(await readFile(receipt, 'utf8'), 'Earlier receipt.');
  });

  for (const fault of ['stop-at-check', 'stop-at-publication'] as const) {
    test(`${fault} leaves ${runtime}, Witch and the receipt stopped`, async (t) => {
      const { root, child, outcome, pending, release, status } = await launch(
        t,
        runtime,
        fault,
      );

      await pending;
      assert.equal(status(), 'running');
      assert.ok(child.kill('SIGTERM'));
      await signaled(join(root, 'stop-observed'), t.signal);
      release();
      const result = await outcome(130);
      assert.equal(result.status, 'stopped');
      assert.equal(status(), result.status);
      assert.equal(result.findings, undefined);
    });
  }
}

test('interrupting a reviewer with a draft answer leaves a stopped receipt', async (t) => {
  const { checkout, child, outcome } = await launch(t, 'claude', 'stopped');
  await signaled(join(checkout, 'result-sent'), t.signal);
  child.kill('SIGTERM');
  const result = await outcome(130);
  assert.equal(result.status, 'stopped');
  assert.equal(result.findings, undefined);
});

test('a usage refusal supplies exhaustion evidence and a rate limit does not', async (t) => {
  for (const [fault, code, exhausted] of [
    ['usage-limit', 'usageLimitExceeded', {}],
    ['rate-limit', 'rateLimitExceeded', undefined],
  ] as const) {
    const { outcome } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');

    assert.equal(
      result.reason,
      `Review unavailable\n\nCodex error code: ${code}`,
    );

    assert.deepEqual(result.exhausted, exhausted);
  }
});
