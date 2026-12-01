import { quote } from '../../src/shell.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  copyFile,
  link,
  mkdir,
  readFile,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { FamiliarRun } from '../../src/agents/familiar-requests.js';
import { reviewDirectory } from '../../src/core/review/review-files.js';
import { ControlHost } from '../../src/persistence/control.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { reviewArgs } from '../fixtures/plan-review-args.js';
import type { Fault } from '../fixtures/plan-review-faults.js';
import { scratch } from '../fixtures/scratch.js';
import { appears, exists, until, within } from '../fixtures/within.js';

const draft = '# Review probe\n\nCheck exact bytes.\n';

const planSha256 =
  '39b9102f8b41c703e0c017259f1c6096b6dc88ee9ead53eac4f39629647d6a65';

const finding = {
  file: 'plan.md',
  line: 1,
  blocking: true,
  summary: 'Missing proof',
  correction: 'Add a check',
};

const model = { claude: 'claude-response', codex: 'model-a' };

/** the wrapper's last JSON line on stdout keeps the reviewer's scripted reply. */
async function assertTerminalAnswer(stdout: string, checkout: string) {
  const terminal = stdout.split('\n').findLast((line) => line.startsWith('{'));

  assert.equal(
    JSON.parse(terminal!).answer,
    await readFile(join(checkout, 'review-reply.txt'), 'utf8'),
  );
}

type Runtime = keyof typeof model;

async function stageInputs(
  root: string,
  draftFile: string,
  fault: Fault | undefined,
) {
  if (fault === 'fifo' || fault === 'existing-receipt' || fault === 'stale') {
    execFileSync('mkfifo', [draftFile]);
  } else if (fault === 'outside-draft') {
    const external = join(await scratch('witch-outside-review-'), 'plan.md');
    await writeFile(external, draft);
    await symlink(external, draftFile);
  } else {
    await writeFile(
      draftFile,
      fault === 'invalid-draft'
        ? Buffer.from([0xff])
        : fault === 'large'
          ? Buffer.alloc(2 * 1024 * 1024 + 1, 'A')
          : // a draft larger than the pipe buffer makes delivery fail when Claude closes its input
            fault === 'grow-on-read' || fault === 'claude-closed-input'
            ? Buffer.alloc(2 * 1024 * 1024, 'A')
            : draft,
    );
  }

  if (fault !== 'missing-brief' && fault !== 'existing-receipt')
    await writeFile(
      join(root, 'brief.md'),
      fault === 'invalid-brief'
        ? Buffer.from([0xff])
        : 'Use only the authorized files.\n',
    );

  if (fault === 'existing-receipt' || fault === 'receipt-conflict-and-reply')
    await writeFile(join(root, 'attempt.json'), 'Earlier receipt.');
}

const probeFaults = new Set<Fault>([
  'unacknowledged-start',
  'held-receipt-handle',
  'stop-at-check',
  'stop-at-publication',
  'lost-report',
  'lost-after-stage',
  'missing-draft-and-reply',
  'receipt-conflict-and-reply',
  'missing-draft-and-write',
  'claude-retry-save',
  'draft-after-save',
  'grow-on-read',
  'stalled-checkout',
  'stalled-final-check',
  'stalled-initial-check',
  'stalled-draft-check',
  'stalled-draft-check-native',
  'stalled-draft-check-late',
  'stalled-draft-check-unreplaced',
  'stalled-receipt-check',
  'stalled-mailbox',
  'stalled-mailbox-stop',
  'stalled-receipt-open',
  'stalled-draft-read',
  'stalled-brief-read',
  'stalled-verify',
]);

