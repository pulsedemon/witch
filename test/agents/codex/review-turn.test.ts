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
  const turn: ReviewTurn = { id: 'turn', reviewAnswers: new Map() };
  recordReviewAnswer(turn, message(findings, 'final_answer'));

  return turn;
}

const completed = (items: unknown[]) => ({
  id: 'turn',
  status: 'completed',
  items,
});

test('a repeated Codex message may not change the text or phase under its item ID', () => {
  const turn = answered();
  recordReviewAnswer(turn, message(findings, 'final_answer'));

  assert.throws(
    () => recordReviewAnswer(turn, message('Follow-up.', null)),
    /changed a completed review message/,
  );
});

test('a late blank Codex message may not clear the captured answer', () => {
  const turn = answered();
  checkLateReviewAnswer(turn, message('Later note.', 'commentary', 'note'));

  assert.throws(
    () => checkLateReviewAnswer(turn, message('  ', 'final_answer')),
    /changed a completed review message/,
  );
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

  const silent: ReviewTurn = { id: 'turn', reviewAnswers: new Map() };
  recordReviewAnswer(silent, message('Thinking.', 'commentary'));
  assert.equal(reviewCompletes(silent, completed([])), true);
});
