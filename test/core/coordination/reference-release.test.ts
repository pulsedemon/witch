import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import { git, unitCoordinationFixture } from '../../fixtures/coordination.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { compiledCli } from '../../fixtures/compiled-cli.js';
import { TurnGate } from '../../fixtures/agent.js';
import { selectionTurn } from '../../fixtures/task-selection.js';
import { within } from '../../fixtures/within.js';

const execute = promisify(execFile);

test('the CLI releases completed side work across projects while the original foreground task continues', async (t) => {
  const entry = await compiledCli();
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start();
  const c = await f.start('C');
  const binding = await a.binding();
  const pr = 'https://github.com/acme/side/pull/692';
  const issue = 'https://github.com/acme/side/issues/691';

  const initial = await callControl(binding, {
    kind: 'claim',
    input: {
      reference: 'task:main',
      aliases: [pr, issue, 'task:side'],
      summary: 'Main and side work',
    },
  });

  if (initial.kind !== 'claimed') assert.fail(JSON.stringify(initial));

  const original = initial.claim;

  const expected = {
    ...original,
    references: [`task:${original.owner.project}:main`],
  };

  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('continue original task');

  try {
    await within(gate.entered, 5000, 'original foreground task');
    const before = await f.registry.claims();
    assert.equal((await c.claim(pr, 'Review side PR')).kind, 'conflict');
    assert.deepEqual(await f.registry.claims(), before);

    const { stdout, stderr } = await execute(process.execPath, [
      entry,
      '--control-dir',
      binding.directory,
      '--control-conversation',
      binding.conversation,
      '--control-activation',
      binding.activation,
      '--release',
      original.id,
      '--reference',
      pr,
      '--reference',
      issue,
      '--reference',
      'task:side',
      '--json',
    ]);

    assert.equal(stderr, '');
    const released = JSON.parse(stdout);
    assert.equal(released.kind, 'references-released');

    assert.deepEqual(released.references, [
      'github:acme/side#692',
      'github:acme/side#691',
      `task:${original.owner.project}:side`,
    ]);

    assert.deepEqual(released.claim, expected);
    assert.deepEqual(await f.registry.claims(), [expected]);
    assert.equal(a.coordinator.snapshot.phase, 'running');
    const claimed = await c.claim(pr, 'Review side PR');

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    assert.notEqual(claimed.claim.owner.project, original.owner.project);
    assert.deepEqual((await a.query()).ownClaim, expected);
    assert.equal(a.coordinator.snapshot.phase, 'running');
  } finally {
    gate.open();
    await sending;
  }

  assert.equal(a.a.inputs[0]!.prompt, 'continue original task');
  assert.equal(a.coordinator.snapshot.phase, 'idle');

  assert.match(
    a.a.inputs[0]!.context!,
    /Keep claims for PRs you inherited while authorized work or automatic handling continues/,
  );

  assert.match(a.a.inputs[0]!.context!, /--release <claim-id> --reference/);
});

test('selective release rejects a suggestion without canceling its reservation', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const choosing = await selectionTurn(cleanup, a);
  const { ticket } = await choosing.select();
  const claim = await choosing.recommend(ticket.id);
  await choosing.finish();
  const before = await f.registry.claims();

  const result = await callControl(await a.binding(), {
    kind: 'release-references',
    claim: claim.id,
    references: ['https://github.com/acme/queue/issues/17'],
  });

  assert.equal(result.kind, 'error');

  if (result.kind === 'error')
    assert.match(result.message, /whole suggested task/);

  assert.deepEqual(await f.registry.claims(), before);
});

for (const activity of ['familiar', 'brew'] as const)
  test(`a running ${activity} blocks only releases that end the claim`, async (t) => {
    const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
    const a = await f.start();

    const claimed = await callControl(await a.binding(), {
      kind: 'claim',
      input: {
        reference: 'task:main',
        aliases: ['task:side'],
        summary: 'Main and side',
      },
    });

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    const emit = a.a.sessions[0]!.options.onEvent;

    const event = (status: 'running' | 'completed') => {
      if (activity === 'familiar')
        emit({
          type: 'subagent',
          subagent: {
            id: 'worker',
            name: 'Main worker',
            kind: 'review',
            status,
          },
        });
      else
        emit({
          type: 'command',
          command: {
            id: 'brew',
            description: 'Main command',
            status,
            startedAt: 0,
          },
        });
    };

    const release = async (references: string[]) =>
      callControl(await a.binding(), {
        kind: 'release-references',
        claim: claimed.claim.id,
        references,
      });

    event('running');
    assert.equal((await release(['task:side'])).kind, 'references-released');

    assert.deepEqual((await a.query()).ownClaim?.references, [
      `task:${claimed.claim.owner.project}:main`,
    ]);

    const before = await f.registry.claims();

    for (const refused of [
      await release(['task:main']),
      await callControl(await a.binding(), {
        kind: 'release',
        claim: claimed.claim.id,
      }),
    ]) {
      if (refused.kind !== 'error') assert.fail(JSON.stringify(refused));

      assert.match(refused.message, /Stop the running familiars and brews/);
    }

    assert.deepEqual(await f.registry.claims(), before);
    event('completed');
    assert.equal((await release(['task:main'])).kind, 'references-released');
    assert.equal((await a.query()).ownClaim, undefined);
  });

