import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { routingView } from '../../src/core/runtime/familiar-only.js';
import { defaultPolicy } from '../../src/core/runtime/routing.js';
import type { Catalog, Policy } from '../../src/core/runtime/routing.js';
import { Refusal } from '../../src/errors.js';
import { DelegationStore } from '../../src/persistence/delegation.js';
import * as locks from '../../src/persistence/lock.js';
import { App } from '../../src/ui/App.js';
import {
  changeDelegation,
  delegation,
  delegationPage,
} from '../../src/ui/commands/delegation.js';
import { scratch } from '../fixtures/scratch.js';
import { ENTER, fake, show } from '../fixtures/ui.js';
import { onChange, within } from '../fixtures/within.js';

const catalog: Catalog = {
  models: ['gpt-6.1-sol', 'gpt-6-astra'].map((id) => ({
    agent: 'codex',
    id,
    label: id,
    efforts: ['low', 'medium', 'high'],
  })),
  latest: { claude: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' } },
};

const unsavedLocal = {
  read: async () => ({}),
  update: async () => assert.fail('Unexpected local settings update'),
};

const installed = ['claude', 'codex'];

/** an update that applies its change to the default policy without saving it. */
const unsaved = async <T extends Policy | string>(
  change: (policy: Policy) => T,
) => change(defaultPolicy);

test('each /delegation change round-trips through the policy file', async () => {
  const store = await DelegationStore.open(
    `${await scratch('witch-delegation-')}/delegation`,
  );

  assert.deepEqual(await store.read(), defaultPolicy);
  let policy = defaultPolicy;

  for (const [argument, expected] of [
    ['review both', { ...policy, work: { review: 'both' } }],
    ['review other', { ...policy, work: { review: 'other' } }],
    [
      'implementation codex:astra',
      { ...policy, work: { review: 'other', implementation: 'codex:astra' } },
    ],
    ['review clear', { ...policy, work: { implementation: 'codex:astra' } }],
    [
      'family claude sonnet',
      {
        ...policy,
        families: { ...policy.families, claude: 'sonnet' },
        work: { implementation: 'codex:astra' },
      },
    ],
    [
      'shift 75',
      {
        ...policy,
        shiftAt: 75,
        families: { ...policy.families, claude: 'sonnet' },
        work: { implementation: 'codex:astra' },
      },
    ],
    [
      'shift off',
      {
        ...policy,
        shiftAt: null,
        families: { ...policy.families, claude: 'sonnet' },
        work: { implementation: 'codex:astra' },
      },
    ],
    [
      'effort codex medium',
      {
        ...policy,
        shiftAt: null,
        families: { ...policy.families, claude: 'sonnet' },
        work: { implementation: 'codex:astra' },
        efforts: { ...policy.efforts, codex: 'medium' },
      },
    ],
  ] as const) {
    const changed = changeDelegation(argument, policy, catalog, installed);
    assert.deepEqual(changed, expected, argument);

    await store.update(
      () => changed as typeof policy,
      () => false,
      assert.ifError,
    );

    policy = await store.read();
    assert.deepEqual(policy, expected, argument);
  }
});

/** another Witch's /delegation change, held inside its policy transaction until stdin is written. */
const heldChange = `
import assert from 'node:assert/strict';
import { readSync, writeSync } from 'node:fs';
const { DelegationStore } = await import(process.argv[1]);
const store = await DelegationStore.open(process.argv[2]);
await store.update((policy) => {
  writeSync(1, 'holding');
  readSync(0, Buffer.alloc(1));
  return { ...policy, shiftAt: null };
}, () => false, assert.ifError);
`;

/** a policy directory whose transaction another process holds until `release`. */
async function heldPolicy(t: TestContext) {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  await DelegationStore.open(directory);

  const holder = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '--eval',
      heldChange,
      new URL('../../src/persistence/delegation.ts', import.meta.url).href,
      directory,
    ],
    { cwd: directory, stdio: ['pipe', 'pipe', 'inherit'] },
  );

  const closed = once(holder, 'close');

  const early = closed.then(([code, signal]) =>
    assert.fail(`the holder closed (${code ?? signal}) before holding`),
  );

  // observed through the race below; it rejects once more when the holder closes after holding
  early.catch(() => {});

  // the shared hook restores the setTimeout spy before it uninstalls the fake clock
  t.onTestFinished(async () => {
    if (holder.exitCode === null && holder.signalCode === null)
      holder.kill('SIGKILL');

    await closed.catch(() => {});
  });

  await within(
    Promise.race([once(holder.stdout, 'data'), early]),
    10_000,
    'holder transaction',
  );

  return {
    directory,
    release: async () => {
      holder.stdin.end('go');
      assert.deepEqual(await closed, [0, null]);
    },
  };
}

/** fakes the clock and resolves once the store schedules its first lock retry. */
function lockRetry(toFake: ('setTimeout' | 'performance')[]): Promise<void> {
  vi.useFakeTimers({ toFake });
  const schedule = globalThis.setTimeout;
  let retried!: () => void;
  const retrying = new Promise<void>((resolve) => (retried = resolve));

  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    retried();

    return schedule(...args);
  }) as typeof setTimeout);

  return retrying;
}

const installedCoordinator = () => ({
  snapshot: fake({
    agents: installed.map((id) => ({ id, label: id, installed: true })),
    models: catalog.models,
    latest: catalog.latest,
  }).app.snapshot,
  notice: (text: string) => assert.fail(text),
});

