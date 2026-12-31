import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  interactiveTools,
  ownsCalls,
} from '../../../src/agents/claude/review-hold.js';
import { InputWrites } from '../../../src/agents/claude/initial-input.js';
import { createTurn } from '../../../src/agents/claude/turn.js';
import { Refusal } from '../../../src/errors.js';
import { scratch } from '../../fixtures/scratch.js';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import type { TurnResult } from '../../../src/agents/types.js';
import { ReviewTurns } from '../../../src/core/review/review-turns.js';
import type { ReviewTurnsHost } from '../../../src/core/review/review-turns.js';
import { createConversation } from '../../../src/core/state.js';
import { TurnGate } from '../../fixtures/agent.js';
import { git } from '../../fixtures/coordination.js';
import { identity } from '../../fixtures/git.js';
import { when } from '../../fixtures/coordinator.js';
import { setup } from '../../fixtures/coordinator-balancing.js';
import {
  batches,
  follow,
  followUps,
  harness,
  reported,
  requestAndContinue,
  requesting,
  settled,
} from '../../fixtures/review-harness.js';

type Harness = Awaited<ReturnType<typeof harness>>;

const reading = /A \/review is still running\. This turn can read and answer/;
const prompts = (h: Harness) => h.claude.inputs.map(({ prompt }) => prompt);

const answered = (h: Harness, prompt: string) =>
  when(h.coordinator, () =>
    h.coordinator.snapshot.items.some(
      ({ kind, text }) => kind === 'assistant' && text === `re: ${prompt}`,
    ),
  );

/** reviewers that report only once released, or once `signal` aborts so a timed-out test can tear down, and a distinct answer for each prompt. */
function held(h: Harness, signal?: AbortSignal) {
  const release = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  signal?.addEventListener('abort', () => release.resolve(), { once: true });
  h.state.hold = release.promise;
  h.state.during = async () => running.resolve();

  h.claude.reply = (prompt) =>
    prompt === 'Work' || prompt.startsWith('Witch') || prompt.startsWith(follow)
      ? undefined
      : `re: ${prompt}`;

  return { running: running.promise, release: () => release.resolve() };
}

test('a typed review shows its command under You', async (t) => {
  const h = await harness(t);
  await h.coordinator.review('plan.md');

  assert.deepEqual(
    h.coordinator.snapshot.items
      .filter((item) => item.text === '/review plan.md')
      .map(({ kind, title }) => ({ kind, title })),
    [{ kind: 'user', title: undefined }],
  );
});

test('a review requested during connection credits Codex before the conversation switches from Claude', async (t) => {
  const h = await setup(t);
  await h.coordinator.send('First');
  let source: string | undefined;

  h.codex.beforeCheck = async () => {
    h.codex.beforeCheck = undefined;
    source = h.coordinator.snapshot.conversation!.agent;
    await h.coordination.requestReview!('plan.md');
  };

  await h.coordinator.send('Next');
  assert.equal(h.coordinator.snapshot.error, undefined);
  await settled(h);
  assert.equal(source, 'claude');

  const rows = h.coordinator.snapshot.items.filter(
    (item) => item.text === '/review plan.md',
  );

  assert.deepEqual(
    rows.map((item) => item.title),
    ['codex'],
  );
});

