import assert from 'node:assert/strict';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  launchable,
  ownsCalls,
  reviewHold,
} from '../../../src/agents/claude/review-hold.js';
import { createTurn } from '../../../src/agents/claude/turn.js';
import type { ReviewHold } from '../../../src/agents/types.js';
import { hookSession } from '../../fixtures/claude-hooks.js';
import { scratch } from '../../fixtures/scratch.js';

interface Decision {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
}

/** a checkout with `plan.md`, reviewed under the name `alias.md` that links to it. */
async function reviewed() {
  const cwd = await scratch('witch-review-hold-');
  const plan = join(cwd, 'plan.md');
  await writeFile(plan, 'plan\n');
  await symlink(plan, join(cwd, 'alias.md'));
  const state: { hold?: ReviewHold; turnOpen: boolean } = { turnOpen: false };
  state.hold = { names: ['alias.md'], paths: [plan] };
  const warned: unknown[] = [];

  const hooks = reviewHold(
    () => state.hold,
    () => state.turnOpen,
    (input) => {
      warned.push(input);

      return Promise.resolve({});
    },
  );

  const decide = async (
    hook: 'tool' | 'skillShell',
    tool_name: string,
    tool_input: object,
    directory = cwd,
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
        { signal: new AbortController().signal },
      )) as Decision
    ).hookSpecificOutput;

  const call = (name: string, input: object, directory?: string) =>
    decide('tool', name, input, directory);

  return { cwd, plan, state, warned, call, decide };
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
  assert.equal(ownsCalls(turn, false), true);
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

test('a familiar registration is refused under a hold and other actions pass', () => {
  const hold = { names: ['plan.md'], paths: ['/repo/plan.md'] };
  const register = { kind: 'familiar-register' };

  assert.throws(
    () => launchable(register, { reviewHold: () => hold }),
    /\/review is reading plan\.md\. Launch this familiar once it ends/,
  );

  assert.equal(launchable(register, { reviewHold: () => undefined }), register);
  assert.equal(launchable(register, {}), register);
  const progress = { kind: 'familiar-progress' };
  assert.equal(launchable(progress, { reviewHold: () => hold }), progress);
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