test("a /delegation change waits for another Witch's change to a different setting and keeps both", async (t) => {
  const { directory, release } = await heldPolicy(t);
  const retrying = lockRetry(['setTimeout']);

  const changing = delegation(
    'effort codex medium',
    await DelegationStore.open(directory),
    installedCoordinator(),
    async () => ({ opencode: false }),
  );

  // a store without the shared lock finishes here, before the holder writes over it
  await Promise.race([retrying, changing]);
  await release();
  await vi.runOnlyPendingTimersAsync();
  await changing;
  const saved = await (await DelegationStore.open(directory)).read();
  assert.equal(saved.shiftAt, null);
  assert.equal(saved.efforts.codex, 'medium');
});

test('a /delegation change gives up after waiting 5 s for another Witch to release the policy', async (t) => {
  const { directory, release } = await heldPolicy(t);
  const opening = vi.spyOn(locks, 'tryOpenLocked');
  const retrying = lockRetry(['setTimeout', 'performance']);

  const changing = delegation(
    'effort codex medium',
    await DelegationStore.open(directory),
    installedCoordinator(),
    async () => ({ opencode: false }),
  );

  const rejected = assert.rejects(
    changing,
    (error: unknown) =>
      error instanceof Refusal &&
      /^Waiting 5 s for other Witches to finish changing the delegation policy at .+ timed out\. Try the change again\.$/.test(
        error.message,
      ),
  );

  const first = await Promise.race([
    retrying.then(() => 'retried'),
    rejected.then(() => 'settled'),
  ]);

  assert.equal(first, 'retried');
  // the retry wakes at the deadline, before another open can start.
  vi.advanceTimersByTime(5000);
  await rejected;
  assert.equal(opening.mock.calls.length, 1);
  await release();
  const saved = await (await DelegationStore.open(directory)).read();
  assert.equal(saved.shiftAt, null);
  assert.equal(saved.efforts.codex, defaultPolicy.efforts.codex);
});

for (const timing of ['at the deadline', 'after cancellation'])
  test(`a /delegation lock acquired ${timing} is released without reading or saving`, async () => {
    const directory = await scratch('witch-delegation-');
    const store = await DelegationStore.open(directory);
    const open = locks.tryOpenLocked;
    const reads = vi.spyOn(store, 'read');
    let active = true;
    vi.useFakeTimers({ toFake: ['performance'] });

    const opening = vi
      .spyOn(locks, 'tryOpenLocked')
      .mockImplementationOnce(async (...args) => {
        const lock = await open(...args);
        assert.ok(lock);

        if (timing === 'at the deadline') vi.advanceTimersByTime(5000);
        else active = false;

        reads.mockClear();

        return lock;
      });

    const changing = delegation(
      'shift off',
      store,
      installedCoordinator(),
      async () => ({ opencode: false }),
      undefined,
      () => active,
    );

    if (timing === 'at the deadline') await assert.rejects(changing, Refusal);
    else assert.equal(await changing, undefined);

    assert.equal(reads.mock.calls.length, 0);
    assert.deepEqual(await store.read(), defaultPolicy);
    const next = await open(...opening.mock.calls[0]!);
    assert.ok(next);
    await next.close();
  });

test('a /delegation change canceled while it waits for another Witch saves nothing', async (t) => {
  const { directory, release } = await heldPolicy(t);
  const store = await DelegationStore.open(directory);
  const reads = vi.spyOn(store, 'read');
  const opening = vi.spyOn(locks, 'tryOpenLocked');
  const retrying = lockRetry(['setTimeout']);
  let active = true;

  const changing = delegation(
    'effort codex medium',
    store,
    installedCoordinator(),
    async () => ({ opencode: false }),
    undefined,
    () => active,
  );

  const waiting = await Promise.race([
    retrying.then(() => true),
    changing.then(() => false),
  ]);

  assert.ok(waiting);
  assert.equal(opening.mock.calls.length, 1);
  reads.mockClear();
  active = false;
  await release();
  await vi.runOnlyPendingTimersAsync();
  assert.equal(await changing, undefined);
  assert.equal(opening.mock.calls.length, 1);
  assert.equal(reads.mock.calls.length, 0);
  const saved = await (await DelegationStore.open(directory)).read();
  assert.equal(saved.shiftAt, null);
  assert.equal(saved.efforts.codex, defaultPolicy.efforts.codex);
});

test('a /delegation change canceled during the connection check saves nothing', async () => {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  let active = true;

  const page = await delegation(
    'shift off',
    await DelegationStore.open(directory),
    installedCoordinator(),
    async () => {
      active = false;

      return { opencode: false };
    },
    undefined,
    () => active,
  );

  assert.equal(page, undefined);

  assert.deepEqual(
    await (await DelegationStore.open(directory)).read(),
    defaultPolicy,
  );
});

test('a /delegation change canceled after its policy write starts saves nothing', async () => {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  const notices: string[] = [];

  const page = await delegation(
    'shift off',
    await DelegationStore.open(directory),
    { ...installedCoordinator(), notice: (text) => void notices.push(text) },
    async () => ({ opencode: false }),
    undefined,
    // Escape lands once the write's temporary file exists
    () => !readdirSync(directory).some((name) => name.endsWith('.tmp')),
  );

  assert.equal(page, undefined);
  assert.deepEqual(notices, []);
  assert.deepEqual(readdirSync(directory), ['policy.json.lock']);
});

