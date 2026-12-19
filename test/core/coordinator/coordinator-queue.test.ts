import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test, vi } from 'vitest';
import { Memory } from '../../../src/memory/memory.js';
import { ConversationStore } from '../../../src/persistence/store.js';
import { TurnGate } from '../../fixtures/agent.js';
import { fixture, unitFixture, turns } from '../../fixtures/coordinator.js';
import { idleClaude } from '../../fixtures/idle-claude.js';
import { png } from '../../fixtures/png.js';
import { unlessAborted, within } from '../../fixtures/within.js';
import { hangingSips } from '../../fixtures/sips.js';

const review = { name: 'review', description: 'Review changes' };

test('idle Claude settles when delivery finishes without publishing another snapshot', async (t) => {
  const f = await idleClaude(t);
  const drain = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  const delivery = f.coordinator['delivery'];

  const pending = vi
    .spyOn(delivery, 'drained', 'get')
    .mockImplementation(() => {
      observed.resolve();

      return drain.promise;
    });

  const quiet = f.quiet();

  try {
    await within(observed.promise, 3000, 'the busy check');
    await tick();
  } finally {
    pending.mockRestore();
    drain.resolve();
  }

  await within(quiet, 3000, 'idle after delivery');
});

type Context = Awaited<ReturnType<typeof fixture>>;

/** pastes a new noise PNG, so each image's bytes are its own. */
async function paste(f: Context, name: string) {
  const path = join(f.root, `${name}.png`);
  const data = png(2, 2);
  await writeFile(path, data);

  return { marker: f.coordinator.paste(path, '')!, data };
}

const savedImages = (f: Context) =>
  join(
    f.root,
    'state',
    'conversations',
    f.coordinator.snapshot.conversation!.id,
    'images',
  );

const userRows = (f: Context) =>
  f.coordinator.snapshot.items
    .filter(({ kind }) => kind === 'user')
    .map(({ text, images }) => [text, images]);

/** holds image saves until released, as a slow conversion would. */
function holdImages() {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const save = ConversationStore.prototype.saveImage;

  ConversationStore.prototype.saveImage = function (...args) {
    entered.resolve();

    return held.promise.then(() => save.apply(this, args));
  };

  return {
    entered: entered.promise,
    release: () => held.resolve(),
    fail: (error: Error) => held.reject(error),
    restore: () => {
      held.resolve();
      ConversationStore.prototype.saveImage = save;
    },
  };
}

for (const [source, expectedError] of [
  ['model list', 'a: model/list failed'],
  ['spell discovery', 'Skills unavailable'],
  ['inactive discovery', 'b: Discovery failed'],
] as const)
  test(`${source} failure during reconnect leaves queued prompts runnable`, async () => {
    const { coordinator, a } = await unitFixture(undefined, (_a, b) => {
      b.failDiscovery = source === 'inactive discovery';
    });

    const gate = new TurnGate();

    try {
      await a.sessions.at(-1)!.session.close();
      a.failModels = source === 'model list';
      a.failSkills = source === 'spell discovery';
      a.refuseSteer = true;
      a.gate = gate;
      const before = coordinator.snapshot.items.length;
      const sending = coordinator.send('first after reconnect');
      await within(gate.entered, 3000, 'the reconnected turn');
      await coordinator.send('distinct queued followup');
      gate.open();
      await within(sending, 3000, 'the queued followup');

      assert.deepEqual(
        a.inputs.map(({ prompt }) => prompt),
        ['first after reconnect', 'distinct queued followup'],
      );

      assert.deepEqual(coordinator.snapshot.queue, []);
      assert.equal(coordinator.snapshot.error, undefined);
      assert.equal(coordinator.snapshot.phase, 'idle');

      assert.deepEqual(
        coordinator.snapshot.items
          .slice(before)
          .filter(({ kind }) => kind === 'notice')
          .map(({ text }) => text),
        [expectedError],
      );
    } finally {
      gate.open();
      await coordinator.close();
    }
  });

