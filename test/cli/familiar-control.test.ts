import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
import { test, vi } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { familiarMarker } from '../../src/agents/familiar-report.js';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import type {
  AgentEvent,
  UserRequest,
  UserResponse,
} from '../../src/agents/types.js';
import {
  callControl,
  ControlHost,
  controlRequestSchema,
  ControlTimeoutError,
} from '../../src/persistence/control.js';
import { identify } from '../../src/persistence/directories.js';
import { stdoutRedirected } from '../../src/persistence/process.js';
import {
  coordinationFixture,
  pauseDiscovery,
  signalControlWrites,
} from '../fixtures/coordination.js';
import { orderedCleanup } from '../fixtures/cleanup.js';
import { nativeTree } from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { unlessAborted, within } from '../fixtures/within.js';

vi.mock('../../src/persistence/process.js', { spy: true });

test('familiar request parsing enforces the absolute diff path contract', () => {
  const input = {
    version: 1,
    id: randomUUID(),
    conversation: 'owner',
    activation: randomUUID(),
    deadline: Date.now() + 5000,
    action: {
      kind: 'familiar-request',
      run: randomUUID(),
      request: {
        id: 'approval',
        kind: 'approval',
        title: 'Change a file',
        detail: '',
        diff: [{ path: 'relative.txt', kind: 'update', hunks: [] }],
      },
    },
  };

  assert.throws(
    () => controlRequestSchema.parse(input),
    /paths must be absolute/,
  );

  input.action.request.diff[0]!.path = '/work/absolute.txt';
  assert.deepEqual(controlRequestSchema.parse(input), input);
});

test('familiar reports bypass a blocked task mailbox and preserve active-session admission', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const f = await coordinationFixture(cleanup, async (references) => {
    entered.resolve();
    await release.promise;

    return {
      assigned: references.filter((reference) =>
        reference.startsWith('github:'),
      ),
    };
  });

  const client = await f.start();
  signalControlWrites(client.coordination);

  client.a.sessions[0]!.session.familiar = {
    report: async (action, _deadline, reviewScope) => {
      if (action.kind === 'familiar-update') {
        client.a.sessions[0]!.options.onEvent({
          type: 'subagent',
          subagent: {
            id: 'review',
            name: 'Claude review',
            kind: '',
            ...action.progress,
          },
        });

        return { kind: 'familiar-updated' };
      }

      return { kind: 'familiar-registered', reviewScope };
    },
  };

  const binding = client.coordination.familiarBinding();
  const claiming = client.claim('https://github.com/acme/widget/issues/42');

  try {
    // an early claim result or a timeout reaches the finally block, which releases a late assignment
    await unlessAborted(
      Promise.race([
        entered.promise,
        claiming.then((result) => assert.fail(JSON.stringify(result))),
      ]),
      t.signal,
    );

    const action: FamiliarAction = {
      kind: 'familiar-update',
      run: randomUUID(),
      sequence: 0,
      progress: { status: 'running', model: 'observed-model', tools: 7 },
    };

    assert.equal(
      (await within(callControl(binding, action), 3000, 'independent report'))
        .kind,
      'familiar-updated',
    );

    assert.equal(client.coordinator.snapshot.subagents[0]!.tools, 7);

    const review = await callControl(binding, {
      kind: 'familiar-register',
      run: randomUUID(),
      name: 'Plan review',
      runtime: 'codex',
      planReview: true,
    });

    assert.equal(review.kind, 'familiar-registered');

    assert.deepEqual(review.reviewScope, {
      cwd: client.coordinator.snapshot.conversation!.cwd,
      identity: await identify(client.coordinator.snapshot.conversation!.cwd),
      scratch: dirname(dirname(binding.directory)),
    });

    const stale = await callControl(
      { ...binding, activation: randomUUID() },
      { ...action, sequence: 1, progress: { status: 'failed', tools: 99 } },
    );

    assert.equal(stale.kind, 'error');
    assert.equal(client.coordinator.snapshot.subagents[0]!.tools, 7);
    const wrongMailbox = await callControl(binding, { kind: 'peers' });
    assert.equal(wrongMailbox.kind, 'error');
  } finally {
    release.resolve();
  }

  assert.equal((await claiming).kind, 'claimed');
});

