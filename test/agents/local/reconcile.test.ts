import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { settleMemory } from '../../../src/core/memory-settlement.js';
import { fixture, save } from '../../fixtures/memory.js';
import { passThrough } from '../../fixtures/git.js';
import { test, vi } from 'vitest';
import { reconcileNotes } from '../../../src/agents/local/reconcile.js';
import {
  localFamilies,
  localServer,
} from '../../../src/agents/local/models.js';
import { prepareLocal } from '../../../src/agents/local/load.js';
import { publicationAttempt } from '../../../src/memory/reconcile.js';

vi.mock('../../../src/agents/local/load.js', () => ({
  prepareLocal: vi.fn(async () => {}),
  verifyLoaded: vi.fn(async () => {}),
}));

const part = {
  id: 0,
  file: 0,
  index: false,
  base: 'Run tests.',
  accepted: 'Run tests with Node 24.',
  mine: 'Run tests before commit.',
};

const signal = new AbortController().signal;

function reply(text: string, approved = true, finish = 'stop') {
  const inputs: unknown[] = [];

  const agent = reconcileNotes('homes', async (url, init) => {
    assert.equal(url, localServer + '/v1/chat/completions');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.signal, signal);

    const body = JSON.parse(String(init?.body)) as {
      messages: { content: string }[];
      tools?: unknown;
      model: string;
      store: boolean;
    };

    assert.equal(body.model, localFamilies.coder);
    assert.equal(body.store, false);
    assert.equal(body.tools, undefined);
    assert.equal(body.messages.length, 2);
    inputs.push(JSON.parse(body.messages[1]!.content));

    const content = JSON.stringify(
      inputs.length === 1
        ? { passages: [{ id: 0, text }] }
        : { checks: [{ id: 0, evidence: 'Checked both edits', approved }] },
    );

    return Response.json({
      model: body.model,
      choices: [
        { finish_reason: finish, message: { role: 'assistant', content } },
      ],
    });
  });

  return { agent, inputs };
}

test('a proposal missing the new version fails even with an approving verifier', async () => {
  const { agent, inputs } = reply('Run tests before commit with Node 124.');
  assert.equal(await agent([part], signal), undefined);

  assert.deepEqual(inputs, [
    [{ ...part, hints: ['with', 'Node', '24', 'before', 'commit'] }],
  ]);
});

test('a combined identifier passes only after checking the proposal against both edits', async () => {
  const changes = {
    ...part,
    base: 'node-22-linux',
    accepted: 'node-24-linux',
    mine: 'node-22-darwin',
  };

  const proposed = 'node-24-darwin';
  const { agent, inputs } = reply(proposed);
  assert.deepEqual(await agent([changes], signal), [proposed]);
  assert.deepEqual(inputs[1], [{ ...changes, proposed }]);

  assert.equal(
    await reply(proposed, false).agent([changes], signal),
    undefined,
  );
});

test('truncated, blank and oversized passages cannot publish', async () => {
  await assert.rejects(reply('Node 24', true, 'length').agent([part], signal));

  assert.equal(
    await reply(' ').agent([{ ...part, accepted: 'other' }], signal),
    undefined,
  );

  const { agent, inputs } = reply('Node 24');

  assert.equal(
    await agent([{ ...part, mine: 'a'.repeat(49152) }], signal),
    undefined,
  );

  assert.equal(inputs.length, 0);
});

test('expiry during model preparation stops the request before any note text is sent', async () => {
  const deadline = new AbortController();

  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(deadline.signal);

  let preparing: AbortSignal | undefined;

  vi.mocked(prepareLocal).mockImplementationOnce(async (_model, signal) => {
    preparing = signal;
    deadline.abort();
    signal.throwIfAborted();
  });

  const { agent, inputs } = reply('Node 24');
  const attempt = publicationAttempt(agent, signal);
  assert.equal(await attempt.run([part]), undefined);
  assert.equal(preparing?.aborted, true);
  assert.equal(await attempt.run([part]), undefined);
  assert.deepEqual(timeout.mock.calls, [[60000]]);
  assert.deepEqual(inputs, []);
});

