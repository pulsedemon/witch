import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import { Refusal } from '../../../src/errors.js';
import { recoverHandoff, transcriptLimit } from '../../../src/core/handoff.js';
import { turnSubmission } from '../../../src/core/runtime/submission.js';
import type { ConversationRecord } from '../../../src/core/state.js';
import { prepareSubmission } from '../../../src/persistence/submission.js';
import type { ConversationStore } from '../../../src/persistence/store.js';
import {
  StateStore,
  conversationsPath,
  historyPath,
  recordPath,
} from '../../../src/persistence/store.js';
import { fixture as codexFixture } from '../../fixtures/codex-adapter.js';
import { coordinationFixture } from '../../fixtures/coordination.js';
import { TurnGate } from '../../fixtures/agent.js';
import { fixture as claudeFixture } from '../../fixtures/claude-adapter.js';
import { record } from '../../fixtures/store.js';
import { scratch } from '../../fixtures/scratch.js';
import { readRecord } from '../../fixtures/coordinator.js';
import {
  setup,
  vetoCommittedCompaction,
  fromCodex,
  onConnection,
  account,
  weekly,
  astra,
  fable,
  availableClaude,
  pressure,
} from '../../fixtures/coordinator-balancing.js';
import { settled } from '../../fixtures/review-harness.js';

test('a short prompt append rejects and leaves the next prompt readable', async () => {
  const store = await StateStore.open(await scratch('witch-prompts-'));
  const open = fs.open;

  const mocked = vi
    .spyOn(fs, 'open')
    .mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const write = handle.write.bind(handle);

      handle.write = (async (data: Buffer) =>
        write(data.subarray(0, 10))) as typeof handle.write;

      return handle;
    });

  syncBuiltinESMExports();

  try {
    await assert.rejects(
      store.addPrompt('/project', 'first'),
      /wrote 10 of \d+ bytes/,
    );
  } finally {
    mocked.mockRestore();
    syncBuiltinESMExports();
  }

  await store.addPrompt('/project', 'second');
  assert.deepEqual(await store.prompts('/project'), ['second']);
});

test('a provisional move waits for native idle and the last workflow before rolling back', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  await fromCodex(h, 'Protected');
  const source = c.snapshot.native!.id;
  const store = c['files']!;
  const save = store.save.bind(store);
  const watching = Promise.withResolvers<void>();
  let active = false;
  let wake: (() => undefined) | undefined;

  const saving = vi.spyOn(store, 'save').mockImplementation(async (state) => {
    await save(state);

    if (
      state.agent !== 'claude' ||
      !state.handoff?.balanced ||
      state.handoff.activated
    )
      return;

    saving.mockRestore();
    const { session, options } = claude.sessions.at(-1)!;
    Object.defineProperty(session, 'backgroundActive', { get: () => active });

    session.onBackgroundSettled = (listener) => {
      wake = listener;
      watching.resolve();

      return () => {
        wake = undefined;
      };
    };

    options.onEvent({ type: 'running', running: true });
  });

  const moving = c.send('Moving');
  await Promise.race([moving, watching.promise]);
  const { session, options } = claude.sessions.at(-1)!;

  try {
    assert.equal(c.snapshot.conversation!.handoff?.activated, false);
    assert.equal(session.closed, false);
    active = true;
    options.onEvent({ type: 'running', running: false });
    await c.send('Follower');
    assert.equal(session.closed, false);
    assert.deepEqual(claude.inputs, []);
    assert.equal(codex.inputs.length, 1);
    c.accountUsage.report('codex', account(6));
    assert.ok(wake);
  } finally {
    active = false;
    wake?.();
    await moving;
  }

  assert.equal(wake, undefined);
  assert.equal(session.closed, true);
  assert.equal(c.snapshot.native?.id, source);
  assert.equal(c.snapshot.conversation!.handoff, undefined);
  assert.deepEqual(c.snapshot.queue, []);

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Protected', 'Moving', 'Follower'],
  );
});

for (const unread of [false, true])
  test(`a moved request still needs included usage after ${unread ? 'Claude reports it unread' : 'Codex refuses it'}`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex, f } = h;
    const target = unread ? claude : codex;

    if (unread) await fromCodex(h, 'Protected');
    else await c.send('Protected');

    onConnection(target, (session) => {
      vi.spyOn(session, 'send').mockImplementationOnce(async (_, options) => {
        assert.ok(await options!.canStart!());
        options!.onWrite!('context');
        options!.onWrite!('input');

        c.accountUsage.report(
          target.id,
          unread ? { limits: [weekly(100)] } : account(7, false),
        );

        return unread
          ? { status: 'interrupted', text: '', inputUnread: true }
          : { status: 'failed', text: '', error: 'refused', inputUnsent: true };
      });
    });

    await c.send('Moved');
    const saved = await readRecord(f.root, c.snapshot.conversation!.id);
    assert.equal(saved.agent, target.id);
    assert.equal(saved.handoff?.activated, true);
    assert.equal(saved.handoff.awaitingInput, true);
    assert.deepEqual(saved.queue, ['Moved']);
    await c.send('Later');
    assert.equal(target.inputs.length, 0);
    assert.deepEqual(c.snapshot.queue, ['Moved', 'Later']);
    c.accountUsage.report(target.id, unread ? availableClaude() : account(6));
    await c.send('Continue');

    assert.deepEqual(
      target.inputs.map((i) => i.prompt),
      ['Moved\nLater\nContinue'],
    );

    assert.equal(target.inputs[0]!.session, saved.sessions[target.id]!.id);
    assert.deepEqual(c.snapshot.queue, []);
  });

