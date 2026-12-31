import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, vi } from 'vitest';
import { FamiliarRun } from '../../../src/agents/familiar-requests.js';
import type { TaskStatus } from '../../../src/agents/types.js';
import {
  brews,
  familiarExitGraceMs,
} from '../../../src/core/background-activity.js';
import {
  checkTaskChoice,
  checkTaskRelease,
  liveBackground,
  sessionStatus,
  taskActivity,
  witchWorking,
} from '../../../src/core/coordination/coordination-state.js';
import { transferRefusal } from '../../../src/core/coordination/task-transfer.js';
import { transcriptLimit } from '../../../src/core/handoff.js';
import { reviewDirectory } from '../../../src/core/review/review-files.js';
import type { Snapshot } from '../../../src/core/snapshot.js';
import {
  removalWindow,
  usageWaitMs,
} from '../../../src/persistence/control-window.js';
import { ConversationStore } from '../../../src/persistence/store.js';
import { TurnGate } from '../../fixtures/agent.js';
import { quiescent, unitFixture } from '../../fixtures/coordinator.js';
import {
  continuation,
  exhaustion,
} from '../../fixtures/coordinator-exhaustion.js';
import { until, within } from '../../fixtures/within.js';

test('accepting a forwarded approval with question fields sends the decision without adding a user reply', async () => {
  const { coordinator, a } = await unitFixture();
  const run = randomUUID();

  try {
    const { session, options } = a.sessions[0]!;

    const familiar = new FamiliarRun(
      { kind: 'familiar-register', run, name: 'review', runtime: 'codex' },
      options.onEvent,
    );

    session.respond = (id, response) => {
      assert.ok(familiar.requests.respond(id, response));
    };

    familiar.report({
      kind: 'familiar-request',
      run,
      request: {
        id: 'approval',
        kind: 'approval',
        title: 'Allow command?',
        detail: 'List files',
        questions: [{ id: 'extra', title: 'Unrelated question', options: [] }],
      },
    });

    await coordinator.respond(coordinator.snapshot.requests[0]!.id, {
      decision: 'accept',
    });

    assert.deepEqual(
      familiar.report({ kind: 'familiar-request-poll', run, id: 'approval' }),
      { kind: 'familiar-response', response: { decision: 'accept' } },
    );

    assert.ok(!coordinator.snapshot.items.some((item) => item.kind === 'user'));
  } finally {
    await coordinator.close();
  }
});

test('an exhausted source retains stopped familiar identities outside the transcript budget', async () => {
  const { coordinator, claude, codex, store } = await exhaustion();
  const gate = new TurnGate();
  codex.gate = gate;

  claude.exhaust = () => {
    const emit = claude.sessions.at(-1)!.options.onEvent;

    for (const id of ['schema', 'callers'])
      emit({
        type: 'subagent',
        subagent: {
          id,
          run: `${id}-run`,
          name: `${id} review`,
          runtime: 'codex',
          model: 'gpt-6.1-sol',
          kind: '',
          status: 'running',
          report: 'Unverified partial output.',
        },
      });

    const completed = { id: 'accepted', name: 'accepted review', kind: '' };
    emit({ type: 'subagent', subagent: { ...completed, status: 'running' } });

    emit({
      type: 'subagent',
      subagent: {
        ...completed,
        status: 'completed',
        report: `Keep the unique index. ${'x'.repeat(transcriptLimit + 10_000)}`,
      },
    });

    return true;
  };

  const sending = coordinator.send('Finish the schema and caller reviews.');

  try {
    await within(gate.entered, 5000, 'destination continuation');
    const id = coordinator.snapshot.conversation!.id;
    const saved = (await store.records([id])).records[0]!;
    const context = codex.inputs[0]!.context!;
    assert.match(context, /Keep the unique index/);
    assert.match(context, /\[truncated\]/);
    assert.match(context, /results are incomplete/);

    for (const id of ['schema', 'callers']) {
      assert.ok(context.includes(`id: ${id} | run: ${id}-run`));
      assert.ok(saved.handoff!.summary!.includes(`run: ${id}-run`));

      assert.ok(
        coordinator.snapshot.items.some((item) =>
          item.title?.startsWith(`Familiar stopped  ${id} review`),
        ),
      );
    }

    assert.match(
      context,
      /Familiar stopped {2}schema review[^\n]*\nUnverified partial output/,
    );

    assert.doesNotMatch(context, /id: accepted/);
    assert.equal(saved.lastTurn?.status, 'failed');
    assert.equal(saved.handoff?.activated, true);
    await coordinator.send('Queued separately');
    gate.open();
    await sending;

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'Queued separately'],
    );

    assert.equal(claude.inputs.length, 1);
    assert.equal(coordinator.snapshot.conversation!.handoff, undefined);

    assert.doesNotMatch(
      codex.inputs[1]!.context ?? '',
      /schema-run|callers-run/,
    );
  } finally {
    gate.open();
    await sending;
    await coordinator.close();
  }
});

