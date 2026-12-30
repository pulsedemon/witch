import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, symlink, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { test, vi } from 'vitest';
import { ClaudeCommands } from '../../../src/agents/claude/commands.js';
import {
  ownsCalls,
  reviewHold,
  toolGuards,
} from '../../../src/agents/claude/review-hold.js';
import {
  acknowledgeInput,
  createTurn,
} from '../../../src/agents/claude/turn.js';
import {
  familiarMarker,
  planReviewPrefix,
} from '../../../src/agents/familiar-report.js';
import { controlPrefix } from '../../../src/cli/cli-control.js';
import { quote } from '../../../src/shell.js';
import type { AgentEvent, ReviewHold } from '../../../src/agents/types.js';
import {
  frameWriter,
  jsonLines,
  launcher,
  reportsMarker,
} from '../../fixtures/claude-adapter.js';
import { result } from '../../fixtures/claude-background.js';
import { written } from '../../fixtures/within.js';
import { hookSession } from '../../fixtures/claude-hooks.js';
import { scratch } from '../../fixtures/scratch.js';

interface Decision {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
}

/** a checkout with `plan.md`, reviewed under the name `alias.md` that links to it. */
async function reviewed(
  lookup?: (path: string) => Promise<string>,
  checkoutReady?: () => Promise<boolean>,
  familiarPrefix?: string,
) {
  const cwd = await scratch('witch-review-hold-');
  const plan = join(cwd, 'plan.md');
  await writeFile(plan, 'plan\n');
  await symlink(plan, join(cwd, 'alias.md'));
  const memory = join(cwd, 'memory');
  await mkdir(memory);
  const linked = join(cwd, 'memory-link');
  await symlink(memory, linked);
  const project = join(cwd, 'project');

  const state: {
    hold?: ReviewHold;
    turnOpen: boolean;
    settling?: boolean;
    /** runs as the memory warnings are consulted. */
    warning?: () => void;
  } = { turnOpen: false };

  state.hold = { names: ['alias.md'], paths: [plan] };
  const warned: unknown[] = [];

  const hooks = reviewHold(
    () => state.hold,
    () => state.turnOpen,
    (input) => {
      warned.push(input);
      state.warning?.();

      return Promise.resolve({});
    },
    lookup,
    checkoutReady,
    () => !!state.settling,
    [linked, project],
    familiarPrefix,
  );

  const decide = async (
    hook: 'tool' | 'skillShell',
    tool_name: string,
    tool_input: object,
    directory = cwd,
    signal = new AbortController().signal,
  ) =>
    (
      (await hooks[hook](
        {
          hook_event_name:
            hook === 'tool' ? 'PreToolUse' : 'PreSkillShellCommand',
          cwd: directory,
          tool_name,
          tool_input,
        } as never,
        undefined,
        { signal },
      )) as Decision
    ).hookSpecificOutput;

  const call = (name: string, input: object, directory?: string) =>
    decide('tool', name, input, directory);

  return { cwd, plan, memory, project, state, warned, call, decide };
}

const refused = (decision: Decision['hookSpecificOutput']) => {
  assert.equal(decision?.permissionDecision, 'deny');

  assert.match(
    decision.permissionDecisionReason!,
    /\/review is reading (alias|plan)\.md\./,
  );
};

test('outside a turn an edit to a held file is refused under every spelling and on its retry, and other edits run', async () => {
  const r = await reviewed();
  const edit = { file_path: r.plan, old_string: 'a', new_string: 'b' };
  refused(await r.call('Edit', edit));
  refused(await r.call('Edit', edit));
  refused(await r.call('Write', { file_path: 'alias.md', content: 'x' }));
  refused(await r.call('MultiEdit', { file_path: 'plan.md' }, r.cwd));

  refused(
    await r.call(
      'NotebookEdit',
      { notebook_path: '../plan.md' },
      join(r.cwd, 'x'),
    ),
  );

  assert.deepEqual(r.warned, []);
  assert.equal(await r.call('Write', { file_path: 'new.md' }), undefined);
  assert.equal(await r.call('Read', { file_path: r.plan }), undefined);
  assert.equal(r.warned.length, 2);
});