test('a hold at the Claude stdin write leaves the session usable and the move uncommitted', async (t) => {
  const { session, child } = await claudeFixture();
  t.onTestFinished(() => session.close());
  const store = await StateStore.open(await scratch('witch-placement-'));
  const state = record('hold', '/project', 'claude');
  const { id, model, hasHistory } = session.info;
  state.sessions.claude = { id, model, hasHistory };

  state.handoff = {
    from: 'codex',
    to: 'claude',
    activated: false,
    balanced: true,
  };

  const files = await store.create(state);
  t.onTestFinished(() => files.close());
  let ready = true;

  const hooks = turnSubmission(
    files,
    session,
    undefined,
    () => ready,
    'context',
  );

  const result = await session.send('held', {
    ...hooks,
    typed: true,
    context: 'summary',
    onWrite(kind) {
      ready = false;
      hooks.onWrite!(kind);
    },
  });

  assert.equal(ready, false);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.inputUnsent, true);
  assert.equal(files.record.handoff!.activated, false);
  assert.equal(session.closed, false);
  assert.equal((await session.send('again')).status, 'completed');
  assert.equal((await child.inputs(1))[0]!.message.content, 'again');
});

for (const stage of ['compact', 'context', 'live reading', 'input', 'hold'])
  test(`losing included usage at ${stage} keeps the moved batch on Codex until permission returns`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex } = h;
    await c.send('Protected');
    const writes: string[] = [];
    let release: (() => void) | undefined;
    let withdrawn = false;

    if (stage === 'compact')
      codex.connectUsage = { account: account(6), context: 93 };

    onConnection(codex, (session) => {
      const compact = session.compact.bind(session);
      const send = session.send.bind(session);

      const withdraw = () => {
        withdrawn = true;

        if (stage === 'hold') release = c.holdPromptDelivery();

        if (stage === 'live reading') session.usage.account = account(7, false);
        else c.accountUsage.report('codex', account(7, false));
      };

      session.compact = (start, write) =>
        compact(start, (kind) => {
          write!(kind);
          writes.push(kind);
          session.usage.context = 5;
          withdraw();
        });

      session.send = (prompt, options) =>
        send(prompt, {
          ...options,
          onWrite(kind) {
            if (!withdrawn && stage === 'input' && kind === 'input') withdraw();

            options!.onWrite!(kind);
            writes.push(kind);

            if (!withdrawn && stage !== 'input') withdraw();
          },
        });
    });

    const resume = c.holdPromptDelivery();
    await c.send('First');
    await c.send('Second');
    resume();
    await settled(h);
    assert.ok(withdrawn);

    if (release) {
      release();
      await settled(h);
    }

    assert.deepEqual(writes, [stage === 'compact' ? 'compact' : 'context']);
    assert.equal(c.snapshot.conversation!.agent, 'codex');
    assert.deepEqual(c.snapshot.queue, ['First', 'Second']);
    assert.equal(codex.inputs.length, 0);
    assert.equal(claude.inputs.length, 1);
    const session = codex.sessions.at(-1)!.session;
    let active = c;
    const queue = ['First', 'Second'];

    if (stage === 'context') {
      const conversation = c.snapshot.conversation!.id;
      await c.close();
      codex.connectUsage = { account: account(7, false) };

      const reopened = await h.f.start(
        'A',
        { conversation },
        [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
      );

      active = reopened.coordinator;
      const { session, options } = codex.sessions.at(-1)!;
      options.onEvent({ type: 'usage', usage: session.usage });
      await active.send('Still waiting');
      queue.push('Still waiting');
      assert.deepEqual(active.snapshot.queue, queue);
      assert.equal(codex.inputs.length, 0);
    }

    const current = codex.sessions.at(-1)!;
    current.session.usage.account = account(6);
    current.options.onEvent({ type: 'usage', usage: current.session.usage });
    await active.send('Continue');
    assert.equal(codex.inputs.length, 1);
    assert.equal(codex.inputs[0]!.session, session.info.id);
    assert.equal(codex.inputs[0]!.prompt, [...queue, 'Continue'].join('\n'));
    assert.deepEqual(active.snapshot.queue, []);
  });

