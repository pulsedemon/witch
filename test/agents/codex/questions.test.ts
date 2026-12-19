import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fixture, close, turnFrame } from '../../fixtures/codex-adapter.js';
import { writeMarker } from '../../fixtures/codex-markers.js';

test('native async question messages produce one shared request with choices and free-text questions', async ({
  signal,
}) => {
  const { session, cwd, events, written } = await fixture(undefined, {
    mode: 'file-approvals',
    signal,
  });

  try {
    const sending = session.send('hold');
    await written('prompt.json', signal);

    const item = {
      type: 'agentMessage',
      id: 'choices',
      text: 'Which target?\n- Preview\n- Production',
      phase: 'final_answer',
      delivery: 'async',
      questions: [
        { title: 'Which target?', options: ['Preview', 'Production'] },
        { title: 'Any constraints?', options: null },
        { title: 'Who owns it?' },
      ],
    };

    const params = { threadId: 'native-thread', turnId: 'turn-1', item };

    await writeMarker(cwd, 'events-1.json', [
      { method: 'item/started', params },
      { method: 'item/completed', params },
      {
        method: 'item/completed',
        params: {
          ...params,
          item: { ...item, id: 'empty', text: 'Continuing.', questions: [] },
        },
      },
      turnFrame(),
    ]);

    assert.equal((await sending).status, 'completed');

    assert.deepEqual(
      events.filter((event) => event.type === 'request'),
      [
        {
          type: 'request',
          request: {
            id: 'question/choices',
            kind: 'question',
            title: 'Questions',
            detail: '',
            questions: [
              {
                id: '0',
                title: 'Which target?',
                options: ['Preview', 'Production'],
              },
              { id: '1', title: 'Any constraints?', options: [] },
              { id: '2', title: 'Who owns it?', options: [] },
            ],
            replyAsPrompt: true,
          },
        },
      ],
    );
  } finally {
    await close(session, cwd);
  }
});