test("a prompt turn's shell commands and edits outside memory are refused, and its reads and memory edits run", async () => {
  const r = await reviewed();
  r.state.hold = { ...r.state.hold!, prompt: true };
  r.state.turnOpen = true;

  const reading = (decision: Decision['hookSpecificOutput']) => {
    assert.equal(decision?.permissionDecision, 'deny');

    assert.equal(
      decision.permissionDecisionReason,
      'While /review runs, this turn can read, answer, and edit memory. Edits outside memory and every shell command are refused until it ends. Use mcp__witch_review_issues__issue for its supported actions. Defer other commands and edits until the review ends.',
    );
  };

  reading(await r.call('Edit', { file_path: r.plan }));
  reading(await r.call('Write', { file_path: 'other.ts', content: 'x' }));
  reading(await r.call('Bash', { command: 'true' }));
  reading(await r.decide('skillShell', 'Bash', { command: 'true' }));
  assert.deepEqual(r.warned, []);

  assert.equal(
    await r.call('Write', { file_path: join(r.memory, 'note.md') }),
    undefined,
  );

  assert.equal(await r.call('Read', { file_path: r.plan }), undefined);
  assert.equal(r.warned.length, 2);
});

test("a prompt turn's new note must stay inside the resolved memory directory", async () => {
  const r = await reviewed();
  r.state.hold = { ...r.state.hold!, prompt: true };
  r.state.turnOpen = true;
  const root = join(r.cwd, 'memory-link');
  await symlink(r.cwd, join(root, 'outside'));
  await symlink(join(r.cwd, 'missing.md'), join(root, 'dangling.md'));

  const write = (path: string) =>
    r.call('Write', { file_path: join(root, path), content: 'note' });

  assert.equal((await write('outside/new.md'))?.permissionDecision, 'deny');
  assert.equal((await write('dangling.md'))?.permissionDecision, 'deny');
  assert.deepEqual(r.warned, []);
  assert.equal(await write('new.md'), undefined);
  assert.equal(await write('folder/new.md'), undefined);
});

test('a prompt turn can write the first note in a missing project memory directory', async () => {
  const r = await reviewed();
  r.state.hold = { ...r.state.hold!, prompt: true };
  r.state.turnOpen = true;

  assert.equal(
    await r.call('Write', {
      file_path: join(r.project, 'new.md'),
      content: 'note',
    }),
    undefined,
  );
});

test("a prompt turn's hold on a review with no live target refuses nothing from a run of Claude Code's own", async () => {
  const r = await reviewed();
  r.state.hold = { names: [], paths: [], prompt: true };
  assert.equal(await r.call('Bash', { command: 'true' }), undefined);
  assert.equal(await r.call('Edit', { file_path: r.plan }), undefined);

  assert.equal(
    await r.decide('skillShell', 'Bash', { command: 'true' }),
    undefined,
  );
});

test('outside a turn every shell command is refused, its retry included, and a WebSocket monitor runs', async () => {
  const r = await reviewed();

  for (const name of ['Bash', 'PowerShell', 'Monitor']) {
    refused(await r.call(name, { command: 'true' }));
    refused(await r.call(name, { command: 'true' }));
  }

  refused(await r.decide('skillShell', 'Bash', { command: 'true' }));
  assert.deepEqual(r.warned, []);

  assert.equal(
    await r.call('Monitor', { ws: { url: 'ws://localhost' } }),
    undefined,
  );
});

test("the review's own turn edits and runs foreground commands, and a command that would outlive it is refused", async () => {
  const r = await reviewed();
  r.state.turnOpen = true;
  assert.equal(await r.call('Edit', { file_path: r.plan }), undefined);
  assert.equal(await r.call('Bash', { command: 'true' }), undefined);

  assert.equal(
    await r.decide('skillShell', 'Bash', { command: 'true' }),
    undefined,
  );

  for (const [name, input] of [
    ['Bash', { command: 'true', run_in_background: true }],
    ['Monitor', { command: 'true' }],
  ] as const) {
    const decision = await r.call(name, input);
    assert.equal(decision?.permissionDecision, 'deny');
    assert.match(decision.permissionDecisionReason!, /in the foreground/);
  }
});