test('an invalid /delegation change is refused without waiting for another Witch', async (t) => {
  const { directory } = await heldPolicy(t);
  const retrying = lockRetry(['setTimeout']);
  const notices: string[] = [];

  const changing = delegation(
    'shift 0',
    await DelegationStore.open(directory),
    { ...installedCoordinator(), notice: (text) => void notices.push(text) },
    async () => ({ opencode: false }),
  );

  const first = await Promise.race([
    retrying.then(() => 'retried'),
    changing.then(() => 'settled'),
  ]);

  assert.equal(first, 'settled');
  assert.equal(await changing, undefined);
  assert.deepEqual(notices, ['Use a whole percent from 1 to 100, or off.']);
});

test('the policy page shows the rule each kind of work follows when it has none', () => {
  const page = delegationPage(defaultPolicy, catalog, {}, installed, 0);
  assert.match(page, /^review +both \(default\)$/m);
  assert.match(page, /^implementation +auto$/m);
  assert.match(page, /^planning +auto$/m);
  assert.match(page, /^investigation +auto$/m);
  assert.match(page, /^claude {2}high$/m);
  assert.match(page, /^codex {2}high$/m);
});

async function offlineDelegation() {
  const root = await scratch('witch-delegation-');
  const directory = `${root}/delegation`;
  const store = await DelegationStore.forRoot(root);
  const notices: string[] = [];

  const change = (argument: string) =>
    delegation(
      argument,
      store,
      {
        ...installedCoordinator(),
        notice: (message) => void notices.push(message),
      },
      async () => ({ opencode: false, local: [] }),
    );

  return { root, directory, store, notices, change };
}

test('local settings merge offline and clear for one model without changing routing', async () => {
  const { store, change } = await offlineDelegation();
  const model = 'qwen/qwen3-coder-next';
  await change('local qwen3.5-4b-mlx seconds 230');
  await change(`local ${model} temperature 0 tokens 2500`);
  const page = await change(`local ${model} repeat 1.05 tokens 4096`);

  assert.match(
    page!,
    /qwen\/qwen3-coder-next +temperature 0 +top_p 0.95 +top_k 40 +tokens 4096 +seconds 600 +repeat 1.05/,
  );

  const saved = await store.local.read();

  assert.deepEqual(saved[model], {
    temperature: 0,
    tokens: 4096,
    repeat: 1.05,
  });

  const cleared = await change(`local ${model} clear`);

  assert.match(
    cleared!,
    /qwen\/qwen3-coder-next +temperature 1 +top_p 0.95 +top_k 40 +tokens 8192 +seconds 600$/m,
  );

  assert.deepEqual(await store.read(), defaultPolicy);

  assert.deepEqual(await store.local.read(), {
    'qwen3.5-4b-mlx': { seconds: 230 },
  });
});

test('rewriting policy.json from an older session preserves local settings', async () => {
  const { root, store, change } = await offlineDelegation();
  const model = 'qwen/qwen3-coder-next';
  await change(`local ${model} tokens 1729`);

  await writeFile(
    `${root}/delegation/policy.json`,
    JSON.stringify({ ...defaultPolicy, shiftAt: 75 }),
  );

  assert.deepEqual(await store.read(), {
    ...defaultPolicy,
    shiftAt: 75,
  });

  assert.deepEqual(await DelegationStore.readLocal(root), {
    [model]: { tokens: 1729 },
  });
});

test('repeating a local change neither rewrites it nor creates a routing policy', async () => {
  const { directory, change } = await offlineDelegation();
  const command = 'local qwen3.5-4b-mlx tokens 2345';
  await change('local qwen3.5-4b-mlx clear');
  assert.deepEqual(readdirSync(directory), ['policy.json.lock']);
  await change(command);
  const file = `${directory}/local.json`;
  const original = await stat(file);
  assert.match((await change(command))!, /tokens 2345/);
  assert.equal((await stat(file)).ino, original.ino);
  assert.ok(!readdirSync(directory).includes('policy.json'));
});

test('broken local settings leave routing available and refuse local changes', async () => {
  const { directory, store, change, notices } = await offlineDelegation();
  const file = `${directory}/local.json`;
  await writeFile(file, '{');
  assert.deepEqual(await store.read(), defaultPolicy);
  const page = await change('shift 75');
  assert.match(page!, /local\.json is unreadable/);
  assert.doesNotMatch(page!, /temperature 1/);
  assert.equal((await store.read()).shiftAt, 75);
  assert.equal(await change('local qwen3.5-4b-mlx clear'), undefined);
  assert.match(notices[0]!, /local\.json is unreadable/);
  assert.equal(await readFile(file, 'utf8'), '{');
});

test('a bad local setting refuses the whole command', async () => {
  const { store, change, notices } = await offlineDelegation();

  for (const suffix of [
    'seconds 0',
    'seconds 86401',
    'tokens 1.5',
    'top_p 1.1',
    'top_k 0',
    'repeat NaN',
    'temperature 0.5',
    'unknown 1',
    'tokens',
  ]) {
    assert.equal(
      await change(`local qwen3.5-4b-mlx temperature 1 ${suffix}`),
      undefined,
      suffix,
    );

    assert.match(notices.pop()!, /Invalid|Unknown|Repeated/);
  }

  assert.equal(await change('local qwen tokens 4096'), undefined);
  assert.match(notices.pop()!, /Unknown local model/);
  assert.deepEqual(await store.local.read(), {});
});