test('a suggestion promoted beside an opened pull request is work of its own that survives releasing the pull request', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const binding = await a.binding();
  const pull = 'https://github.com/acme/queue/pull/5';
  const issue = 'https://github.com/acme/queue/issues/17';

  const opened = await callControl(binding, {
    kind: 'claim',
    openedPr: true,
    input: { reference: pull, summary: 'Open pull request' },
  });

  if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

  const choosing = await selectionTurn(cleanup, a);
  const { ticket } = await choosing.select();
  const project = opened.claim.owner.project;
  // a name that begins with the project key stays qualified when promotion saves it
  const nested = `task:${project}:${project}:alerts`;

  const suggestion = await callControl(binding, {
    kind: 'recommend',
    selection: ticket.id,
    input: {
      reference: issue,
      aliases: ['task:notes', nested],
      summary: 'Issue 17',
    },
  });

  assert.equal(suggestion.kind, 'claimed');
  await choosing.finish();

  const promoted = await callControl(binding, {
    kind: 'claim',
    input: { reference: issue, summary: 'Pull request and issue 17' },
  });

  if (promoted.kind !== 'claimed') assert.fail(JSON.stringify(promoted));

  assert.equal(promoted.claim.id, opened.claim.id);
  const stored = (await f.store.records([binding.conversation])).records[0];
  const { items } = stored!.taskWork!;

  assert.deepEqual(items['github:acme/queue#5'], {
    references: [pull],
    opened: pull,
  });

  assert.deepEqual(items['github:acme/queue#17']?.references.toSorted(), [
    issue,
    'task:notes',
    nested,
  ]);

  assert.equal(items['github:acme/queue#17']?.opened, undefined);

  const released = await callControl(binding, {
    kind: 'release-references',
    claim: opened.claim.id,
    references: [pull],
  });

  assert.equal(released.kind, 'references-released');

  assert.deepEqual((await a.query()).ownClaim?.references, [
    'github:acme/queue#17',
    `task:${project}:notes`,
    nested,
  ]);
});

test('promoted task aliases keep their keys in a checkout whose name has consecutive spaces', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  // a checkout without an origin takes its project key from its own name, spaces kept
  const name = 'spaced  work';
  await git('init', '--quiet', join(f.root, name));
  const a = await f.start(name);
  const binding = await a.binding();
  const pull = 'https://github.com/acme/queue/pull/5';
  const issue = 'https://github.com/acme/queue/issues/17';

  const opened = await callControl(binding, {
    kind: 'claim',
    openedPr: true,
    input: { reference: pull, summary: 'Open pull request' },
  });

  if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

  const project = opened.claim.owner.project;
  assert.match(project, /spaced {2}work/);
  // the project key spelled with one space is part of the name, as in earlier builds
  const single = project.replace(/\s+/g, ' ');
  const spelled = `task:${project}:${single}:notes`;
  const choosing = await selectionTurn(cleanup, a);
  const { ticket } = await choosing.select();

  await callControl(binding, {
    kind: 'recommend',
    selection: ticket.id,
    input: {
      reference: issue,
      aliases: ['task:notes', `task:${single}:notes`],
      summary: 'Issue 17',
    },
  });

  await choosing.finish();

  const promoted = await callControl(binding, {
    kind: 'claim',
    input: { reference: issue, summary: 'Pull request and issue 17' },
  });

  if (promoted.kind !== 'claimed') assert.fail(JSON.stringify(promoted));

  assert.deepEqual(promoted.claim.references.toSorted(), [
    'github:acme/queue#17',
    'github:acme/queue#5',
    `task:${project}:notes`,
    spelled,
  ]);

  const stored = (await f.store.records([binding.conversation])).records[0];
  const work = stored!.taskWork!;
  assert.deepEqual(work.unassigned, []);

  // earlier builds read the short labels back to the same keys
  assert.deepEqual(work.items['github:acme/queue#17']?.references.toSorted(), [
    issue,
    'task:notes',
    `task:${single}:notes`,
  ]);

  // the stored forms the claim prints release the same keys
  const released = await callControl(binding, {
    kind: 'release-references',
    claim: promoted.claim.id,
    references: [`task:${project}:notes`, spelled],
  });

  assert.equal(released.kind, 'references-released');

  assert.deepEqual((await a.query()).ownClaim?.references.toSorted(), [
    'github:acme/queue#17',
    'github:acme/queue#5',
  ]);
});