for (const written of ['nothing', 'context', 'input'])
  test(`a manual compact after writing ${written} runs once on the runtime that owns history`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex } = h;
    await fromCodex(h, 'Protected');
    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const busy: string[] = [];

    onConnection(claude, (session) => {
      const send = session.send.bind(session);

      session.compactDuringTurn = async () => {
        busy.push(session.info.id);

        return { status: 'completed', text: '' };
      };

      session.send = async (prompt, options) => {
        if (prompt !== 'Moving') return send(prompt, options);

        assert.ok(await options!.canStart!());

        if (written !== 'nothing') options!.onWrite!('context');

        if (written === 'input') options!.onWrite!('input');

        queued.resolve();
        await resume.promise;

        if (written === 'input')
          return send(prompt, {
            ...options,
            canStart: undefined,
            canDispatch: undefined,
            onWrite: undefined,
          });

        assert.throws(
          () => options!.onWrite!(written === 'nothing' ? 'context' : 'input'),
          Refusal,
        );

        return { status: 'interrupted', text: '', inputUnsent: true };
      };
    });

    const moving = c.send('Moving');

    try {
      await queued.promise;
      const request = c.compact();
      await c.send('Follower');
      resume.resolve();
      await moving;
      assert.equal(await request, true);
      await settled(h);
    } finally {
      resume.resolve();
    }

    const target = claude.sessions.at(-1)!.session.info.id;
    assert.deepEqual(busy, written === 'input' ? [target] : []);
    assert.deepEqual(claude.compactions, written === 'context' ? [target] : []);

    assert.deepEqual(
      codex.compactions,
      written === 'nothing' ? [codex.inputs[0]!.session] : [],
    );

    assert.deepEqual(c.snapshot.queue, []);

    assert.deepEqual(
      claude.inputs.map((i) => i.prompt),
      written === 'input' ? ['Moving', 'Follower'] : ['Moving\nFollower'],
    );
  });

test('an older placement finishing late cannot replace the receipt of a submitted turn', async (t) => {
  const store = await StateStore.open(await scratch('witch-placement-'));
  const state = record('handoff', '/project', 'codex');
  const session = 'destination';
  state.sessions.codex = { id: session, model: astra.id, hasHistory: false };

  state.handoff = {
    balanced: true,
    from: 'claude',
    to: 'codex',
    activated: false,
    submission: { id: 'old', session },
  };

  const files = await store.create(state);
  t.onTestFinished(() => files.close());
  const stage = files.stageSubmission.bind(files);
  const saved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.onTestFinished(() => release.resolve());

  vi.spyOn(files, 'stageSubmission').mockImplementationOnce(async (write) => {
    await stage(write);
    saved.resolve();
    await release.promise;
  });

  const old = prepareSubmission(files, ['input']);
  await saved.promise;
  files.record.handoff!.submission = { id: 'new', session };
  const publish = await prepareSubmission(files, ['input']);
  release.resolve();
  const stale = await old;
  assert.throws(() => stale('input'), /no longer owns/);
  publish('input');
  await files.close();
  const reopened = await store.claim(state.id);
  t.onTestFinished(() => reopened.close());
  await recoverHandoff(reopened);
  assert.equal(reopened.record.agent, 'codex');
  assert.equal(reopened.record.handoff?.activated, true);
  assert.equal(reopened.record.sessions.codex?.hasHistory, true);
});