test("the review's own turn sends a bare plan-review launch to the background, and names that form when refusing a near miss", async () => {
  const compiled = planReviewLaunch();
  const r = await reviewed(undefined, undefined, compiled.prefix);
  r.state.turnOpen = true;

  const run = (command: string) =>
    r.call('Bash', { command, run_in_background: true });

  const source = planReviewLaunch('/w/src/cli.ts');

  for (const command of [
    compiled.launch,
    `${compiled.launch} --familiar-detach`,
    compiled.launch.replace(
      '--review-plan /s/plan.md',
      '--review-plan=/s/plan.md',
    ),
  ])
    assert.equal(await run(command), undefined);

  const near = [
    `bash -c ${quote(compiled.launch)}`,
    `${compiled.launch}; true`,
    `cd /x && ${compiled.launch}`,
    `NODE_OPTIONS=x ${compiled.launch}`,
    `${compiled.launch} --opencode-homes /x`,
    compiled.launch.replace('gpt', '$(true)'),
    compiled.launch.replace('gpt', '"x"'),
    compiled.launch.replace('gpt', '*'),
    compiled.launch.replace('gpt', 'a\\b'),
  ];

  for (const command of near) {
    const decision = await run(command);
    assert.equal(decision?.permissionDecision, 'deny', command);

    assert.match(
      decision.permissionDecisionReason!,
      /plan reviewer launches now only as/,
    );
  }

  const withoutPlan = compiled.launch.replace('--review-plan /s/plan.md ', '');

  assert.match(
    (await run(withoutPlan))!.permissionDecisionReason!,
    /Defer other familiars until \/review ends/,
  );

  const s = await reviewed(undefined, undefined, source.prefix);
  s.state.turnOpen = true;

  assert.equal(
    await s.call('Bash', { command: source.launch, run_in_background: true }),
    undefined,
  );
});

test('a turn owns the calls from its input being taken until its result, or from sending it where input goes unacknowledged', () => {
  const turn = createTurn();
  assert.equal(ownsCalls(undefined, true), false);
  // open, with its input not sent yet
  assert.equal(ownsCalls(turn, true), false);
  assert.equal(ownsCalls(turn, false), false);
  turn.initialInput = 'input';
  turn.inputs.set('input', { pending: true });
  assert.equal(ownsCalls(turn, true), false);
  assert.equal(ownsCalls(turn, false), true);
  turn.inputs.get('input')!.pending = false;
  assert.equal(ownsCalls(turn, true), true);
  turn.result = { status: 'completed', text: '' };
  assert.equal(ownsCalls(turn, true), false);
  assert.equal(ownsCalls(turn, false), false);
});

test('a turn whose input Claude Code refused or that was interrupted does not own the calls', () => {
  const refusedTurn = createTurn();
  refusedTurn.initialInput = 'input';
  refusedTurn.inputs.set('input', { pending: false });
  refusedTurn.inputError = 'Claude discarded a prompt';
  assert.equal(ownsCalls(refusedTurn, true), false);
  const interrupted = createTurn();
  interrupted.initialInput = 'input';
  interrupted.inputs.set('input', { pending: false });
  interrupted.interrupted = true;
  assert.equal(ownsCalls(interrupted, true), false);
  assert.equal(ownsCalls(interrupted, false), false);
});

test('with no hold an edit is let through without resolving its path', async () => {
  const r = await reviewed();
  r.state.hold = undefined;
  let settled = false;

  const call = r
    .call('Edit', { file_path: r.plan })
    .then(() => (settled = true));

  // a path lookup needs the event loop, which microtasks alone never reach
  for (let tick = 0; tick < 20; tick++) await Promise.resolve();

  assert.equal(settled, true);
  await call;
});

test('an edit is judged by the hold in force once its path has resolved', async () => {
  const r = await reviewed();
  const pending = r.call('Edit', { file_path: r.plan });
  r.state.hold = undefined;
  assert.equal(await pending, undefined);
});