test.for(['setup', 'compact', 'display', 'enqueue', 'write'] as const)(
  'a newly listed spell during review prompt %s appears once after review',
  async (stage, t) => {
    const h = await harness(t);
    const reviewers = held(h, t.signal);
    const review = requestAndContinue(h);
    await reviewers.running;
    const { coordinator } = h;
    const { session, options } = h.claude.sessions.at(-1)!;
    const prompt = '/status';

    const shown = () =>
      coordinator.snapshot.items.filter(
        (row) => row.kind === 'user' && row.text === prompt,
      );

    const list = () =>
      options.onEvent({
        type: 'skills',
        skills: [{ name: 'status', description: 'Read status' }],
      });

    if (stage === 'setup')
      vi.spyOn(session, 'contextUsage').mockImplementationOnce(async () => {
        list();

        return 90;
      });

    if (stage === 'compact') {
      vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(90);
      const compact = session.compact.bind(session);

      vi.spyOn(session, 'compact').mockImplementationOnce(
        async (start, write) => {
          try {
            return await compact(start, (kind) => {
              list();
              write?.(kind);
            });
          } catch (error) {
            if (!(error instanceof Refusal)) throw error;

            return { status: 'interrupted', text: '', inputUnsent: true };
          }
        },
      );
    }

    const checked = Promise.withResolvers<boolean>();
    const queued = stage === 'enqueue' || stage === 'write';

    if (queued) {
      vi.spyOn(session, 'send').mockImplementationOnce(async (_, input) => {
        const turn = createTurn();
        let vetoed = false;

        const writes = new InputWrites({
          current: () => turn,
          closed: () => false,
          guard: (write) => write,
          unsent: () => {
            vetoed = true;
          },
          idle: () => {},
        });

        const stdin = new PassThrough();
        writes.observe(stdin);
        const admitted = input!.canDispatch!();
        writes.initial(turn, 'prompt', input!);

        if (stage === 'enqueue') list();

        const ready = await writes.take('prompt');

        if (stage === 'write') list();

        if (ready !== false)
          stdin.write(JSON.stringify({ type: 'user', uuid: 'prompt' }));

        checked.resolve(
          admitted &&
            ready === (stage === 'write') &&
            stdin.readableLength === 0 &&
            vetoed,
        );

        return { status: 'interrupted', text: '', inputUnsent: true };
      });
    }

    let compacting = false;
    let displayed = false;

    const off = coordinator.subscribe(() => {
      compacting ||= coordinator.snapshot.phase === 'compacting';

      if (!shown().length) return;

      off();
      displayed = true;

      if (stage === 'display') list();
    });

    t.onTestFinished(off);
    const noticesBefore = h.notices();
    await coordinator.send(prompt);

    if (queued && !(await checked.promise)) {
      reviewers.release();
      await review;
      assert.fail('Claude did not veto the queued prompt before writing it');
    }

    await when(
      coordinator,
      () =>
        coordinator.snapshot.skills.some(({ name }) => name === 'status') &&
        coordinator.snapshot.queue[0] === prompt,
    );

    off();
    const during = shown();
    const noticesDuring = h.notices();
    const compactions = h.claude.compactions.length;
    reviewers.release();
    await review;
    assert.equal(compacting, stage === 'compact');
    assert.equal(compactions, 0);
    assert.deepEqual(noticesDuring, noticesBefore);
    assert.equal(displayed, stage !== 'setup' && stage !== 'compact');
    assert.deepEqual(during, []);
    assert.equal(shown().length, 1);

    assert.equal(
      h.claude.inputs.filter((input) => input.skill?.name === 'status').length,
      1,
    );
  },
);

test("a prompt sent while reviewers run is answered before the review's outcome, and the review settles", async (t) => {
  const h = await harness(t);
  const reviewers = held(h, t.signal);
  const review = requestAndContinue(h);

  try {
    await reviewers.running;
    const { session } = h.claude.sessions.at(-1)!;
    vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(90);
    await h.coordinator.send('typed meanwhile');
    await answered(h, 'typed meanwhile');
    assert.deepEqual(h.claude.compactions, [session.info.id]);
    assert.equal(h.coordinator.snapshot.phase, 'running');
    assert.deepEqual(h.coordinator.snapshot.queue, []);
    assert.equal(h.notice('Review finished'), undefined);
  } finally {
    reviewers.release();
  }

  await review;

  const input = h.claude.inputs.find(
    ({ prompt }) => prompt === 'typed meanwhile',
  )!;

  assert.match(input.context!, reading);
  assert.doesNotMatch(input.context!, /Context retained from before/);
  assert.ok(h.notice('Review finished'));

  assert.deepEqual(
    prompts(h).map((prompt) => prompt.slice(0, follow.length)),
    ['Work', 'typed meanwhile', follow],
  );
});