async function launch(
  t: { onTestFinished: (cleanup: () => Promise<void>) => void },
  runtime: Runtime,
  fault?: Fault,
) {
  const root = await scratch("witch-plan-review-'");
  const checkout = await scratch('witch-review-checkout-');

  const cwd =
    fault === 'checkout-input' || fault === 'stalled-checkout'
      ? join(checkout, 'nested')
      : fault === 'outside-cwd-input'
        ? await scratch('witch-review-caller-')
        : checkout;

  if (fault?.startsWith('stalled-draft-check-'))
    execFileSync('mkfifo', [join(root, 'blocked')]);

  if (fault === 'checkout-input' || fault === 'stalled-checkout') {
    execFileSync('git', ['init', '--quiet', checkout]);
    await mkdir(cwd);
  }

  if (fault === 'stalled-checkout')
    await writeFile(
      join(root, 'git'),
      // renamed into place, so a reader that sees the marker also sees the pid
      `#!/bin/sh\nprintf '%s\\n' "$$" > ${quote(join(root, 'git-starting'))}\nmv ${quote(join(root, 'git-starting'))} ${quote(join(root, 'git-started'))}\nexec /bin/sleep 1000\n`,
      {
        mode: 0o700,
      },
    );

  const native = join(root, runtime);

  const fixture = (name: string) =>
    fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

  if (runtime === 'codex') {
    for (const name of ['codex.mjs', 'codex-turns.mjs', 'peer-answer.mjs'])
      await copyFile(fixture(name), join(root, name));

    await writeFile(
      native,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(root, 'codex.mjs'))} "$@"\n`,
    );
  } else {
    await copyFile(fixture('claude-task.mjs'), native);
  }

  await chmod(native, 0o700);

  const draftFile = join(
    fault === 'outside-cwd-input'
      ? cwd
      : fault === 'checkout-input'
        ? checkout
        : fault === 'private-input'
          ? join(root, 'control')
          : root,
    'plan.md',
  );

  if (fault === 'private-input') await mkdir(dirname(draftFile));

  await stageInputs(root, draftFile, fault);

  if (fault === 'hard-linked-input') {
    await mkdir(join(root, 'control'), { recursive: true });
    await link(draftFile, join(root, 'control', 'private.md'));
  }

  if (fault === 'empty-draft') await writeFile(draftFile, '');

  const probe = fault && probeFaults.has(fault);

  if (fault === 'aliased-receipt')
    await symlink(checkout, join(root, 'receipt-link'));

  const receipt =
    fault === 'outside-receipt'
      ? join(checkout, 'attempt.json')
      : fault === 'aliased-receipt'
        ? join(root, 'receipt-link', 'attempt.json')
        : join(root, 'attempt.json');

  await writeFile(join(checkout, 'review-mode'), fault ?? 'ok');

  const replyText =
    fault === 'malformed'
      ? 'No structured findings.'
      : [
          '```json',
          JSON.stringify({
            findings:
              fault === 'past-end'
                ? [
                    { ...finding, line: 3 },
                    { ...finding, line: 4 },
                  ]
                : [
                    fault === 'foreign-file'
                      ? { ...finding, file: 'docs/plans/probe.md', line: 999 }
                      : fault === 'whole-plan' || fault === 'trailing-failure'
                        ? { ...finding, line: 0 }
                        : finding,
                  ],
          }),
          '```',
        ].join('\n');

  await writeFile(
    join(checkout, 'review-reply.txt'),
    fault === 'trailing-failure'
      ? `${replyText}\nI could not complete the review.`
      : replyText,
  );

  const activation = randomUUID();

  const control = join(
    root,
    fault === 'wrong-mailbox' ? 'other-control' : 'control',
    'familiars',
  );

  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const dropReply = Promise.withResolvers<void>();
  const forwarded: string[] = [];
  let familiar: FamiliarRun | undefined;

  const host = await ControlHost.open(
    control,
    async ({ action }) => {
      if (action.kind === 'familiar-register') {
        if (fault === 'stale')
          return { kind: 'error', message: 'Stale activation' };

        const admitted = await reviewDirectory(checkout);

        const reviewScope = {
          cwd: admitted.path,
          identity:
            fault === 'stale-admission-identity'
              ? { ...admitted.identity, inode: '0' }
              : admitted.identity,
          scratch: fault === 'wrong-scratch' ? checkout : root,
        };

        familiar = new FamiliarRun(action, () => {}, undefined, reviewScope);

        if (!action.planReview || fault === 'no-scope')
          return { kind: 'familiar-registered' };

        return {
          kind: 'familiar-registered',
          reviewScope,
        };
      }

      if (action.kind !== 'familiar-update') {
        forwarded.push(action.kind);

        return { kind: 'error', message: 'Unexpected plan reviewer request' };
      }

      const completed = action.progress.status === 'completed';

      if (
        (fault === 'lost-report' && completed) ||
        ((fault === 'missing-draft-and-reply' ||
          fault === 'receipt-conflict-and-reply') &&
          action.progress.status === 'failed')
      ) {
        await writeFile(join(root, 'mail-timeout'), '');
        await dropReply.promise;

        return { kind: 'familiar-updated' };
      }

      if (
        ((fault === 'pending-report' ||
          fault === 'stop-at-check' ||
          fault === 'missing-draft-and-reply' ||
          fault === 'missing-draft-and-write') &&
          action.progress.activity === 'Checking plan review receipt') ||
        ((fault === 'stop-at-publication' ||
          fault === 'edit-at-publication' ||
          fault === 'receipt-at-publication' ||
          fault === 'draft-and-receipt-removed') &&
          completed)
      ) {
        pending.resolve();
        await release.promise;
      }

      const reply = familiar!.report(action);

      if (fault === 'lost-after-stage' && completed) {
        await writeFile(join(root, 'mail-timeout'), '');
        await dropReply.promise;
      }

      return reply;
    },
    () => {},
  );

  t.onTestFinished(() => {
    release.resolve();
    dropReply.resolve();

    return host.close();
  });

  const requested =
    fault === 'model'
      ? 'other-model'
      : fault === 'claude-empty-turn'
        ? 'claude-observed'
        : model[runtime];

  const claudeMode =
    fault === 'claude-empty-turn'
      ? 'review-empty-turn'
      : fault === 'edited' || fault === 'stopped'
        ? 'gated'
        : (fault ?? 'success');

  const child = spawn(
    process.execPath,
    [
      ...(probe ? ['--import', fixture('plan-review-probe.mjs')] : []),
      await compiledCli(),
      '--control-dir',
      control,
      '--control-conversation',
      'parent',
      '--control-activation',
      activation,
      ...reviewArgs(runtime, requested).map((arg) =>
        arg === 'plan.md'
          ? draftFile
          : arg === 'attempt.json'
            ? receipt
            : arg === 'brief.md'
              ? join(root, arg)
              : arg,
      ),
    ],
    {
      cwd,
      env: {
        ...process.env,
        TMPDIR: fault === 'native-tmpdir' ? checkout : root,
        ...(fault === 'stalled-checkout' && {
          PATH: `${root}:${process.env.PATH ?? ''}`,
        }),
        ...(probe && {
          WITCH_TEST_PLAN_REVIEW: JSON.stringify({
            fault,
            root,
            draftFile,
            checkout,
          }),
        }),
        [`WITCH_${runtime.toUpperCase()}_EXECUTABLE`]: native,
        WITCH_CODEX_FAMILIAR_FIXTURE: 'plan-review',
        WITCH_FAMILIAR_FIXTURE: claudeMode,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let log = '';
  let stdout = '';
  let stderr = '';

  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (log += chunk.toString()));

  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));

  const end = (code: number | null) =>
    familiar?.end(
      code === 0 ? 'completed' : code === 130 ? 'stopped' : 'failed',
    );

  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('close', (code) => {
      if (fault === 'hold-carrying-exit') return resolve(code);

      end(code);

      if (code === 0)
        void until(
          'the published plan review',
          () => familiar?.subagent.status === 'completed',
        ).then(() => resolve(code), reject);
      else resolve(code);
    });
  });

  t.onTestFinished(async () => {
    if (child.exitCode === null) child.kill();

    await closed;
  });

  const outcome = async (code: number) => {
    assert.equal(await closed, code, log);

    return JSON.parse(await readFile(receipt, 'utf8'));
  };

  return {
    root,
    checkout,
    receipt,
    child,
    outcome,
    end,
    async output(code: number) {
      assert.equal(await closed, code, log);

      return log;
    },
    async errors(code: number) {
      assert.equal(await closed, code, log);

      return stderr;
    },
    stdout: () => stdout,
    forwarded,
    status: () => familiar?.subagent.status,
    pending: pending.promise,
    release: release.resolve,
  };
}