test('an edit whose path lookup stalls runs once the hold is released', async () => {
  vi.useFakeTimers();

  try {
    const r = await reviewed(() => new Promise(() => {}));
    const pending = r.call('Edit', { file_path: 'other.md' });
    r.state.hold = undefined;
    await vi.advanceTimersByTimeAsync(50);
    assert.equal(await pending, undefined);
  } finally {
    vi.useRealTimers();
  }
});

test('a cancelled edit stays refused whether or not its path lookup ends, and spends no memory warning', async () => {
  let resolved!: (path: string) => void;
  const r = await reviewed(() => new Promise((done) => (resolved = done)));
  const cancel = new AbortController();

  const edit = (signal?: AbortSignal) =>
    r.decide('tool', 'Edit', { file_path: 'other.md' }, r.cwd, signal);

  const pending = edit(cancel.signal);
  cancel.abort();
  resolved(join(r.cwd, 'other.md'));
  refused(await pending);
  refused(await edit(cancel.signal));
  assert.deepEqual(r.warned, []);
  const live = edit();
  resolved(join(r.cwd, 'other.md'));
  assert.equal(await live, undefined);
  assert.equal(r.warned.length, 1);
});

test('a call cancelled before the hold lets it through spends no memory warning', async () => {
  const r = await reviewed();
  r.state.turnOpen = true;
  const cancel = new AbortController();
  cancel.abort();

  assert.equal(
    await r.decide('tool', 'Bash', { command: 'true' }, r.cwd, cancel.signal),
    undefined,
  );

  assert.deepEqual(r.warned, []);
});

test('an edit whose path resolves under a later hold answers to that hold', async () => {
  let resolved!: (path: string) => void;
  const r = await reviewed(() => new Promise((done) => (resolved = done)));
  const pending = r.call('Edit', { file_path: 'other.md' });
  const other = join(r.cwd, 'other.md');
  r.state.hold = { names: ['other.md'], paths: [other] };
  resolved(other);
  const decision = await pending;
  assert.equal(decision?.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason!, /reading other\.md\./);
});

test('a context-only update taken after the result does not give the turn its calls back, and a prompt does', () => {
  const turn = createTurn();
  const run = { acknowledge() {} } as never;
  turn.initialInput = 'input';
  turn.inputs.set('input', { pending: false });
  turn.result = { status: 'completed', text: '' };
  turn.inputs.set('policy', { pending: true, contextOnly: true });
  acknowledgeInput(turn, 'policy', 'started', run);
  assert.equal(turn.result, undefined);
  assert.equal(ownsCalls(turn, true), false);
  assert.equal(ownsCalls(turn, false), false);
  turn.inputs.set('again', { pending: true, contextOnly: true });
  acknowledgeInput(turn, 'again', 'started', run);
  assert.equal(ownsCalls(turn, true), false);
  turn.inputs.set('steer', { pending: true });
  acknowledgeInput(turn, 'steer', 'started', run);
  assert.equal(ownsCalls(turn, true), true);
});

/** the familiar prefix a session gets, and a plan-review launch from it with a receipt path that needs quoting. */
function planReviewLaunch(entry = '/w/dist/cli.js') {
  const prefix = controlPrefix(
    { directory: '/s/control/familiars', conversation: 'c', activation: 'a' },
    entry,
    false,
    '/h/opencode',
  );

  return {
    prefix,
    launch: `${prefix} --familiar-detach --familiar-codex review --report-file ${quote("/s/it's here/r.json")} --review-plan /s/plan.md --review-brief /s/brief.md --review-model gpt --review-effort high`,
  };
}

/**
 * `read` runs during each output read of the command carrying the familiar's marker. a `command` registers a plan reviewer
 * carried by that Bash call, and `listed` makes the task known first from a listing with no tool use.
 */