test('a queued review prompt can file a GitHub issue while checkout writes stay blocked', async (t) => {
  const h = await harness(t);
  const reviewers = held(h, t.signal);
  const bin = await scratch('witch-review-issues-');
  const log = join(bin, 'requests');
  const url = 'https://github.com/example/project/issues/17';

  await writeFile(
    join(bin, 'gh'),
    String.raw`#!${process.execPath}
    const fs = require('node:fs');
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.appendFileSync(process.env.ISSUE_LOG, JSON.stringify({
      cwd: process.cwd(), args: process.argv.slice(2), ...request,
    }) + '\n');
    const { query } = request;
    const issue = { url: '${url}' };
    const search = { nodes: [{ ...issue, state: 'CLOSED', repository: { nameWithOwner: 'example/project' } }] };
    if (query.includes('search(')) console.log(JSON.stringify({ data: { search } }));
    else if (query.includes('createIssue(') && request.variables.input.title === 'Missing receipt') {
      console.log(JSON.stringify({ data: { createIssue: { issue: null } } }));
    } else if (query.includes('createIssue(')) {
      console.log(JSON.stringify({ data: { createIssue: { issue } }, errors: [{ message: 'Field read failed' }] }));
      process.exitCode = 1;
    } else console.log(JSON.stringify({ data: { repository: { id: 'repository-id' } } }));
  `,
    { mode: 0o700 },
  );

  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('ISSUE_LOG', log);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  await git('-C', h.cwd, ...identity, 'commit', '--allow-empty', '-m', 'base');
  const review = requestAndContinue(h);
  await reviewers.running;
  t.signal.addEventListener('abort', reviewers.release, { once: true });
  let searchAfterReview: (() => Promise<unknown>) | undefined;

  try {
    const { options } = h.claude.sessions.at(-1)!;
    const turn = createTurn();
    turn.initialInput = 'prompt';
    turn.inputs.set('prompt', { pending: true });
    const owned = vi.fn(() => (ownsCalls(turn, true) ? turn : undefined));

    const { hooks, mcpServers } = interactiveTools(
      options,
      owned,
      () => {},
      t.signal,
      undefined,
    );

    const server = mcpServers?.witch_review_issues;
    assert.ok(server?.type === 'sdk');
    const { instance } = server;

    type Transport = Parameters<typeof instance.connect>[0];

    let reply = Promise.withResolvers<unknown>();

    const transport: Transport = {
      start: async () => {},
      close: async () => transport.onclose?.(),
      send: async (message) =>
        reply.resolve('result' in message ? message.result : message),
    };

    await instance.connect(transport);
    t.onTestFinished(() => instance.close());
    let id = 0;

    const rpc = async (method: string, params?: Record<string, unknown>) => {
      reply = Promise.withResolvers<unknown>();
      transport.onmessage!({ jsonrpc: '2.0', id: ++id, method, params });

      return reply.promise;
    };

    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    });

    assert.match(JSON.stringify(await rpc('tools/list')), /"name":"issue"/);

    const issueCall = (request: object) =>
      rpc('tools/call', {
        name: 'issue',
        arguments: {
          request: { owner: 'example', name: 'project', ...request },
        },
      });

    const search = { action: 'search', terms: 'review prompt' };
    searchAfterReview = () => issueCall(search);
    assert.match(JSON.stringify(await searchAfterReview()), /"isError":true/);
    const head = await git('-C', h.cwd, 'rev-parse', 'HEAD');
    const target = join(h.cwd, 'plan.md');
    const bytes = await readFile(target);
    const onSend = h.claude.onSend;

    let result:
      | {
          search: unknown;
          created: unknown;
          missingReceipt: unknown;
          afterOwnershipChanged: unknown;
          beforeAcknowledgement: unknown;
          decisions: unknown[];
        }
      | undefined;

    h.claude.onSend = async (prompt) => {
      if (prompt !== 'file the issue') return onSend?.(prompt);

      const beforeAcknowledgement = await issueCall(search);
      turn.inputs.get('prompt')!.pending = false;
      const hook = hooks!.PreToolUse!.at(-1)!.hooks[0]!;

      const decisions = await Promise.all(
        [
          ['Bash', { command: 'git checkout --detach' }],
          ['Edit', { file_path: target }],
        ].map(([tool_name, tool_input]) =>
          hook(
            {
              hook_event_name: 'PreToolUse',
              cwd: h.cwd,
              tool_name,
              tool_input,
            } as never,
            undefined,
            { signal: t.signal },
          ),
        ),
      );

      result = {
        decisions,
        beforeAcknowledgement,
        afterOwnershipChanged: undefined,
        search: await issueCall(search),
        created: await issueCall({
          action: 'create',
          title: 'Review prompt issue',
          body: 'Literal @- input',
          issueTypeId: 'bug-id',
          issueFields: [
            { fieldId: 'priority-id', singleSelectOptionId: 'medium-id' },
          ],
        }),
        missingReceipt: await issueCall({
          action: 'create',
          title: 'Missing receipt',
          body: 'Test null issue',
        }),
      };

      owned
        .mockReturnValueOnce(turn)
        .mockReturnValueOnce(turn)
        .mockReturnValueOnce(createTurn());

      result.afterOwnershipChanged = await issueCall({
        action: 'create',
        title: 'Previous turn',
        body: 'Must never reach the mutation',
      });

      turn.spent = true;
    };

    await h.coordinator.send('file the issue');
    await answered(h, 'file the issue');
    assert.equal(h.notice('Review finished'), undefined);

    assert.match(
      h.claude.inputs.find(({ prompt }) => prompt === 'file the issue')!
        .context!,
      /mcp__witch_review_issues__issue for its supported actions.*Defer other issue actions until the review ends/,
    );

    assert.ok(result);
    assert.equal(result.decisions.length, 2);

    for (const decision of result.decisions)
      assert.match(JSON.stringify(decision), /"permissionDecision":"deny"/);

    for (const denial of [
      result.beforeAcknowledgement,
      result.afterOwnershipChanged,
    ])
      assert.match(
        JSON.stringify(denial),
        /works only during a prompt answered while/,
      );

    assert.match(JSON.stringify(result.search), /CLOSED/);
    assert.match(JSON.stringify(result.created), /"isError":false/);
    assert.ok(JSON.stringify(result.created).includes(url));
    assert.ok(JSON.stringify(result.created).includes('Field read failed'));
    assert.match(JSON.stringify(result.missingReceipt), /"isError":true/);

    assert.match(
      JSON.stringify(result.missingReceipt),
      /before retrying the write/,
    );

    const requests = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    assert.equal(requests.length, 6);
    assert.match(requests[5].query, /query.*repository/);

    for (const request of requests) {
      assert.equal(request.cwd, '/');

      assert.deepEqual(request.args, [
        'api',
        'graphql',
        '--hostname',
        'github.com',
        '--input',
        '-',
      ]);
    }

    assert.equal(
      requests[0].variables.query,
      'repo:example/project is:issue review prompt',
    );

    assert.deepEqual(requests[2].variables.input, {
      repositoryId: 'repository-id',
      title: 'Review prompt issue',
      body: 'Literal @- input',
      issueTypeId: 'bug-id',
      issueFields: [
        { fieldId: 'priority-id', singleSelectOptionId: 'medium-id' },
      ],
    });

    assert.equal(
      (await git('-C', h.cwd, 'rev-parse', 'HEAD')).stdout,
      head.stdout,
    );

    assert.deepEqual(await readFile(target), bytes);
  } finally {
    reviewers.release();
    await review;
  }

  assert.match(JSON.stringify(await searchAfterReview!()), /"isError":true/);
  assert.ok(h.notice('Review finished'));
});