test('a late generator reply after a stop cannot start verification', async () => {
  const stop = new AbortController();
  let requests = 0;

  const agent = reconcileNotes('homes', async () => {
    requests++;
    stop.abort();

    const content = JSON.stringify({
      passages: [{ id: 0, text: 'Node 24 before commit' }],
    });

    return Response.json({
      model: localFamilies.coder,
      choices: [
        { finish_reason: 'stop', message: { role: 'assistant', content } },
      ],
    });
  });

  await assert.rejects(agent([part], stop.signal), { name: 'AbortError' });
  assert.equal(requests, 1);
});

const note = 'global/note.md';
const index = 'global/MEMORY.md';

const accepted =
  'chore(memory): save codex notes\n\nconversation: other\nturn: t1';

const local =
  'chore(memory): save claude notes\n\nconversation: mine\nturn: t2';

const manual = 'chore(memory): save edited notes';

test('turn setup checks for pending writes after publishing a merge', async () => {
  const { open, memory, project } = await fixture();
  const { workspace: other } = await open('other');
  const { workspace: mine } = await open('mine');
  await save(mine, { [note]: 'mine\n' }, local);
  await save(other, { [note]: 'accepted\n' }, accepted);
  await other.publish();
  const later = join(mine.root, 'global/late.md');

  memory.reconcile = async () => {
    await writeFile(later, 'pending\n');

    return ['combined'];
  };

  await assert.rejects(
    mine.begin(
      await memory.scopePaths(project),
      undefined,
      [],
      memory.reconcile,
    ),
    /Resolve pending memory/,
  );

  assert.equal(await memory.read('main', note), 'combined\n');
  assert.equal(await readFile(later, 'utf8'), 'pending\n');
  assert.equal((await settleMemory(mine)).recovery?.kind, 'pending');
});

for (const change of ['none', 'main', 'local', 'refusal', 'operation'])
  test(`settlement checks the stopped setup preview against both revisions: ${change}`, async () => {
    const { open, memory, project } = await fixture();
    const { workspace: other } = await open('other');
    const { workspace: mine } = await open('mine');
    const second = 'global/second.md';
    mine.operation = new AbortController().signal;
    await writeFile(join(mine.root, note), 'first\n');

    await mine.commitCaptured(
      (await mine.capture())!,
      local,
      undefined,
      change === 'refusal',
    );

    await save(mine, { [second]: 'second\n' }, local);

    await save(
      other,
      { [note]: 'other first\n', [second]: 'other second\n' },
      accepted,
    );

    await other.publish();
    const calls: string[] = [];

    memory.reconcile = async ([part]) => {
      calls.push(part!.mine);

      return calls.length === 1 ? ['combined'] : undefined;
    };

    await assert.rejects(
      mine.begin(
        await memory.scopePaths(project),
        undefined,
        [],
        memory.reconcile,
      ),
      /conflict/,
    );

    assert.deepEqual(calls, ['first\n', 'second\n']);

    if (change === 'main') {
      await save(other, { [note]: 'revised\n' }, accepted);
      await other.publish();
    } else if (change === 'local')
      await save(mine, { 'global/extra.md': 'later\n' }, local);
    else if (change === 'operation')
      mine.operation = new AbortController().signal;

    const { recovery } = await settleMemory(mine);

    const changed =
      change === 'main' || change === 'local' || change === 'operation';

    assert.deepEqual(recovery?.paths, [changed ? note : second]);
    assert.equal(recovery?.identity, await memory.resolve('main'));
    assert.equal(calls.length, changed ? 3 : 2);
  });

