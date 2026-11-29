import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  checkLateReviewAnswer,
  readReviewMessage,
  recordReviewAnswer,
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