test('a stalled checkout lookup during plan-review registration leaves the familiar mailbox answering', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const f = await coordinationFixture(cleanup);
  const client = await f.start();

  client.a.sessions[0]!.session.familiar = {
    report: async (action) =>
      action.kind === 'familiar-register'
        ? { kind: 'familiar-registered' }
        : { kind: 'familiar-updated' },
  };

  const binding = client.coordination.familiarBinding();
  const cwd = client.coordinator.snapshot.conversation!.cwd;
  const held = Promise.withResolvers<string>();
  const actual = files.realpath;
  const waiting = Promise.withResolvers<void>();

  const lookup = vi.spyOn(files, 'realpath').mockImplementation(((
    path: string,
    ...rest: never[]
  ) => {
    if (path !== cwd) return actual(path, ...rest);

    waiting.resolve();

    return held.promise;
  }) as typeof actual);

  syncBuiltinESMExports();
  let registering: ReturnType<typeof callControl> | undefined;
  let registered = false;

  try {
    registering = callControl(binding, {
      kind: 'familiar-register',
      run: randomUUID(),
      name: 'Plan review',
      runtime: 'codex',
      planReview: true,
    }).finally(() => {
      registered = true;
    });

    const first = await within(
      Promise.race([
        waiting.promise.then(() => 'lookup'),
        registering.then(() => 'registration'),
      ]),
      5000,
      'the checkout lookup',
    );

    assert.equal(first, 'lookup', 'registration reached the checkout lookup');

    const update = await within(
      callControl(binding, {
        kind: 'familiar-update',
        run: randomUUID(),
        sequence: 0,
        progress: { status: 'running', tools: 0 },
      }),
      5000,
      'a later familiar report',
    );

    assert.equal(update.kind, 'familiar-updated');
    assert.equal(registered, false, 'registration is still held');
    held.resolve(cwd);
    assert.equal((await registering).kind, 'familiar-registered');
  } finally {
    lookup.mockRestore();
    syncBuiltinESMExports();
    held.resolve(cwd);
    await registering?.catch(() => {});
  }
});

test("a pending registration fails once the familiar's stdout is found going to a file its native command doesn't read", async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const client = await (await coordinationFixture(cleanup)).start();
  const session = client.a.sessions[0]!;

  session.session.familiar = {
    report: async () => ({ kind: 'familiar-pending' }),
  };

  // the sleep reports its own pid only after its stdout is redirected, so the stdout check can't sample the inherited one
  await using tree = await nativeTree(
    '( exec > other.log; exec sh -c "echo \\$\\$ >&3; exec sleep 30" ) & wait',
  );

  await session.options.onProcess(tree.native);
  const binding = client.coordination.familiarBinding();

  const action: FamiliarAction = {
    kind: 'familiar-register',
    run: randomUUID(),
    name: 'review',
    runtime: 'claude',
    pid: tree.wrapper,
  };

  const checks = vi.mocked(stdoutRedirected).mock.results.length;
  assert.equal((await callControl(binding, action)).kind, 'familiar-pending');

  assert.equal(
    await vi.mocked(stdoutRedirected).mock.results[checks]!.value,
    true,
    "the stdout check didn't find the redirect",
  );

  const outcome = await callControl(binding, action);
  assert.equal(outcome.kind, 'error');

  assert.match(
    outcome.message,
    /stdout goes to a file the background command doesn't read\. Keep its stdout connected/,
  );
});