for (const [name, prompt] of [
  [
    'a screenshot path',
    '/var/folders/xx/Screenshot 2026-10-26 at 2.52.19 PM.png clicking on the "product-decisions.md" link produced this error',
  ],
  [
    'a path after spaces, with a later line',
    '  /var/folders/xx/a.png\nwhat is this',
  ],
  ["a path under a listed spell's name", '/review/notes.md is stale'],
  ['an unlisted command', '/unlisted-command'],
] as const)
  test(`a prompt that starts with ${name} steers into the running turn`, async () => {
    const { coordinator, a } = await unitFixture(undefined, (a) => {
      a.skills = [review];
    });

    const gate = new TurnGate();

    try {
      a.gate = gate;
      const sending = coordinator.send('Start');
      await within(gate.entered, 2000, 'the gated turn');
      await coordinator.send(prompt);
      assert.deepEqual(a.steers, [prompt]);
      assert.deepEqual(a.skillSteers, []);
      assert.deepEqual(coordinator.snapshot.queue, []);
      const row = coordinator.snapshot.items.at(-1)!;
      assert.deepEqual([row.kind, row.text], ['user', prompt]);
      gate.open();
      await within(sending, 2000, 'the turn');
      assert.deepEqual(turns(a), [['Start', undefined]]);
    } finally {
      gate.open();
      await coordinator.close();
    }
  });

for (const alias of [false, true])
  test(`a prompt sent behind a refused ${alias ? 'native alias' : 'spell'} steers past it, and it goes alone next`, async () => {
    const prompt = alias ? '/cost now' : '/review now';

    const call = {
      name: alias ? 'cost' : 'review',
      args: 'now',
      ...(alias ? { builtin: true as const } : {}),
    };

    const { coordinator, a } = await unitFixture(undefined, (a) => {
      a.skills = alias
        ? [
            {
              name: 'usage',
              description: 'Usage',
              builtin: true,
              aliases: ['cost'],
            },
          ]
        : [review];
    });

    const gate = new TurnGate();

    try {
      a.gate = gate;
      a.refuseSkillSteer = true;
      const sending = coordinator.send('Start');
      await within(gate.entered, 2000, 'the gated turn');
      await coordinator.send(prompt);
      assert.deepEqual(coordinator.snapshot.queue, [prompt]);

      assert.ok(
        !coordinator.snapshot.items.some(({ text }) => text === prompt),
      );

      await coordinator.send('after');
      assert.deepEqual(a.steers, ['after']);
      assert.deepEqual(coordinator.snapshot.queue, [prompt]);
      gate.open();
      await within(sending, 2000, 'the queued turn');
      assert.deepEqual(coordinator.snapshot.queue, []);

      assert.deepEqual(turns(a), [
        ['Start', undefined],
        [prompt, call],
      ]);
    } finally {
      gate.open();
      await coordinator.close();
    }
  });

test('a spell an interrupt leaves unread goes alone next with its skill call', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [review];
  });

  const gate = new TurnGate();

  try {
    a.gate = gate;
    a.unreadOnInterrupt = true;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    await coordinator.send('/review now');
    assert.deepEqual(a.skillSteers, [{ name: 'review', args: 'now' }]);
    await coordinator.interrupt();
    gate.open();
    await within(sending, 2000, 'the next turn');
    assert.equal((await gate.result).status, 'interrupted');

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      ['/review now', { name: 'review', args: 'now' }],
    ]);

    assert.deepEqual(coordinator.snapshot.queue, []);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('prompts queued behind a queued prompt steer into the turn it starts, and a ! command and what follows wait', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [review];
  });

  const first = new TurnGate();
  const second = new TurnGate();

  try {
    a.gate = first;
    a.refuseSteer = true;
    const sending = coordinator.send('Start');
    await within(first.entered, 2000, 'the gated turn');

    for (const prompt of ['/review now', 'B', '!ls', 'C'])
      await coordinator.send(prompt);

    a.gate = second;
    a.refuseSteer = false;
    // a replied turn would take a `!` command, so only the queue's rule holds it back
    a.replied = true;
    first.open();
    await within(second.entered, 2000, "the spell's turn");
    await coordinator['delivery'].admitted;
    assert.deepEqual(a.steers, ['B']);
    assert.deepEqual(coordinator.snapshot.queue, ['!ls', 'C']);
    second.open();
    await within(sending, 5000, 'the queued turns');

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      ['/review now', { name: 'review', args: 'now' }],
      ['!ls', undefined],
      ['C', undefined],
    ]);

    assert.deepEqual(a.shells, ['ls']);
  } finally {
    first.open();
    second.open();
    await coordinator.close();
  }
});

