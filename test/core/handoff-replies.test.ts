import assert from 'node:assert/strict';
import { test } from 'vitest';
import { HandoffReplies, transcriptContext } from '../../src/core/handoff.js';
import type { DisplayItem } from '../../src/core/state.js';
import { record } from '../fixtures/store.js';

const agentReview: DisplayItem = {
  id: 'review',
  kind: 'user',
  title: 'claude',
  text: '/review a.ts',
  cwd: '/w',
};

const question: DisplayItem = {
  id: 'question',
  kind: 'assistant',
  title: 'claude',
  text: 'Publish the release?',
  cwd: '/w',
};

/** whether a balanced `Yes.` would travel with a question after `rows`. */
function questionIncluded(rows: DisplayItem[]) {
  const replies = new HandoffReplies(['Yes.'], record('c', '/w', 'claude'));
  transcriptContext([...rows, agentReview], 1000, new Map(), replies);

  return replies.questionIncluded;
}

const report = (text: string): DisplayItem => ({
  id: 'report',
  kind: 'tool',
  title: 'Familiar',
  done: true,
  reportRun: 'run',
  text,
  cwd: '/w',
});

test.each([
  'Reply with "go ahead" to run staging checks.',
  'Reply `proceed` to continue.',
  'Reply yes/no to deploy.',
  'You can reply in this thread. Reply yes to run staging checks.',
  'Reply with your choice, or reply no to cancel.',
])(
  'a hidden report asking for a reply (%s) keeps an older question from the answer',
  (text) => {
    assert.equal(questionIncluded([question, report(text)]), false);
  },
);

test.each([
  'The command help shows the reply ok=false syntax.',
  'Do not reply yes to deploy to production.',
  "Don't reply yes until the checks pass.",
  'The fixture uses `reply yes` as an example.',
  'Reply yesterday was fine.',
])(
  'a hidden report that asks for no reply (%s) leaves the older question open',
  (text) => {
    assert.equal(questionIncluded([question, report(text)]), true);
  },
);

test.each([
  '```\nReply yes to publish.\n```',
  '~~~\nReply yes to publish.\n~~~',
  '````md\n```\nnested\n```\nReply yes to publish.\n````',
])('a fenced example (%j) is no question an answer replies to', (fence) => {
  const example: DisplayItem = {
    ...question,
    id: 'example',
    text: `The fixture reads:\n${fence}`,
  };

  assert.equal(questionIncluded([example]), false);
});