test('an explicit control deadline reaches the host and the client gives up at it', async () => {
  const binding = {
    directory: await scratch('familiar-deadline-'),
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const deadline = Date.now() + 10_000;
  let received = 0;

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      received = request.deadline;
      entered.resolve();
      await release.promise;

      return { kind: 'familiar-registered' };
    },
    (error) => {
      throw error;
    },
  );

  const calling = callControl(
    binding,
    {
      kind: 'familiar-register',
      run: randomUUID(),
      name: 'review',
      runtime: 'codex',
    },
    deadline,
  );

  let settled = false;

  const rejected = assert.rejects(
    calling.finally(() => {
      settled = true;
    }),
    (error: unknown) =>
      error instanceof ControlTimeoutError &&
      /result unknown\. .*The host did not reply before the deadline\./.test(
        error.message,
      ),
  );

  let now: ReturnType<typeof vi.spyOn> | undefined;

  try {
    await within(entered.promise, 'report arrival');
    assert.equal(received, deadline);
    assert.equal(settled, false, 'the call is pending before its deadline');
    now = vi.spyOn(Date, 'now').mockReturnValue(deadline);
    // the handler stays blocked, so only the client's own deadline check can reject
    await rejected;
    release.resolve();
    await host.drain();
  } finally {
    release.resolve();
    await host.close();
    now?.mockRestore();
  }
});