test('family local clear restores discovery offline without dropping pinned rules', async () => {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  const store = await DelegationStore.open(directory);
  const work = { review: 'local', planning: 'local:qwen' };

  // Earlier versions could save Qwen even when only the shift threshold changed.
  await writeFile(
    `${directory}/policy.json`,
    JSON.stringify({
      ...defaultPolicy,
      families: { ...defaultPolicy.families, local: 'qwen' },
      work,
    }),
  );

  const change = (argument: string) =>
    delegation(argument, store, installedCoordinator(), async () => ({
      opencode: false,
      local: [],
    }));

  await change('shift off');
  const saved = await store.read();
  assert.equal(saved.families.local, 'qwen');
  const laguna = 'poolside/laguna-s-2.1';

  const view = routingView(
    { agents: [], models: [], latest: {} },
    { local: [laguna] },
    () => true,
  );

  const refusal = changeDelegation(
    'review local',
    saved,
    view.catalog,
    view.installed,
  );

  assert.ok(typeof refusal === 'string');
  assert.match(refusal, /LM Studio is not serving qwen/);
  const page = await change('family local clear');
  const cleared = await store.read();
  assert.deepEqual(cleared, { ...defaultPolicy, work, shiftAt: null });
  assert.match(page!, /\/delegation family local clear/);

  assert.deepEqual(
    changeDelegation('review local', cleared, view.catalog, view.installed),
    cleared,
  );

  assert.match(
    delegationPage(cleared, view.catalog, {}, view.installed, 0),
    /local {2}laguna → Laguna S 2\.1/,
  );
});

test('local policy validates pins and shows the available default and when local can fill a gap', () => {
  const laguna = 'poolside/laguna-s-2.1';

  for (const opencode of [false, true]) {
    const view = routingView(
      { agents: [], models: [], latest: {} },
      { opencode, local: [laguna] },
      () => true,
    );

    const change = (arg: string) =>
      changeDelegation(arg, defaultPolicy, view.catalog, view.installed);

    assert.deepEqual(change('review local'), {
      ...defaultPolicy,
      work: { review: 'local' },
    });

    for (const arg of ['review local:qwen', 'family local qwen']) {
      assert.equal(
        change(arg),
        `LM Studio is not serving qwen/qwen4-35b-a3b. It serves ${laguna}.`,
      );
    }

    const page = delegationPage(
      defaultPolicy,
      view.catalog,
      {},
      view.installed,
      0,
    );

    const fixed = delegationPage(
      { ...defaultPolicy, shiftAt: null },
      view.catalog,
      {},
      view.installed,
      0,
    );

    assert.doesNotMatch(fixed, /local.*hosted capacity/);

    assert.match(
      fixed,
      /local takes only explicit requests for read-only work/,
    );

    assert.match(page, /local.*without a rule/);
    assert.match(page, /local {2}laguna → Laguna S 2\.1/);

    assert.ok(
      page.includes(
        'local takes explicit requests and can take planning, routine investigations and strong investigations without a rule when hosted capacity runs out. It takes no effort setting and uses no account.',
      ),
      page,
    );

    assert.doesNotMatch(
      page,
      /(?:start on|can move to|gives) (?:opencode or )?local\b/,
    );

    assert.doesNotMatch(page, /local +(?:native setting|no reading)/);
    assert.equal(page.includes('start on opencode'), opencode);
  }
});

test('the policy page offers local capacity fallback only for work routing would give it', () => {
  const page = (
    connected: Parameters<typeof routingView>[1],
    families: Record<string, string>,
    work: Policy['work'] = {},
  ) => {
    const view = routingView(
      { agents: [], models: [], latest: {} },
      connected,
      () => true,
    );

    return delegationPage(
      { ...defaultPolicy, families, work },
      view.catalog,
      {},
      view.installed,
      0,
    );
  };

  const coder = 'qwen/qwen3-coder-next';
  const withQwen = { ...defaultPolicy.families, local: 'qwen' };

  for (const [connected, families, expected] of [
    [
      { local: [coder] },
      defaultPolicy.families,
      'only explicit requests for read-only work, since no downloaded model can take it without a name. Serve Qwen3.5 4B for routine investigations, or Qwen4 35B or Laguna for planning and all investigations',
    ],
    [
      { local: [coder] },
      withQwen,
      'only explicit requests for read-only work, since LM Studio is not serving',
    ],
    [
      { local: [coder] },
      { ...defaultPolicy.families, local: coder },
      `only explicit requests for read-only work, since ${coder} names a model, not a family`,
    ],
    [
      { local: ['qwen3.5-4b-mlx'] },
      defaultPolicy.families,
      'explicit requests and can take routine investigations without a rule when hosted capacity runs out',
    ],
    [
      { local: ['qwen/qwen4-35b-a3b'], localPressure: 'critical' },
      defaultPolicy.families,
      'only explicit requests for read-only work, since macOS reports critical memory pressure',
    ],
    [
      { local: ['qwen/qwen4-35b-a3b'] },
      defaultPolicy.families,
      'explicit requests and can take planning, routine investigations and strong investigations without a rule when hosted capacity runs out',
    ],
  ] as const)
    assert.ok(
      page(connected, families).includes(`local takes ${expected}`),
      `${JSON.stringify([connected, families.local])}: ${page(connected, families)}`,
    );

  // saved rules and memory pressure narrow capacity fallback
  for (const [connected, work, expected] of [
    [
      { local: ['qwen/qwen4-35b-a3b'] },
      { planning: 'claude' },
      'explicit requests and can take routine investigations and strong investigations without a rule when hosted capacity runs out',
    ],
    [
      { local: ['qwen3.5-4b-mlx'] },
      { investigation: 'claude' },
      'only explicit requests for read-only work, since no downloaded model can take planning without a name. Serve Qwen4 35B or Laguna',
    ],
    [
      { local: ['qwen/qwen4-35b-a3b'] },
      { planning: 'claude', investigation: 'claude' },
      'only explicit requests for read-only work, since saved rules place that work',
    ],
    [
      { local: ['qwen/qwen3-coder-next'], localPressure: 'warning' },
      {},
      'only explicit requests for read-only work, since no downloaded model can take it without a name. Serve Qwen3.5 4B, since larger models take fallback only once macOS memory pressure drops',
    ],
  ] as const) {
    const text = page(connected, defaultPolicy.families, work);
    assert.ok(text.includes(`local takes ${expected}`), text);
  }
});