for (const admitted of [true, false])
  test(
    admitted
      ? 'a failed command on the retained destination stays spent'
      : 'a command refused before launch on the retained destination stays queued',
    async (t) => {
      const { coordinator: c, f, claude, codex } = await setup(t);
      const id = c.snapshot.conversation!.id;
      await c.send('First');
      codex.failNext = true;
      await c.send('Moved');
      assert.equal(c.snapshot.conversation!.handoff?.activated, true);
      const session = codex.sessions.at(-1)!.session;

      if (admitted) codex.failNext = true;
      else
        session.shell = async () => {
          throw new Error('refused before launch');
        };

      await c.send('!pwd');
      const expected = admitted ? [] : ['!pwd'];
      assert.deepEqual(codex.shells, admitted ? ['pwd'] : []);
      assert.deepEqual(c.snapshot.queue, expected);
      await c.close();

      const { coordinator: reopened } = await f.start(
        'A',
        { conversation: id },
        [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
      );

      assert.deepEqual(reopened.snapshot.queue, expected);
      await reopened.send('Next');
      assert.deepEqual(codex.shells, ['pwd']);
    },
  );

/** capture all three files in the writer's tick, before another queued save can finish. */
function snapshots(h: Awaited<ReturnType<typeof setup>>) {
  const { coordinator: c, f, claude, codex } = h;
  const id = c.snapshot.conversation!.id;
  const dir = join(conversationsPath(f.store.root), id);

  const state = recordPath(dir),
    history = historyPath(dir),
    receipt = join(dir, 'submission.json');

  return () => {
    const record = readFileSync(state);
    const rows = readFileSync(history);
    const marker = readFileSync(receipt);

    return async () => {
      await writeFile(state, record);
      await writeFile(history, rows);
      await writeFile(receipt, marker);

      const { coordinator: reopened } = await f.start(
        'A',
        { conversation: id },
        [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
      );

      return reopened;
    };
  };
}

test('an attempted compaction refreshes memory and instructions without replaying a handoff summary', async (t) => {
  const h = await setup(t);
  const { coordinator: c, codex } = h;
  await c.selectModel(astra);
  await c.send('On Codex');
  await c.selectModel(fable);
  await c.send('On Claude');
  codex.failNext = true;
  await c.send('Moved');
  const files = c['files']!;
  const previous = files.record.sessions.codex!;
  assert.ok(previous.deliveredRevision);
  assert.ok(previous.deliveredInstructionsRevision);
  assert.equal(files.record.handoff?.contextSession, previous.id);
  const snapshot = snapshots(h);
  const replays: ReturnType<typeof snapshot>[] = [];
  const session = codex.sessions.at(-1)!.session;
  vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(93);

  session.compact = async (canStart, onWrite) => {
    assert.ok(await canStart!());
    onWrite!('compact');
    replays.push(snapshot());
    await files.save(files.record);
    replays.push(snapshot());
    c.holdPromptDelivery();

    return { status: 'interrupted', text: '' };
  };

  await c.send('Held');
  assert.equal(replays.length, 2);
  await c.close();

  for (const reopen of replays) {
    const r = await reopen();
    assert.equal(r.snapshot.native?.id, previous.id);
    assert.deepEqual(r.snapshot.queue, ['Held']);
    const current = r.snapshot.conversation!;
    assert.equal(current.sessions.codex!.deliveredRevision, undefined);

    assert.equal(
      current.sessions.codex!.deliveredInstructionsRevision,
      undefined,
    );

    assert.equal(current.handoff?.contextSession, previous.id);
    const before = codex.inputs.length;
    await r.send('Continue');
    assert.equal(codex.inputs.length, before + 1);
    const input = codex.inputs[before]!;
    assert.equal(input.prompt, 'Held\nContinue');
    assert.match(input.context!, /Fixture memory snapshot/);
    assert.match(input.context!, /You are running inside Witch/);
    assert.doesNotMatch(input.context!, /Pending task context from claude/);
    await r.close();
  }
});

for (const unread of [false, true])
  test(
    unread
      ? 'an unread receipt restores model protection across reopen'
      : 'a crash after input spends the model choice before settlement',
    async (t) => {
      const h = await setup(t);
      const { coordinator: c, claude, codex } = h;
      const snapshot = snapshots(h);
      let reopen: ReturnType<typeof snapshot> | undefined;
      const session = claude.sessions.at(-1)!.session;

      session.send = async (_, options) => {
        assert.ok(await options!.canStart!());
        options!.onWrite!('context');
        options!.onWrite!('input');
        reopen = snapshot();

        if (!unread) return { status: 'completed', text: 'Done.' };

        c.holdPromptDelivery();

        return { status: 'interrupted', text: '', inputUnread: true };
      };

      await c.send('Protected');
      assert.ok(reopen);

      if (unread) reopen = snapshot();

      await c.close();
      const r = await reopen();
      assert.deepEqual(r.snapshot.queue, unread ? ['Protected'] : []);
      await r.refreshModels();
      r.accountUsage.report('claude', pressure());
      r.accountUsage.report('codex', account(6));
      await r.send('Later');

      assert.equal(
        (unread ? claude : codex).inputs.at(-1)?.prompt,
        unread ? 'Protected\nLater' : 'Later',
      );
    },
  );

for (const refused of [true, false])
  test(
    refused
      ? 'a refused steer survives a crash at row retraction'
      : 'a hold at the steer write defers delivery until release',
    async (t) => {
      const h = await setup(t);
      const { coordinator: c, codex } = h;
      await c.send('First');
      const gate = (codex.gate = new TurnGate());
      const main = c.send('Moved');
      await gate.entered;
      const files = c['files']!;
      const append = files.append.bind(files);
      const snapshot = snapshots(h);
      let attempted = false;

      let reopen: ReturnType<typeof snapshot> | undefined,
        release: (() => void) | undefined;

      files.append = async (update) => {
        await append(update);

        if (update.retracted) reopen = snapshot();
      };

      codex.sessions.at(-1)!.session.steer = async (_, options) => {
        if (!refused) release = c.holdPromptDelivery();

        options!.onWrite!();
        attempted = true;
        // any save while the native reply is pending must preserve the occurrence.
        await files.save(files.record);

        return false;
      };

      try {
        await c.send('Follower');
        assert.equal(attempted, refused);
        assert.equal(c.snapshot.error, undefined);
        assert.deepEqual(c.snapshot.queue, ['Follower']);
      } finally {
        gate.open();
        await main;
        release?.();
      }

      await settled(h);

      assert.deepEqual(
        codex.inputs.map((i) => i.prompt),
        ['Moved', 'Follower'],
      );

      await c.close();
      assert.ok(reopen);
      const r = await reopen();
      assert.deepEqual(r.snapshot.queue, ['Follower']);

      assert.ok(
        !r.snapshot.items.some(
          (i) => i.kind === 'user' && i.text === 'Follower',
        ),
      );
    },
  );

for (const phase of [
  'context',
  'input',
  'unread',
  'resume',
  'compact',
] as const)
  test('a moved batch at the ' + phase + ' boundary', async (t) => {
    const h = await setup(t);
    const { coordinator: c, codex } = h;
    await c.send('On Claude');
    const snapshot = snapshots(h);
    const batch = ['Part one', 'Part two'];
    const prompt = batch.join('\n');

    const userRows = (items: typeof c.snapshot.items) =>
      items.filter((i) => i.kind === 'user' && i.text === prompt).length;

    let reopen: ReturnType<typeof snapshot> | undefined,
      release: (() => void) | undefined;

    let firstContext = '',
      target = '',
      retry: string | undefined;

    if (phase === 'compact')
      codex.connectUsage = { account: account(6), context: 93 };

    onConnection(codex, (session) => {
      const send = session.send.bind(session);

      session.send = async (text, options) => {
        if (firstContext) {
          retry = options?.context;

          return send(text, options);
        }

        firstContext = options!.context!;
        target = session.info.id;
        assert.ok(await options!.canStart!());

        if (phase !== 'compact') options!.onWrite!('context');

        if (phase === 'input') options!.onWrite!('input');

        if (phase === 'context' || phase === 'compact') {
          await c.send('Later');
          const { files } = c as unknown as { files: ConversationStore };
          await files.flush();
        }

        reopen = snapshot();

        if (phase === 'input')
          return send(text, {
            ...options,
            canStart: undefined,
            onWrite: undefined,
          });

        release = c.holdPromptDelivery();

        return {
          status: 'interrupted',
          text: '',
          inputUnsent: true,
          ...(phase === 'unread' ? { contextUnread: true as const } : {}),
        };
      };
    });

    const resume = c.holdPromptDelivery();

    for (const part of batch) await c.send(part);

    resume();
    await settled(h);
    assert.match(firstContext, /Pending task context from claude/);
    assert.ok(reopen);

    if (phase === 'resume' || phase === 'unread') {
      assert.deepEqual(c.snapshot.queue, batch);
      release!();
      await settled(h);

      assert.equal(
        retry?.includes('Pending task context from claude'),
        phase === 'unread',
      );

      assert.match(retry!, /Control command/);

      assert.deepEqual(
        codex.inputs.map((i) => i.prompt),
        [prompt],
      );

      return;
    }

    await c.close();
    const r = await reopen();
    assert.equal(r.snapshot.native?.id, target);
    assert.equal(r.snapshot.conversation!.agent, 'codex');

    assert.deepEqual(
      r.snapshot.queue,
      phase === 'input' ? [] : [...batch, 'Later'],
    );

    assert.equal(userRows(r.snapshot.items), phase === 'input' ? 1 : 0);

    if (phase !== 'input') {
      const { session, options } = codex.sessions.at(-1)!;
      options.onEvent({ type: 'usage', usage: session.usage });
      await r.send('Continue');

      assert.equal(
        codex.inputs.at(-1)?.prompt,
        [...batch, 'Later', 'Continue'].join('\n'),
      );

      assert.equal(
        retry?.includes('Pending task context from claude'),
        phase === 'compact',
      );
    }

    await r.close();
  });

for (const shell of [false, true])
  test(
    'a ' +
      (shell ? 'shell command' : 'repeated user steer') +
      ' is spent at its own attempt',
    async (t) => {
      const h = await setup(t);
      const { coordinator: c, claude } = h;
      await fromCodex(h, 'On Codex');
      claude.skills = [{ name: 'inspect', description: 'inspect' }];
      claude.refuseSkillSteer = true;
      claude.replied = true;
      const gate = (claude.gate = new TurnGate());
      const snapshot = snapshots(h);
      const follower = shell ? '!pwd' : 'same';
      const acted = Promise.withResolvers<void>();

      let before: ReturnType<typeof snapshot> | undefined,
        after: ReturnType<typeof snapshot> | undefined;

      onConnection(claude, (session) => {
        const send = session.send.bind(session);
        const steer = session.steer.bind(session);

        session.send = async (text, options) => {
          if (!options?.canStart) return send(text, options);

          assert.ok(await options.canStart());
          options.onWrite!('context');

          if (!shell) {
            await c.send('/inspect');
            await c.send('same');
            await c.send('same');
          }

          options.onWrite!('input');

          return send(text, {
            ...options,
            canStart: undefined,
            onWrite: undefined,
          });
        };

        session.steer = async (text, options) => {
          if (options?.skill) return steer(text, options);

          assert.ok(options?.onWrite);
          const last = shell || claude.steers.length === 1;

          if (last) before = snapshot();

          options.onWrite();
          const result = await steer(text, { ...options, onWrite: undefined });

          if (last) {
            after = snapshot();
            acted.resolve();
          }

          return result;
        };
      });

      const main = c.send('On Claude');

      try {
        await gate.entered;
        assert.equal(c.snapshot.conversation!.agent, 'claude');

        if (shell) await c.send(follower);

        await acted.promise;
      } finally {
        gate.open();
        await main;
      }

      await c.close();
      assert.ok(before && after);

      for (const replay of [before, after]) {
        const r = await replay();
        const waiting = shell ? [] : ['/inspect'];

        if (replay === before) waiting.push(follower);

        assert.deepEqual(r.snapshot.queue, waiting);

        const shown = r.snapshot.items.filter(
          (i) => i.kind === 'user' && i.text === follower,
        ).length;

        assert.equal(shown, (shell ? 0 : 1) + (replay === after ? 1 : 0));
        await r.close();
      }

      if (shell) assert.deepEqual(claude.shells, ['pwd']);
      else assert.deepEqual(claude.steers, ['same', 'same']);
    },
  );

test('a first context write can precede the first history event', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex, f } = h;
  await c.send('First');
  const id = c.snapshot.conversation!.id;
  const directory = join(conversationsPath(f.store.root), id);
  let atWrite: ConversationRecord | undefined;

  onConnection(codex, (session) => {
    session.info.hasHistory = false;

    session.send = async (_, options) => {
      assert.ok(options?.context);
      assert.equal(await options.canStart!(), true);
      options.onWrite!('context');
      atWrite = await readRecord(f.root, id);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  await c.send('Next');
  assert.ok(atWrite);
  const target = atWrite.sessions.codex!.id;
  await c.close();
  await writeFile(recordPath(directory), JSON.stringify(atWrite));

  const { coordinator: reopened } = await f.start(
    'A',
    { conversation: id },
    [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
  );

  assert.equal(reopened.snapshot.native?.id, target);
  assert.equal(codex.sessions.at(-1)!.options.resume, target);
  assert.deepEqual(reopened.snapshot.queue, ['Next']);
});

test('a failed destination close prevents reconnect and retains the live process through exit', async (t) => {
  const h = await setup(t);
  const { coordinator: c, f, claude, codex, notices } = h;
  await c.send('First');
  const id = c.snapshot.conversation!.id;
  codex.reportProcess = true;

  let cleanup: (() => Promise<void>) | undefined,
    identity: ConversationRecord['process'];

  onConnection(codex, (session) => {
    if (cleanup) return;

    cleanup = session.close.bind(session);

    session.close = async () => {
      throw new NativeStopTimeout();
    };

    session.contextUsage = async () => {
      identity = (await readRecord(f.root, id)).process;

      throw new Error('context failed');
    };
  });

  try {
    await c.send('Second');
    assert.ok(identity);
    const phase = c.snapshot.phase;
    const error = c.snapshot.error;

    const blocked = await c.send('Third').then(
      () => false,
      () => true,
    );

    await c.close();
    const stored = await readRecord(f.root, id);
    assert.equal(phase, 'error');
    assert.equal(blocked, true);
    assert.equal(codex.sessions.length, 1);
    assert.deepEqual(stored.process, identity);
    assert.deepEqual(stored.queue, ['Second']);
    assert.equal(claude.inputs.length, 1);

    assert.ok(
      notices().join(' ').includes('shutdown timed out') ||
        error?.includes('shutdown timed out'),
    );
  } finally {
    await cleanup?.();
  }
});

for (const action of ['new', 'select'])
  test(
    'an unconfirmed close keeps restart on the source during ' + action,
    async (t) => {
      const { coordinator: c, f, claude } = await setup(t);
      const other = c.snapshot.conversation!.id;
      await c.newConversation();
      const id = c.snapshot.conversation!.id;
      const session = claude.sessions.at(-1)!.session;
      const close = session.close.bind(session);

      session.close = async () => {
        throw new NativeStopTimeout();
      };

      try {
        const operation =
          action === 'new' ? c.newConversation() : c.selectConversation(other);

        await assert.rejects(operation, /shutdown timed out/);
        assert.equal(c.snapshot.conversation!.id, id);
        assert.equal(c.snapshot.phase, 'error');
        assert.equal(await f.store.isOpen(id), true);
        assert.equal(await f.store.isOpen(other), false);
      } finally {
        session.close = close;
        await close();
      }
    },
  );

test('rollback archives dirty destination notes and retries only the unread input', async (t) => {
  const h = await setup(t, coordinationFixture);
  const { coordinator: c, claude, codex, f } = h;
  await fromCodex(h, 'Protected');
  const notes = (await c.memoryDirectories())[1]!;
  const source = c.snapshot.native!.id;
  let entered = false;

  onConnection(claude, (session) => {
    session.send = async (_, opts) => {
      const { options } = claude.sessions.at(-1)!;
      options.onEvent({ type: 'running', running: true });

      try {
        await writeFile(join(notes, 'pending.md'), 'dirty');
        assert.equal(await opts!.canStart!(), false);
        assert.equal(c['files']!.record.activity?.agent, 'claude');
        c.accountUsage.report('codex', account(6));
        entered = true;
      } finally {
        options.onEvent({ type: 'running', running: false });
      }

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  await c.send('Run checks');
  assert.ok(entered);
  await settled(h);

  assert.ok(
    c.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );

  assert.equal(c.snapshot.conversation!.agent, 'codex');
  assert.equal(c.snapshot.conversation!.handoff, undefined);
  assert.equal(claude.sessions.at(-1)!.session.closed, true);

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Protected', 'Run checks'],
  );

  assert.equal(codex.inputs[1]!.session, source);
  assert.deepEqual(claude.inputs, []);
  const scope = await f.memory.scopePaths(c.snapshot.conversation!.cwd);

  assert.equal(
    await f.memory.git(f.memory.root, [
      'ls-tree',
      'main',
      '--',
      join(scope.project, 'pending.md'),
    ]),
    '',
  );
});

for (const fits of [false, true])
  test(
    fits
      ? 'Codex receives the complete question before a reply arriving during injection'
      : 'a reply during Codex injection cannot follow an omitted question',
    async (t) => {
      const h = await setup(t);
      const { coordinator: c, claude, codex } = h;
      const question = (fits ? '' : 'x'.repeat(transcriptLimit)) + 'Deploy?';
      claude.reply = () => question;
      await c.send('Check staging');
      const sent: string[] = [];
      const submitted: string[] = [];
      let included = false;
      let follower: Promise<void> | undefined;

      const { session: native } = await codexFixture(
        (e) => {
          if (e.type === 'request')
            native.respond(e.request.id, { decision: 'accept' });
        },
        {
          onClient({ method, params }) {
            if (!method) return;

            if (method === 'turn/start' || method === 'turn/steer')
              submitted.push(
                (params as { input: { text: string }[] }).input[0]!.text,
              );

            sent.push(method);

            if (method === 'thread/inject_items' && !follower) {
              const injected = params as {
                items: { content: { text: string }[] }[];
              };

              included = injected.items.some(({ content }) =>
                content[0]!.text.includes(question),
              );

              follower = c.send('Yes, proceed.');
            }
          },
        },
      );

      t.onTestFinished(() => native.close());

      onConnection(codex, (session) => {
        session.send = native.send.bind(native);
        session.steer = native.steer.bind(native);
      });

      await c.send('Run checks');
      await follower;
      await c['delivery'].admitted;
      assert.ok(follower);
      assert.equal(included, fits);
      assert.deepEqual(submitted, fits ? ['Run checks', 'Yes, proceed.'] : []);

      if (!fits) {
        assert.equal(sent.includes('turn/steer'), false);
        assert.deepEqual(c.snapshot.queue, ['Run checks', 'Yes, proceed.']);
        assert.equal(c.snapshot.conversation!.agent, 'codex');
      }
    },
  );

test('a veto at the Codex compaction write retries the queued prompt on the source', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  await c.send('Protected');
  const sent: string[] = [];

  const { session: native } = await codexFixture(undefined, {
    onClient({ method }) {
      if (method) sent.push(method);
    },
  });

  t.onTestFinished(() => native.close());
  codex.connectUsage = { account: account(6), context: 93 };
  let withdrew = false;

  onConnection(codex, (session) => {
    session.compact = (start, write) =>
      native.compact(start, (kind) => {
        c.accountUsage.report('codex', account(7, false));
        withdrew = true;
        write!(kind);
      });
  });

  await c.send('Run checks');
  assert.ok(withdrew);
  assert.equal(sent.includes('thread/compact/start'), false);
  assert.equal(c.snapshot.conversation!.agent, 'claude');

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['Protected', 'Run checks'],
  );

  assert.deepEqual(c.snapshot.queue, []);
});

test('a run beginning while quiescing defers rollback', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex, coordination } = h;
  await fromCodex(h, 'Protected');
  const restored = Promise.withResolvers<void>();
  let resumed = false;

  onConnection(claude, (session) => {
    session.send = async (_, opts) => {
      const { options } = claude.sessions.at(-1)!;
      c.accountUsage.report('codex', account(6));
      assert.equal(await opts!.canStart!(), false);
      const quiesce = coordination.quiesce.bind(coordination);

      vi.spyOn(coordination, 'quiesce').mockImplementationOnce(async () => {
        const restore = await quiesce();
        options.onEvent({ type: 'running', running: true });

        return () => {
          restore();
          resumed = true;
          restored.resolve();
        };
      });

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  const sending = c.send('Run checks');
  await Promise.race([sending, restored.promise]);
  const { session, options } = claude.sessions.at(-1)!;

  try {
    assert.equal(resumed, true);
    assert.equal(session.closed, false);
    assert.equal(c['files']!.record.activity?.agent, 'claude');

    assert.deepEqual(
      codex.inputs.map((i) => i.prompt),
      ['Protected'],
    );
  } finally {
    options.onEvent({ type: 'running', running: false });
    await sending;
  }

  assert.equal(session.closed, true);

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Protected', 'Run checks'],
  );
});

for (const immediate of [false, true])
  test(
    immediate
      ? 'a usage update during drain teardown releases a vetoed compaction'
      : 'a fresh reading releases a vetoed compaction after drain teardown',
    async (t) => {
      const { h, permit } = await vetoCommittedCompaction(t, immediate);
      const { coordinator: c, codex } = h;

      if (!immediate) {
        assert.equal(c.snapshot.phase, 'idle');
        assert.equal(c.snapshot.queueOwned, true);
        assert.deepEqual(c.snapshot.queue, ['Moved', 'Next']);
        c.accountUsage.report('codex', account(6));
        await settled(h);
        assert.equal(codex.inputs.length, 0);
        assert.equal(c.snapshot.waitingForUsage, true);
        const release = c.holdPromptDelivery();
        permit(true);
        assert.equal(codex.inputs.length, 0);
        release();
      }

      await settled(h);

      assert.deepEqual(
        codex.inputs.map((i) => i.prompt),
        ['Moved\nNext'],
      );

      assert.deepEqual(c.snapshot.queue, []);
    },
  );

test('a reply during compaction keeps a fitting question ahead of an oversized paste', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  const question = 'Deploy only to staging?';
  claude.reply = () => question;
  await c.send('x'.repeat(transcriptLimit + 1000));
  codex.connectUsage = { account: account(6), context: 93 };
  let follower: Promise<void> | undefined;

  onConnection(codex, (session) => {
    const compact = session.compact.bind(session);

    session.compact = async (start, write) => {
      const result = await compact(start, (kind) => {
        write!(kind);
        session.usage.context = 5;
        follower = c.send('Yes, proceed.');
      });

      await follower;

      return result;
    };
  });

  await c.send('Check files');
  await settled(h);
  assert.ok(follower);
  assert.equal(codex.compactions.length, 1);
  assert.ok(codex.inputs[0]?.context?.includes(question));

  assert.deepEqual(
    [
      codex.inputs[0]?.prompt,
      ...codex.steers,
      ...codex.inputs.slice(1).map((i) => i.prompt),
    ],
    ['Check files', 'Yes, proceed.'],
  );
});

test('a context receipt without a transport write cannot release an approval on reopen', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  claude.reply = () => 'Deploy to staging?';
  await c.send('Check staging');
  const capture = snapshots(h);
  let reopen: ReturnType<typeof capture> | undefined;

  onConnection(codex, (session) => {
    if (reopen) return;

    session.send = async (_, opts) => {
      assert.ok(await opts!.canStart!());
      assert.ok(opts!.context!.includes('Deploy to staging?'));
      opts!.onWrite!('context');
      reopen = capture();

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  await c.send('Yes, proceed.');
  assert.ok(reopen);
  await c.close();
  const r = await reopen();
  const { session, options } = codex.sessions.at(-1)!;
  options.onEvent({ type: 'usage', usage: session.usage });
  assert.deepEqual(r.snapshot.queue, ['Yes, proceed.']);
  assert.equal(r.snapshot.heldAnswer, 0);
  await r.send('Check files');
  assert.equal(codex.inputs.length, 0);
  assert.deepEqual(r.snapshot.queue, ['Yes, proceed.', 'Check files']);

  assert.ok(
    r.composer.resolve(r.snapshot.conversation!.id, 0, 'Yes, proceed.', ''),
  );

  await r['delivery'].drained;

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Check files'],
  );

  assert.doesNotMatch(
    codex.inputs[0]!.context ?? '',
    /Pending task context from claude/,
  );
});
