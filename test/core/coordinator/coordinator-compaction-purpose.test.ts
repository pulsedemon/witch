import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { setup as balancing } from '../../fixtures/coordinator-balancing.js';

test('compaction resumes the current request after an interrupted switch summary', async (t) => {
  const { coordinator: c, codex } = await balancing(t);
  await c.selectModel({ agent: 'codex', id: 'gpt-6.2-astra' });
  await c.send('work');
  const { session } = codex.sessions.at(-1)!;
  const send = session.send.bind(session);
  const results: string[] = [];

  vi.spyOn(session, 'send').mockImplementation(async (text, input) => {
    const result = await send(text, input);
    const context = await input!.recoverCompaction!().build();
    assert.ok(context);
    results.push(context.text.split('\n\n').at(-1)!);

    return result;
  });

  codex.interruptNext = true;

  await assert.rejects(
    c.selectModel({ agent: 'claude', id: 'claude-fable-5-2' }),
    /Handoff was interrupted/,
  );

  await c.send('continue');
  assert.match(results[0]!, /handoff summary/);
  assert.match(results[1]!, /latest request/);
});