test('a spell refused behind a queued turn stays queued while the prompts after it steer', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [review];
  });

  const first = new TurnGate();
  const second = new TurnGate();

  try {
    a.gate = first;
    a.refuseSteer = true;
    const sending = coordinator.send('Start');
    await within(first.entered, 2000, 'the gated turn');

    for (const prompt of ['A', '/review now', 'B'])
      await coordinator.send(prompt);

    a.refuseSteer = false;
    a.refuseSkillSteer = true;
    a.gate = second;
    first.open();
    await within(second.entered, 2000, "A's turn");
    await coordinator['delivery'].admitted;
    assert.deepEqual(a.steers, ['B']);
    assert.deepEqual(coordinator.snapshot.queue, ['/review now']);
    second.open();
    await within(sending, 2000, 'the queued turns');

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      ['A', undefined],
      ['/review now', { name: 'review', args: 'now' }],
    ]);
  } finally {
    first.open();
    second.open();
    await coordinator.close();
  }
});

test('an ordinary prompt refused behind a queued turn keeps the prompts after it behind it', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [review];
  });

  const first = new TurnGate();
  const second = new TurnGate();

  try {
    a.gate = first;
    a.refuseSteer = true;
    const sending = coordinator.send('Start');
    await within(first.entered, 2000, 'the gated turn');

    for (const prompt of ['/review now', 'B', 'C'])
      await coordinator.send(prompt);

    const { session } = a.sessions.at(-1)!;
    const steer = session.steer.bind(session);
    const asked: string[] = [];

    session.steer = async (prompt, options) => {
      asked.push(prompt);

      return prompt !== 'B' && steer(prompt, options);
    };

    a.gate = second;
    a.refuseSteer = false;
    first.open();
    await within(second.entered, 2000, "the spell's turn");
    await coordinator['delivery'].admitted;
    assert.deepEqual(asked, ['B']);
    assert.deepEqual(a.steers, []);
    assert.deepEqual(coordinator.snapshot.queue, ['B', 'C']);
    second.open();
    await within(sending, 2000, 'the queued turns');

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      ['/review now', { name: 'review', args: 'now' }],
      ['B\nC', undefined],
    ]);
  } finally {
    first.open();
    second.open();
    await coordinator.close();
  }
});

test('a prompt sent behind a prompt the turn refused waits behind it', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.refuseSteer = true;
    await coordinator.send('A');
    a.refuseSteer = false;
    await coordinator.send('B');
    assert.deepEqual(a.steers, []);
    assert.deepEqual(coordinator.snapshot.queue, ['A', 'B']);
    gate.open();
    await within(sending, 2000, 'the queued turn');

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      ['A\nB', undefined],
    ]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a queued prompt that starts with a path joins the prompts after it in one turn', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    a.refuseSteer = true;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    await coordinator.send('/var/folders/xx/a.png what is this');
    await coordinator.send('B');
    gate.open();
    await within(sending, 2000, 'the queued turn');

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      ['/var/folders/xx/a.png what is this\nB', undefined],
    ]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a turn whose input was never written puts its steered prompts back between the batch and the rest', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    const { session } = a.sessions.at(-1)!;
    const send = session.send.bind(session);

    session.send = async (...args) => {
      await send(...args);

      return {
        status: 'failed',
        text: '',
        error: 'Input delivery failed',
        inputUnsent: true,
        unread: ['follow'],
      };
    };

    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    await coordinator.send('follow');
    assert.deepEqual(a.steers, ['follow']);
    a.refuseSteer = true;
    await coordinator.send('later');
    gate.open();
    await within(sending, 2000, 'the failed turn');
    assert.deepEqual(coordinator.snapshot.queue, ['Start', 'follow', 'later']);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a prompt naming a pasted image sends the image saved in its conversation, and its row shows it', async () => {
  const f = await unitFixture();

  try {
    const { marker, data } = await paste(f, 'shot');
    await f.coordinator.send(`look ${marker}`);
    assert.deepEqual(turns(f.a), [['look [Image #1]', undefined]]);
    const saved = f.a.inputs[0]!.images!;
    assert.equal(saved.length, 1);
    assert.equal(dirname(saved[0]!), savedImages(f));
    assert.deepEqual(await readFile(saved[0]!), data);
    assert.deepEqual(userRows(f), [['look [Image #1]', saved]]);
  } finally {
    await f.coordinator.close();
  }
});