test('the policy page names a familiar-only runtime as a shift destination only when one is installed', () => {
  const destination =
    /When no eligible runtime has verified unreserved included usage, work other than implementation can move to opencode ahead of another runtime's credits or protected allowance; an unpinned request at a tier opencode has no family for takes those credits first\./;

  assert.doesNotMatch(
    delegationPage(defaultPolicy, catalog, {}, installed, 0),
    destination,
  );

  // the production view, so opencode arrives with its models and families
  const connected = routingView(
    {
      agents: installed.map((id) => ({ id, label: id, installed: true })),
      models: catalog.models,
      latest: catalog.latest,
    },
    { opencode: true },
    () => true,
  );

  assert.match(
    delegationPage(
      defaultPolicy,
      connected.catalog,
      {},
      connected.installed,
      0,
    ),
    destination,
  );

  const seat =
    /A review with no rule gives opencode the seat of the conversational runtime with the highest usage at or over 50% in the current windows that apply to the model its own review seat runs, counting one that ran out of usage or allows no included usage as full whatever its percentage, when the request sits out neither a conversational runtime nor opencode, another seat stays on a conversational runtime and opencode has a model at the request's tier, the standard tier when it names none, that runs the review effort, even from a runtime whose usable credits would keep its work, unless opencode ran out of usage, can't spend or has less than \$1 in current credits; \/delegation review both turns this off, and capacity shifts still apply\./;

  for (const [policy, shown, row] of [
    [defaultPolicy, true, /^review +both \(default\)$/m],
    [{ ...defaultPolicy, work: { review: 'both' } }, false, /^review +both$/m],
    [{ ...defaultPolicy, shiftAt: null }, false, /^review +both \(default\)$/m],
  ] as const) {
    const page = delegationPage(
      policy,
      connected.catalog,
      {},
      connected.installed,
      0,
    );

    assert.equal(seat.test(page), shown);
    assert.match(page, row);
  }

  assert.match(
    delegationPage(
      { ...defaultPolicy, shiftAt: null },
      connected.catalog,
      {},
      connected.installed,
      0,
    ),
    /^Capacity shifts are off: work stays where its rule places it, and a runtime that ran out refuses it\. Automatic planning and investigation at the cheap tier start on opencode unless it ran out or a current reading shows it can't spend\.$/m,
  );
});

test('the page names the automatic cheap investigation exception only while routing would take it', () => {
  const coder = 'qwen/qwen3-coder-next';

  const page = (
    connected: Partial<Parameters<typeof routingView>[1]>,
    policy: Policy = defaultPolicy,
    accounts: Parameters<typeof delegationPage>[2] = {},
    local?: string,
  ) => {
    const view = routingView(
      { agents: [], models: [], latest: {} },
      { opencode: true, local: [coder], localPressure: 'normal', ...connected },
      () => true,
    );

    return delegationPage(
      policy,
      view.catalog,
      accounts,
      view.installed,
      0,
      local,
    );
  };

  const exception =
    /^Automatic cheap investigations also run on Qwen3 Coder Next first while macOS memory pressure is normal, whether or not hosted capacity has run out\.$/m;

  const planning =
    /Automatic planning at the cheap tier starts on opencode unless it ran out or a current reading shows it can't spend, and so does automatic investigation when Qwen3 Coder Next can't take it\./;

  const taken = page({});
  assert.match(taken, exception);
  assert.match(taken, planning);
  assert.doesNotMatch(taken, /only explicit requests/);
  assert.match(page({ opencode: false }), exception);

  const ranOut = page({}, defaultPolicy, {
    local: { limits: [], exhausted: [{ at: 0, balance: null }] },
  });

  assert.doesNotMatch(ranOut, exception);
  assert.doesNotMatch(ranOut, planning);
  const unreadable = page({}, defaultPolicy, {}, 'unreadable');
  assert.doesNotMatch(unreadable, exception);
  assert.doesNotMatch(unreadable, planning);

  for (const [connected, policy] of [
    [{ localPressure: 'warning' }, defaultPolicy],
    [{ localPressure: undefined }, defaultPolicy],
    [
      { localRefused: { [coder]: 'LM Studio could not confirm it.' } },
      defaultPolicy,
    ],
    [{ local: ['qwen/qwen4-35b-a3b'] }, defaultPolicy],
    [
      {},
      {
        ...defaultPolicy,
        work: { ...defaultPolicy.work, investigation: 'codex' },
      },
    ],
    [
      { local: [coder, 'qwen/qwen4-35b-a3b'] },
      {
        ...defaultPolicy,
        families: { ...defaultPolicy.families, local: 'qwen' },
      },
    ],
  ] as const) {
    const kept = page(connected, policy);
    assert.doesNotMatch(kept, exception);
    assert.doesNotMatch(kept, planning);

    assert.match(
      kept,
      /Automatic planning and investigation at the cheap tier start on opencode/,
    );
  }
});

