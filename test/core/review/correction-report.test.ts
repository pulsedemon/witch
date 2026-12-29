import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { test } from 'vitest';
import {
  correctionReply,
  prepareCorrection,
} from '../../../src/core/review/correction-report.js';
import { correctionPrompt } from '../../../src/core/review/review.js';
import { scratch } from '../../fixtures/scratch.js';

const instruction = 'Witch review: correct the findings.';

test('a multibyte report stays inline at 16 KiB and moves to a private file one byte later', async (t) => {
  const directory = await scratch('correction-boundary-');
  const report = 'é'.repeat(8192);

  const input = {
    instruction,
    report,
    check: async () => true,
    continues: true,
  };

  const inline = await prepareCorrection(input, directory, t.signal);
  assert.equal(inline.correction.report, report);
  assert.equal(inline.correction.instruction, instruction);
  assert.equal(inline.receipt, undefined);
  assert.deepEqual(await readdir(directory), []);

  const { correction, receipt } = await prepareCorrection(
    { ...input, report: report + '!' },
    directory,
    t.signal,
  );

  const locator = JSON.parse(correction.report);
  assert.equal(dirname(locator.path), directory);
  assert.equal((await stat(locator.path)).mode & 0o777, 0o600);
  assert.equal(await readFile(locator.path, 'utf8'), `${receipt}\n${report}!`);
  assert.equal(correction.check, input.check);
  assert.equal(correction.continues, true);
  assert.ok(correction.instruction.endsWith(instruction));
  assert.ok(!correction.instruction.includes(directory));
});

test('the original patch and comparisons survive together without entering the prompt or locator', async (t) => {
  const directory = await scratch('correction-evidence-');
  const patch = 'patch\n```\n'.padEnd(524288, 'p');
  const comparisons = 'comparison\n'.padEnd(524288, 'c');
  const report = [patch, comparisons].join('\n');

  const current = correctionPrompt({
    targets: ['plan.md'],
    findings: [],
    outgoingPatch: patch,
    mechanicalDiff: 'mechanical edit\n',
  });

  assert.ok(current.report.includes(patch));
  assert.ok(current.report.includes('mechanical edit\n'));
  assert.match(current.report, /Outgoing patch has no final newline/);

  for (const original of [{ instruction, report }, current]) {
    const { correction, receipt } = await prepareCorrection(
      original,
      directory,
      t.signal,
    );

    assert.ok(receipt);
    assert.ok(Buffer.byteLength(correction.report) <= 16384);

    for (const field of [correction.report, correction.instruction]) {
      assert.ok(!field.includes(receipt));
      assert.doesNotMatch(field, /p{80}|c{80}|mechanical edit/);
    }

    const locator = JSON.parse(correction.report);
    const bytes = Buffer.from(`${receipt}\n${original.report}`);
    assert.equal(locator.bytes, bytes.length);

    assert.equal(
      locator.sha256,
      createHash('sha256').update(bytes).digest('hex'),
    );

    assert.deepEqual(await readFile(locator.path), bytes);
  }
});

test('an unencodable report or oversized locator stops before writing', async (t) => {
  const directory = await scratch('correction-invalid-');
  const report = 'x'.repeat(16385);

  await assert.rejects(
    prepareCorrection(
      { instruction, report: report + '\ud800' },
      directory,
      t.signal,
    ),
    /UTF-8/,
  );

  await assert.rejects(
    prepareCorrection({ instruction, report }, directory + report, t.signal),
    /locator exceeds/,
  );

  assert.deepEqual(await readdir(directory), []);
});

test('only the exact first line acknowledges the file and the original reply survives', () => {
  const receipt = '704bd401-105a-41b6-aee8-c97cf13218d2';
  const line = 'Read ' + receipt;
  const reply = '```json\n{"declined":[]}\n```';
  assert.equal(correctionReply(line, receipt), '');

  for (const newline of ['\n', '\r\n'])
    assert.equal(correctionReply(line + newline + reply, receipt), reply);

  for (const wrong of [reply, 'Other\n' + line, line + '0', line + '\r'])
    assert.notEqual(typeof correctionReply(wrong, receipt), 'string');
});