test('a report accepted during handoff preparation reaches the destination as completed', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const emit = claude.sessions.at(-1)!.options.onEvent;

  claude.exhaust = () => {
    for (const id of ['late', 'unfinished'])
      emit({
        type: 'subagent',
        subagent: {
          id,
          run: `${id}-run`,
          name: `${id} review`,
          kind: '',
          status: 'running',
        },
      });

    return true;
  };

  let reported = false;
  const save = ConversationStore.prototype.save;

  vi.spyOn(ConversationStore.prototype, 'save').mockImplementation(
    async function (this: ConversationStore, ...args: Parameters<typeof save>) {
      if (!reported && this.record.handoff && !this.record.handoff.activated) {
        reported = true;

        emit({
          type: 'subagent',
          subagent: {
            id: 'late',
            run: 'late-run',
            name: 'late review',
            kind: '',
            status: 'completed',
            report: 'Keep the foreign key.',
          },
        });
      }

      return save.apply(this, args);
    },
  );

  try {
    await coordinator.send('Finish both reviews.');
    assert.equal(reported, true);
    const context = codex.inputs[0]!.context!;
    assert.match(context, /Familiar completed {2}late review/);
    assert.match(context, /Keep the foreign key/);
    assert.match(context, /id: unfinished \| run: unfinished-run/);
    assert.doesNotMatch(context, /id: late/);
  } finally {
    await coordinator.close();
  }
});

test('a destination connection failure retains the stopped familiar in the saved transcript', async () => {
  const { coordinator, claude, codex, store, reopen } = await exhaustion();
  codex.failConnect = true;

  claude.exhaust = () => {
    claude.sessions.at(-1)!.options.onEvent({
      type: 'subagent',
      subagent: {
        id: 'interrupted',
        run: 'interrupted-run',
        name: 'unfinished review',
        kind: '',
        status: 'running',
      },
    });

    return true;
  };

  try {
    await coordinator.send('Finish the unfinished review.');
    assert.equal(codex.inputs.length, 0);
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    const id = coordinator.snapshot.conversation!.id;
    assert.equal((await store.records([id])).records[0]!.handoff, undefined);
    await coordinator.close();
    const resumed = await reopen();

    try {
      assert.ok(
        resumed.snapshot.items.some(({ title }) =>
          title?.startsWith('Familiar stopped  unfinished review'),
        ),
      );

      assert.equal(resumed.snapshot.conversation!.agent, 'claude');
    } finally {
      await resumed.close();
    }
  } finally {
    await coordinator.close();
  }
});

for (const pending of ['none', 'activated', 'other-source'] as const) {
  test(`closing with ${pending} handoff state does not append interruption context`, async () => {
    const { coordinator, a, store } = await unitFixture();
    await coordinator.send('Seed the source.');
    const conversation = coordinator.snapshot.conversation!;

    if (pending !== 'none')
      conversation.handoff = {
        from: pending === 'activated' ? conversation.agent : 'other',
        to: 'b',
        summary: 'Existing context',
        activated: pending === 'activated',
      };

    a.sessions.at(-1)!.options.onEvent({
      type: 'subagent',
      subagent: { id: 'review', name: 'review', kind: '', status: 'running' },
    });

    await coordinator.close();
    const saved = (await store.records([conversation.id])).records[0]!;

    assert.equal(
      saved.handoff?.summary,
      pending === 'none' ? undefined : 'Existing context',
    );
  });
}