test('the page says local takes no capacity work while its usage refusal stands', () => {
  const view = routingView(
    { agents: [], models: [], latest: {} },
    { opencode: true, local: ['qwen3.5-4b-mlx'], localPressure: 'normal' },
    () => true,
  );

  const page = (accounts: Parameters<typeof delegationPage>[2]) =>
    delegationPage(defaultPolicy, view.catalog, accounts, view.installed, 0);

  assert.match(page({}), /can take routine investigations without a rule/);

  const ranOut = page({
    local: { limits: [], exhausted: [{ at: 0, balance: null }] },
  });

  assert.doesNotMatch(ranOut, /can take/);
  assert.match(ranOut, /local ran out of usage/);
});

test('a stored policy keeps the default review effort of each runtime it does not set', async () => {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  const store = await DelegationStore.open(directory);
  const { efforts, ...earlier } = defaultPolicy;
  await writeFile(`${directory}/policy.json`, JSON.stringify(earlier));
  assert.deepEqual((await store.read()).efforts, efforts);

  await writeFile(
    `${directory}/policy.json`,
    JSON.stringify({ ...earlier, efforts: { codex: 'low' } }),
  );

  assert.deepEqual((await store.read()).efforts, {
    claude: 'high',
    codex: 'low',
    opencode: 'high',
  });
});

test("reading a stored policy from before opencode fills in opencode's glm family", async () => {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  const store = await DelegationStore.open(directory);

  await writeFile(
    `${directory}/policy.json`,
    JSON.stringify({
      ...defaultPolicy,
      families: { claude: 'sonnet', codex: 'sol' },
    }),
  );

  assert.deepEqual((await store.read()).families, {
    claude: 'sonnet',
    codex: 'sol',
    opencode: 'glm',
  });

  await store.update(
    (saved) => ({ ...saved, shiftAt: null }),
    () => false,
    (error) => {
      throw error;
    },
  );

  assert.equal((await store.read()).families.local, undefined);
});

test('/delegation refuses an implementation rule naming opencode and accepts it for review', () => {
  const view = routingView(
    {
      agents: installed.map((id) => ({ id, label: id, installed: true })),
      models: catalog.models,
      latest: catalog.latest,
    },
    { opencode: true },
    () => true,
  );

  assert.equal(
    changeDelegation(
      'implementation opencode',
      defaultPolicy,
      view.catalog,
      view.installed,
    ),
    "opencode runs only read-only familiars, so it can't take implementation.",
  );

  assert.deepEqual(
    changeDelegation(
      'review opencode:deepseek',
      defaultPolicy,
      view.catalog,
      view.installed,
    ),
    { ...defaultPolicy, work: { review: 'opencode:deepseek' } },
  );
});

test('automatic placement accepts single work and review keeps its coverage rule', () => {
  for (const kind of ['planning', 'implementation', 'investigation']) {
    const policy = changeDelegation(
      `${kind} auto`,
      defaultPolicy,
      catalog,
      installed,
    );

    if (typeof policy === 'string') assert.fail(policy);

    assert.equal(policy.work[kind as keyof typeof policy.work], 'auto');
  }

  assert.match(
    changeDelegation(
      'review auto',
      defaultPolicy,
      catalog,
      installed,
    ) as string,
    /Use \/delegation review clear for default review coverage; both skips its seat handover/,
  );
});

test('/delegation names the missing OpenRouter connection when it refuses opencode and on its page', async (t) => {
  // any launchable path installs opencode for routing, which never runs it here
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const notices: string[] = [];

  const policy = {
    read: async () => defaultPolicy,
    update: unsaved,
    local: unsavedLocal,
  };

  const coordinator = {
    snapshot: fake({ agents: [], models: [], latest: {} }).app.snapshot,
    notice: (text: string) => void notices.push(text),
  };

  const connect =
    'OpenRouter is not connected. See Install in the Witch README to sign in.';

  assert.equal(
    await delegation('review opencode', policy, coordinator, async () => ({
      opencode: false,
    })),
    undefined,
  );

  assert.deepEqual(notices, [connect]);

  const page = await delegation('', policy, coordinator, async () => ({
    opencode: false,
  }));

  assert.ok(page?.split('\n').includes(`opencode  ${connect}`), page);
});

test("/delegation names the launch refusal for the conversation's directory when it refuses opencode and on its page", async (t) => {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const notices: string[] = [];

  const policy = {
    read: async () => defaultPolicy,
    update: unsaved,
    local: unsavedLocal,
  };

  const { snapshot } = fake({ agents: [], models: [], latest: {} }).app;
  const cwd = '/holds/control';

  const coordinator = {
    snapshot: { ...snapshot, conversation: { ...snapshot.conversation!, cwd } },
    notice: (text: string) => void notices.push(text),
  };

  // ends in a period, as the wrapper's refusal does, which the notice must not double
  const refusal = "opencode can't start in this directory.";

  const check = async (directory: string) =>
    directory === cwd ? refusal : undefined;

  const connected = async () => ({ opencode: true });

  assert.equal(
    await delegation('review opencode', policy, coordinator, connected, check),
    undefined,
  );

  assert.deepEqual(notices, [refusal]);
  const page = await delegation('', policy, coordinator, connected, check);
  assert.ok(page?.split('\n').includes(`opencode  ${refusal}`), page);

  const failing = await delegation('', policy, coordinator, connected, () =>
    Promise.reject(new Error('no such directory')),
  );

  assert.ok(failing?.split('\n').includes('opencode  no such directory'));
});

