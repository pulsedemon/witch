import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import { Memory } from '../../../src/memory/memory.js';
import { TurnGate } from '../../fixtures/agent.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import { when } from '../../fixtures/coordinator.js';
import {
  measureControl,
  pauseDiscovery,
  refreshRequests,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import {
  ask,
  owners,
  servePeerRequests,
  settled,
  waitForAnswers,
} from '../../fixtures/coordinator-peer-requests.js';
import type { Client } from '../../fixtures/coordinator-peer-requests.js';

/** read the binding and protocol from the command the agent receives. */
function restoredControl(context: string | undefined) {
  const prefix = 'Control command: ';

  const command = context
    ?.split('\n')
    .find((text) => text.startsWith(prefix))
    ?.slice(prefix.length);

  assert.ok(command);
  const arbitrated = command.startsWith("'env' 'WITCH_CONTROL_PROTOCOL=2' ");

  // a quoted value ends at a lone quote; quote() writes an inner one as '\''
  const flag = (name: string) =>
    command
      .match(new RegExp(`'--control-${name}' '((?:[^']|'\\\\'')*)'`))?.[1]
      ?.replaceAll(`'\\''`, "'");

  const [directory, conversation, activation] = [
    flag('dir'),
    flag('conversation'),
    flag('activation'),
  ];

  assert.ok(directory && conversation && activation, context);

  return { binding: { directory, conversation, activation }, arbitrated };
}

/** what Claude's compact hook would return now. */
const hook = (client: Client) => client.a.compactionReaders.at(-1)?.();

async function started(register: RegisterCleanup) {
  const f = await unitCoordinationFixture(orderedCleanup(register));
  const a = await f.start();
  await a.coordinator.send('first');
  await when(a.coordinator, () => a.coordinator.snapshot.phase === 'idle');

  return a;
}

test('a compaction in a run the agent starts on its own restores the current prefix, which registers an opened pull request', async (t) => {
  servePeerRequests();
  pauseDiscovery(vi.spyOn);
  const a = await started(t.onTestFinished);
  const { options } = a.a.sessions.at(-1)!;
  options.onEvent({ type: 'running', running: true });
  assert.equal(a.coordinator.snapshot.nativeRunning, true);
  const context = vi.spyOn(a.coordination, 'context');

  // Claude runs the hook before it reports the replacement
  const {
    value: restored,
    reads,
    discoveries,
  } = await measureControl(vi.spyOn, async () => hook(a));

  // a stalled ledger read or discovery would hold the native run waiting on the hook
  assert.equal(context.mock.calls.length, 0);
  assert.equal(reads, 0);
  assert.equal(discoveries, 0);
  options.onEvent({ type: 'compacted' });
  const { binding, arbitrated } = restoredControl(restored);
  assert.deepEqual(binding, await a.binding());
  assert.equal(arbitrated, true);
  assert.doesNotMatch(restored!, /Session coordination:/);
  const url = 'https://github.com/example/repo/pull/7';

  const claimed = await callControl(
    binding,
    {
      kind: 'claim',
      openedPr: true,
      input: { reference: url, summary: 'opened from a brew' },
    },
    undefined,
    undefined,
    arbitrated,
  );

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  const own = (await a.query()).ownClaim;
  assert.deepEqual(own?.id, claimed.claim.id);
  assert.deepEqual(a.coordination.work.opened(own), [url]);
  options.onEvent({ type: 'running', running: false, run: 'completed' });
});

test("an origin change during the session leaves restored memory paths on the session's granted scope", async (t) => {
  const a = await started(t.onTestFinished);

  const directories = (text: string | undefined) =>
    text?.split('\n\n').find((line) => line.startsWith('Shared memory'));

  const { memoryDirectories } = a.a.sessions.at(-1)!.options;
  const granted = `Shared memory directories: ${memoryDirectories.join(' and ')}.`;
  assert.equal(directories(await hook(a)), granted);

  vi.spyOn(Memory.prototype, 'scopePaths').mockResolvedValue({
    global: 'global',
    project: 'projects/moved',
  });

  assert.equal(directories(await hook(a)), granted);
});

test("a reconnect empties the old session's reader and binds one carrying the new activation", async (t) => {
  const a = await started(t.onTestFinished);
  const old = a.a.compactionReaders.at(-1)!;
  const before = await a.binding();
  await a.coordinator.clear();
  const after = await a.binding();
  assert.notEqual(after.activation, before.activation);
  assert.equal(await old(), undefined);
  assert.equal(a.a.compactionReaders.length, 1);
  assert.deepEqual(restoredControl(await hook(a)).binding, after);
});

test('a restorer whose control prefix is refused returns nothing and posts no notice', async (t) => {
  const a = await started(t.onTestFinished);
  const items = a.coordinator.snapshot.items.length;

  vi.spyOn(a.coordination, 'commandPrefixes').mockImplementationOnce(() => {
    throw new Error('This control activation is no longer current');
  });

  assert.equal(await hook(a), undefined);
  assert.equal(a.coordinator.snapshot.items.length, items);
  assert.deepEqual(restoredControl(await hook(a)).binding, await a.binding());
});

test("a turn's reader covers the idle one while it runs and hands back when it ends, even when its send throws", async (t) => {
  const a = await started(t.onTestFinished);
  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('work');
  await gate.entered;
  assert.equal(a.a.compactionReaders.length, 2);
  assert.match((await hook(a))!, /Session coordination:/);
  gate.open();
  await sending;
  assert.equal(a.a.compactionReaders.length, 1);
  assert.doesNotMatch((await hook(a))!, /Session coordination:/);
  const { session } = a.a.sessions.at(-1)!;

  const send = vi.spyOn(session, 'send').mockImplementation(() => {
    throw new Error('send failed');
  });

  await a.coordinator.send('throws');
  await when(a.coordinator, () => a.coordinator.snapshot.phase === 'idle');
  assert.equal(send.mock.calls[0]?.[0], 'throws');
  assert.equal(a.a.compactionReaders.length, 1);
  assert.deepEqual(restoredControl(await hook(a)).binding, await a.binding());
});

test("Witch's own /compact restores the current prefix", async (t) => {
  const a = await started(t.onTestFinished);
  const { session } = a.a.sessions.at(-1)!;
  let restored: string | undefined;

  session.compact = async () => {
    restored = await hook(a);

    return { status: 'completed', text: '' };
  };

  assert.equal(await a.coordinator.compact(), true);
  assert.deepEqual(restoredControl(restored).binding, await a.binding());
});

test("an owner session's compaction during a peer answer restores the owner's prefix and steers nothing", async (t) => {
  servePeerRequests();
  const { a, b, claim } = await owners(t.onTestFinished);
  await b.coordinator.send('first');
  await when(b.coordinator, () => settled(b));
  const gate = new TurnGate();
  b.a.gate = gate;
  await ask(a, claim, 'Which port?');
  await refreshRequests(b.coordination);
  await gate.entered;
  assert.equal(b.coordinator.snapshot.answering, true);
  assert.equal(b.coordinator.snapshot.phase, 'running');
  assert.equal(b.a.compactionReaders.length, 1);
  const steers = b.a.contextSteers.length;
  const restored = await hook(b);
  assert.deepEqual(restoredControl(restored).binding, await b.binding());
  b.a.sessions.at(-1)!.options.onEvent({ type: 'compacted' });
  gate.open();
  await waitForAnswers(b, t.signal);
  assert.equal(b.a.contextSteers.length, steers);
});