test('the correction turn waits for a prompt turn that outlasts the reviewers', async (t) => {
  const h = await harness(t);
  const gate = new TurnGate();
  const returned = Promise.withResolvers<void>();
  h.state.outcome = () => ({ findings: [{ line: 5, blocking: false }] });
  h.corrections.push(() => h.setLines({ 5: 'fixed five' }));

  h.state.during = async () => {
    h.claude.gate = gate;
    void h.coordinator.send('typed meanwhile');
    await gate.entered;
    h.claude.gate = undefined;
    setImmediate(returned.resolve);
  };

  const review = requestAndContinue(h);
  await returned.promise;
  assert.equal(h.correctionInputs().length, 0);
  gate.open();
  await review;
  const sent = prompts(h);

  assert.ok(
    sent.indexOf('typed meanwhile') <
      sent.findIndex((prompt) => prompt.startsWith('Witch review:')),
  );

  assert.ok(h.notice('Review finished'));
});

test('nothing joins a prompt turn: a later prompt takes the next one', async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const gate = new TurnGate();
  const review = requestAndContinue(h);
  await reviewers.running;
  h.claude.gate = gate;
  void h.coordinator.send('first');
  await gate.entered;
  h.claude.gate = undefined;
  await h.coordinator.send('second');
  assert.deepEqual(h.claude.steers, []);
  assert.deepEqual(h.coordinator.snapshot.queue, ['second']);
  gate.open();
  await answered(h, 'second');
  assert.deepEqual(h.claude.steers, []);
  assert.equal(h.notice('Review finished'), undefined);
  reviewers.release();
  await review;

  assert.deepEqual(
    prompts(h).map((prompt) => prompt.slice(0, follow.length)),
    ['Work', 'first', 'second', follow],
  );
});

