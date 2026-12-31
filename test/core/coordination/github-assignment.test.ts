import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { assignGitHubTask } from '../../../src/core/coordination/github-assignment.js';
import * as command from '../../../src/core/repository/command.js';
import { callControl } from '../../../src/persistence/control.js';
import { CoordinationStore } from '../../../src/persistence/coordination.js';
import {
  fixedProjectScopes,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { selectionTurn } from '../../fixtures/task-selection.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { captureDeadline } from '../../fixtures/probe-clock.js';
import { written, within } from '../../fixtures/within.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';

async function fixture(register: RegisterCleanup) {
  const f = await unitCoordinationFixture(register, assignGitHubTask, {
    nativeProcesses: false,
  });

  fixedProjectScopes(f, 'A', 'B');
  const calls: { args: string[] }[] = [];
  let policy: { failed?: string; ignored?: string } = {};
  const run = command.runCommand;

  vi.spyOn(command, 'runCommand').mockImplementation(async (...args) => {
    const [name, request] = args;

    if (name !== 'gh') return run(...args);

    calls.push({ args: request });
    const endpoint = request[3];

    if (policy.failed && policy.failed === endpoint)
      throw new Error('assignment permission denied');

    return {
      stdout:
        endpoint === 'user'
          ? 'task-user\n'
          : JSON.stringify(
              policy.ignored === endpoint
                ? ['existing-owner']
                : ['existing-owner', 'task-user'],
            ),
    };
  });

  return {
    ...f,
    configure: (value: typeof policy) => {
      policy = value;
    },
    calls: () => calls.slice(),
  };
}

async function processFixture(register: RegisterCleanup) {
  const f = await unitCoordinationFixture(register, assignGitHubTask, {
    nativeProcesses: false,
  });

  const bin = join(f.root, 'bin');
  const policy = join(f.root, 'github-policy.json');
  const calls = join(f.root, 'github-calls.jsonl');
  const ready = join(f.root, 'github-ready');
  await writeFile(ready, '');
  await mkdir(bin);
  await writeFile(policy, '{}');
  await writeFile(calls, '');

  await writeFile(
    join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const policy = JSON.parse(fs.readFileSync(${JSON.stringify(policy)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, pid: process.pid }) + '\\n');
const endpoint = args[3];
function reply() {
  if (endpoint === 'user') {
    process.stdout.write('task-user\\n');
  } else {
    process.stdout.write(JSON.stringify(['existing-owner', 'task-user']));
  }
}
if (policy.hold === endpoint) {
  process.on('SIGTERM', () => {});
  process.chdir(${JSON.stringify(f.root)});
  import(${JSON.stringify(new URL('../../fixtures/native-markers.mjs', import.meta.url).href)}).then(({ once }) => {
    once('github-release', reply, true);
    fs.writeFileSync(${JSON.stringify(ready)}, endpoint);
  });
} else reply();
`,
    { mode: 0o700 },
  );

  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;

  register(() => {
    process.env.PATH = previous;
  });

  let expire: (() => void) | undefined;

  return {
    ...f,
    async hold(endpoint: string) {
      await writeFile(policy, JSON.stringify({ hold: endpoint }));
      const run = command.runCommand;

      vi.spyOn(command, 'runCommand').mockImplementation((...args) => {
        if (args[0] !== 'gh' || args[1][3] !== endpoint) return run(...args);

        const { result, fire, milliseconds } = captureDeadline(() =>
          run(...args),
        );

        expire = () => {
          assert.equal(milliseconds, args[2].timeout);
          fire();
        };

        return result.finally(() => {
          expire = undefined;
        });
      });
    },
    async held(operation: Promise<unknown>) {
      const stop = new AbortController();

      try {
        await within(
          Promise.race([
            written(
              ready,
              async () => (await readFile(ready)).length > 0,
              stop.signal,
            ),
            operation.then(() => assert.fail('command ended before the hold')),
          ]),
          'GitHub command held',
        );
      } finally {
        stop.abort();
      }
    },
    expire() {
      assert.ok(expire);
      expire();
    },
    release: () => writeMarker(f.root, 'github-release'),
    async calls(): Promise<{ args: string[]; pid: number }[]> {
      const text = (await readFile(calls, 'utf8')).trim();

      return text ? text.split('\n').map((line) => JSON.parse(line)) : [];
    },
  };
}

const input = {
  reference: 'https://github.com/ACME/widget/issues/42',
  aliases: [
    'https://github.com/acme/widget/pull/77',
    'https://github.com/acme/widget/pull/42',
    'task:local',
  ],
  summary: 'GitHub task',
};

const issue = 'repos/acme/widget/issues/42/assignees';
const pull = 'repos/acme/widget/issues/77/assignees';
const issueReference = 'github:acme/widget#42';
const pullReference = 'github:acme/widget#77';

test('a successful claim assigns its distinct GitHub references, and a conflicting claim never reaches GitHub', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await processFixture(cleanup);

  const a = await f.start(),
    b = await f.start('B');

  const claimed = await callControl(await a.binding(), {
    kind: 'claim',
    input,
  });

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  assert.equal(claimed.warning, undefined);
  assert.deepEqual(await f.registry.claims(), [claimed.claim]);
  const calls = await f.calls();

  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['api', '--hostname', 'github.com', 'user', '--jq', '.login'],
      ...[issue, pull].map((endpoint) => [
        'api',
        '--hostname',
        'github.com',
        endpoint,
        '--method',
        'POST',
        '-f',
        'assignees[]=task-user',
        '--jq',
        '[.assignees[].login]',
      ]),
    ],
  );

  assert.equal((await b.claim(input.reference)).kind, 'conflict');
  assert.deepEqual(await f.calls(), calls);
  await a.coordination.releaseTask();
  assert.deepEqual(await f.registry.claims(), []);
  assert.equal((await a.claim('task:local-only')).kind, 'claimed');
  assert.deepEqual(await f.calls(), calls);
});

test('a recommendation assigns only when promoted to an active claim', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = await f.start();
  const turn = await selectionTurn(cleanup, a);
  const selection = await turn.select();
  const suggested = await turn.recommend(selection.ticket.id);
  assert.deepEqual(f.calls(), []);
  const promoted = await a.claim('https://github.com/acme/queue/issues/17');

  if (promoted.kind !== 'claimed') assert.fail(JSON.stringify(promoted));

  assert.equal(promoted.claim.id, suggested.id);
  assert.equal(promoted.claim.suggestion, undefined);
  assert.equal(promoted.warning, undefined);

  assert.deepEqual(
    f.calls().map((call) => call.args[3]),
    ['user', 'repos/acme/queue/issues/17/assignees'],
  );

  await turn.finish();
});

for (const scenario of [
  {
    name: 'authentication failure',
    policy: { failed: 'user' },
    message: /permission denied/,
    confirmed: undefined,
    retry: ['user', issue, pull],
    assigned: [issueReference, pullReference],
  },
  {
    name: 'assignment failure',
    policy: { failed: issue },
    message: /permission denied/,
    confirmed: [pullReference],
    retry: ['user', issue],
    assigned: [pullReference, issueReference],
  },
  {
    name: 'an ignored assignee',
    policy: { ignored: issue },
    message: /did not confirm assignment to task-user/,
    confirmed: [pullReference],
    retry: ['user', issue],
    assigned: [pullReference, issueReference],
  },
]) {
  test(`${scenario.name} returns a warning with ownership intact, and repeating the claim retries`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await fixture(cleanup);
    const a = await f.start();
    const binding = await a.binding();
    f.configure(scenario.policy);
    const claimed = await callControl(binding, { kind: 'claim', input });

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    assert.match(claimed.warning ?? '', scenario.message);
    assert.deepEqual(claimed.claim.assigned, scenario.confirmed);
    assert.deepEqual(await f.registry.claims(), [claimed.claim]);
    const snapshot = await a.query();
    assert.equal(snapshot.ownClaim?.id, claimed.claim.id);
    assert.equal(snapshot.error, undefined);
    const calls = f.calls();

    assert.deepEqual(
      calls.map((call) => call.args[3]),
      scenario.policy.failed === 'user' ? ['user'] : ['user', issue, pull],
    );

    f.configure({});
    const retried = await callControl(binding, { kind: 'claim', input });

    if (retried.kind !== 'claimed') assert.fail(JSON.stringify(retried));

    assert.equal(retried.claim.id, claimed.claim.id);
    assert.equal(retried.warning, undefined);

    assert.deepEqual(
      f
        .calls()
        .slice(calls.length)
        .map((call) => call.args[3]),
      scenario.retry,
    );

    assert.deepEqual(retried.claim.assigned, scenario.assigned);
    assert.deepEqual(await f.registry.claims(), [retried.claim]);
  });
}

test('a refreshed claim calls GitHub only for references it has not confirmed', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const binding = await (await f.start()).binding();
  const claimed = await callControl(binding, { kind: 'claim', input });

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  assert.deepEqual(claimed.claim.assigned, [issueReference, pullReference]);
  const calls = f.calls();
  assert.equal(calls.length, 3);

  const refreshed = await callControl(binding, {
    kind: 'claim',
    input: { ...input, summary: 'Refreshed summary' },
  });

  if (refreshed.kind !== 'claimed') assert.fail(JSON.stringify(refreshed));

  assert.equal(refreshed.claim.id, claimed.claim.id);
  assert.equal(refreshed.claim.summary, 'Refreshed summary');
  assert.equal(refreshed.warning, undefined);
  assert.deepEqual(f.calls(), calls);
  assert.deepEqual(await f.registry.claims(), [refreshed.claim]);

  const extended = await callControl(binding, {
    kind: 'claim',
    input: {
      reference: input.reference,
      aliases: ['https://github.com/acme/widget/issues/88'],
      summary: 'Extended',
    },
  });

  if (extended.kind !== 'claimed') assert.fail(JSON.stringify(extended));

  assert.equal(extended.warning, undefined);

  assert.deepEqual(
    f
      .calls()
      .slice(calls.length)
      .map((call) => call.args[3]),
    ['user', 'repos/acme/widget/issues/88/assignees'],
  );

  assert.deepEqual(extended.claim.assigned, [
    issueReference,
    pullReference,
    'github:acme/widget#88',
  ]);

  assert.deepEqual(await f.registry.claims(), [extended.claim]);
});

test('a confirmed assignment the ledger cannot record warns and keeps the claim, and the next claim assigns again', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const binding = await (await f.start()).binding();

  vi.spyOn(
    CoordinationStore.prototype,
    'recordAssignment',
  ).mockRejectedValueOnce(new Error('Injected record failure'));

  const claimed = await callControl(binding, { kind: 'claim', input });

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  assert.match(
    claimed.warning ?? '',
    /assignment succeeded.*receipt could not be saved.*Injected record failure/,
  );

  assert.equal(claimed.claim.assigned, undefined);
  assert.deepEqual(await f.registry.claims(), [claimed.claim]);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  const retried = await callControl(binding, { kind: 'claim', input });

  if (retried.kind !== 'claimed') assert.fail(JSON.stringify(retried));

  assert.equal(retried.warning, undefined);

  assert.deepEqual(
    f
      .calls()
      .slice(calls.length)
      .map((call) => call.args[3]),
    ['user', issue, pull],
  );

  assert.deepEqual(retried.claim.assigned, [issueReference, pullReference]);
  assert.deepEqual(await f.registry.claims(), [retried.claim]);
});

for (const [name, endpoint, expected] of [
  ['login', 'user', ['user']],
  ['assignment', issue, ['user', issue]],
] as const) {
  test(`${name} timeout returns a warning with ownership intact`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await processFixture(cleanup);
    const a = await f.start();
    await f.hold(endpoint);
    cleanup(f.release);

    const claiming = callControl(await a.binding(), {
      kind: 'claim',
      input: { reference: input.reference, summary: input.summary },
    });

    try {
      await f.held(claiming);
      f.expire();
      const claimed = await within(claiming, 'timeout warning');

      if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

      assert.match(
        claimed.warning ?? '',
        /Timed out after \d+ ms: Command failed: gh api/,
      );

      if (endpoint === issue)
        assert.ok(claimed.warning?.includes(`${issue}: Timed out after `));

      assert.deepEqual(await f.registry.claims(), [claimed.claim]);
      const snapshot = await within(a.query(), 'ownership after timeout');
      assert.equal(snapshot.ownClaim?.id, claimed.claim.id);
      assert.equal(snapshot.error, undefined);
      const calls = await f.calls();

      assert.deepEqual(
        calls.map((call) => call.args[3]),
        expected,
      );

      assert.throws(() => process.kill(calls.at(-1)!.pid, 0), {
        code: 'ESRCH',
      });
    } finally {
      await f.release();
      await claiming.catch(() => {});
    }
  });
}

test('a pending GitHub assignment leaves the shared ledger available and drains before close releases its claim', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await processFixture(cleanup);

  const a = await f.start(),
    b = await f.start('B');

  await f.hold(issue);
  cleanup(f.release);
  const claiming = a.claim(input.reference);

  try {
    await f.held(claiming);
    const other = await within(b.claim('task:other'), 'independent claim');

    if (other.kind !== 'claimed') assert.fail(JSON.stringify(other));

    const closing = a.coordinator.close();
    assert.equal((await f.registry.claims()).length, 2);
    await f.release();
    const claimed = await claiming;

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    assert.equal(claimed.warning, undefined);
    await closing;
    assert.deepEqual(await f.registry.claims(), [other.claim]);

    assert.deepEqual(
      (await f.calls()).map((call) => call.args[3]),
      ['user', issue],
    );
  } finally {
    await f.release();
    await claiming.catch(() => {});
  }
});

test('an expired assignment starts no command and a stalled GitHub command is reaped at its deadline', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await processFixture(cleanup);

  assert.deepEqual(
    await assignGitHubTask([issueReference], f.root, Date.now() - 1),
    { assigned: [], failure: 'GitHub assignment deadline expired.' },
  );

  assert.deepEqual(await f.calls(), []);
  await f.hold(issue);
  cleanup(f.release);
  // only this direct call needs a fixed budget across login and assignment. mailbox deadlines must keep advancing.
  vi.useFakeTimers({ toFake: ['Date'] });

  const assignment = assignGitHubTask(
    [issueReference],
    f.root,
    Date.now() + 2000,
  );

  let stalled;

  try {
    await f.held(assignment);
    f.expire();
    stalled = await within(assignment, 'assignment deadline');
  } finally {
    await f.release();
    await assignment;
  }

  assert.deepEqual(stalled.assigned, []);

  assert.match(
    stalled.failure ?? '',
    /^repos\/acme\/widget\/issues\/42\/assignees: Timed out after 2000 ms: Command failed/,
  );

  const calls = await f.calls();

  assert.deepEqual(
    calls.map((call) => call.args[3]),
    ['user', issue],
  );

  assert.throws(() => process.kill(calls[1]!.pid, 0), { code: 'ESRCH' });
});

test('an empty login fails assignment with a one-line reason', async () => {
  vi.spyOn(command, 'runCommand').mockImplementation(async () => ({
    stdout: '\n',
  }));

  assert.deepEqual(
    await assignGitHubTask([issueReference], process.cwd(), Date.now() + 5000),
    {
      assigned: [],
      failure: 'Too small: expected string to have >=1 characters',
    },
  );
});