for (const runtime of ['claude', 'codex'] as const) {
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

    const launched = JSON.parse(
      await readFile(join(checkout, 'launched.json'), 'utf8'),
    );

    let prompt: string;

    if (runtime === 'claude') {
      assert.equal(
        launched.argv[launched.argv.indexOf('--model') + 1],
        model[runtime],
      );

      assert.equal(
        launched.argv[launched.argv.indexOf('--effort') + 1],
        'medium',
      );

      assert.ok(launched.argv.includes('--strict-mcp-config'));
      assert.ok(launched.argv.includes('dontAsk'));

      const settings = JSON.parse(
        launched.argv[launched.argv.indexOf('--settings') + 1],
      );

      const control = await realpath(join(root, 'control'));

      assert.deepEqual(settings.permissions.deny, [
        `Read(/${control})`,
        `Read(/${control}/**)`,
      ]);

      assert.deepEqual(
        launched.argv.slice(
          launched.argv.indexOf('--tools') + 1,
          launched.argv.indexOf('--allowedTools'),
        ),
        ['Read', 'Grep', 'Glob'],
      );

      prompt = launched.prompt;
    } else {
      assert.ok(launched.argv.includes(`model="${model[runtime]}"`));
      assert.ok(launched.argv.includes('model_reasoning_effort="medium"'));
      assert.ok(launched.argv.includes('sandbox_mode="read-only"'));
      assert.ok(launched.argv.includes('approval_policy="never"'));
      assert.ok(launched.argv.includes('skills.include_instructions=false'));
      assert.ok(launched.argv.includes('features.hooks=false'));
      assert.ok(launched.argv.includes('notify=[]'));

      const { params } = JSON.parse(
        await readFile(join(checkout, 'connect.json'), 'utf8'),
      );

      const profile = params.config.permissions[params.permissions];
      assert.equal(profile.extends, ':read-only');
      assert.equal(profile.network.enabled, false);
      assert.equal(params.approvalPolicy, 'never');

      assert.deepEqual(profile.filesystem, {
        [await realpath(join(root, 'control'))]: 'deny',
      });

      const turn = JSON.parse(
        await readFile(join(checkout, 'prompt.json'), 'utf8'),
      );

      prompt = turn.params.input[0].text;

      await assert.rejects(access(join(checkout, 'skills.json')), {
        code: 'ENOENT',
      });
    }

    assert.match(prompt, /Use only the authorized files/);
    assert.equal(prompt.split('Frozen plan draft:\n')[1], draft);

    assert.match(
      prompt,
      /asks the user for a decision.*\nMark a finding blocking only when the plan, carried out as written, would act wrongly, miss a requirement of the request or get stuck\.\nDetails an implementer .* are not blocking unless the plan prescribes them wrongly\.\nA decision the plan or brief records with its reason stands unless your finding shows the decision wrong on the merits .*\nTreat evidence the brief or plan reports from runs or reads you can't repeat as reported; .* when it doesn't establish what the plan relies on it for\.\nAn existing defect that the plan neither causes, worsens nor depends on, .* is not blocking\.\nAn obligation the brief lists as carried by the author's standing instructions is a finding only when a step contradicts it.*\nIn each finding.*Use line 0 for a finding about that file as a whole/,
    );
  });
}