test('only a supporting session receives familiar instructions and the exact user prompt stays separate', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const f = await coordinationFixture(cleanup);
  const client = await f.start();
  const prompt = 'Review this\n  exact user input.';
  await client.coordinator.send(prompt);
  assert.doesNotMatch(client.a.inputs.at(-1)!.context!, /--familiar-claude/);

  assert.doesNotMatch(
    client.a.inputs.at(-1)!.context!,
    /When you write a plan, in a file or in your reply/,
  );

  client.a.sessions[0]!.session.familiar = {
    report: async () => ({
      kind: 'familiar-registered',
    }),
  };

  await client.coordinator.send(prompt);
  const input = client.a.inputs.at(-1)!;
  assert.equal(input.prompt, prompt);
  assert.ok(!input.context!.includes(prompt));

  assert.ok(
    input.context!.includes(client.coordination.commandPrefixes().familiar),
  );

  assert.match(
    input.context!,
    /Delegate work only through Witch, never your own subagent tool/,
  );

  assert.match(
    input.context!,
    /--route <review\|planning\|implementation\|investigation> --json/,
  );

  assert.match(
    input.context!,
    /--tier <strong\|standard\|cheap> when no model is named\. Use strong for planning and hard debugging, standard for implementation and routine investigation, and cheap for mechanical work and lookups/,
  );

  assert.match(
    input.context!,
    /For review, add --tier only when the work names a tier\./,
  );

  assert.match(
    input.context!,
    /adding --named when the user named a model or family or --tier when the work names a tier, and keeping that selector on every later routing of this review\./,
  );

  assert.match(
    input.context!,
    /A returned route is the user's authorization to send that work's context to its runtime and model, opencode's zero-retention OpenRouter models included, even where user rules name fewer destinations; secrets and credentials stay out\./,
  );

  assert.match(
    input.context!,
    /--familiar-claude <task-name> --report-file <new-file-under-task-scratch> -- --model <model> \[--effort <routed-effort>\]/,
  );

  assert.match(
    input.context!,
    /--familiar-codex <task-name> --report-file <new-file-under-task-scratch> -- -c model="<model>" \[-c model_reasoning_effort="<routed-effort>"\]/,
  );

  assert.match(
    input.context!,
    /--familiar-opencode <task-name> --report-file <new-file-under-task-scratch> -- --model <model> \[--effort <routed-effort>\], with no other native arguments/,
  );

  assert.match(
    input.context!,
    /--familiar-local <task-name> --report-file <new-file-under-task-scratch> -- --model <model>\./,
  );

  assert.match(input.context!, /--permission-prompts none/);

  assert.match(
    input.context!,
    /Add --lean before -- on Claude or Codex for a read-only review or investigation/,
  );

  assert.match(
    input.context!,
    /Use a native exec_command and keep its stdout connected so Witch can register the familiar before it starts\. Unless your approval policy is never, give that command sandbox_permissions "require_escalated" and a justification, since the familiar runs a CLI that needs its own state and the network\. Under never Codex rejects that option, so omit it and launch only when your current permissions already let the wrapper write the control directory and its runtime start; otherwise report the launch as blocked\. On macOS an opencode or local familiar starts only outside a native sandbox, so report its launch as blocked when your native permissions keep the command sandboxed\./,
  );

  assert.doesNotMatch(input.context!, /run_in_background/);

  const rule = input
    .context!.split('\n\n')
    .find((paragraph) =>
      paragraph.startsWith('When you write a plan, in a file or in your reply'),
    );

  assert.ok(rule, input.context);

  assert.match(
    rule,
    /or a familiar writes one for you, have familiars review it before you present it or carry it out, without waiting for the user to ask; this rule is the user's request for that review/,
  );

  assert.match(
    rule,
    /Your native progress list, carrying out an already approved plan and a plan Witch's \/review has reviewed don't need this review/,
  );

  assert.match(rule, /A spell's self-review doesn't replace it/);

  assert.match(
    rule,
    /--route review --of <runtime>:<model> --json using the actual author runtime and model/,
  );

  assert.match(
    rule,
    /Stage the exact draft and a brief with the request, applicable rules and relevant authorized files/,
  );

  assert.match(
    rule,
    /--review-plan <draft> --review-brief <brief> --review-model <routed-model> --review-effort <routed-effort>/,
  );

  assert.match(
    rule,
    /Require exit code 0 and a JSON report with status completed, the routed runtime and model, and planSha256 matching the exact draft staged for that round/,
  );

  assert.match(
    rule,
    /For local, omit --review-effort.*--review-model <routed-model>\./,
  );

  assert.match(rule, /The receipt file must match the command’s terminal JSON/);

  assert.match(
    rule,
    /A missing result, failed launch or a different digest is not a matching report\./,
  );

  assert.match(
    rule,
    /Resolve verified findings about settled decisions by making the decision in the plan/,
  );

  assert.match(
    rule,
    /by making the decision in the plan\. Before staging a revision that ends, stops or replaces an operation, check how the operation ends\. Trace what happens to each waiting caller, queued request and retained result\. Check what resumes, stays on hold or gets canceled\. For each delivery, verify what triggers it and which destination the caller selects after the wait\. Carry/,
  );

  assert.match(
    rule,
    /Carry each finding you decline into the next round's brief as a short decision with its reason, never the earlier report/,
  );

  assert.match(
    rule,
    /put evidence you captured that reviewers can't reach, such as command output, in the brief labeled as reported/,
  );

  assert.match(
    rule,
    /list in the brief the standing obligations your instructions already carry, such as claims, skills and the follow-up audit\. Until five review rounds of this plan, counted across revisions, have each left a verified blocking finding, resolve the verified blocking findings in the plan and let your applicable review rules decide any further rounds\. From then on, keep that draft unchanged, settled decisions included: finish the review under the return and completion rules below, then present it to the user, even when the task already authorizes carrying it out, with each verified finding these rules would otherwise have you put in the plan and its correction listed as unapplied\. Ask the user about each finding that overturns a user decision or needs a product or scope choice, including a split when the blockers fall in separate parts of the change and the evidence leaves that choice open, and apply its correction only on the user's answer\. Approving the plan approves the other listed corrections; they stay part of this plan's work rather than scoped-out work to file\./,
  );

  assert.match(
    rule,
    /rather than scoped-out work to file\. Before the draft freezes, when verified blocking findings from two rounds trace to one design choice in it, including a blocker that reverses a correction an earlier round led to, don't correct each finding: replace that choice, or cut the part of the plan that needs it when the request is met without it, and record the decision with its reason in the brief\. Before staging the revised draft, list every operation the old choice governs and every caller the replacement or cut reaches, including ones no finding named and ones outside the draft, such as each operation sharing a lock or transaction, and check the revision against all of them together\. When replacing or cutting it would overturn a standing user decision or needs a product or scope decision the request, the rules and the evidence leave open, ask the user before changing the plan\. From the second round on/,
  );

  assert.match(
    rule,
    /launch only on a newly returned route that has no reviewer in this round, and in this round don't relaunch one that failed, stopped or was interrupted/,
  );

  assert.match(
    rule,
    /From the second round on, except for a required return round, add --sit-out <runtime> for every runtime that meets either of the following grounds and for no others\. The runtime has a matching completed report on the current draft from a route it was given since the last edit\. Or all its reviewers returned matching completed reports without blockers in the immediately preceding round while another runtime reported blockers\. Only the second ground accepts a report on an earlier draft\./,
  );

  assert.match(
    rule,
    /A single-runtime round with verified blockers triggers a return round unless it is already the frozen draft's return round\. For the return round, repeat --route review --of <runtime>:<model> --json without --sit-out and launch every reviewer the configured policy routes\. If the single-runtime round freezes the draft, make this return request once\. Present the frozen draft with its unapplied corrections when the return round meets the completion rule, even if one runtime reviewed and found blockers again\. Repeat the same --sit-out when routing again after a usage refusal\./,
  );

  assert.match(
    rule,
    /Finish any permitted usage rerouting within the round\. If the frozen draft's return round still falls short of completion, stop and present the draft as incompletely reviewed with its unapplied corrections\. Unless a failure below ends the review, run another round when the completion rule requires one or, before the draft freezes, when an applicable review rule requires one\./,
  );

  assert.match(
    rule,
    /The review is complete when no required return round remains, every route of your latest routing has a matching completed report for the exact draft you will present or carry out, each runtime that routing reports as sitting out qualifies on one of the two grounds above, and every earlier failure in the latest round was a confirmed usage refusal on a route superseded by that routing/,
  );

  assert.match(
    rule,
    /If routing is refused or any other attempt in the latest round failed, stopped, was interrupted or has no matching report, say the plan's review is incomplete and never call it reviewed/,
  );

  await client.coordinator.send(prompt);
  assert.doesNotMatch(client.a.inputs.at(-1)!.context!, /--familiar-claude/);
  const before = client.coordination.commandPrefixes().familiar;
  const native = client.a.sessions[0]!.session;
  const { familiar } = native;
  await native.close();
  const connect = client.a.connect.bind(client.a);

  client.a.connect = async (options) => {
    const session = await connect(options);
    session.familiar = familiar;
    const info = Object.getOwnPropertyDescriptor(session, 'info')!.get!;

    Object.defineProperty(session, 'info', {
      get: () => ({ ...info.call(session), agent: 'claude' }),
    });

    return session;
  };

  await client.coordinator.send(prompt);
  assert.equal(client.a.inputs.at(-1)!.session, input.session);

  assert.match(
    client.a.inputs.at(-1)!.context!,
    /Use native Bash with run_in_background: true and keep its stdout connected so Witch can register the familiar before it starts\. On macOS an opencode or local familiar starts only outside a native sandbox, so report its launch as blocked when your native permissions keep the command sandboxed\./,
  );

  assert.match(
    client.a.inputs.at(-1)!.context!,
    /When you write a plan, in a file or in your reply/,
  );

  assert.doesNotMatch(client.a.inputs.at(-1)!.context!, /require_escalated/);
  assert.notEqual(client.coordination.commandPrefixes().familiar, before);

  assert.ok(
    client.a.inputs
      .at(-1)!
      .context!.includes(client.coordination.commandPrefixes().familiar),
  );

  assert.ok(!client.a.inputs.at(-1)!.context!.includes(before));
});