test('a reported familiar stands in for its brew while it runs and retitles observed identity without duplicating reports', async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const worker = {
    id: 'review',
    name: 'plan review',
    kind: '',
    runtime: 'claude',
    run: 'one',
  };

  try {
    emit({
      type: 'command',
      command: {
        id: 'review-command',
        description: 'review',
        status: 'running',
        startedAt: 0,
      },
    });

    emit({
      type: 'command',
      command: {
        id: 'server',
        description: 'dev server',
        status: 'running',
        startedAt: 0,
      },
    });

    emit({ type: 'subagent', subagent: { ...worker, status: 'running' } });

    emit({
      type: 'command',
      command: {
        id: 'review-command',
        description: 'review',
        status: 'running',
        startedAt: 0,
        familiars: [worker.id],
      },
    });

    emit({
      type: 'command',
      command: {
        id: 'review-command',
        description: 'review',
        status: 'running',
        startedAt: 0,
        familiars: [worker.id],
      },
    });

    const shown = () => brews(coordinator.snapshot).map(({ id }) => id);
    assert.deepEqual(shown(), ['server']);
    assert.equal(taskActivity(coordinator.snapshot).brews, 1);
    const start = coordinator.snapshot.subagents[0]!.rows.start;
    const startedAt = coordinator.snapshot.subagents[0]!.startedAt;

    emit({
      type: 'subagent',
      subagent: {
        ...worker,
        status: 'running',
        model: 'claude-opus-5-5',
        tools: 2,
        activity: 'Read source',
      },
    });

    assert.equal(coordinator.snapshot.subagents[0]!.rows.start, start);
    assert.equal(coordinator.snapshot.subagents[0]!.startedAt, startedAt);

    emit({
      type: 'subagent',
      subagent: {
        ...worker,
        status: 'completed',
        model: 'claude-opus-5-5',
        tools: 2,
        activity: 'Read source',
        report: 'Reviewed once.',
      },
    });

    const end = coordinator.snapshot.subagents[0]!.rows.end;

    emit({
      type: 'subagent',
      subagent: {
        ...worker,
        status: 'completed',
        model: 'claude-opus-4-8',
        tools: 2,
        activity: 'Read source',
        report: 'Reviewed once.',
      },
    });

    assert.equal(coordinator.snapshot.subagents.length, 1);
    const familiar = coordinator.snapshot.subagents[0]!;
    assert.deepEqual(familiar.rows, { start, end });
    assert.equal(familiar.startedAt, startedAt);
    assert.equal(familiar.status, 'completed');
    assert.equal(familiar.activity, 'Read source');
    assert.equal(familiar.tools, 2);
    assert.equal(familiar.report, 'Reviewed once.');

    const rows = coordinator.snapshot.items.filter((item) =>
      item.title?.startsWith('Familiar'),
    );

    assert.deepEqual(
      rows.map((item) => [item.title, item.text]),
      [
        ['Familiar started  plan review  claude · Opus 4.8', ''],
        [
          'Familiar completed  plan review  claude · Opus 4.8  2 tools',
          'Reviewed once.',
        ],
      ],
    );

    assert.equal(
      coordinator.snapshot.items.filter((item) =>
        item.title?.startsWith('Brew became familiar'),
      ).length,
      1,
    );

    assert.deepEqual(shown(), ['server']);
    assert.equal(taskActivity(coordinator.snapshot).brews, 1);

    emit({
      type: 'command',
      command: {
        id: 'review-command',
        description: 'review',
        status: 'failed',
        startedAt: 0,
        familiars: [worker.id],
      },
    });

    assert.deepEqual(
      coordinator.snapshot.backgroundCommands.map(({ id }) => id),
      ['server'],
    );

    assert.equal(
      coordinator.snapshot.items.some(({ title }) =>
        title?.startsWith('Brew failed'),
      ),
      false,
    );
  } finally {
    await coordinator.close();
  }
});

test('exits during familiar grace leave no brew rows', async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const familiar = (id: string, status: TaskStatus) =>
    emit({
      type: 'subagent',
      subagent: { id, name: id, kind: '', runtime: 'codex', run: id, status },
    });

  const command = (id: string, status: TaskStatus, ...familiars: string[]) =>
    emit({
      type: 'command',
      command: { id, description: id, status, startedAt: 0, familiars },
    });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    for (const id of ['exits', 'reports', 'closes', 'done'])
      familiar(id, 'running');

    // codex lists a command once its turn ends, which can follow its familiar's registration
    command('exiting', 'running', 'exits');
    command('reporting', 'running', 'reports');
    command('closing', 'running', 'closes');
    command('outliving', 'running', 'done');

    assert.deepEqual(taskActivity(coordinator.snapshot), {
      familiars: 4,
      brews: 0,
    });

    // an exit can end its familiar, or follow that familiar's last report
    command('exiting', 'failed', 'exits');
    familiar('exits', 'failed');
    familiar('reports', 'failed');
    command('reporting', 'failed', 'reports');
    familiar('done', 'completed');
    // a later listing still honors the grace
    command('later', 'running', 'exits');

    assert.deepEqual(
      brews(coordinator.snapshot).map(({ id }) => id),
      [],
    );

    await coordinator.close();

    assert.deepEqual(
      coordinator.snapshot.items.flatMap(({ title }) =>
        title?.startsWith('Brew') ? [title] : [],
      ),
      [],
    );
  } finally {
    vi.useRealTimers();
    await coordinator.close();
  }
});

