import assert from 'node:assert/strict';
import { test } from 'vitest';
import { EarlierRequests } from '../../../src/core/review/earlier-requests.js';
import {
  correctionPrompt,
  type Finding,
} from '../../../src/core/review/review.js';

const finding = (summary: string, line = 1): Finding => ({
  file: 'plan.md',
  line,
  blocking: true,
  summary,
  correction: `fix ${summary}`,
});

test('a request sees earlier requests and their rounds in order, and not its own', () => {
  const history = new EarlierRequests<string>();
  const first = history.begin('a');
  assert.equal(first.section(), undefined);
  first.blocked(1, [finding('first one'), finding('first two', 2)], []);
  first.blocked(2, [finding('first verified', 3)], []);
  const second = history.begin('a');
  assert.equal(second.stalledDiscovery(1), undefined);
  const rising = second.stalledDiscovery(3)!;
  assert.equal(rising.previous, 2);
  assert.match(rising.report, /2\. plan.md:2: first two/);
  assert.ok(!rising.report.includes('first verified'));
  const section = second.section()!;
  second.blocked(1, [finding('second one')], []);

  const order = [
    'Request 1, round 1 blocking findings:',
    '1. plan.md:1: first one',
    '2. plan.md:2: first two',
    'Request 1, round 2 blocking findings:',
    '1. plan.md:3: first verified',
  ].map((text) => section.indexOf(text));

  assert.ok(order.every((at) => at >= 0));

  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );

  assert.ok(!section.includes('second one'));
  assert.equal(second.section(), section);
  assert.match(history.begin('a').section()!, /Request 2, round 1 blocking/);
});

test('partial discovery stays in the brief but the correction compares with the last complete discovery', () => {
  const history = new EarlierRequests<string>();
  history.begin('a').blocked(1, [finding('old\ud800'), finding('second')], []);
  history.begin('a').blocked(1, [finding('partial')], [], true);
  const next = history.begin('a');
  assert.match(next.section()!, /partial/);
  assert.equal(next.stalledDiscovery(1), undefined);
  const comparison = next.stalledDiscovery(2)!;
  assert.equal(comparison.previous, 2);
  assert.match(comparison.report, /old\ufffd/);
  assert.doesNotMatch(comparison.report, /partial/);
});

test('a comparison that pushes the report past the inline limit preserves a deliverable current finding', () => {
  const history = new EarlierRequests<string>();
  history.begin('a').blocked(1, [finding('x'.repeat(3000))], []);

  const { report } = correctionPrompt({
    targets: ['plan.md'],
    findings: [finding('current\ud800')],
    outgoingPatch: 'x'.repeat(14000),
    stalled: history.begin('a').stalledDiscovery(1),
  });

  assert.match(report, /current\ufffd/);
  assert.ok(report.isWellFormed());
});

test('a round that only held discovery blockers shows each under its discovery number, and a round with neither is not recorded', () => {
  const history = new EarlierRequests<string>();
  const first = history.begin('a');
  first.blocked(1, [], []);
  first.blocked(2, [], [{ blocker: 3, finding: finding('held three') }]);
  const section = history.begin('a').section()!;
  assert.ok(!section.includes('round 1 blocking'));
  assert.match(section, /Request 1, round 2 blocking findings:\nnone\n/);

  assert.match(
    section,
    /Held unresolved by this round, numbered and cited as in request 1, round 1:\n```\n3\. plan\.md:1: held three/,
  );
});

test('another key sees nothing, and keep drops the rest', () => {
  const history = new EarlierRequests<string>();
  history.begin('a').blocked(1, [finding('on a')], []);
  assert.equal(history.begin('b').section(), undefined);
  assert.ok(history.begin('a').section()!.includes('on a'));
  history.keep('b');
  assert.equal(history.begin('a').section(), undefined);
});

test('clear drops every key and restarts the request numbers', () => {
  const history = new EarlierRequests<string>();
  history.begin('a').blocked(1, [finding('on a')], []);
  history.clear();
  const next = history.begin('a');
  assert.equal(next.section(), undefined);
  next.blocked(1, [finding('again')], []);
  assert.match(history.begin('a').section()!, /Request 1, round 1/);
});

test('the oldest rounds go once the rest would pass a reviewer input limit', () => {
  const history = new EarlierRequests<string>();
  const first = history.begin('a');
  const big = finding('x'.repeat(300_000));
  first.blocked(1, [big], []);
  first.blocked(2, [big], []);
  first.blocked(3, [finding('newest')], []);
  const section = history.begin('a').section()!;
  assert.ok(!section.includes('round 1 blocking'));
  assert.ok(section.includes('round 2 blocking'));
  assert.ok(section.includes('newest'));
});

test('the budget counts bytes, so a round of wide characters goes before the sum of its characters would', () => {
  const history = new EarlierRequests<string>();
  const first = history.begin('a');
  const wide = finding('漢'.repeat(100_000));

  for (const round of [1, 2, 3]) first.blocked(round, [wide], []);

  const section = history.begin('a').section()!;
  assert.ok(section.includes('round 3 blocking'));
  assert.ok(!section.includes('round 2 blocking'));
  assert.ok(Buffer.byteLength(section) <= 1_048_576);
});

test("another branch's rounds do not use a branch's budget", () => {
  const history = new EarlierRequests<string>();
  const big = finding('x'.repeat(300_000));
  history.begin('a').blocked(1, [big], []);
  history.begin('b').blocked(1, [big], []);
  assert.ok(history.begin('a').section()!.includes('round 1 blocking'));
  assert.ok(history.begin('b').section()!.includes('round 1 blocking'));
});

test('a round too large for any brief is skipped and keeps the earlier rounds', () => {
  const history = new EarlierRequests<string>();
  const first = history.begin('a');
  first.blocked(1, [finding('small')], []);
  first.blocked(2, [finding('x'.repeat(600_000))], []);
  const section = history.begin('a').section()!;
  assert.ok(section.includes('round 1 blocking'));
  assert.ok(!section.includes('round 2 blocking'));
});