test('a prompt turn that changes a target stops the review, and no digest is reported for it', async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const onSend = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'edit it') await h.setLines({ 3: 'edited by the prompt' });
    else await onSend?.(prompt);
  };

  const review = requestAndContinue(h);
  await reviewers.running;
  await h.coordinator.send('edit it');
  await answered(h, 'edit it');
  reviewers.release();
  await review;
  assert.equal(h.notice('Review finished'), undefined);
  assert.match(reported(h), /the targets changed while reviewers read them/);
  assert.doesNotMatch(followUps(h)[0]!.prompt, /Reviewed target SHA-256/);
});

test('a prompt turn that fails stops the review and admits no other prompt', async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const gate = new TurnGate();
  // no follow-up turn comes, so the request's wait for one is left behind
  void requestAndContinue(h).catch(() => {});
  await reviewers.running;
  h.claude.gate = gate;
  h.claude.failNext = true;
  void h.coordinator.send('fails');
  await gate.entered;
  h.claude.gate = undefined;
  await h.coordinator.send('waits');
  gate.open();
  await when(h.coordinator, () => !!h.notice('Overloaded'));
  assert.equal(h.coordinator.snapshot.phase, 'running');
  assert.deepEqual(h.coordinator.snapshot.queue, ['waits']);
  reviewers.release();
  await when(h.coordinator, () => h.coordinator.snapshot.phase === 'idle');

  assert.ok(
    h.notice('Review stopped: a prompt sent during the review did not settle'),
  );

  assert.equal(h.coordinator.snapshot.error, undefined);
  assert.equal(followUps(h).length, 0);
  assert.deepEqual(prompts(h), ['Work', 'fails']);
});

const stages = {
  'send setup': 'Setup failed',
  compaction: 'Compaction failed',
  'natively interrupted compaction': 'Turn interrupted',
} as const;