test('a queued batch sends the images of each of its prompts in order', async () => {
  const f = await unitFixture();
  const gate = new TurnGate();

  try {
    const first = await paste(f, 'first');
    const second = await paste(f, 'second');
    f.a.gate = gate;
    f.a.refuseSteer = true;
    const sending = f.coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    await f.coordinator.send(`A ${first.marker}`);
    await f.coordinator.send(`B ${second.marker}`);
    gate.open();
    await within(sending, 2000, 'the queued turn');

    assert.deepEqual(turns(f.a), [
      ['Start', undefined],
      ['A [Image #1]\nB [Image #2]', undefined],
    ]);

    assert.equal(f.a.inputs[0]!.images, undefined);

    assert.deepEqual(
      await Promise.all(f.a.inputs[1]!.images!.map((path) => readFile(path))),
      [first.data, second.data],
    );
  } finally {
    gate.open();
    await f.coordinator.close();
  }
});

test('a prompt or spell steered with a pasted image passes it, and its row appears only once the turn accepts it', async () => {
  const f = await unitFixture(undefined, (a) => {
    a.skills = [review];
  });

  const gate = new TurnGate();
  const held = holdImages();

  try {
    const plain = await paste(f, 'plain');
    const spell = await paste(f, 'spell');
    const refused = await paste(f, 'refused');
    f.a.gate = gate;
    const sending = f.coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const steering = f.coordinator.send(`look ${plain.marker}`);
    await within(held.entered, 2000, 'the held save');
    assert.deepEqual(userRows(f), [['Start', undefined]]);
    held.restore();
    await within(steering, 2000, 'the steer');
    await f.coordinator.send(`/review ${spell.marker}`);
    assert.deepEqual(f.a.steers, ['look [Image #1]', '/review [Image #2]']);
    assert.deepEqual(f.a.skillSteers, [{ name: 'review', args: '[Image #2]' }]);

    assert.deepEqual(
      f.a.steerImages.map((paths) => paths.length),
      [1, 1],
    );

    assert.deepEqual(
      await Promise.all(f.a.steerImages.map((paths) => readFile(paths[0]!))),
      [plain.data, spell.data],
    );

    f.a.refuseSteer = true;
    await f.coordinator.send(`later ${refused.marker}`);
    assert.deepEqual(f.coordinator.snapshot.queue, ['later [Image #3]']);

    assert.deepEqual(userRows(f), [
      ['Start', undefined],
      ['look [Image #1]', f.a.steerImages[0]],
      ['/review [Image #2]', f.a.steerImages[1]],
    ]);

    gate.open();
    await within(sending, 2000, 'the queued turn');
    assert.deepEqual(turns(f.a).at(-1), ['later [Image #3]', undefined]);
  } finally {
    held.restore();
    gate.open();
    await f.coordinator.close();
  }
});

test('a steered image prompt an interrupt leaves unread goes next with its image, and the row it first had gives up the image', async () => {
  const f = await unitFixture();
  const gate = new TurnGate();

  try {
    const { marker } = await paste(f, 'shot');
    f.a.gate = gate;
    f.a.unreadOnInterrupt = true;
    const sending = f.coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    await f.coordinator.send(`look ${marker}`);
    const [steered] = f.a.steerImages;
    assert.equal(steered!.length, 1);

    const row = f.coordinator.snapshot.items.find(
      ({ text }) => text === 'look [Image #1]',
    )!;

    assert.deepEqual(row.images, steered);
    await f.coordinator.interrupt();
    gate.open();
    await within(sending, 2000, 'the next turn');

    assert.deepEqual(turns(f.a), [
      ['Start', undefined],
      ['look [Image #1]', undefined],
    ]);

    assert.deepEqual(f.a.inputs[1]!.images, steered);

    const { text, images, unread } = f.coordinator.snapshot.items.find(
      ({ id }) => id === row.id,
    )!;

    assert.deepEqual([text, images, unread], ['look [Image #1]', [], true]);
    assert.deepEqual(userRows(f).at(-1), ['look [Image #1]', steered]);
  } finally {
    gate.open();
    await f.coordinator.close();
  }
});