function familiarCommand(
  background: boolean,
  read: () => void,
  {
    command,
    listed,
    cwd = '/repo',
  }: { command?: string; listed?: boolean; cwd?: string } = {},
) {
  const binding = {
    directory: '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const state: { hold?: ReviewHold } = {};
  const backgrounded: string[] = [];

  const owner = new ClaudeCommands(
    {
      getTaskOutput: () => {
        read();

        return Promise.resolve({
          output: `${familiarMarker({ version: 1, ...binding, run })}\n`,
        });
      },
      backgroundTasks: (toolUse) => {
        backgrounded.push(toolUse);

        return Promise.resolve(true);
      },
      stopTask: () => Promise.resolve(),
    },
    binding,
    () => 'session',
    () => false,
    () => {},
    { reviewHold: () => state.hold, prefix: planReviewLaunch().prefix, cwd },
  );

  if (command)
    owner.receive({
      type: 'assistant',
      session_id: 'session',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_review',
            name: 'Bash',
            input: { command },
          },
        ],
      },
    } as SDKMessage);

  const started = () =>
    owner.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      subtype: 'task_started',
      task_id: 'review',
      run_id: '2',
      task_type: 'local_bash',
      tool_use_id: 'toolu_review',
      description: 'review',
      is_backgrounded: background,
    } as SDKMessage);

  if (listed)
    owner.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      subtype: 'background_tasks_changed',
      tasks: [
        {
          task_id: 'review',
          run_id: '2',
          task_type: 'local_bash',
          description: 'review',
        },
      ],
    } as SDKMessage);
  else started();

  const register = () =>
    owner.report(
      {
        kind: 'familiar-register',
        run,
        name: 'review',
        runtime: 'codex',
        ...(command && { planReview: true as const }),
      },
      Date.now() + 5000,
      command
        ? ({ cwd: '/repo', identity: {}, scratch: '/s' } as never)
        : undefined,
    );

  return { state, backgrounded, register, started };
}

const held = { names: ['plan.md'], paths: ['/repo/plan.md'] };
const launchRefused = /\/review is reading plan\.md\. Launch this familiar/;

test('a hold that begins while a registration reads its command refuses the familiar before it is admitted', async () => {
  const f = familiarCommand(true, () => (f.state.hold = held));
  await assert.rejects(f.register(), launchRefused);
  f.state.hold = undefined;
  assert.equal((await f.register()).kind, 'familiar-registered');
});

test('a hold that begins while a registration reads its command keeps a foreground command from moving to the background', async () => {
  const f = familiarCommand(false, () => (f.state.hold = held));
  await assert.rejects(f.register(), launchRefused);
  assert.deepEqual(f.backgrounded, []);
});

test('under a hold, a plan reviewer whose Bash call is a bare launch registers, from the background or after a foreground move', async () => {
  const { launch } = planReviewLaunch();

  for (const background of [true, false]) {
    const f = familiarCommand(background, () => (f.state.hold = held), {
      command: launch,
    });

    // a moved command's familiar is admitted on a later poll, once its task update arrives
    assert.equal(
      (await f.register()).kind,
      background ? 'familiar-registered' : 'familiar-pending',
    );

    assert.deepEqual(f.backgrounded, background ? [] : ['toolu_review']);
  }
});

test('under a hold, a plan reviewer carried by a chained command is refused with the accepted form and stays in the foreground', async () => {
  const f = familiarCommand(false, () => (f.state.hold = held), {
    command: `${planReviewLaunch().launch} && true`,
  });

  await assert.rejects(f.register(), /plan reviewer launches now only as/);
  assert.deepEqual(f.backgrounded, []);
});

test('under a hold, a plan reviewer whose prefix runs from the reviewed checkout gets the ordinary refusal', async () => {
  const f = familiarCommand(true, () => (f.state.hold = held), {
    command: planReviewLaunch().launch,
    cwd: '/w',
  });

  await assert.rejects(f.register(), launchRefused);
});

test('the plan-review exemption keeps a prefix with no path in the checkout, and withholds one whose code or opencode homes lie in it', () => {
  const compiled = planReviewLaunch().prefix;
  const source = planReviewLaunch('/repo/src/cli.ts').prefix;
  assert.equal(planReviewPrefix(compiled, '/repo'), compiled);
  assert.equal(planReviewPrefix(compiled, '/w'), undefined);
  assert.equal(planReviewPrefix(compiled, '/h'), undefined);
  assert.equal(planReviewPrefix(source, '/repo'), undefined);
  assert.equal(planReviewPrefix(compiled, undefined), undefined);
});