test('a script gets brew rows after its last familiar exits and grace elapses', async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const familiar = (id: string, status: TaskStatus) =>
    emit({
      type: 'subagent',
      subagent: { id, name: id, kind: '', runtime: 'codex', run: id, status },
    });

  const script = (status: TaskStatus | 'dropped', ...familiars: string[]) =>
    emit({
      type: 'command',
      command: {
        id: 'script',
        description: 'script',
        status: status === 'dropped' ? 'running' : status,
        ...(status === 'dropped' && { awaitingExit: true }),
        ...(status === 'failed' && { error: 'Missing exit' }),
        startedAt: 0,
        familiars,
      },
    });

  const shown = () => brews(coordinator.snapshot).map(({ id }) => id);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    familiar('first', 'running');
    familiar('second', 'running');
    script('running', 'first', 'second');
    familiar('second', 'completed');
    // the earlier familiar still runs
    assert.deepEqual(shown(), []);
    familiar('first', 'completed');
    assert.deepEqual(shown(), []);
    // a wrapper exits after its final report's mailbox removal and an opencode usage save
    vi.advanceTimersByTime(removalWindow + usageWaitMs);
    assert.deepEqual(shown(), []);
    assert.equal(sessionStatus(coordinator.snapshot), 'background');

    const refused = (reason: RegExp) => {
      assert.throws(() => checkTaskChoice(coordinator.snapshot), reason);

      assert.throws(
        () => checkTaskRelease(coordinator.snapshot, false),
        reason,
      );
    };

    refused(/background command/);
    assert.equal(liveBackground(coordinator.snapshot), true);
    assert.match(transferRefusal(coordinator.snapshot)!, /background commands/);
    vi.advanceTimersByTime(familiarExitGraceMs);
    assert.deepEqual(shown(), ['script']);
    // a familiar whose marker came first can register after the others ended
    script('dropped', 'first', 'second');
    assert.deepEqual(shown(), []);
    familiar('late', 'running');
    script('dropped', 'late', 'first', 'second');
    assert.deepEqual(shown(), []);
    familiar('late', 'completed');
    assert.deepEqual(shown(), []);
    vi.advanceTimersByTime(familiarExitGraceMs);
    assert.deepEqual(shown(), []);
    const peer = { ...coordinator.snapshot, exitingFamiliars: undefined };
    assert.equal(taskActivity(peer).brews, 0);
    assert.equal(sessionStatus(coordinator.snapshot), 'idle');
    assert.equal(witchWorking(coordinator.snapshot), false);
    refused(/Wait for pending command exit reports/);
    script('running', 'late', 'first', 'second');
    assert.deepEqual(shown(), ['script']);
    refused(/background command/);
    script('dropped', 'late', 'first', 'second');
    script('failed', 'late', 'first', 'second');
    const failure = coordinator.snapshot.items.at(-1);
    assert.equal(failure?.failed, true);
    assert.equal(failure.text, 'Missing exit');

    assert.deepEqual(
      coordinator.snapshot.items.flatMap(({ title }) =>
        title?.startsWith('Brew') ? [title] : [],
      ),
      [
        'Brew started  script',
        'Brew became familiar  script',
        'Brew started  script',
        'Brew failed  script',
      ],
    );

    familiar('wrapper', 'running');
    script('running', 'wrapper');
    familiar('wrapper', 'completed');
    script('dropped', 'wrapper');
    vi.advanceTimersByTime(familiarExitGraceMs);
    script('failed', 'wrapper');
    assert.equal(coordinator.snapshot.items.at(-1)?.text, 'Missing exit');
  } finally {
    vi.useRealTimers();
    await coordinator.close();
  }
});

test('a new turn can prune a finished familiar before its command lists and exits', async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;
  const subagent = { id: 'familiar', name: 'review', kind: '' };

  const command = {
    id: 'wrapper',
    description: 'review',
    startedAt: 0,
    familiars: [subagent.id],
  };

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    emit({ type: 'subagent', subagent: { ...subagent, status: 'running' } });
    emit({ type: 'subagent', subagent: { ...subagent, status: 'completed' } });
    await coordinator.send('Next');
    assert.deepEqual(coordinator.snapshot.subagents, []);
    emit({ type: 'command', command: { ...command, status: 'running' } });
    assert.deepEqual(brews(coordinator.snapshot), []);
    emit({ type: 'command', command: { ...command, status: 'completed' } });
    vi.advanceTimersByTime(familiarExitGraceMs);

    assert.equal(
      coordinator.snapshot.items.some(({ title }) => title?.startsWith('Brew')),
      false,
    );
  } finally {
    vi.useRealTimers();
    await coordinator.close();
  }
});

test("a command whose stop its closing native connection drops adds no end row beside its familiar's", async () => {
  const { coordinator, a } = await unitFixture();
  const current = a.sessions[0]!;
  const emit = current.options.onEvent;

  const familiar = {
    id: 'codex-familiar/hosted',
    run: 'hosted',
    name: 'hosted',
    kind: '',
    runtime: 'codex',
  };

  const command = {
    id: 'hosting',
    description: 'hosting',
    startedAt: 0,
    familiars: [familiar.id],
  };

  try {
    emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });
    emit({ type: 'command', command: { ...command, status: 'running' } });
    // Claude marks its session closed before its commands report their stop
    await current.session.close();
    emit({ type: 'subagent', subagent: { ...familiar, status: 'stopped' } });
    emit({ type: 'command', command: { ...command, status: 'stopped' } });
    emit({ type: 'closed' });

    assert.deepEqual(
      coordinator.snapshot.items.flatMap(({ title }) =>
        title && /^(Brew|Familiar) stopped/.test(title) ? [title] : [],
      ),
      ['Familiar stopped  hosted  codex'],
    );
  } finally {
    await coordinator.close();
  }
});