test('compaction while saving an image restores memory on the image turn', async (t) => {
  const f = await unitFixture();
  const { coordinator, a } = f;
  t.onTestFinished(() => coordinator.close());
  await coordinator.send('seed');
  const { marker, data } = await paste(f, 'shot');
  const prompt = `look ${marker}`;
  const held = holdImages();
  t.onTestFinished(held.restore);
  const sending = coordinator.send(prompt);

  // a turn that ends before saving its image fails here instead of waiting out the test
  await unlessAborted(
    Promise.race([
      held.entered,
      sending.then(() => assert.fail('the turn ended before saving its image')),
    ]),
    t.signal,
  );

  a.sessions.at(-1)!.options.onEvent({ type: 'compacted' });
  held.release();
  await sending;
  const input = a.inputs.at(-1)!;
  assert.equal(input.prompt, prompt);
  assert.match(input.context!, /Fixture memory snapshot/);
  assert.match(input.context!, /You are running inside Witch/);

  assert.deepEqual(
    await Promise.all(input.images!.map((path) => readFile(path))),
    [data],
  );

  await coordinator.send('next');

  assert.deepEqual(
    a.inputs.map((turn) => turn.prompt),
    ['seed', prompt, 'next'],
  );

  assert.equal(a.inputs.at(-1)!.context, undefined);
});

test('an interrupt while a turn saves its images sends nothing and leaves the prompt queued', async () => {
  const f = await unitFixture();
  const held = holdImages();

  try {
    const { marker } = await paste(f, 'shot');
    const sending = f.coordinator.send(`look ${marker}`);
    await within(held.entered, 2000, 'the held save');
    await f.coordinator.interrupt();
    held.release();
    await within(sending, 2000, 'the stopped turn');
    assert.deepEqual(f.a.inputs, []);
    assert.deepEqual(userRows(f), []);
    assert.deepEqual(f.coordinator.snapshot.queue, ['look [Image #1]']);
  } finally {
    held.restore();
    await f.coordinator.close();
  }
});

test('a pasted image converts under the coordinator staging, and an interrupt there stops the conversion, sends nothing, reports no error and leaves the prompt queued', async (t) => {
  const f = await unitFixture();
  const started = hangingSips(t);

  try {
    const path = join(f.root, 'photo.jpg');
    await writeFile(path, 'jpeg bytes');
    const marker = f.coordinator.paste(path, '')!;
    const sending = f.coordinator.send(`look ${marker}`);
    await within(started, 2000, 'the conversion');
    const [, args] = vi.mocked(childProcess.execFile).mock.calls[0]!;
    assert.equal(dirname(dirname((args as string[]).at(-1)!)), f.staging);
    await f.coordinator.interrupt();
    await within(sending, 2000, 'the stopped turn');
    assert.deepEqual(f.a.inputs, []);
    assert.notEqual(f.coordinator.snapshot.phase, 'error');
    assert.equal(f.coordinator.snapshot.error, undefined);

    assert.ok(
      !f.coordinator.snapshot.items.some(({ text }) =>
        text.includes('aborted'),
      ),
    );

    assert.deepEqual(f.coordinator.snapshot.queue, ['look [Image #1]']);
  } finally {
    await f.coordinator.close();
  }
});