for (const additive of [true, false])
  test(
    additive
      ? 'Git preserves invalid UTF-8 around additive hunks'
      : 'a rewrite of invalid UTF-8 stays out of the model',
    async () => {
      const { open, memory } = await fixture();
      const { workspace: other } = await open('other');
      const original = Buffer.from([0xff, 10]);
      await writeFile(join(other.root, note), original);
      await other.commit(accepted);
      await other.publish();
      const { workspace: mine } = await open('mine');

      for (const workspace of [other, mine]) {
        const line = workspace === mine ? 'mine\n' : 'other\n';

        await writeFile(
          join(workspace.root, note),
          additive ? Buffer.concat([original, Buffer.from(line)]) : line,
        );

        await workspace.commit(workspace === mine ? local : accepted);
      }

      await other.publish();
      const reconcile = vi.fn(async () => ['unexpected']);
      const result = await mine.publish(undefined, reconcile);
      assert.equal(reconcile.mock.calls.length, 0);

      if (additive) {
        assert.equal(result, 'published');

        assert.deepEqual(
          await memory.readBytes('main', note),
          Buffer.concat([original, Buffer.from('other\nmine\n')]),
        );
      } else {
        assert.ok(result !== 'published');
        assert.deepEqual(result.paths, [note]);
        assert.equal(await memory.read('main', note), 'other\n');
      }
    },
  );

test('a Unicode separator in warning metadata does not end the header', async () => {
  const { open, memory } = await fixture();
  const { workspace: other } = await open('other');

  const text = (trigger: string) =>
    `---\r\nname: note\u2028---\r\nwarn-command: ${trigger}\r\n---\r\nbody\r\n`;

  await save(other, { [note]: text('base') });
  await other.publish();
  const { workspace: mine } = await open('mine');
  await save(mine, { [note]: text('local') }, local);
  await save(other, { [note]: text('accepted') }, accepted);
  await other.publish();
  const reconcile = vi.fn(async () => ['warn-command: changed']);
  memory.reconcile = reconcile;
  const { recovery } = await settleMemory(mine);
  assert.deepEqual(recovery?.paths, [note]);
  assert.equal(reconcile.mock.calls.length, 0);
  assert.equal(await memory.read('main', note), text('accepted'));
});

for (const mode of ['ordinary', 'rebase', 'refusal']) {
  test(`the ${mode} preview keeps a stopped index even when a later save reverts it`, async () => {
    const { open } = await fixture();
    const { workspace: other } = await open('other');
    const second = 'projects/other/MEMORY.md';
    await save(other, { [index]: '- base\n', [second]: '- original\n' });
    await other.publish();
    const { workspace: mine } = await open('mine');

    await save(
      other,
      { [index]: '- accepted\n', [second]: '- other\n' },
      accepted,
    );

    await other.publish();
    await writeFile(join(mine.root, index), '- stopped\n');

    await mine.commitCaptured(
      (await mine.capture())!,
      local,
      undefined,
      mode === 'refusal',
    );

    await save(mine, { [index]: '- base\n', [second]: '- later\n' }, local);

    const result = await mine.publish(
      undefined,
      mode === 'rebase' ? undefined : async () => undefined,
    );

    assert.ok(result !== 'published');
    assert.match(result.diff, /^\+- stopped$/m);

    if (mode === 'refusal') {
      assert.deepEqual(result.paths, [index]);
      assert.doesNotMatch(result.diff, /later/);
    } else {
      assert.deepEqual(result.paths, [index, second]);
      assert.match(result.diff, /^\+- later$/m);
    }
  });

  test(`the ${mode} index merge treats a former directory as no base file`, async () => {
    const { open, memory } = await fixture();
    const { workspace: other } = await open('other');
    const file = 'projects/other/MEMORY.md';
    const invalid = 'projects/archive/MEMORY.md';
    const bytes = Buffer.from([0xff, 66, 10]);

    await save(other, {
      [file + '/child']: 'old',
      [invalid + '/child']: 'old',
      [note]: 'base\n',
    });

    await other.publish();
    const { workspace: mine } = await open('mine');

    for (const workspace of [other, mine]) {
      const path = join(workspace.root, file);
      const line = workspace === mine ? 'mine' : 'other';
      await rm(path, { recursive: true });
      await writeFile(path, '- ' + line + '\n');
      const archive = join(workspace.root, invalid);
      await rm(archive, { recursive: true });

      await writeFile(
        archive,
        workspace === mine ? bytes : Buffer.from([0xff, 65, 10]),
      );

      await writeFile(join(workspace.root, note), line + '\n');
      // stage the replacement together so capture sees no child below the new file.
      await memory.git(workspace.root, ['add', '--all', '--', file, invalid]);

      await workspace.commitCaptured(
        (await workspace.capture())!,
        workspace === mine ? local : accepted,
        undefined,
        mode === 'refusal' && workspace === mine,
      );
    }

    await other.publish();

    const result = await mine.publish(
      undefined,
      mode === 'rebase' ? undefined : async () => undefined,
    );

    assert.ok(result !== 'published');
    assert.deepEqual(result.paths, [note, invalid]);
    assert.ok(await mine.resolveConflict('keep', result.identity));
    assert.equal(await mine.publish(), 'published');
    assert.deepEqual(await memory.readBytes('main', invalid), bytes);
    assert.equal(await memory.read('main', file), '- other\n- mine\n');
    assert.equal(await memory.read('main', note), 'mine\n');
  });
}