for (const [fault, reason] of [
  ['malformed', /no closed json block/],
  ['trailing-failure', /findings block must end the final answer/],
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

    end(0);
    await until('the failed receipt verification', () => status() === 'failed');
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
    end(0);

    await until(
      'host refusal of the replaced checkout',
      () => status() === 'failed',
    );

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
    const { root, errors } = await launch(t, 'codex', fault);

    assert.match(
      await errors(1),
      /did not send its turn .*waiting for the plan draft and brief/,
    );

    await access(join(root, 'directory-check-stalled'));
  });

test('stopping a Claude review releases a stalled mailbox lookup', async (t) => {
  const run = await launch(t, 'claude', 'stalled-mailbox-stop');
  await appears(join(run.root, 'directory-check-stalled'));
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
    // a hang before the stall fails here rather than at the exit window
    await appears(join(run.root, marker));

    const git =
      fault === 'stalled-checkout' &&
      Number(await readFile(join(run.root, marker), 'utf8'));

    const stderr = await within(run.errors(1), 20_000, 'deadline exit');
    assert.match(stderr, startupDeadline);

    // the settings lookup stalls before the receipt opens
    if (fault === 'stalled-mailbox')
      await assert.rejects(access(run.receipt), { code: 'ENOENT' });
    else {
      const result = JSON.parse(await readFile(run.receipt, 'utf8'));
      assert.equal(result.status, 'failed');
      assert.match(result.reason, startupDeadline);
    }

    if (git) assert.throws(() => process.kill(git, 0), { code: 'ESRCH' });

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
      await until('the exit event', () => exists(exitRan), 1000);
      release();
    }

    const stderr = await within(run.errors(1), 20_000, 'the wrapper exit');
    assert.match(run.stdout(), /Checking the plan review draft timed out/);
    assert.ok(run.stdout().includes('o'.repeat(backpressured)));
    assert.ok(stderr.includes('e'.repeat(backpressured)));
    assert.equal(await exists(exitRan), unreplaced);
  });

test('a receipt verification timeout releases the report handle the wrapper closes', async (t) => {
  const { outcome, status } = await launch(t, 'codex', 'held-receipt-handle');
  const result = await outcome(1);
  assert.match(result.reason, /Verifying the plan review receipt timed out/);
  assert.equal(status(), 'failed');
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
  test(`a ${fault} input fails before the reviewer starts`, async (t) => {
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
  test(`${runtime} refuses a ${fault} path beyond session scratch`, async (t) => {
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
    const { outcome, status } = await launch(t, 'claude', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.equal(status(), result.status);
    assert.match(result.reason, reason);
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
  ['no-model', /did not identify the model/],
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
    const { outcome, forwarded } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, reason);
    assert.deepEqual(forwarded, []);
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
  await appears(join(checkout, 'result-sent'));
  await writeFile(join(root, 'plan.md'), 'Changed draft');
  await writeFile(join(checkout, 'exit'), 'yes');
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
      await appears(join(root, 'stop-observed'));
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
  await appears(join(checkout, 'result-sent'));
  child.kill('SIGTERM');
  const result = await outcome(130);
  assert.equal(result.status, 'stopped');
  assert.equal(result.findings, undefined);
});

test('a usage refusal supplies exhaustion evidence and a rate limit does not', async (t) => {
  for (const [fault, exhausted] of [
    ['usage-limit', {}],
    ['rate-limit', undefined],
  ] as const) {
    const { outcome } = await launch(t, 'codex', fault);
    const result = await outcome(1);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.exhausted, exhausted);
  }
});