for (const [stage, error] of Object.entries(stages))
  test(`a failed ${stage} leaves the prompt queued and the review running`, async (t) => {
    const { h, gate, working } = await requesting(t, 'plan.md');
    const reviewers = held(h, t.signal);
    gate.open();

    try {
      await reviewers.running;
      const { session } = h.claude.sessions.at(-1)!;

      if (stage === 'send setup')
        vi.spyOn(session, 'send').mockResolvedValueOnce({
          status: 'failed',
          text: '',
          error,
          inputUnsent: true,
        });
      else {
        vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(99);

        if (stage === 'compaction') h.claude.failNext = true;
        else
          vi.spyOn(session, 'compact').mockResolvedValueOnce({
            status: 'interrupted',
            text: '',
          });
      }

      await h.coordinator.send('typed meanwhile');

      await when(
        h.coordinator,
        () =>
          !!h.notice(error) &&
          h.coordinator.snapshot.queue.includes('typed meanwhile'),
      );

      assert.equal(h.coordinator.snapshot.phase, 'running');
      assert.equal(h.coordinator.snapshot.error, undefined);
    } finally {
      reviewers.release();
    }

    await working;
    await settled(h);
    assert.ok(h.notice('Review finished'));
    assert.match(reported(h), /Witch ran \/review plan\.md: settled/);

    assert.deepEqual(
      prompts(h).map((prompt) => prompt.slice(0, follow.length)),
      ['Work', 'typed meanwhile', follow],
    );
  });

test('a review prompt compaction that throws leaves the phase running while the reviewers finish', async (t) => {
  const { h, gate, working } = await requesting(t, 'plan.md');
  const reviewers = held(h, t.signal);
  gate.open();

  try {
    await reviewers.running;
    const { session } = h.claude.sessions.at(-1)!;
    vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(99);

    vi.spyOn(h.coordinator['turns'], 'compact').mockRejectedValueOnce(
      new Error('Compaction setup failed'),
    );

    await h.coordinator.send('typed meanwhile');
    await when(h.coordinator, () => !!h.coordinator.snapshot.error);
    assert.equal(h.coordinator.snapshot.error, 'Compaction setup failed');
    assert.equal(h.coordinator.snapshot.phase, 'running');
  } finally {
    reviewers.release();
  }

  await working;
});

test('a shutdown timeout reconnecting for review prompt compaction keeps the restart error', async (t) => {
  const { h, gate, working } = await requesting(t, 'plan.md');
  const reviewers = held(h, t.signal);
  gate.open();
  await reviewers.running;
  const { session } = h.claude.sessions.at(-1)!;
  const timeout = new NativeStopTimeout();

  try {
    // a different project needs a new session with the new memory directories.
    await git(
      '-C',
      h.cwd,
      'remote',
      'set-url',
      'origin',
      'https://example.com/witch/changed.git',
    );

    vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(99);
    vi.spyOn(session, 'close').mockRejectedValueOnce(timeout);
    await h.coordinator.send('typed meanwhile');
    await when(h.coordinator, () => !!h.notice(timeout.message));
  } finally {
    reviewers.release();
  }

  await working;
  assert.equal(h.coordinator.snapshot.phase, 'error');
  assert.deepEqual(h.coordinator.snapshot.queue, ['typed meanwhile']);

  await assert.rejects(
    h.coordinator.send('another'),
    /Restart Witch: Native agent shutdown timed out/,
  );
});

test('Escape during a prompt turn stops the review without a prompt-settlement stop', async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const gate = new TurnGate();
  void requestAndContinue(h).catch(() => {});
  await reviewers.running;
  h.claude.gate = gate;
  void h.coordinator.send('typed meanwhile');
  await gate.entered;
  h.claude.gate = undefined;
  const stopping = h.coordinator.interrupt();
  // the scripted reviewers exit only when released, as real ones do on the stop
  reviewers.release();
  await stopping;
  await when(h.coordinator, () => h.coordinator.snapshot.phase === 'idle');
  assert.equal(h.notice('Review finished'), undefined);
  assert.ok(h.notice('Turn interrupted'));
  assert.ok(!h.notices().some((text) => text.includes('did not settle')));
  assert.equal(h.coordinator.snapshot.error, undefined);
  assert.equal(followUps(h).length, 0);
});