test('a later write during ordinary reconciliation stays pending after publication', async () => {
  const { open, memory } = await fixture();
  const { workspace: other } = await open('other');
  const { workspace: mine } = await open('mine');
  await save(other, { [note]: 'accepted\n' }, accepted);
  await other.publish();
  await save(mine, { [note]: 'local\n' }, local);
  const file = join(mine.root, note);

  memory.reconcile = async () => {
    await writeFile(file, 'later\n');

    return ['combined'];
  };

  const { recovery, failure } = await settleMemory(mine);
  assert.equal(failure, undefined);
  assert.equal(recovery?.kind, 'pending');
  assert.match(recovery.diff, /\+later/);
  assert.equal(await memory.read('main', note), 'combined\n');
  assert.equal(await readFile(file, 'utf8'), 'later\n');
});

for (const refusal of [false, true])
  test(`a rejected ${refusal ? 'refusal' : 'ordinary'} replay refreshes the preview when main moves`, async () => {
    const { open, memory } = await fixture();
    const { workspace: other } = await open('other');
    const { workspace: mine } = await open('mine');
    await save(other, { [note]: 'first\n' }, accepted);
    await other.publish();
    await writeFile(join(mine.root, note), 'local\n');

    await mine.commitCaptured(
      (await mine.capture())!,
      local,
      undefined,
      refusal,
    );

    const inputs: string[] = [];

    memory.reconcile = async ([part]) => {
      inputs.push(part!.accepted);

      if (inputs.length === 1) {
        await save(other, { [note]: 'second\n' }, accepted);
        await other.publish();
      }

      return undefined;
    };

    const { recovery } = await settleMemory(mine);
    assert.deepEqual(inputs, ['first\n', 'second\n']);
    assert.equal(recovery?.kind, 'conflict');
    assert.equal(recovery.identity, await memory.resolve('main'));
    assert.ok(await mine.resolveConflict('keep', recovery.identity));
    assert.equal(await mine.publish(), 'published');
    assert.equal(await memory.read('main', note), 'local\n');
  });

for (const side of ['accepted', 'local'])
  for (const move of ['single', 'split', 'existing', 'unrelated'])
    test(`reconciliation checks ${side} move history: ${move}`, async () => {
      const { open, memory } = await fixture();
      const { workspace: other } = await open('other');
      const destination = 'global/renamed.md';
      const tail = '\nsecond\nthird\nfourth\nfifth\nsixth\n';

      if (move !== 'unrelated') {
        await save(other, { [note]: 'base' + tail });

        if (move === 'existing') await save(other, { [destination]: 'base\n' });

        await other.publish();
      }

      const { workspace: mine } = await open('mine');
      const source = side === 'accepted' ? other : mine;
      const message = source === other ? accepted : local;

      if (move !== 'unrelated')
        await save(source, { [note]: 'manual' + tail }, manual);

      const rewritten = 'manual\nall remaining lines have been replaced\n';

      if (move === 'single')
        await save(source, { [note]: null, [destination]: rewritten }, message);
      else {
        await save(source, { [destination]: rewritten }, message);

        if (move === 'unrelated')
          await save(source, { [note]: 'later\n' }, message);

        await save(source, { [note]: null }, message);
      }

      await save(
        source === other ? mine : other,
        { [destination]: 'concurrent\n' },
        source === other ? local : accepted,
      );

      await other.publish();
      let calls = 0;

      memory.reconcile = async () => {
        calls++;

        return ['combined'];
      };

      const { recovery, failure } = await settleMemory(mine);
      assert.equal(failure, undefined);

      if (move === 'unrelated') {
        assert.equal(calls, 1);
        assert.equal(recovery, undefined);
        assert.equal(await memory.read('main', destination), 'combined\n');
      } else {
        assert.equal(calls, 0);
        assert.deepEqual(recovery?.paths, [destination]);

        assert.equal(
          await memory.read('main', destination),
          source === other ? rewritten : 'concurrent\n',
        );
      }
    });