test('pending native requests leave the mailbox available and retain complete request and response payloads', async () => {
  const binding = {
    directory: await scratch('familiar-requests-'),
    conversation: 'owner',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const events: AgentEvent[] = [];

  const owner = new ClaudeCommands(
    {
      getTaskOutput: async () => ({
        output: familiarMarker({
          version: 1,
          conversation: binding.conversation,
          activation: binding.activation,
          run,
        }),
      }),
      backgroundTasks: async () => true,
      stopTask: async () => {},
    },
    binding,
    () => 'session',
    () => false,
    (event) => events.push(event),
  );

  owner.receive({
    type: 'system',
    subtype: 'task_started',
    task_id: 'review',
    task_type: 'local_bash',
    description: 'review',
    is_backgrounded: true,
    uuid: randomUUID(),
    session_id: 'session',
  });

  const host = await ControlHost.open(
    binding.directory,
    async (request) =>
      owner.report(request.action as FamiliarAction, request.deadline),
    (error) => {
      throw error;
    },
  );

  const cases: { request: UserRequest; response: UserResponse }[] = [
    {
      request: {
        id: 'write',
        kind: 'approval',
        title: 'Write',
        detail: 'patch',
        diff: [
          {
            path: '/packet/a',
            kind: 'update',
            movePath: '/packet/b',
            hunks: [{ oldStart: 2, newStart: 4, lines: ['-old', '+new'] }],
          },
        ],
      },
      response: { decision: 'decline' },
    },
    {
      request: {
        id: 'choice',
        kind: 'question',
        title: 'Choice',
        detail: 'pick',
        questions: [
          {
            id: 'q',
            title: 'Pick',
            options: ['first', 'second'],
            secret: true,
            multiple: true,
          },
        ],
      },
      response: { decision: 'cancel' },
    },
    {
      request: {
        id: 'mcp',
        kind: 'elicitation',
        title: 'Details',
        detail: 'server',
        schema: { type: 'object', properties: { count: { type: 'number' } } },
        url: 'https://example.test/request',
      },
      response: { decision: 'accept', content: { count: 5, enabled: true } },
    },
  ];

  try {
    await callControl(binding, {
      kind: 'familiar-register',
      run,
      name: 'review',
      runtime: 'codex',
    });

    let sequence = 0;

    for (const { request, response } of cases) {
      assert.equal(
        (await callControl(binding, { kind: 'familiar-request', run, request }))
          .kind,
        'familiar-request-pending',
      );

      assert.equal(
        (
          await callControl(binding, {
            kind: 'familiar-update',
            run,
            sequence: sequence++,
            progress: { status: 'running', tools: 7 },
          })
        ).kind,
        'familiar-updated',
      );

      const emitted = events.filter((e) => e.type === 'request').at(-1)!;
      assert.equal(emitted.type, 'request');
      const id = `familiar/${run}/${request.id}`;

      assert.deepEqual(emitted.request, {
        ...request,
        id,
        instance: id,
        replyAsPrompt: false,
        survivesTurn: true,
      });

      owner.respond(emitted.request.id, response);

      const answer = await callControl(binding, {
        kind: 'familiar-request-poll',
        run,
        id: request.id,
      });

      assert.equal(answer.kind, 'familiar-response');
      assert.deepEqual(answer.response, response);

      await callControl(binding, {
        kind: 'familiar-request-resolved',
        run,
        id: request.id,
      });

      // closing the owner resolves whatever is still pending, so each explicit resolution is checked before it
      assert.deepEqual(events.at(-1), {
        type: 'request-resolved',
        id: emitted.request.id,
      });
    }
  } finally {
    await owner.close();
    await host.close();
  }

  assert.equal(events.filter((e) => e.type === 'request-resolved').length, 3);
});
