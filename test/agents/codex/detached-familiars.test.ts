import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { FamiliarRun } from '../../../src/agents/familiar-requests.js';
import type { AgentEvent, FamiliarOwner } from '../../../src/agents/types.js';
import { quote } from '../../../src/shell.js';
import { fixture } from '../../fixtures/codex-adapter.js';
import { writeMarker } from '../../fixtures/codex-markers.js';

const runner = { pid: 4242, started: 'Sat Dec 26 10:00:00 2026' };

/** a Codex session whose background command printed a detached familiar's marker, with the owner the session hands it to. */
async function carried(
  owner = true,
  command = 'witch --familiar-detach --familiar-claude review --report-file /scratch/report',
) {
  const binding = {
    directory: '/control/familiars',
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const owned: FamiliarRun[] = [];
  const published: AgentEvent[] = [];
  let ends = 0;
  let released = false;
  let verified: 'pending' | typeof runner = 'pending';

  const familiarOwner: FamiliarOwner = {
    emit: (event) => published.push(event),
    verify: () => verified,
    own: (run, identity, origin) => {
      assert.deepEqual(identity, runner);
      assert.equal(origin.activation, binding.activation);

      run.owner = {
        get released() {
          return released;
        },
        commandEnded: () => void ends++,
        native: () => {},
      };

      owned.push(run);
    },
  };

  const f = await fixture(undefined, {
    mode: 'brews',
    familiarBinding: binding,
    commandPrefixes: { control: 'witch', familiar: 'witch' },
    ...(owner && { familiarOwner }),
  });

  const run = randomUUID();
  const params = { threadId: 'native-thread', turnId: 'carrying-turn' };

  const item = (id: string) => ({
    id,
    type: 'commandExecution',
    processId: id === 'carrier' ? '42' : '43',
    command: id === 'carrier' ? `/bin/zsh -lc ${quote(command)}` : id,
    cwd: f.cwd,
    source: 'unifiedExecStartup',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
  });

  await f.emit(
    { method: 'item/started', params: { ...params, item: item('carrier') } },
    {
      method: 'item/commandExecution/outputDelta',
      params: {
        ...params,
        itemId: 'carrier',
        delta: `WITCH_FAMILIAR ${JSON.stringify({ version: 1, conversation: binding.conversation, activation: binding.activation, run })}\r\n`,
      },
    },
  );

  return {
    ...f,
    params,
    item,
    owned,
    published,
    ends: () => ends,
    release: () => (released = true),
    verify: () => (verified = runner),
    register: () =>
      f.session.familiar!.report(
        {
          kind: 'familiar-register',
          run,
          name: 'review',
          runtime: 'claude',
          pid: runner.pid,
          carrier: 41,
          detached: true,
        },
        Date.now() + 5000,
      ),
    statuses: () =>
      published.flatMap((event) =>
        event.type === 'subagent' ? [event.subagent.status] : [],
      ),
  };
}

test('a detached registration waits for Witch to verify its wrapper, then belongs to the owner and publishes through it', async () => {
  const f = await carried();

  try {
    assert.deepEqual(await f.register(), { kind: 'familiar-pending' });
    assert.deepEqual(f.owned, []);
    f.verify();

    assert.deepEqual(await f.register(), {
      kind: 'familiar-registered',
      owned: true,
    });

    assert.equal(f.owned.length, 1);
    assert.deepEqual(f.statuses(), ['running']);

    assert.equal(
      f.events.some((event) => event.type === 'subagent'),
      false,
    );

    // a repeated registration, whose reply was lost, takes the same run
    assert.deepEqual(await f.register(), {
      kind: 'familiar-registered',
      owned: true,
    });

    assert.equal(f.owned.length, 1);
  } finally {
    await f.session.close();
  }
});

test('a detached registration is refused by a session with no owner for it', async () => {
  const f = await carried(false);

  try {
    await assert.rejects(
      f.register(),
      /This Witch cannot own a detached familiar\./,
    );
  } finally {
    await f.session.close();
  }
});

test("a command that only launched owned familiars is no unowned background work, and the open turn's other commands still are", async () => {
  const f = await carried();

  try {
    assert.equal(f.session.unownedBackgroundActive!(), true);
    f.verify();
    await f.register();
    assert.equal(f.session.backgroundActive, true);
    assert.equal(f.session.unownedBackgroundActive!(), false);

    await f.emit({
      method: 'item/started',
      params: { ...f.params, item: f.item('foreground') },
    });

    await f.received((e) => e.type === 'tool' && e.id === 'foreground');
    assert.equal(f.session.unownedBackgroundActive!(), true);
  } finally {
    await f.session.close();
  }
});

test('a command that launches an owned familiar beside other work stays unowned background work', async () => {
  const f = await carried(
    true,
    'witch --familiar-detach --familiar-claude review --report-file /scratch/report & pnpm build',
  );

  try {
    f.verify();
    await f.register();
    assert.equal(f.owned.length, 1);
    assert.equal(f.session.unownedBackgroundActive!(), true);
  } finally {
    await f.session.close();
  }
});

for (const released of [false, true])
  test(`closing the session ${released ? 'leaves a released familiar running and its terminal alone' : 'stops an unreleased familiar'}`, async () => {
    const f = await carried();
    f.verify();
    await f.register();

    if (released) f.release();

    await writeMarker(f.cwd, 'list-reply-1.json', {
      result: {
        data: [{ itemId: 'carrier', processId: '42', command: 'carrier' }],
        nextCursor: null,
      },
    });

    await f.session.close();

    const terminated = await readFile(
      join(f.cwd, 'terminated.jsonl'),
      'utf8',
    ).catch(() => '');

    assert.equal(terminated.trim() === '', released);
    // the owner hears of the end either way, and decides what becomes of the wrapper
    assert.equal(f.ends(), 1);

    assert.deepEqual(
      f.statuses(),
      released ? ['running'] : ['running', 'stopped'],
    );
  });