test("a familiar's report after its command ended replaces its end row's text and failure", async () => {
  for (const [ended, amended, report] of [
    ['stopped', 'stopped', 'Final report.'],
    ['failed', 'stopped', 'Final report.'],
    ['failed', 'failed', 'Final report.'],
    ['failed', 'stopped', 'Draft report.'],
  ] as const) {
    const { coordinator, a } = await unitFixture();
    const emit = a.sessions[0]!.options.onEvent;

    const worker = {
      id: 'late',
      name: 'late review',
      kind: '',
      runtime: 'claude',
      run: 'one',
    };

    try {
      emit({
        type: 'subagent',
        subagent: { ...worker, status: 'running', report: 'Draft report.' },
      });

      emit({
        type: 'subagent',
        subagent: { ...worker, status: ended, report: 'Draft report.' },
      });

      const end = coordinator.snapshot.subagents[0]!.rows.end;

      emit({
        type: 'subagent',
        subagent: { ...worker, status: amended, report },
      });

      assert.equal(coordinator.snapshot.subagents[0]!.rows.end, end);
      const rows = coordinator.snapshot.items.filter((item) => item.id === end);

      assert.deepEqual(
        rows.map(({ title, text, failed }) => ({ title, text, failed })),
        [
          {
            title: `Familiar ${amended}  late review  claude`,
            text: report,
            failed: amended === 'failed' || undefined,
          },
        ],
        `${ended} to ${amended} with ${report}`,
      );
    } finally {
      await coordinator.close();
    }
  }
});

test('each familiar notice posts once, before its end row', async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const worker = {
    id: 'impl',
    name: 'implementation',
    kind: '',
    runtime: 'codex',
    run: 'one',
  };

  try {
    emit({ type: 'subagent', subagent: { ...worker, status: 'running' } });

    for (let heartbeat = 0; heartbeat < 2; heartbeat++)
      emit({
        type: 'subagent',
        subagent: { ...worker, status: 'running', notices: ['first'] },
      });

    // two new notices in one report, as a coalesced report carries them
    emit({
      type: 'subagent',
      subagent: {
        ...worker,
        status: 'completed',
        notices: ['first', 'second', 'third'],
        report: 'Done.',
      },
    });

    assert.deepEqual(
      coordinator.snapshot.items.flatMap((item) =>
        item.title?.startsWith('Familiar')
          ? [item.title]
          : item.kind === 'notice' && item.text.startsWith('Familiar ')
            ? [item.text]
            : [],
      ),
      [
        'Familiar started  implementation  codex',
        'Familiar implementation: first',
        'Familiar implementation: second',
        'Familiar implementation: third',
        'Familiar completed  implementation  codex',
      ],
    );
  } finally {
    await coordinator.close();
  }
});

test("an opencode familiar's transcript rows name its model from opencode's catalog, which the conversation's models leave out", async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const worker = {
    id: 'glm',
    name: 'review',
    kind: '',
    runtime: 'opencode',
    model: 'z-ai/glm-5.3-flash',
    run: 'one',
  };

  try {
    emit({ type: 'subagent', subagent: { ...worker, status: 'running' } });

    emit({
      type: 'subagent',
      subagent: { ...worker, status: 'completed', report: 'Done.' },
    });

    assert.deepEqual(
      coordinator.snapshot.items.flatMap((item) =>
        item.title?.startsWith('Familiar') ? [item.title] : [],
      ),
      [
        'Familiar started  review  opencode · GLM 5.3 Flash',
        'Familiar completed  review  opencode · GLM 5.3 Flash',
      ],
    );
  } finally {
    await coordinator.close();
  }
});

test('a running familiar keeps the job watch active until it ends', async () => {
  const { coordinator, a, active } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const worker = {
    id: 'impl',
    name: 'implementation',
    kind: '',
    runtime: 'codex',
    run: 'one',
  };

  try {
    emit({ type: 'subagent', subagent: { ...worker, status: 'running' } });

    emit({
      type: 'subagent',
      subagent: { ...worker, status: 'running', notices: ['first'] },
    });

    assert.deepEqual(active, [true, false, true]);

    emit({
      type: 'subagent',
      subagent: { ...worker, status: 'completed', report: 'Done.' },
    });

    assert.deepEqual(active, [true, false, true, false]);
  } finally {
    await coordinator.close();
  }
});