test('the policy page shows a usage reading that lands during the connection check', async () => {
  const { snapshot } = fake({
    agents: [{ id: 'claude', label: 'claude', installed: true }],
    models: catalog.models,
    latest: catalog.latest,
  }).app;

  const coordinator = { snapshot, notice: () => {} };

  const policy = {
    read: async () => defaultPolicy,
    update: unsaved,
    local: unsavedLocal,
  };

  const page = await delegation('', policy, coordinator, async () => {
    // after the caller has started waiting on this check
    await Promise.resolve();

    coordinator.snapshot = {
      ...snapshot,
      accounts: {
        claude: {
          limits: [{ window: '7D', percent: 41, observedAt: Date.now() }],
        },
      },
    };

    return { opencode: false };
  });

  assert.match(page!, /^claude 7D 41%/m);
});

test('the policy page shows a runtime and a usage reading that land during the policy write', async () => {
  const { snapshot } = fake({
    agents: [{ id: 'claude', label: 'claude', installed: true }],
    models: catalog.models,
    latest: catalog.latest,
  }).app;

  const coordinator = { snapshot, notice: () => {} };

  const policy = {
    local: unsavedLocal,
    read: async () => defaultPolicy,
    update: async <T extends Policy | string>(
      change: (policy: Policy) => T,
    ) => {
      const changed = change(defaultPolicy);
      // after the caller has started waiting on this write
      await Promise.resolve();

      coordinator.snapshot = {
        ...snapshot,
        agents: [
          ...snapshot.agents,
          { id: 'codex', label: 'codex', installed: true },
        ],
        accounts: {
          claude: {
            limits: [{ window: '7D', percent: 42, observedAt: Date.now() }],
          },
        },
      };

      return changed;
    },
  };

  const page = await delegation('shift off', policy, coordinator, async () => ({
    opencode: false,
  }));

  assert.match(page!, /^claude 7D 42%/m);
  assert.match(page!, /^codex {2}sol → /m);
});

test('the policy page says unruled work is not moved for capacity while shifts are off', () => {
  const page = (shiftAt: number | null) =>
    delegationPage({ ...defaultPolicy, shiftAt }, catalog, {}, installed, 0);

  assert.match(page(null), /; other work is not moved for capacity\./);

  assert.match(
    page(90),
    /; other work balances remaining allowance, reset timing and active workload where their readings are known\./,
  );
});

test('the policy page names a weekly window that blocks only some models', () => {
  const observedAt = 1000;

  const page = delegationPage(
    defaultPolicy,
    catalog,
    {
      claude: {
        limits: [{ window: '7D', percent: 95, observedAt }],
        modelLimits: [
          { window: '7D', model: 'Fable', percent: 96, observedAt },
        ],
      },
    },
    installed,
    observedAt,
  );

  assert.match(page, /^claude 7D 95%, 7D Fable 96%$/m);
});

test('/delegation refuses a default or versioned family, an unknown kind or runtime, an empty runtime or model and a level out of range', () => {
  for (const [argument, refusal] of [
    ['family claude default', 'name a claude family or model, not default.'],
    ['family codex gpt-6-sol', 'gpt-6-sol names a model, not a family.'],
    ['family codex nova', 'codex lists no nova model to run.'],
    ['family claude constructor', 'claude lists no constructor model to run.'],
    ['triage other', /^Use \/delegation/],
    ['review gemini', 'gemini is not installed.'],
    ['review claude:', /^Use \/delegation/],
    ['review :gpt-6-sol', /^Use \/delegation/],
    ['review claude:haiku', 'claude lists no haiku model to run.'],
    ['shift 0', 'Use a whole percent from 1 to 100, or off.'],
    ['shift 101', 'Use a whole percent from 1 to 100, or off.'],
    ['effort codex max', 'No codex model lists max effort.'],
    ['effort gemini high', 'gemini is not installed.'],
  ] as const) {
    const changed = changeDelegation(
      argument,
      defaultPolicy,
      catalog,
      installed,
    );

    assert.equal(typeof changed, 'string', argument);

    if (typeof refusal === 'string') assert.equal(changed, refusal);
    else assert.match(changed as string, refusal);
  }
});

test('/delegation shows the policy and saves a change before showing it again', async (t) => {
  // any launchable path installs opencode for routing, which never runs it here
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { app } = fake({
    agents: ['claude', 'codex'].map((id) => ({
      id,
      label: id,
      installed: true,
    })),
    models: catalog.models,
    latest: catalog.latest,
  });

  const policy = await DelegationStore.open(
    `${await scratch('witch-delegation-')}/delegation`,
  );

  const ui = show(
    createElement(App, {
      coordinator: app,
      policy,
      checkConnection: async () => ({ opencode: true }),
      onExit: () => {},
    }),
  );

  try {
    ui.stdin.write(`/delegation review other${ENTER}`);
    await ui.rendered('the policy page', () => ui.text().includes('Families'));

    assert.deepEqual(await policy.read(), {
      ...defaultPolicy,
      work: { review: 'other' },
    });

    assert.match(ui.text(), /review +other/);
    assert.match(ui.text(), /claude {2}opus → Opus 5\.5/);
    assert.match(ui.text(), /codex {2}sol → gpt-6\.1-sol/);
    assert.match(ui.text(), /opencode {2}glm → GLM 5\.3 Flash/);
  } finally {
    ui.unmount();
  }
});

