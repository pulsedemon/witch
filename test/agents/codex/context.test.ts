import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test } from 'vitest';
import type { AgentEvent, AgentSession } from '../../../src/agents/types.js';
import { Refusal } from '../../../src/errors.js';
import {
  close,
  controlledFixture,
  fixture,
} from '../../fixtures/codex-adapter.js';
import { within } from '../../fixtures/within.js';

test('command admission matches Codex shell writes', async () => {
  const sent: string[] = [];

  const { session, cwd } = await fixture(undefined, {
    onClient({ method }) {
      if (method === 'thread/shellCommand') sent.push('native');
    },
  });

  try {
    const refused = await session.shell('echo hi', () => {
      throw new Error('no admission');
    });

    assert.equal(refused.status, 'failed');
    const ran = await session.shell('echo hi', () => sent.push('admitted'));
    assert.equal(ran.status, 'completed');
    assert.deepEqual(sent, ['admitted', 'native']);
  } finally {
    await close(session, cwd);
  }
});

test('an ended Codex operation never submits compaction', async () => {
  const { session, cwd, emit } = await controlledFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();

  try {
    const pending = session.compact(() => {
      entered.resolve();

      return release.promise;
    });

    await entered.promise;
    await emit({ method: 'turn/completed', params: null });
    release.resolve(true);
    const result = await pending;
    await session.skills();

    const submitted = await access(join(cwd, 'compact.json')).then(
      () => true,
      () => false,
    );

    assert.equal(result.status, 'failed');
    assert.match(result.error!, /could not read Codex/);
    assert.equal(submitted, false);
    assert.equal(result.inputUnsent, true);
  } finally {
    release.resolve(false);
    await close(session, cwd);
  }
});

for (const [phase, Thrown, status] of [
  ['placement', Error, 'failed'],
  ['placement', Refusal, 'failed'],
  ['write guard', Error, 'failed'],
  ['write guard', Refusal, 'interrupted'],
] as const)
  test(`a Codex compact ${phase} that throws ${Thrown.name} leaves the request unsent and ${status}`, async (t) => {
    const writes: string[] = [];

    const { session } = await fixture(undefined, {
      onClient({ method }) {
        if (method === 'thread/compact/start') writes.push(method);
      },
    });

    t.onTestFinished(() => session.close());

    const fail = () => {
      throw new Thrown(`${phase} refused`);
    };

    const result = await session.compact(
      phase === 'placement' ? async () => fail() : () => true,
      phase === 'write guard' ? fail : undefined,
    );

    assert.equal(result.status, status);
    assert.equal(result.inputUnsent, true);

    assert.equal(
      result.error,
      status === 'failed' ? `${phase} refused` : undefined,
    );

    assert.deepEqual(writes, []);
  });