test('familiar and brew rows retain identity, order and reports after reopening', async () => {
  const { coordinator, a, project, reopen } = await unitFixture();
  let reopened: typeof coordinator | undefined;
  const emit = a.sessions[0]!.options.onEvent;

  const worker = {
    id: 'review',
    name: 'Reviewer',
    kind: '',
    runtime: 'claude',
    run: 'one',
    model: 'model-a',
  };

  try {
    await coordinator.send('record background activity');

    emit({
      type: 'command',
      command: {
        id: 'preview',
        description: 'Preview',
        status: 'running',
        startedAt: 0,
      },
    });

    emit({ type: 'subagent', subagent: { ...worker, status: 'running' } });

    for (const model of ['model-a', 'model-b'])
      emit({
        type: 'subagent',
        subagent: {
          ...worker,
          model,
          status: 'completed',
          tools: 2,
          report: 'Review saved.',
          notices: ['Saved note.'],
        },
      });

    const { start, end } = coordinator.snapshot.subagents[0]!.rows;

    const assertRows = (current: typeof coordinator) => {
      const rows = current.snapshot.items.filter((item) =>
        item.kind === 'tool'
          ? /^(Brew|Familiar) /.test(item.title ?? '')
          : item.kind === 'notice' && item.text.startsWith('Familiar '),
      );

      assert.deepEqual(
        rows.map(({ kind, title, text, done, cwd }) => [
          kind,
          title,
          text,
          done,
          cwd,
        ]),
        [
          ['tool', 'Brew started  Preview', '', true, project],
          [
            'tool',
            'Familiar started  Reviewer  claude · model-b',
            '',
            true,
            project,
          ],
          [
            'notice',
            undefined,
            'Familiar Reviewer: Saved note.',
            undefined,
            project,
          ],
          [
            'tool',
            'Familiar completed  Reviewer  claude · model-b  2 tools',
            'Review saved.',
            true,
            project,
          ],
          ['tool', 'Brew stopped  Preview', '', true, project],
        ],
      );

      assert.deepEqual(
        rows
          .filter(({ title }) => title?.startsWith('Familiar'))
          .map(({ id }) => id),
        [start, end],
      );
    };

    await coordinator.close();
    assertRows(coordinator);
    reopened = await reopen();
    assertRows(reopened);
    assert.deepEqual(reopened.snapshot.subagents, []);
    assert.deepEqual(reopened.snapshot.backgroundCommands, []);
  } finally {
    await coordinator.close();
    await reopened?.close();
  }
});

test('the native agent running on its own keeps the session active until it idles, closes or disconnects', async () => {
  const { coordinator, a, b, active } = await unitFixture();

  const shown = () => [
    coordinator.snapshot.nativeRunning,
    coordinator.pentacle.active,
    active.at(-1),
  ];

  try {
    const emitA = a.sessions[0]!.options.onEvent;
    emitA({ type: 'running', running: true });
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(shown(), [true, true, true]);
    emitA({ type: 'running', running: false });
    await until('native settlement', () => quiescent(coordinator));
    assert.deepEqual(shown(), [false, false, false]);
    emitA({ type: 'running', running: true });
    await coordinator.newConversation('b');
    assert.deepEqual(shown(), [false, false, false]);
    const emitB = b.sessions[0]!.options.onEvent;
    emitB({ type: 'running', running: true });
    assert.deepEqual(shown(), [true, true, true]);
    emitB({ type: 'closed' });
    assert.deepEqual(shown(), [false, false, false]);
  } finally {
    await coordinator.close();
  }
});

test('a verified receipt from the closing native connection reaches the familiar row', async () => {
  const { coordinator, a } = await unitFixture();
  const current = a.sessions[0]!;
  const emit = current.options.onEvent;

  const familiar = {
    id: 'codex-familiar/verified',
    run: 'verified',
    name: 'plan review',
    kind: '',
    runtime: 'codex',
  };

  const receipt = '{"status":"completed","findings":[]}';

  try {
    emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });
    await current.session.close();

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'completed', report: receipt },
    });

    emit({ type: 'closed' });

    const saved = coordinator.snapshot.subagents.find(
      ({ id }) => id === familiar.id,
    );

    assert.equal(saved?.status, 'completed');
    assert.equal(saved.report, receipt);

    assert.equal(
      coordinator.snapshot.items.find(({ title }) =>
        title?.startsWith('Familiar completed  plan review'),
      )?.text,
      receipt,
    );
  } finally {
    await coordinator.close();
  }
});

test('a delayed closure does not clear the replacement native connection', async () => {
  const { coordinator, a } = await unitFixture();
  const original = a.sessions[0]!;

  try {
    await original.session.close();
    await coordinator.send('Reconnect');
    const replacement = a.sessions.at(-1)!;
    assert.notEqual(original, replacement);
    original.options.onEvent({ type: 'closed' });
    assert.equal(coordinator.snapshot.native?.id, replacement.session.info.id);
  } finally {
    await coordinator.close();
  }
});

test('reconnect retains a familiar result received during the old connection close', async () => {
  const { coordinator, a } = await unitFixture();
  const { session, options } = a.sessions[0]!;
  const emit = options.onEvent;
  const close = session.close;
  const closing = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();

  const familiar = {
    id: 'familiar',
    name: 'pending review',
    kind: '',
    planReview: true as const,
  };

  let sending: Promise<unknown> | undefined;

  try {
    emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });
    await close();

    session.close = async () => {
      closing.resolve();
      await verified.promise;
    };

    sending = coordinator.send('Reconnect');
    await within(closing.promise, 5000, 'previous session draining');

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'completed', report: 'Verified.' },
    });

    emit({ type: 'closed' });
    verified.resolve();
    await sending;
    assert.notEqual(a.sessions.at(-1)!.session, session);

    const row = coordinator.snapshot.items.find(
      ({ title }) => title === 'Familiar completed  pending review',
    );

    assert.equal(row?.text, 'Verified.');
  } finally {
    verified.resolve();
    await sending?.catch(() => {});
    await coordinator.close();
  }
});