function failPolicyLockClose() {
  const open = locks.tryOpenLocked;

  vi.spyOn(locks, 'tryOpenLocked').mockImplementationOnce(async (...args) => {
    const lock = await open(...args);
    assert.ok(lock);
    const close = lock.close.bind(lock);

    vi.spyOn(lock, 'close').mockImplementationOnce(async () => {
      await close();

      throw new Error('Lock release failed');
    });

    return lock;
  });
}

test('a saved /delegation change warns on lock close failure and runs the next command', async (t) => {
  const policy = await DelegationStore.open(await scratch('witch-delegation-'));
  const { app, calls } = fake({ agents: [], models: [], latest: {} });

  const ui = show(
    createElement(App, {
      coordinator: app,
      policy,
      checkConnection: async () => ({ opencode: false }),
      onExit: () => {},
    }),
  );

  try {
    failPolicyLockClose();
    ui.stdin.write(`/delegation shift off /clear${ENTER}`);

    await onChange(
      app.subscribe,
      () =>
        calls.some(
          ([name, text]) =>
            name === 'clear' ||
            (name === 'notice' && String(text).includes('Commands canceled')),
        ),
      t.signal,
    );

    assert.equal((await policy.read()).shiftAt, null);

    assert.deepEqual(
      calls.filter(
        ([name]) => name === 'notice' || name === 'report' || name === 'clear',
      ),
      [
        [
          'notice',
          'Delegation policy saved, but closing its lock failed: Lock release failed',
          { save: false, warning: true },
        ],
        ['clear'],
      ],
    );
  } finally {
    ui.unmount();
  }
});

test('a lock close failure before a policy write never reports a saved change', async () => {
  const store = await DelegationStore.open(await scratch('witch-delegation-'));
  const warned = vi.fn();
  failPolicyLockClose();

  await assert.rejects(
    store.update(
      () => 'Refused',
      () => false,
      warned,
    ),
    /Lock release failed/,
  );

  assert.equal(warned.mock.calls.length, 0);
  assert.deepEqual(await store.read(), defaultPolicy);
});

test('a refused /delegation change cancels the commands after it', async (t) => {
  const { app, calls } = fake({
    agents: ['claude', 'codex'].map((id) => ({
      id,
      label: id,
      installed: true,
    })),
    models: catalog.models,
    latest: catalog.latest,
  });

  const policy = await DelegationStore.open(
    `${await scratch('witch-delegation-')}/delegation`,
  );

  const ui = show(
    createElement(App, {
      coordinator: app,
      policy,
      checkConnection: async () => ({ opencode: true }),
      onExit: () => {},
    }),
  );

  try {
    ui.stdin.write(`/delegation shift 0 /clear${ENTER}`);

    await onChange(
      app.subscribe,
      () =>
        calls.some(
          ([name, text]) =>
            name === 'notice' &&
            text ===
              'Commands canceled. Retry explicitly: /delegation shift 0; /clear',
        ),
      t.signal,
    );

    assert.ok(
      calls.some(
        ([name, text]) =>
          name === 'notice' &&
          text === 'Use a whole percent from 1 to 100, or off.',
      ),
    );

    assert.ok(!calls.some(([name]) => name === 'clear'));
    assert.deepEqual(await policy.read(), defaultPolicy);
  } finally {
    ui.unmount();
  }
});

test('an unreadable policy file is named in the error rather than replaced', async () => {
  const directory = `${await scratch('witch-delegation-')}/delegation`;
  const store = await DelegationStore.open(directory);
  await writeFile(`${directory}/policy.json`, '{"shiftAt": 90,');

  // a literal prefix, since a scratch path can hold regular expression syntax
  await assert.rejects(store.read(), (error: Error) =>
    error.message.startsWith(
      `The delegation policy at ${directory}/policy.json is unreadable; fix or delete it. `,
    ),
  );
});

test('local delegation describes the routine and difficult choices and validates by kind', () => {
  const small = 'qwen3.5-4b-mlx';

  const { catalog, installed } = routingView(
    { agents: [], models: [], latest: {} },
    { local: [small] },
    () => true,
  );

  assert.deepEqual(
    changeDelegation('investigation local', defaultPolicy, catalog, installed),
    { ...defaultPolicy, work: { investigation: 'local' } },
  );

  for (const kind of ['planning', 'review']) {
    assert.equal(
      changeDelegation(kind + ' local', defaultPolicy, catalog, installed),
      `no suitable local model is available for ${kind}. Name a model or serve Qwen4 35B or Laguna.`,
    );
  }

  const view = routingView(
    { agents: [], models: [], latest: {} },
    { local: [small, 'qwen/qwen4-35b-a3b'] },
    () => true,
  );

  const page = delegationPage(
    defaultPolicy,
    view.catalog,
    {},
    view.installed,
    0,
  );

  assert.match(page, /Qwen3\.5 4B/);
  assert.match(page, /Qwen4 35B/);
  assert.match(page, /memory pressure/);
});
