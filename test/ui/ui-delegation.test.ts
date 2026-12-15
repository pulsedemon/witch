import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { test, vi } from 'vitest';
import { routingView } from '../../src/core/runtime/familiar-only.js';
import { defaultPolicy } from '../../src/core/runtime/routing.js';
import type { Catalog } from '../../src/core/runtime/routing.js';
import { DelegationStore } from '../../src/persistence/delegation.js';
import { App } from '../../src/ui/App.js';
import {
  changeDelegation,
  delegation,
  delegationPage,
} from '../../src/ui/commands/delegation.js';
import { scratch } from '../fixtures/scratch.js';
import { ENTER, fake, show } from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';

const catalog: Catalog = {
  models: ['gpt-6.1-sol', 'gpt-6-astra'].map((id) => ({
    agent: 'codex',
    id,
    label: id,
    efforts: ['low', 'medium', 'high'],
  })),
  latest: { claude: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' } },
};

const installed = ['claude', 'codex'];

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
    await store.write(changed as typeof policy);
    policy = await store.read();
    assert.deepEqual(policy, expected, argument);
  }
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
    true,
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
    /A review with no rule gives opencode the seat of the conversational runtime with the highest usage at or over 50% in the current windows that apply to the model its own review seat runs, counting one that ran out of usage or allows no included usage as full whatever its percentage, when the request sits out neither a conversational runtime nor opencode, another seat stays on a conversational runtime and opencode has a model at the request's tier, the standard tier when it names none, that runs the review effort, even from a runtime whose usable credits would keep its work, unless opencode ran out of usage or a current reading shows it can't spend; \/delegation review both turns this off, and capacity shifts still apply\./;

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
});

test('/delegation refuses an implementation rule naming opencode and accepts it for review', () => {
  const view = routingView(
    {
      agents: installed.map((id) => ({ id, label: id, installed: true })),
      models: catalog.models,
      latest: catalog.latest,
    },
    true,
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
  const policy = { read: async () => defaultPolicy, write: async () => {} };

  const coordinator = {
    snapshot: fake({ agents: [], models: [], latest: {} }).app.snapshot,
    notice: (text: string) => void notices.push(text),
  };

  const connect =
    'OpenRouter is not connected; run `pnpm exec opencode auth login`';

  assert.equal(
    await delegation('review opencode', policy, coordinator, async () => false),
    undefined,
  );

  assert.deepEqual(notices, [`${connect}.`]);
  const page = await delegation('', policy, coordinator, async () => false);
  assert.ok(page?.split('\n').includes(`opencode  ${connect}`), page);
});

test("/delegation names the launch refusal for the conversation's directory when it refuses opencode and on its page", async (t) => {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const notices: string[] = [];
  const policy = { read: async () => defaultPolicy, write: async () => {} };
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

  const connected = async () => true;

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
  const policy = { read: async () => defaultPolicy, write: async () => {} };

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

    return false;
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
    read: async () => defaultPolicy,
    write: async () => {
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
    },
  };

  const page = await delegation(
    'shift off',
    policy,
    coordinator,
    async () => false,
  );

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
      checkConnection: async () => true,
      onExit: () => {},
    }),
  );

  try {
    ui.stdin.write(`/delegation review other${ENTER}`);
    await until('the policy page', () => ui.text().includes('Families'));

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

test('a refused /delegation change cancels the commands after it', async () => {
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
      checkConnection: async () => true,
      onExit: () => {},
    }),
  );

  try {
    ui.stdin.write(`/delegation shift 0 /clear${ENTER}`);

    await until('the canceled batch', () =>
      calls.some(
        ([name, text]) =>
          name === 'notice' &&
          text ===
            'Commands canceled. Retry explicitly: /delegation shift 0; /clear',
      ),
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