test("a prompt turn stays on the review's runtime when balancing would move an ordinary prompt", async (t) => {
  const h = await setup(t);
  const reviewers = held(h);
  // `Work` spends the direct choice's protected turn, so the next typed prompt would move to Codex
  void requestAndContinue(h).catch(() => {});
  await reviewers.running;
  await h.coordinator.send('typed meanwhile');
  await answered(h, 'typed meanwhile');
  assert.deepEqual(prompts(h), ['Work', 'typed meanwhile']);
  assert.deepEqual(h.codex.inputs, []);
  assert.equal(h.coordinator.snapshot.native?.agent, 'claude');
  reviewers.release();
  await when(h.coordinator, () => !!h.notice('Review finished'));
});

test('a familiar report waits in the inbox through a prompt turn', async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const review = requestAndContinue(h);
  await reviewers.running;

  await h.coordinator['delivery'].familiarReport(
    h.coordinator.snapshot.conversation!,
    'scout',
    'found it',
    new AbortController().signal,
    'Familiar report',
  );

  await h.coordinator.send('typed meanwhile');
  await answered(h, 'typed meanwhile');
  assert.equal(h.claude.inputs.at(-1)!.familiarReports, undefined);
  reviewers.release();
  await review;

  assert.ok(
    h.claude.inputs.some(({ familiarReports }) =>
      familiarReports?.some((text) => text.includes('found it')),
    ),
  );
});

test('a ! command sent while reviewers run waits for the review', async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const review = requestAndContinue(h);
  await reviewers.running;
  await h.coordinator.send('!true');
  await h.coordinator.send('behind it');
  assert.deepEqual(h.coordinator.snapshot.queue, ['!true', 'behind it']);
  assert.deepEqual(h.claude.shells, []);
  reviewers.release();
  await review;
  await settled(h);
  assert.deepEqual(h.claude.shells, ['true']);
  assert.ok(h.notice('Review finished'));
});

test("a prompt sent while a typed /review's reviewers run waits for it", async (t) => {
  const h = await harness(t);
  const reviewers = held(h);
  const runs = batches(h);
  runs.submit([{ name: 'review', argument: 'plan.md' }]);
  await reviewers.running;
  await h.coordinator.send('typed meanwhile');
  await h.coordinator['delivery'].reviewTurns['turn']?.done;
  assert.deepEqual(h.coordinator.snapshot.queue, ['typed meanwhile']);
  assert.deepEqual(prompts(h), []);
  reviewers.release();
  await runs.idle();
  await answered(h, 'typed meanwhile');
  assert.ok(h.notice('Review finished'));
});

/** a ReviewTurns over stand-ins, with the prompt turns it started; `settle` stands in for a turn's memory publication and `result` is what each turn returns. */
function turns(
  host: Partial<ReviewTurnsHost> = {},
  settle: (work: (beside: boolean) => Promise<boolean>) => Promise<unknown> = (
    work,
  ) => work(false),
  result: TurnResult = { status: 'completed', text: '' },
) {
  const state = { ready: true, ran: [] as string[], operations: 0 };

  const reviewTurns = new ReviewTurns(
    {
      conversation: () => createConversation(process.cwd(), 'claude'),
      cancelled: () => false,
      halted: () => false,
      snapshot: () => ({ phase: 'running' }),
      failed: () => {},
      notice: () => {},
      report: (error) => {
        throw error;
      },
      operate: async (operation) => {
        state.operations++;
        await operation();
      },
      held: () => undefined,
      ...host,
    },
    { run: async () => result },
    { settlement: { run: settle }, settleNotes: async () => {} } as never,
    {
      ready: () => state.ready,
      run: async () => {
        // the queue held one prompt
        state.ready = false;
        state.ran.push(`review ${state.operations}`);

        return { delivered: true, result };
      },
    },
  );

  return { reviewTurns, state };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a stopped review's late reviewers neither open a prompt turn in the next review nor close its window", async () => {
  const { reviewTurns, state } = turns();
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  let late!: Promise<unknown>;
  state.ready = false;

  await reviewTurns.operation(async () => {
    late = reviewTurns
      .reviewers({ run: () => first.promise } as never)
      .run({} as never);

    await tick();
  });

  state.ready = true;

  await reviewTurns.operation(async () => {
    reviewTurns.wake();
    await tick();
    assert.deepEqual(state.ran, []);
    state.ready = false;

    const reviewers = reviewTurns
      .reviewers({ run: () => second.promise } as never)
      .run({} as never);

    first.resolve('late');
    await late;
    state.ready = true;
    reviewTurns.wake();
    await tick();
    assert.deepEqual(state.ran, ['review 2']);
    second.resolve('done');
    await reviewers;
  });
});