test('an interrupt before a turn reaches its images starts no conversion', async (t) => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const snapshot = Memory.prototype.snapshot;
  const conversions: unknown[] = [];

  t.onTestFinished(() => {
    held.resolve();
    Memory.prototype.snapshot = snapshot;
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  // the prompt's context reads memory just before the turn prepares its images
  Memory.prototype.snapshot = function (...args) {
    entered.resolve();

    return held.promise.then(() => snapshot.apply(this, args));
  };

  vi.spyOn(childProcess, 'execFile').mockImplementation((...call) => {
    conversions.push(call);

    return new childProcess.ChildProcess();
  });

  syncBuiltinESMExports();

  try {
    const path = join(f.root, 'photo.jpg');
    await writeFile(path, 'jpeg bytes');
    const marker = f.coordinator.paste(path, '')!;
    const sending = f.coordinator.send(`look ${marker}`);
    await within(entered.promise, 2000, 'the held context');
    const interrupting = f.coordinator.interrupt();
    held.resolve();

    await within(
      Promise.all([sending, interrupting]),
      2000,
      'the stopped turn',
    );

    assert.deepEqual(conversions, []);
    assert.deepEqual(f.a.inputs, []);
    assert.deepEqual(f.coordinator.snapshot.queue, ['look [Image #1]']);
  } finally {
    await f.coordinator.close();
  }
});

test('a delivery hold that starts while a steer saves its image refuses the steer, and the prompt waits in the queue for its own turn', async () => {
  const f = await unitFixture();
  const gate = new TurnGate();
  const held = holdImages();

  try {
    const { marker } = await paste(f, 'shot');
    f.a.gate = gate;
    const sending = f.coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const steering = f.coordinator.send(`look ${marker}`);
    await within(held.entered, 2000, 'the held save');
    const release = f.coordinator.holdPromptDelivery();
    held.release();
    await within(steering, 2000, 'the refused steer');
    assert.deepEqual(f.a.steers, []);
    assert.deepEqual(f.coordinator.snapshot.queue, ['look [Image #1]']);
    release();
    gate.open();
    await within(sending, 2000, 'the first turn');
    await f.coordinator['delivery'].drained;

    assert.deepEqual(turns(f.a), [
      ['Start', undefined],
      ['look [Image #1]', undefined],
    ]);

    assert.equal(f.a.inputs[1]!.images!.length, 1);
  } finally {
    held.restore();
    gate.open();
    await f.coordinator.close();
  }
});

test('a turn that settles while a steer saves its image refuses the steer, and the prompt goes in its own turn', async () => {
  const f = await unitFixture();
  const gate = new TurnGate();
  const held = holdImages();

  try {
    const { marker } = await paste(f, 'shot');
    f.a.gate = gate;
    const sending = f.coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const steering = f.coordinator.send(`look ${marker}`);
    await within(held.entered, 2000, 'the held save');
    gate.open();
    await within(sending, 2000, 'the first turn');
    held.release();
    await within(steering, 2000, 'its own turn');
    assert.deepEqual(f.a.steers, []);

    assert.deepEqual(turns(f.a), [
      ['Start', undefined],
      ['look [Image #1]', undefined],
    ]);

    assert.equal(f.a.inputs[1]!.images!.length, 1);
  } finally {
    held.restore();
    gate.open();
    await f.coordinator.close();
  }
});

test("a steer whose image fails to save leaves its prompt queued without an error, and the prompt's own turn saves it again", async () => {
  const f = await unitFixture();
  const gate = new TurnGate();
  const held = holdImages();

  try {
    const { marker, data } = await paste(f, 'shot');
    f.a.gate = gate;
    const sending = f.coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const steering = f.coordinator.send(`look ${marker}`);
    await within(held.entered, 2000, 'the held save');
    held.fail(new Error('Disk full'));
    await within(steering, 2000, 'the refused steer');
    assert.deepEqual(f.a.steers, []);
    assert.deepEqual(f.coordinator.snapshot.queue, ['look [Image #1]']);
    assert.equal(f.coordinator.snapshot.error, undefined);
    held.restore();
    gate.open();
    await within(sending, 2000, 'the queued turn');

    assert.deepEqual(turns(f.a), [
      ['Start', undefined],
      ['look [Image #1]', undefined],
    ]);

    assert.deepEqual(await readFile(f.a.inputs[1]!.images![0]!), data);
  } finally {
    held.restore();
    gate.open();
    await f.coordinator.close();
  }
});

test('a turn whose image fails to save reports the error before any input, and its prompt stays queued for the composer', async () => {
  const f = await unitFixture();
  const held = holdImages();

  try {
    const { marker } = await paste(f, 'shot');
    const sending = f.coordinator.send(`look ${marker}`);
    await within(held.entered, 2000, 'the held save');
    held.fail(new Error('Disk full'));
    await within(sending, 2000, 'the failed turn');
    assert.deepEqual(f.a.inputs, []);
    assert.deepEqual(userRows(f), []);
    assert.equal(f.coordinator.snapshot.error, 'Disk full');
    assert.deepEqual(f.coordinator.snapshot.queue, ['look [Image #1]']);
  } finally {
    held.restore();
    await f.coordinator.close();
  }
});

test('a ! command naming a pasted image runs as typed and sends no image', async () => {
  const f = await unitFixture();

  try {
    const { marker } = await paste(f, 'shot');
    await f.coordinator.send(`!ls ${marker}`);
    assert.deepEqual(f.a.shells, ['ls [Image #1]']);

    assert.deepEqual(
      f.a.inputs.map(({ images }) => images),
      [undefined],
    );

    assert.deepEqual(userRows(f), [['!ls [Image #1]', undefined]]);
    assert.equal(existsSync(savedImages(f)), false);
  } finally {
    await f.coordinator.close();
  }
});