test('placement is checked at the first persistent write for compaction, context and plain input', async () => {
  const writes: string[] = [];
  let allowed = false;
  const canStart = async () => allowed;

  const f = await fixture(undefined, {
    onClient({ method }) {
      if (
        method === 'thread/inject_items' ||
        method === 'turn/start' ||
        method === 'thread/compact/start'
      )
        writes.push(method);

      if (method === 'thread/inject_items') allowed = false;
    },
    mode: 'context-start-error',
  });

  try {
    assert.equal((await f.session.compact(canStart)).inputUnsent, true);

    const veto = await f.session.send('one', {
      context: 'Prior',
      canStart,
      familiarReports: ['report'],
    });

    assert.equal(veto.inputUnsent, true);
    assert.equal(veto.familiarReportDelivery, 'unread');
    allowed = true;

    const plain = await f.session.send('two', {
      canStart,
      familiarReports: async () => {
        allowed = false;

        return [];
      },
    });

    assert.equal(plain.inputUnsent, true);
    assert.deepEqual(writes, []);
    allowed = true;
    await f.session.send('three', { context: 'Prior', canStart });
    assert.deepEqual(writes, ['thread/inject_items', 'turn/start']);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a continuation that loses dispatch permission during context setup stays unsent', async () => {
  let allowed = true;
  let starts = 0;

  const f = await fixture(undefined, {
    onClient({ method }) {
      if (method === 'thread/inject_items') allowed = false;

      if (method === 'turn/start') starts++;
    },
  });

  try {
    const result = await f.session.send('Continue', {
      context: 'Prior work',
      canDispatch: () => allowed,
    });

    assert.equal(allowed, false);
    assert.equal(starts, 0);
    assert.equal(result.status, 'interrupted');
    assert.equal(result.inputUnsent, true);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('the initial prompt check runs after context injection and preserves placement', async () => {
  const writes: string[] = [];

  const f = await fixture(undefined, {
    onClient({ method }) {
      if (method === 'thread/inject_items' || method === 'turn/start')
        writes.push(method);
    },
  });

  try {
    const result = await f.session.send('Repair', {
      context: 'Prior work',
      canStart: async () => {
        writes.push('placement');

        return true;
      },
      beforeInput: async () => {
        writes.push('check');

        return false;
      },
    });

    assert.deepEqual(writes, ['placement', 'thread/inject_items', 'check']);
    assert.equal(result.status, 'interrupted');
    assert.equal(result.inputUnsent, true);
  } finally {
    await close(f.session, f.cwd);
  }
});

async function turnReports(cwd: string): Promise<string[]> {
  const { params } = JSON.parse(
    await readFile(join(cwd, 'prompt.json'), 'utf8'),
  );

  const fragments = Object.entries<{ kind: string; value: string }>(
    params.additionalContext ?? {},
  ).sort(([a], [b]) => a.localeCompare(b));

  return fragments.map(([, { kind, value }]) => {
    assert.equal(kind, 'untrusted');
    assert.ok(Buffer.byteLength(value) <= 4000);

    return value;
  });
}

test('Codex inserts complete context before the exact user request', async () => {
  const { session, cwd, written } = await fixture(
    (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
    { mode: 'context-held' },
  );

  try {
    const prompt = '  review target 17\nonly the selected files  ';
    const report = `first ${'🌒'.repeat(1300)} last`;
    const context = `context 29\n${'é'.repeat(5000)}\n\nPending task context from claude:\nquoted example\n\ncontext 41`;
    await writeMarker(cwd, 'release');

    const sending = session.send(prompt, {
      context,
      familiarReports: [report, 'second worker report'],
    });

    await written('context.json');
    await assert.rejects(access(join(cwd, 'prompt.json')));
    await writeMarker(cwd, 'release-context');

    assert.deepEqual(await within(sending, 5000, 'contextual turn'), {
      status: 'completed',
      text: 'Finished.',
      final: 'Finished.',
      familiarReportDelivery: 'consumed',
    });

    const injection = JSON.parse(
      await readFile(join(cwd, 'context.json'), 'utf8'),
    );

    assert.deepEqual(injection, {
      threadId: 'native-thread',
      items: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: context }],
        },
      ],
    });

    const start = JSON.parse(await readFile(join(cwd, 'prompt.json'), 'utf8'));

    assert.deepEqual(start.params.input, [
      { type: 'text', text: prompt, text_elements: [] },
    ]);

    assert.equal(
      (await turnReports(cwd)).join(''),
      report + 'second worker report',
    );

    assert.equal(await readFile(join(cwd, 'approved.txt'), 'utf8'), 'approved');
  } finally {
    await writeMarker(cwd, 'release-context');
    await close(session, cwd);
  }
});

test('Codex keeps the refreshed capacity handoff in its own history item', async () => {
  const { session, cwd } = await fixture((event) => {
    if (event.type === 'request')
      session.respond(event.request.id, { decision: 'accept' });
  });

  try {
    await writeMarker(cwd, 'release');
    const prefix = '🌒'.repeat(30_000);

    const handoff =
      'Pending task context from claude:\nUser: Open the PR and enable auto merge.';

    const suffix = 'Coordination\n\nReport instructions';
    const prompt = 'Continue after review.';
    let refreshed = false;

    const result = await session.send(prompt, {
      context: 'Before compaction',
      refreshContext() {
        if (refreshed) return;

        refreshed = true;

        return Promise.resolve([prefix, handoff, suffix].join('\n\n'));
      },
      handoffRange() {
        if (!refreshed) return;

        const start = prefix.length + 2;

        return { start, end: start + handoff.length };
      },
    });

    assert.equal(result.status, 'completed');

    const injection = JSON.parse(
      await readFile(join(cwd, 'context.json'), 'utf8'),
    );

    assert.deepEqual(
      injection.items,
      [prefix, handoff, suffix].map((text) => ({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      })),
    );

    const start = JSON.parse(await readFile(join(cwd, 'prompt.json'), 'utf8'));

    assert.deepEqual(start.params.input, [
      { type: 'text', text: prompt, text_elements: [] },
    ]);
  } finally {
    await close(session, cwd);
  }
});

test('an edit during context insertion leaves the stale report out of the native turn', async () => {
  const { session, cwd, written } = await fixture(
    (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
    { mode: 'context-held' },
  );

  try {
    let current = true;
    let checks = 0;
    const writes: string[] = [];

    const sending = session.send('Read current reports.', {
      context: 'ordinary context',
      onWrite: (kind) => writes.push(kind),
      familiarReports: async () => {
        assert.deepEqual(writes, ['context']);
        checks++;

        return current ? ['earlier report'] : [];
      },
    });

    await written('context.json');
    assert.equal(checks, 0);
    current = false;
    await writeMarker(cwd, 'release');
    await writeMarker(cwd, 'release-context');
    const result = await sending;
    assert.equal(result.status, 'completed');
    assert.equal(result.familiarReportDelivery, undefined);
    assert.equal(checks, 1);
    assert.deepEqual(writes, ['context', 'input']);
    assert.deepEqual(await turnReports(cwd), []);
  } finally {
    await writeMarker(cwd, 'release-context');
    await close(session, cwd);
  }
});

for (const mode of ['context-error', 'context-exit', 'context-refused']) {
  test(`Codex reports unwritten input when insertion fails (${mode})`, async () => {
    const { session, cwd } = await fixture(undefined, { mode });

    try {
      const result = await within(
        session.send('request 17', {
          context: 'context 29',
          familiarReports: ['receipt'],
        }),
        5000,
        'failed context insertion',
      );

      assert.equal(result.status, 'failed');
      assert.equal(result.inputUnsent, true);

      assert.equal(
        result.contextUnread,
        mode === 'context-refused' ? true : undefined,
      );

      assert.equal(result.familiarReportDelivery, 'unread');
      await assert.rejects(access(join(cwd, 'prompt.json')));
    } finally {
      await close(session, cwd);
    }
  });
}

for (const action of ['interrupt', 'close'] as const) {
  test(`Codex ${action} during context insertion leaves reports for the next admitted turn`, async () => {
    let active: AgentSession;

    const onEvent = (event: AgentEvent) => {
      if (event.type === 'request')
        active.respond(event.request.id, { decision: 'accept' });
    };

    const { session, cwd, adapter, written } = await fixture(onEvent, {
      mode: 'context-held',
    });

    active = session;

    try {
      const sending = session.send('request 17', {
        context: 'context 29',
        familiarReports: ['report 41', 'withdrawn review'],
      });

      await written('context.json');

      const insertedContext = JSON.parse(
        await readFile(join(cwd, 'context.json'), 'utf8'),
      );

      assert.deepEqual(insertedContext.items[0].content, [
        { type: 'input_text', text: 'context 29' },
      ]);

      const stopping = session[action]();
      await writeMarker(cwd, 'release-context');

      assert.deepEqual(await within(sending, 5000, 'canceled input'), {
        status: 'interrupted',
        text: '',
        inputUnsent: true,
        familiarReportDelivery: 'unread',
      });

      await within(stopping, 5000, 'completed cancellation');
      await assert.rejects(access(join(cwd, 'prompt.json')));
      assert.equal(session.info.hasHistory, true);

      if (action === 'close')
        active = await adapter.connect({
          cwd,
          executable: 'codex',
          resume: session.info.id,
          memoryDirectories: [],
          onEvent,
          onProcess: async () => {},
        });

      await writeMarker(cwd, 'release');

      const retry = await active.send('next request', {
        context: 'new context',
        familiarReports: ['report 41', 'new report'],
      });

      assert.equal(retry.status, 'completed');
      assert.equal(retry.familiarReportDelivery, 'consumed');

      const injection = JSON.parse(
        await readFile(join(cwd, 'context.json'), 'utf8'),
      );

      assert.deepEqual(injection.items[0].content, [
        { type: 'input_text', text: 'new context' },
      ]);

      assert.deepEqual(await turnReports(cwd), ['report 41', 'new report']);
    } finally {
      await writeMarker(cwd, 'release-context');
      await close(active, cwd);
    }
  });
}

test('a failed turn-start response does not prove the input was unwritten', async () => {
  const { session, cwd } = await fixture(undefined, {
    mode: 'context-start-error',
  });

  try {
    const result = await session.send('request 17', {
      context: 'context 29',
      familiarReports: ['report'],
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.inputUnsent, undefined);
    assert.equal(result.familiarReportDelivery, 'unconfirmed');
    const start = JSON.parse(await readFile(join(cwd, 'prompt.json'), 'utf8'));
    assert.equal(start.params.input[0].text, 'request 17');
  } finally {
    await close(session, cwd);
  }
});

test('Codex returns unsent input and an unread report when turn start is explicitly refused', async () => {
  const { session, cwd, emit, written } = await controlledFixture();

  try {
    await writeFile(join(cwd, 'hold-start'), '');
    const sending = session.send('request', { familiarReports: ['report'] });
    const file = join(cwd, 'prompt.json');
    await written('prompt.json');
    const { id } = JSON.parse(await readFile(file, 'utf8'));
    await emit({ id, error: { code: -32602, message: 'Invalid parameters' } });
    const result = await sending;
    assert.equal(result.status, 'failed');
    assert.equal(result.inputUnsent, true);
    assert.equal(result.familiarReportDelivery, 'unread');
  } finally {
    await close(session, cwd);
  }
});