test('under a hold, a plan reviewer known only from a listing waits for its tool use, then registers', async () => {
  const f = familiarCommand(true, () => {}, {
    command: planReviewLaunch().launch,
    listed: true,
  });

  f.state.hold = held;
  assert.equal((await f.register()).kind, 'familiar-pending');
  f.started();
  assert.equal((await f.register()).kind, 'familiar-registered');
});

test('a familiar registered before a hold keeps its registration under it', async () => {
  const f = familiarCommand(true, () => {});
  assert.equal((await f.register()).kind, 'familiar-registered');
  f.state.hold = held;
  assert.equal((await f.register()).kind, 'familiar-registered');
});

test('with no hold every call runs and reaches the memory warnings', async () => {
  const r = await reviewed();
  r.state.hold = undefined;
  assert.equal(await r.call('Edit', { file_path: r.plan }), undefined);
  assert.equal(await r.call('Bash', { command: 'true' }), undefined);

  assert.equal(
    await r.decide('skillShell', 'Bash', { command: 'true' }),
    undefined,
  );

  assert.equal(r.warned.length, 2);
});

test("while memory settles a call no turn owns is refused without spending a memory warning, and a turn's own call runs", async () => {
  const r = await reviewed();
  r.state.hold = undefined;
  r.state.settling = true;
  const saving = /Witch is saving memory/;

  for (const decision of [
    await r.call('Edit', { file_path: r.plan }),
    await r.call('Bash', { command: 'true' }),
    await r.decide('skillShell', 'Bash', { command: 'true' }),
  ]) {
    assert.equal(decision?.permissionDecision, 'deny');
    assert.match(decision.permissionDecisionReason!, saving);
  }

  assert.equal(r.warned.length, 0);
  r.state.turnOpen = true;
  assert.equal(await r.call('Edit', { file_path: r.plan }), undefined);
  assert.equal(r.warned.length, 1);
  r.state.turnOpen = false;
  r.state.settling = false;
  assert.equal(await r.call('Edit', { file_path: r.plan }), undefined);

  assert.equal(
    await r.decide('skillShell', 'Bash', { command: 'true' }),
    undefined,
  );
});

test('settlement that begins while a call waits for the checkout, or for the memory warnings, refuses that call', async () => {
  const ready = Promise.withResolvers<boolean>();
  const r = await reviewed(undefined, () => ready.promise);
  r.state.hold = undefined;
  const saving = /Witch is saving memory/;

  const waiting = [
    r.call('Edit', { file_path: r.plan }),
    r.decide('skillShell', 'Bash', { command: 'true' }),
  ];

  r.state.settling = true;
  ready.resolve(true);

  for (const decision of await Promise.all(waiting)) {
    assert.equal(decision?.permissionDecision, 'deny');
    assert.match(decision.permissionDecisionReason!, saving);
  }

  assert.equal(r.warned.length, 0);
  r.state.settling = false;

  r.state.warning = () => {
    r.state.settling = true;
  };

  const late = await r.call('Edit', { file_path: r.plan });
  assert.equal(r.warned.length, 1);
  assert.equal(late?.permissionDecision, 'deny');
  assert.match(late.permissionDecisionReason!, saving);
});

test('a session told only that memory settles refuses through its registered hooks', async () => {
  let settling = true;
  const s = await hookSession({ memorySettling: () => settling });

  try {
    const write = {
      tool_name: 'Write',
      tool_input: { file_path: join(s.cwd, 'plan.md'), content: 'x' },
    };

    const refusal = ((await s.preToolUse(1, write)) as Decision)
      .hookSpecificOutput;

    assert.equal(refusal?.permissionDecision, 'deny');
    assert.match(refusal.permissionDecisionReason!, /Witch is saving memory/);

    assert.equal(
      (
        (await s.hook('PreSkillShellCommand', 0, {
          tool_name: 'Bash',
          tool_input: { command: 'true' },
        })) as Decision
      ).hookSpecificOutput?.permissionDecision,
      'deny',
    );

    settling = false;

    assert.equal(
      ((await s.preToolUse(1, write)) as Decision).hookSpecificOutput,
      undefined,
    );
  } finally {
    await s.agent.close();
  }
});