for (const mode of ['ordinary', 'rebase', 'refusal'])
  test(`the ${mode} preview shows a renamed index that Keep Mine overwrites`, async () => {
    const { open, memory } = await fixture();
    const { workspace: other } = await open('other');
    const renamed = 'projects/other/MEMORY.md';
    const original = '- before\n- after\n- unchanged line\n';
    await save(other, { [index]: original, [note]: 'base\n' });
    await other.publish();
    const { workspace: mine } = await open('mine');

    await save(
      other,
      {
        [index]: original.replace('- after', '- accepted\n- after'),
        [note]: 'accepted\n',
      },
      accepted,
    );

    await other.publish();
    const moved = original.replace('- after', '- local\n- after');
    await mine.prepareNote(renamed);
    await writeFile(join(mine.root, renamed), moved);
    await rm(join(mine.root, index));

    if (mode === 'rebase') await mine.commit(local);

    await writeFile(join(mine.root, note), 'local\n');

    await mine.commitCaptured(
      (await mine.capture())!,
      local,
      undefined,
      mode === 'refusal',
    );

    const result = await mine.publish(
      undefined,
      mode === 'rebase' ? undefined : async () => undefined,
    );

    assert.ok(result !== 'published');
    assert.deepEqual(result.paths, [note, renamed]);
    assert.match(result.diff, /^\+- local$/m);
    assert.ok(await mine.resolveConflict('keep', result.identity));
    assert.equal(await mine.publish(), 'published');
    assert.equal(await memory.read('main', renamed), moved);
  });

test('an index conflict in a later save appears beside the stopped note', async () => {
  const { open } = await fixture();
  const { workspace: other } = await open('other');
  await save(other, { [index]: '- one\n- two\n- three\n', [note]: 'base\n' });
  await other.publish();
  const { workspace: mine } = await open('mine');

  await save(
    other,
    { [index]: '- one\n- accepted\n', [note]: 'accepted\n' },
    accepted,
  );

  await other.publish();
  await save(mine, { [index]: '- one\n- three\n', [note]: 'mine\n' }, local);
  await save(mine, { [index]: '- one\n- local\n' }, local);
  const result = await mine.publish(undefined, async () => undefined);
  assert.ok(result !== 'published');
  assert.deepEqual(result.paths, [index, note]);
  assert.match(result.diff, /^\+- local$/m);
  assert.match(result.diff, /^\+mine$/m);
});

test('a rejected header change leaves the model-resolved index in recovery', async () => {
  const { open, memory } = await fixture();
  const { workspace: other } = await open('other');
  const tail = '\n---\nrest\n';
  await save(other, { [note]: 'base' + tail });
  await other.publish();
  const { workspace: mine } = await open('mine');
  await save(other, { [note]: 'other' + tail, [index]: 'Other\n' }, accepted);
  await other.publish();
  await save(mine, { [note]: 'mine' + tail, [index]: 'Mine\n' }, local);
  const before = await memory.resolve('main');
  let calls = 0;

  memory.reconcile = async (parts) => {
    calls++;

    return parts.map((p) => (p.index ? 'Combined' : ''));
  };

  const { recovery } = await settleMemory(mine);
  assert.equal(calls, 1);
  assert.deepEqual(recovery?.paths, [index, note]);
  assert.equal(await memory.resolve('main'), before);
});