test('a prompt held while a prompt turn could not start is answered on the next wake', async () => {
  const { reviewTurns, state } = turns();
  const reviewers = Promise.withResolvers<string>();
  state.ready = false;

  await reviewTurns.operation(async () => {
    const running = reviewTurns
      .reviewers({ run: () => reviewers.promise } as never)
      .run({} as never);

    await tick();
    assert.deepEqual(state.ran, []);
    state.ready = true;
    reviewTurns.wake();
    await tick();
    assert.deepEqual(state.ran, ['review 1']);
    reviewers.resolve('done');
    await running;
  });
});

const unsaved = 'memory notes were left unsaved';
const unpublished = async () => assert.fail('memory was published');

const unsettled: [string, string, ...Parameters<typeof turns>][] = [
  [
    'a stop that also failed the turn',
    'a stop was asked',
    { cancelled: () => true, halted: () => true },
    unpublished,
  ],
  [
    'an error',
    'a failure or error is unresolved',
    { halted: () => true },
    unpublished,
  ],
  ['notes its turn left unsaved', unsaved, {}, (work) => work(true)],
  [
    'a close, which also asks a stop',
    'Witch is closing',
    { cancelled: () => true, snapshot: () => ({ phase: 'closing' }) },
    unpublished,
  ],
  [
    'settlement turned off with no error published',
    unsaved,
    {},
    async () => undefined,
  ],
];

for (const [condition, reason, ...stand] of unsettled)
  test(`a completed correction turn names ${condition} as what kept it from settling`, async () => {
    const { reviewTurns } = turns(...stand);

    assert.deepEqual(
      await reviewTurns.correction({ instruction: '', report: '' }),
      { unsettled: reason },
    );
  });

for (const [ended, status] of [
  ['failed', 'failed'],
  ['was interrupted', 'interrupted'],
] as const)
  test(`a correction turn that replied and ${ended} names nothing that kept it from settling`, async () => {
    const { reviewTurns } = turns({}, unpublished, {
      status,
      text: 'replied',
      final: 'replied',
    });

    assert.equal(
      await reviewTurns.correction({ instruction: '', report: '' }),
      undefined,
    );
  });

test('a correction turn whose memory settlement throws fails with that error', async () => {
  const stuck = new Error('memory is stuck in a rebase');

  const { reviewTurns } = turns({}, async () => {
    throw stuck;
  });

  await assert.rejects(
    reviewTurns.correction({ instruction: '', report: '' }),
    stuck,
  );
});

/** a review's reviewer wait, during which the stand-in queue's one prompt goes as a turn. */
const reviewerWait = (reviewTurns: ReviewTurns) =>
  reviewTurns.operation(async () => {
    await reviewTurns
      .reviewers({ run: async () => tick() } as never)
      .run({} as never);
  });

test('a completed prompt turn stops the review if a live writer defers settlement', async () => {
  const { reviewTurns } = turns({}, (work) => work(true));

  await assert.rejects(reviewerWait(reviewTurns), {
    message:
      'a prompt sent during the review did not settle: memory notes were left unsaved',
  });
});

test('a prompt turn whose memory settlement throws stops the review with that error and still reports it', async () => {
  const stuck = new Error('memory is stuck in a rebase');
  const reported: unknown[] = [];

  const { reviewTurns } = turns(
    { report: (error) => reported.push(error) },
    async () => {
      throw stuck;
    },
  );

  await assert.rejects(reviewerWait(reviewTurns), {
    message:
      'a prompt sent during the review did not settle: memory is stuck in a rebase',
  });

  assert.deepEqual(reported, [stuck]);
});