test('a session given a hold refuses through its registered hooks without spending a memory warning', async () => {
  const memory = await scratch('witch-review-hold-memory-');

  await writeFile(
    join(memory, 'plan.md'),
    '---\nwarn-path: **/plan.md\n---\nkeep the plan short\n',
  );

  let hold: ReviewHold | undefined;

  const s = await hookSession({
    memoryDirectories: [memory],
    reviewHold: () => hold,
  });

  try {
    const initialize = JSON.parse(
      await readFile(join(s.cwd, 'initialize.json'), 'utf8'),
    );

    assert.ok(initialize.sdkMcpServers.includes('witch_review_issues'));
    const plan = join(s.cwd, 'plan.md');
    await writeFile(plan, 'plan\n');
    hold = { names: ['plan.md'], paths: [plan] };

    const write = {
      tool_name: 'Write',
      tool_input: { file_path: plan, content: 'x' },
    };

    refused(((await s.preToolUse(1, write)) as Decision).hookSpecificOutput);

    refused(
      (
        (await s.hook('PreSkillShellCommand', 0, {
          tool_name: 'Bash',
          tool_input: { command: 'true' },
        })) as Decision
      ).hookSpecificOutput,
    );

    hold = undefined;

    assert.match(
      ((await s.preToolUse(1, write)) as Decision).hookSpecificOutput!
        .permissionDecisionReason!,
      /keep the plan short/,
    );
  } finally {
    await s.agent.close();
  }
});