for (const flag of ['--with-claim', '--pr-work'] as const)
  test(`${flag} accepts the printed suggestion beside an opened pull request`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await unitCoordinationFixture(cleanup);
    const a = await f.start();
    const binding = await a.binding();
    const pull = 'https://github.com/acme/queue/pull/5';
    const issue = 'https://github.com/acme/queue/issues/17';
    const next = 'https://github.com/acme/queue/pull/6';

    const opened = await callControl(binding, {
      kind: 'claim',
      openedPr: true,
      input: { reference: pull, summary: 'Open pull request' },
    });

    if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

    const choosing = await selectionTurn(cleanup, a);
    const { ticket } = await choosing.select();

    await callControl(binding, {
      kind: 'recommend',
      selection: ticket.id,
      input: { reference: issue, summary: 'Issue 17' },
    });

    await choosing.finish();
    const printed = (await a.query()).ownSuggestion?.references[0];
    assert.equal(printed, 'github:acme/queue#17');

    const claimed = await callControl(
      binding,
      flag === '--with-claim'
        ? {
            kind: 'claim',
            withClaim: printed,
            input: {
              reference: 'task:side',
              summary: 'Pull request, issue 17 and side work',
            },
          }
        : {
            kind: 'claim',
            openedPr: true,
            prWork: printed,
            input: { reference: next, summary: 'Pull requests 5 and 6' },
          },
    );

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    assert.equal(claimed.claim.id, opened.claim.id);
    assert.ok(claimed.claim.references.includes(printed));

    if (flag === '--pr-work')
      assert.ok(claimed.claim.references.includes('github:acme/queue#6'));

    assert.equal((await a.query()).ownSuggestion, undefined);
  });

test('--pr-work accepts the task reference a claim prints', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start();
  const binding = await a.binding();

  const task = await callControl(binding, {
    kind: 'claim',
    input: { reference: 'task:alert', summary: 'Alert fix' },
  });

  if (task.kind !== 'claimed') assert.fail(JSON.stringify(task));

  const opened = await callControl(binding, {
    kind: 'claim',
    openedPr: true,
    prWork: task.claim.references[0],
    input: {
      reference: 'https://github.com/acme/queue/pull/8',
      summary: 'Alert fix pull request',
    },
  });

  if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

  assert.deepEqual(opened.claim.references, [
    `task:${task.claim.owner.project}:alert`,
    'github:acme/queue#8',
  ]);
});

test('--pr-work saves a printed GitHub reference in task work as its URL', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start();
  const binding = await a.binding();
  const issue = 'https://github.com/acme/queue/issues/7';
  const pull = 'https://github.com/acme/queue/pull/8';

  const held = await callControl(binding, {
    kind: 'claim',
    input: { reference: issue, summary: 'Issue 7' },
  });

  if (held.kind !== 'claimed') assert.fail(JSON.stringify(held));

  assert.equal(held.claim.references[0], 'github:acme/queue#7');

  const opened = await callControl(binding, {
    kind: 'claim',
    openedPr: true,
    prWork: held.claim.references[0],
    input: { reference: pull, summary: 'Issue 7 pull request' },
  });

  if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

  // older Witches reading the conversation record accept only the URL
  const stored = (await f.store.records([binding.conversation])).records[0];

  assert.deepEqual(stored!.taskWork!.items['github:acme/queue#8'], {
    references: [pull, issue],
    opened: pull,
  });
});

test('a dot-named GitHub reference can be typed back from its key and from the URL task work saves', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start();
  const binding = await a.binding();

  const claimed = await callControl(binding, {
    kind: 'claim',
    input: {
      reference: 'task:main',
      aliases: ['https://github.com/acme%2f../issues/17', 'github:acme/..#18'],
      summary: 'Main and issues 17 and 18',
    },
  });

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  const main = `task:${claimed.claim.owner.project}:main`;

  assert.deepEqual(claimed.claim.references, [
    main,
    'github:acme/..#17',
    'github:acme/..#18',
  ]);

  const stored = (await f.store.records([binding.conversation])).records[0];
  const saved = stored!.taskWork!.items[main]!.references;

  assert.deepEqual(saved, [
    'task:main',
    'https://github.com/acme%2f../issues/17',
    'https://github.com/acme%2F../issues/18',
  ]);

  const released = await callControl(binding, {
    kind: 'release-references',
    claim: claimed.claim.id,
    references: ['github:acme/..#17', saved[2]!],
  });

  assert.equal(released.kind, 'references-released');
  assert.deepEqual((await a.query()).ownClaim?.references, [main]);
});