for (const confirmed of ['before', 'during'] as const)
  test(`a native failure during the old connection close fails a review confirmed ${confirmed} it`, async () => {
    const { coordinator, a } = await unitFixture();
    const { session, options } = a.sessions[0]!;
    const emit = options.onEvent;
    const close = session.close;
    const closing = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();

    const familiar = {
      id: 'familiar',
      name: 'pending review',
      kind: '',
      planReview: true as const,
    };

    const verified = () =>
      emit({
        type: 'subagent',
        subagent: { ...familiar, status: 'completed', report: 'Verified.' },
      });

    let sending: Promise<unknown> | undefined;

    try {
      emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });

      if (confirmed === 'before') verified();

      await close();

      session.close = async () => {
        closing.resolve();
        await failed.promise;
      };

      sending = coordinator.send('Reconnect');
      await within(closing.promise, 5000, 'previous session draining');

      if (confirmed === 'during') verified();

      emit({
        type: 'subagent',
        subagent: { ...familiar, status: 'failed', report: 'Native failure.' },
      });

      emit({ type: 'closed' });
      failed.resolve();
      await sending;
      const titles = coordinator.snapshot.items.map(({ title }) => title);
      assert.ok(!titles.includes('Familiar completed  pending review'));

      const row = coordinator.snapshot.items.find(
        ({ title }) => title === 'Familiar failed  pending review',
      );

      assert.equal(row?.text, 'Native failure.');
    } finally {
      failed.resolve();
      await sending?.catch(() => {});
      await coordinator.close();
    }
  });

test("a late native failure overturns a completed review's row after a later turn", async () => {
  const { coordinator, a } = await unitFixture();
  const emit = a.sessions[0]!.options.onEvent;

  const familiar = {
    id: 'familiar',
    name: 'review',
    kind: '',
    planReview: true as const,
  };

  try {
    emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'completed', report: 'Verified.' },
    });

    await coordinator.send('Next');
    const [start, completed] = familiarRows(coordinator);

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'failed', report: 'Native failure.' },
    });

    assert.deepEqual(familiarRows(coordinator), [
      start,
      [completed![0], 'Familiar failed  review', 'Native failure.', true],
    ]);
  } finally {
    await coordinator.close();
  }
});

test("a late native failure during reconnect overturns a completed review's row", async () => {
  const { coordinator, a } = await unitFixture();
  const { session, options } = a.sessions[0]!;
  const emit = options.onEvent;
  const close = session.close;
  const closing = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();

  const familiar = {
    id: 'familiar',
    name: 'review',
    kind: '',
    planReview: true as const,
  };

  let sending: Promise<unknown> | undefined;

  try {
    emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'completed', report: 'Verified.' },
    });

    await coordinator.send('Next');
    const [start, completed] = familiarRows(coordinator);
    await close();

    session.close = async () => {
      closing.resolve();
      await failed.promise;
    };

    sending = coordinator.send('Reconnect');
    await within(closing.promise, 5000, 'previous session draining');

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'failed', report: 'Native failure.' },
    });

    emit({ type: 'closed' });
    failed.resolve();
    await sending;

    assert.deepEqual(familiarRows(coordinator), [
      start,
      [completed![0], 'Familiar failed  review', 'Native failure.', true],
    ]);
  } finally {
    failed.resolve();
    await sending?.catch(() => {});
    await coordinator.close();
  }
});

for (const { status, report, overturned, late } of [
  {
    status: 'failed',
    report: 'Wrapper failure.',
    late: 'Wrapper failure.\nExit failure.',
  },
  {
    status: 'completed',
    report: 'Verified.',
    overturned: 'Native failure.',
    late: 'Native failure.\nExit detail.',
  },
  { status: 'stopped', late: 'Wrapper failure.' },
] satisfies {
  status: 'failed' | 'completed' | 'stopped';
  report?: string;
  overturned?: string;
  late: string;
}[])
  test(`a late failure amends a ${status} plan review's row after a later turn`, async () => {
    const { coordinator, a } = await unitFixture();
    const emit = a.sessions[0]!.options.onEvent;

    const familiar = {
      id: 'familiar',
      name: 'review',
      kind: '',
      planReview: true as const,
    };

    try {
      emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });
      emit({ type: 'subagent', subagent: { ...familiar, status, report } });
      const [start, end] = familiarRows(coordinator);

      if (overturned) {
        emit({
          type: 'subagent',
          subagent: { ...familiar, status: 'failed', report: overturned },
        });

        assert.deepEqual(familiarRows(coordinator), [
          start,
          [end![0], 'Familiar failed  review', overturned, true],
        ]);
      }

      await coordinator.send('Next');

      emit({
        type: 'subagent',
        subagent: { ...familiar, status: 'failed', report: late },
      });

      assert.deepEqual(familiarRows(coordinator), [
        start,
        [end![0], 'Familiar failed  review', late, true],
      ]);
    } finally {
      await coordinator.close();
    }
  });