test('the registered issue tool follows an acknowledged Claude turn through its result', async (t) => {
  const { cwd, children, connect } = await launcher(
    'background',
    'background',
    { sessionState: false },
  );

  await writeFile(
    join(cwd, 'gh'),
    String.raw`#!/bin/sh
printf '%s\n' '{"data":{"search":{"nodes":[]}}}'
`,
    { mode: 0o700 },
  );

  vi.stubEnv('PATH', `${cwd}:${process.env.PATH}`);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const events: AgentEvent[] = [];

  const session = await connect({
    reviewHold: () => ({
      names: ['plan.md'],
      paths: [join(cwd, 'plan.md')],
      prompt: true,
    }),
    onEvent: (event) => events.push(event),
  });

  try {
    const child = children[0]!;

    const emit = frameWriter(
      cwd,
      (name) => events.some(reportsMarker(name)),
      child,
      t.signal,
    );

    const wire = join(cwd, 'wire.jsonl');
    let id = 0;

    const mcp = async (method: string, params: object) => {
      const request_id = `mcp-${++id}`;

      await emit({
        type: 'control_request',
        request_id,
        request: {
          subtype: 'mcp_message',
          server_name: 'witch_review_issues',
          message: { jsonrpc: '2.0', id, method, params },
        },
      });

      let reply: unknown;

      await written(
        wire,
        async () => {
          reply = (
            (await jsonLines(wire)) as {
              type: string;
              response?: { request_id: string };
            }[]
          ).find(
            (line) =>
              line.type === 'control_response' &&
              line.response?.request_id === request_id,
          );

          return reply !== undefined;
        },
        t.signal,
      );

      return JSON.stringify(reply);
    };

    await mcp('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    });

    const search = () =>
      mcp('tools/call', {
        name: 'issue',
        arguments: {
          request: {
            owner: 'example',
            name: 'project',
            action: 'search',
            terms: 'review',
          },
        },
      });

    assert.match(await search(), /works only during a prompt answered while/);
    const finished = session.send('Search GitHub issues.');
    const [prompt] = await child.inputs(1, t.signal);
    assert.match(await search(), /"isError":false/);
    await emit(result('Searched.', [prompt!.uuid!]));
    assert.equal((await finished).status, 'completed');
    assert.match(await search(), /works only during a prompt answered while/);
  } finally {
    await session.close();
  }
});

const retry =
  ' Witch refused this call once to tell you. Repeat it if it still applies.';

/** the main agent's tool guard in a session whose pending memory recovery is `state.pending`. */
function recoveryGuard(memoryDirectories: string[] = []) {
  const state: {
    pending?: { key: object; notice: string };
    settling?: boolean;
  } = {};

  const guards = toolGuards(
    {
      cwd: '/checkout',
      memoryDirectories,
      checkoutReady: () => true,
      memorySettling: () => !!state.settling,
      memoryRecovery: () => state.pending,
    },
    () => false,
    [],
  );

  const call = async (
    input: object = {},
    signal = new AbortController().signal,
  ) =>
    (
      (await guards.PreToolUse[0]!.hooks[0]!(
        {
          hook_event_name: 'PreToolUse',
          cwd: '/checkout',
          tool_name: 'Bash',
          tool_input: { command: 'pwd' },
          ...input,
        } as never,
        undefined,
        { signal },
      )) as { hookSpecificOutput?: object }
    ).hookSpecificOutput;

  const told = (reason: string, context?: object) => ({
    hookEventName: 'PreToolUse',
    ...context,
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
  });

  return { state, call, told };
}

test('a pending memory recovery refuses one call with its notice, also when reported again after a decision fails, and another recovery one more', async () => {
  const g = recoveryGuard();
  const first = { key: {}, notice: 'Notes conflict.' };
  assert.equal(await g.call(), undefined);
  g.state.pending = first;
  assert.deepEqual(await g.call(), g.told('Notes conflict.' + retry));
  assert.equal(await g.call(), undefined);
  g.state.pending = undefined;
  assert.equal(await g.call(), undefined);
  g.state.pending = { ...first };
  assert.equal(await g.call(), undefined);
  g.state.pending = { key: {}, notice: 'Notes conflict.' };
  assert.deepEqual(await g.call(), g.told('Notes conflict.' + retry));
  assert.equal(await g.call(), undefined);
});

test('a session told only of a memory recovery still refuses one call with its notice', async () => {
  const pending = { key: {}, notice: 'Notes conflict.' };

  const guards = toolGuards(
    { cwd: '/checkout', memoryDirectories: [], memoryRecovery: () => pending },
    () => false,
    [],
  );

  const call = () =>
    guards.PreToolUse[0]!.hooks[0]!(
      {
        hook_event_name: 'PreToolUse',
        cwd: '/checkout',
        tool_name: 'Bash',
        tool_input: { command: 'pwd' },
      } as never,
      undefined,
      { signal: new AbortController().signal },
    );

  assert.deepEqual(await call(), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Notes conflict.' + retry,
    },
  });

  assert.deepEqual(await call(), {});
});

test("a subagent's call and a cancelled call leave the recovery notice for the main agent's next call", async () => {
  const g = recoveryGuard();
  g.state.pending = { key: {}, notice: 'Notes conflict.' };
  assert.equal(await g.call({ agent_id: 'subagent' }), undefined);
  assert.equal(await g.call({}, AbortSignal.abort()), undefined);
  assert.deepEqual(await g.call(), g.told('Notes conflict.' + retry));
});

test("the recovery notice follows another guard's refusal, and that call's retry runs", async () => {
  const g = recoveryGuard();
  g.state.pending = { key: {}, notice: 'Notes conflict.' };
  g.state.settling = true;

  assert.deepEqual(
    await g.call(),
    g.told(
      'Witch is saving memory, which takes a moment. Retry this call.\n\nNotes conflict.',
    ),
  );

  g.state.settling = false;
  assert.equal(await g.call(), undefined);
});

test('a call refused with the recovery notice keeps the context its memory warning carries', async () => {
  const memory = await scratch('witch-recovery-notice-memory-');
  await writeFile(join(memory, 'bad.md'), '---\nwarn-command: ([bad\n---\n');
  const g = recoveryGuard([memory]);
  g.state.pending = { key: {}, notice: 'Notes conflict.' };

  assert.deepEqual(
    await g.call(),
    g.told('Notes conflict.' + retry, {
      additionalContext: `Memory note ${join(memory, 'bad.md')} has an invalid warn-command ([bad: Invalid regular expression: /([bad/: Unterminated character class. Fix or remove it.`,
    }),
  );
});
