import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { AgentEvent, AgentSession } from '../../../src/agents/types.js';
import {
  close,
  controlledFixture,
  fixture,
} from '../../fixtures/codex-adapter.js';
import { appears, within } from '../../fixtures/within.js';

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

async function inserted(cwd: string) {
  await appears(join(cwd, 'context.json'), 'native context insertion');
}

test('Codex inserts complete context before the exact user request', async () => {
  const { session, cwd } = await fixture(
    (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
    { mode: 'context-held' },
  );

  try {
    const prompt = '  review target 17\nonly the selected files  ';
    const report = `first ${'🌒'.repeat(1300)} last`;
    const context = `context 29\n${'é'.repeat(5000)}\ncontext 41`;
    await writeFile(join(cwd, 'release'), 'yes');

    const sending = session.send(prompt, {
      context,
      familiarReports: [report, 'second worker report'],
    });

    await inserted(cwd);
    await assert.rejects(access(join(cwd, 'prompt.json')));
    await writeFile(join(cwd, 'release-context'), 'yes');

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
    await writeFile(join(cwd, 'release-context'), 'yes');
    await close(session, cwd);
  }
});

test('an edit during context insertion leaves the stale report out of the native turn', async () => {
  const { session, cwd } = await fixture(
    (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
    { mode: 'context-held' },
  );

  try {
    let current = true;
    let checks = 0;

    const sending = session.send('Read current reports.', {
      context: 'ordinary context',
      familiarReports: async () => {
        checks++;

        return current ? ['earlier report'] : [];
      },
    });

    await inserted(cwd);
    assert.equal(checks, 0);
    current = false;
    await writeFile(join(cwd, 'release'), 'yes');
    await writeFile(join(cwd, 'release-context'), 'yes');
    const result = await sending;
    assert.equal(result.status, 'completed');
    assert.equal(result.familiarReportDelivery, undefined);
    assert.equal(checks, 1);
    assert.deepEqual(await turnReports(cwd), []);
  } finally {
    await writeFile(join(cwd, 'release-context'), 'yes');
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

    const { session, cwd, adapter } = await fixture(onEvent, {
      mode: 'context-held',
    });

    active = session;

    try {
      const sending = session.send('request 17', {
        context: 'context 29',
        familiarReports: ['report 41', 'withdrawn review'],
      });

      await inserted(cwd);

      const insertedContext = JSON.parse(
        await readFile(join(cwd, 'context.json'), 'utf8'),
      );

      assert.deepEqual(insertedContext.items[0].content, [
        { type: 'input_text', text: 'context 29' },
      ]);

      const stopping = session[action]();
      await writeFile(join(cwd, 'release-context'), 'yes');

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

      await writeFile(join(cwd, 'release'), 'yes');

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
      await writeFile(join(cwd, 'release-context'), 'yes');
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
  const { session, cwd, emit } = await controlledFixture();

  try {
    await writeFile(join(cwd, 'hold-start'), '');
    const sending = session.send('request', { familiarReports: ['report'] });
    const file = join(cwd, 'prompt.json');
    await appears(file);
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