const exitFailures = [
  {
    exit: 'two failed exits',
    ends: [
      'The plan review command exited with code 7.',
      'Codex reported a conflicting exit for the plan review command: status failed, exit code 1.',
    ],
  },
  // a zero exit with no staged receipt fails the row with default text and no exit detail
  {
    exit: 'a zero exit without a receipt',
    ends: [undefined],
    report: 'The plan review command exited without a staged receipt.',
  },
];

for (const status of ['stopped', 'failed'] as const)
  for (const { exit, ends, report } of exitFailures)
    test(`a wrapper's ${status} report after ${exit} keeps the plan review's failure`, async () => {
      const { coordinator, a, root, project } = await unitFixture();
      const run = randomUUID();

      try {
        const review = await reviewDirectory(project);

        const familiar = new FamiliarRun(
          {
            kind: 'familiar-register',
            run,
            name: 'review',
            runtime: 'codex',
            planReview: true,
          },
          a.sessions[0]!.options.onEvent,
          undefined,
          { cwd: review.path, identity: review.identity, scratch: root },
        );

        for (const detail of ends)
          if (detail) familiar.end('failed', detail);
          else familiar.end('completed');

        await coordinator.send('Next');
        const [start, end] = familiarRows(coordinator);

        familiar.report({
          kind: 'familiar-update',
          run,
          sequence: 0,
          progress: { status, report: `The wrapper ${status}.` },
        });

        assert.deepEqual(familiarRows(coordinator), [
          start,
          [
            end![0],
            'Familiar failed  review  codex',
            [`The wrapper ${status}.`, report ?? ends.join('\n')].join('\n'),
            true,
          ],
        ]);
      } finally {
        await coordinator.close();
      }
    });

test("a wrapper's stopped report after a failed exit stops an ordinary familiar's row", async () => {
  const { coordinator, a } = await unitFixture();
  const run = randomUUID();

  try {
    const familiar = new FamiliarRun(
      { kind: 'familiar-register', run, name: 'review', runtime: 'codex' },
      a.sessions[0]!.options.onEvent,
    );

    familiar.end('failed', 'The familiar command exited with code 7.');
    const [start, end] = familiarRows(coordinator);

    assert.deepEqual(end!.slice(1), [
      'Familiar failed  review  codex',
      '',
      true,
    ]);

    familiar.report({
      kind: 'familiar-update',
      run,
      sequence: 0,
      progress: { status: 'stopped', report: 'The wrapper stopped.' },
    });

    assert.deepEqual(familiarRows(coordinator), [
      start,
      [
        end![0],
        'Familiar stopped  review  codex',
        'The wrapper stopped.',
        false,
      ],
    ]);
  } finally {
    await coordinator.close();
  }
});

/** each familiar row as its id, title, text and failure, in transcript order. */
function familiarRows(coordinator: { snapshot: Snapshot }) {
  return coordinator.snapshot.items
    .filter(({ title }) => title?.startsWith('Familiar '))
    .map(({ id, title, text, failed }) => [id, title, text, failed === true]);
}

test('the pentacle spins while the session closes', async () => {
  const { coordinator } = await unitFixture();
  assert.equal(coordinator.pentacle.active, false);
  const closing = coordinator.close();
  assert.equal(coordinator.snapshot.phase, 'closing');
  assert.equal(coordinator.pentacle.active, true);
  await closing;
});

test("a familiar's reported usage refusal marks its runtime, also after its command's end failed the row, and rereads that runtime", async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const emit = claude.sessions.at(-1)!.options.onEvent;

  const familiar = {
    id: 'codex-familiar/limit',
    run: 'limit',
    name: 'limit review',
    kind: '',
    runtime: 'codex',
  };

  try {
    emit({ type: 'subagent', subagent: { ...familiar, status: 'running' } });
    emit({ type: 'subagent', subagent: { ...familiar, status: 'failed' } });
    assert.equal(coordinator.snapshot.accounts.codex?.exhausted, undefined);
    const reads = codex.accountReads.length;

    emit({
      type: 'subagent',
      subagent: { ...familiar, status: 'failed', exhausted: {} },
    });

    assert.ok(coordinator.snapshot.accounts.codex!.exhausted);
    assert.equal(coordinator.snapshot.accounts.claude?.exhausted, undefined);
    await until('forced codex reread', () => codex.accountReads.length > reads);
  } finally {
    await coordinator.close();
  }
});