for (const scenario of [
  'manual',
  'renamed manual',
  'renamed accepted',
  'renamed local',
  'new',
] as const)
  test(
    'reconciliation checks accepted authorship for ' + scenario + ' notes',
    async () => {
      const { open, memory } = await fixture();
      const { workspace: other } = await open('other');
      const renamed = 'global/renamed.md';

      const tail =
        scenario === 'new' ? '' : '\nline two\nline three\nline four\n';

      if (tail) {
        await save(other, { [note]: 'base' + tail });
        await other.publish();
      }

      const { workspace: mine } = await open('mine');
      const protectedNote = scenario.includes('manual');

      if (protectedNote) await save(other, { [note]: 'edited' + tail }, manual);
      else await save(other, { 'global/unrelated.md': 'unrelated' }, manual);

      if (scenario === 'renamed manual' || scenario === 'renamed accepted')
        await save(
          other,
          { [note]: null, [renamed]: 'edited' + tail },
          accepted,
        );
      else if (!protectedNote)
        await save(other, { [note]: 'edited' + tail }, accepted);

      await other.publish();

      await save(
        mine,
        scenario === 'renamed local'
          ? { [note]: null, [renamed]: 'local' + tail }
          : { [note]: 'local' + tail },
        local,
      );

      let calls = 0;

      memory.reconcile = async () => {
        calls++;

        return ['combined'];
      };

      const { recovery, failure } = await settleMemory(mine);
      assert.equal(failure, undefined);
      assert.equal(calls, protectedNote ? 0 : 1);
      assert.equal(recovery?.kind, protectedNote ? 'conflict' : undefined);
      const path = scenario.startsWith('renamed') ? renamed : note;

      assert.equal(
        (await memory.read('main', path))?.split('\n')[0],
        protectedNote ? 'edited' : 'combined',
      );
    },
  );

test('a superseded duplicate patch does not revive an older wording', async () => {
  const { open, memory } = await fixture();
  const { workspace: other } = await open('other');
  await save(other, { [note]: 'base\n' });
  await other.publish();
  const { workspace: mine } = await open('mine');
  await save(other, { [note]: 'first\n' }, accepted);
  await save(other, { [note]: 'second\n' }, accepted);
  await other.publish();
  await save(mine, { [note]: 'first\n' }, local);
  memory.reconcile = async () => ['revived'];

  assert.deepEqual(await settleMemory(mine), {
    failure: undefined,
    recovery: undefined,
  });

  assert.equal(await memory.read('main', note), 'second\n');
});

for (const stage of ['before', 'after', 'stop'] as const)
  test(
    'an interruption at publication preserves the original saves: ' + stage,
    async () => {
      const { memory, open, hook, project } = await fixture();
      const { workspace: other } = await open('other');
      const { workspace: mine } = await open('mine');
      await save(other, { [note]: 'accepted\n' }, accepted);
      await other.publish();
      await save(mine, { [note]: 'mine\n' }, local);
      const original = await mine.revision();
      const stop = new AbortController();
      mine.operation = stop.signal;
      let calls = 0;

      memory.reconcile = async () => {
        calls++;

        return ['combined'];
      };

      hook.current = async (args, run) => {
        if (stage === 'stop' && args[0] === 'commit-tree') stop.abort();

        if (stage === 'stop' || args[0] !== 'update-ref') return run();

        hook.current = passThrough;

        if (stage === 'after') await run();

        throw new Error('interrupted');
      };

      const { failure, recovery } = await settleMemory(mine);
      hook.current = passThrough;
      assert.equal(calls, 1);
      assert.equal(await mine.revision(), original);

      assert.equal(
        await memory.read('main', note),
        stage === 'after' ? 'combined\n' : 'accepted\n',
      );

      if (stage === 'stop') {
        assert.equal(recovery?.kind, 'conflict');

        return;
      }

      assert.match(failure!, /interrupted/);
      const { workspace: reopened } = await open('mine');

      await reopened.begin(
        await memory.scopePaths(project),
        undefined,
        [],
        memory.reconcile,
      );

      assert.equal(calls, stage === 'before' ? 2 : 1);
      assert.equal(await reopened.revision(), await memory.resolve('main'));
      assert.equal(await memory.read('main', note), 'combined\n');
    },
  );
