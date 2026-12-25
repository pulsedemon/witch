import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  checkLateReviewAnswer,
  readReviewMessage,
  recordReviewAnswer,
  recordReviewCall,
  reviewCompletes,
} from '../../../src/agents/codex/review-turn.js';
import type { ReviewTurn } from '../../../src/agents/codex/review-turn.js';

const findings = '{"findings":[]}';

function message(text: string, phase: string | null, id = 'answer') {
  const read = readReviewMessage({ type: 'agentMessage', text, phase }, id, {
    threadId: 'thread',
    turnId: 'turn',
  });

  assert.ok(read);

  return read;
}

function answered(): ReviewTurn {
  const turn: ReviewTurn = {
    id: 'turn',
    reviewAnswers: new Map(),
    reviewInitialModel: 'fallback-model',
  };

  recordReviewAnswer(turn, message(findings, 'final_answer'));

  return turn;
}

const completed = (items: unknown[]) => ({
  id: 'turn',
  status: 'completed',
  items,
});

for (const [change, repeat] of [
  ['text', message('Follow-up.', 'final_answer')],
  ['phase', message(findings, null)],
] as const)
  test(`a repeated Codex message may not change its ${change} under its item ID`, () => {
    assert.throws(
      () => recordReviewAnswer(answered(), repeat),
      /changed a completed review message/,
    );
  });

test('a repeated Codex answer keeps the model that sent it', () => {
  const turn = answered();
  turn.reviewModels = new Map([['turn', 'requested-model']]);
  recordReviewAnswer(turn, message(findings, 'final_answer'));
  assert.equal(turn.reviewAnswers?.get('turn')?.model, 'fallback-model');
});

for (const [change, late] of [
  ['clearing it', message('  ', 'final_answer')],
  ['a new blank final answer', message('  ', 'final_answer', 'later')],
] as const)
  test(`a late Codex message may not replace the captured answer by ${change}`, () => {
    const turn = answered();
    checkLateReviewAnswer(turn, message(findings, 'final_answer'));
    checkLateReviewAnswer(turn, message('Later note.', 'commentary', 'note'));
    assert.throws(() => checkLateReviewAnswer(turn, late), /Codex changed/);
  });

test('a Codex completion must repeat the last summarized message', () => {
  const summary = {
    type: 'agentMessage',
    id: 'answer',
    text: findings,
    phase: 'final_answer',
  };

  assert.equal(reviewCompletes(answered(), completed([summary])), true);

  assert.throws(
    () => reviewCompletes(answered(), completed([])),
    /different final answer than it sent/,
  );

  const later = { ...summary, id: 'later', text: 'Follow-up.', phase: null };
  const followed = answered();
  recordReviewAnswer(followed, message('Follow-up.', null, 'later'));

  // an explicit answer that Codex does not confirm as the turn's last message fails either way
  for (const items of [[summary], [later]])
    assert.throws(
      () => reviewCompletes(followed, completed(items)),
      /different final answer than it sent/,
    );

  const unphased: ReviewTurn = { id: 'turn', reviewAnswers: new Map() };
  recordReviewAnswer(unphased, message(findings, null));
  recordReviewAnswer(unphased, message('Follow-up.', null, 'later'));
  assert.equal(reviewCompletes(unphased, completed([later])), true);

  assert.throws(
    () => reviewCompletes(unphased, completed([{ ...summary, phase: null }])),
    /different final answer than it sent/,
  );

  const silent: ReviewTurn = { id: 'turn', reviewAnswers: new Map() };
  recordReviewAnswer(silent, message('Thinking.', 'commentary'));
  assert.equal(reviewCompletes(silent, completed([])), true);
});

const args = { findings: [{ file: 'plan.md', line: 1 }] };

const call = (id: string, more: Record<string, unknown> = {}) => ({
  type: 'mcpToolCall',
  id,
  server: 'witch',
  tool: 'report_findings',
  arguments: args,
  ...more,
});

const acknowledged = {
  status: 'completed',
  result: { content: [{ type: 'text', text: 'Recorded. Receipt 1.' }] },
};

test('a findings call keeps the model it started on, and only an acknowledged call is a report', () => {
  const turn: ReviewTurn = { id: 'turn-1', reviewInitialModel: 'first-model' };

  const record = (method: string, id: string, more = {}) =>
    recordReviewCall(turn, call(id, more), id, 'turn-1', method, 'witch');

  record('item/started', 'call-1');
  turn.reviewModels = new Map([['turn-1', 'rerouted-model']]);

  // the retry has the same arguments, and fails or is rejected before it is recorded
  for (const id of ['call-2', 'call-3']) record('item/started', id);

  record('item/completed', 'call-2', {
    status: 'failed',
    result: null,
  });

  record('item/completed', 'call-3', {
    status: 'completed',
    result: {
      content: [{ type: 'text', text: 'the finding is past the end' }],
    },
  });

  record('item/completed', 'call-1', acknowledged);

  assert.deepEqual(turn.reviewReports, [
    { receipt: 'Recorded. Receipt 1.', model: 'first-model' },
  ]);
});

test('a call from another server, tool or turn is not a report', () => {
  const turn: ReviewTurn = { id: 'turn-1', reviewInitialModel: 'model' };

  recordReviewCall(
    turn,
    call('a', { ...acknowledged, server: 'other' }),
    'a',
    'turn-1',
    'item/completed',
    'witch',
  );

  recordReviewCall(
    turn,
    call('b', { ...acknowledged, tool: 'write' }),
    'b',
    'turn-1',
    'item/completed',
    'witch',
  );

  recordReviewCall(
    turn,
    call('c', acknowledged),
    'c',
    'turn-2',
    'item/completed',
    'witch',
  );

  assert.equal(turn.reviewReports, undefined);
});

test('a findings call is recorded under the name the findings server took, and a configured server of the usual name is not it', () => {
  const turn: ReviewTurn = { id: 'turn-1', reviewInitialModel: 'model' };

  const record = (id: string, server: string, method: string) =>
    recordReviewCall(
      turn,
      call(id, { ...acknowledged, server }),
      id,
      'turn-1',
      method,
      'witch_2',
    );

  for (const [id, server] of [
    ['a', 'witch'],
    ['b', 'witch_2'],
  ] as const) {
    record(id, server, 'item/started');
    record(id, server, 'item/completed');
  }

  assert.deepEqual(turn.reviewReports, [
    { receipt: 'Recorded. Receipt 1.', model: 'model' },
  ]);
});

test('a call that completes without a recorded start, or whose start had no known model, is not credited to the model current at completion', () => {
  const turn: ReviewTurn = { id: 'turn-1' };

  const record = (id: string, method: string) =>
    recordReviewCall(
      turn,
      call(id, acknowledged),
      id,
      'turn-1',
      method,
      'witch',
    );

  // call a never started, and call b started before any model was known
  record('b', 'item/started');
  turn.reviewModels = new Map([['turn-1', 'rerouted-model']]);
  record('a', 'item/completed');
  record('b', 'item/completed');
  assert.equal(turn.reviewReports, undefined);
});
