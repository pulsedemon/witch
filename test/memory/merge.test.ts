import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mergeIndex } from '../../src/memory/merge.js';

const base = '# Index\n- one\n- two\n- three\n';

test('a change only one side made takes that side', () => {
  assert.equal(
    mergeIndex(base, base, '# Index\n- one\n- 2\n- three\n'),
    '# Index\n- one\n- 2\n- three\n',
  );

  assert.equal(
    mergeIndex(base, '# Index\n- one\n- three\n', base),
    '# Index\n- one\n- three\n',
  );
});

test('changes to neighboring lines and an insertion beside a reworded line all apply', () => {
  assert.equal(
    mergeIndex(
      base,
      '# Index\n- one\n- 2\n- three\n- four\n',
      '# Index\n- one\n- two\n- 3\n',
    ),
    '# Index\n- one\n- 2\n- 3\n- four\n',
  );

  assert.equal(
    mergeIndex(
      base,
      '# Index\n- one\n- new\n- two\n- three\n',
      '# Index\n- one\n- 2\n- three\n',
    ),
    '# Index\n- one\n- new\n- 2\n- three\n',
  );
});

test('the same change on both sides applies once', () => {
  const changed = '# Index\n- one\n- 2\n- three\n';
  assert.equal(mergeIndex(base, changed, changed), changed);
});

test('lines both sides insert at one place are all kept, accepted first and a shared line once', () => {
  assert.equal(
    mergeIndex(
      base,
      `${base}- accepted\n- shared\n`,
      `${base}- shared\n- mine\n`,
    ),
    `${base}- accepted\n- shared\n- mine\n`,
  );
});

test('two new indexes merge as insertions into an empty base', () => {
  assert.equal(
    mergeIndex(undefined, '# Index\n- accepted\n', '# Index\n- mine\n'),
    '# Index\n- accepted\n- mine\n',
  );
});

test('a line both sides changed differently is a conflict, which keep mine settles without dropping their other changes', () => {
  const accepted = '# Index\n- one\n- 2 accepted\n- three\n- four\n';
  const mine = '# Index\n- one\n- 2 mine\n- 3\n';
  assert.equal(mergeIndex(base, accepted, mine), undefined);

  assert.equal(
    mergeIndex(base, accepted, mine, true),
    '# Index\n- one\n- 2 mine\n- 3\n- four\n',
  );

  assert.equal(
    mergeIndex(base, '# Index\n- one\n- three\n', mine),
    undefined,
    'a removal against a rewording conflicts too',
  );
});

test('a line both sides removed stays removed beside the other changes of either side', () => {
  assert.equal(
    mergeIndex(
      base,
      '# Index\n- one\n- three\n- four\n',
      '# Index\n- one\n- 3\n',
    ),
    '# Index\n- one\n- 3\n- four\n',
  );

  assert.equal(
    mergeIndex(base, '# Index\n- three\n', '# Index\n- one\n'),
    '# Index\n',
    'removals that overlap in part',
  );

  assert.equal(
    mergeIndex(base, '# Index\n- three\n', '# Index\n- one\n- 3\n'),
    '# Index\n- 3\n',
    'a removal that reaches past the change it overlaps',
  );
});

test('a removal yields only within the lines the other change removes beyond those it adds', () => {
  const reworded = '# Index\n- one\n- 3\n';
  assert.equal(mergeIndex(base, '# Index\n- one\n', reworded), undefined);
  assert.equal(mergeIndex(base, '# Index\n- one\n', reworded, true), reworded);
  const replaced = '# Index\n- x\n- y\n';

  assert.equal(
    mergeIndex(base, '# Index\n- two\n', replaced),
    undefined,
    'two removals share the one line a change spares',
  );

  assert.equal(mergeIndex(base, '# Index\n- two\n', replaced, true), replaced);
});

test('keep mine leaves an index the merge settles as merged', () => {
  assert.equal(
    mergeIndex(
      base,
      '# Index\n- one\n- 3\n',
      '# Index\n- one\n- three\n',
      true,
    ),
    '# Index\n- one\n- 3\n',
  );
});

test('keep mine takes mine only where the index still conflicts, beside an overlap the merge settles', () => {
  const five = '# Index\n- one\n- two\n- three\n- four\n- five\n';

  assert.equal(
    mergeIndex(
      five,
      '# Index\n- one\n- 3\n- four\n- 5 by theirs\n',
      '# Index\n- one\n- three\n- four\n- 5 by mine\n',
      true,
    ),
    '# Index\n- one\n- 3\n- four\n- 5 by mine\n',
  );
});

test('keep mine restores no line I removed inside a change of theirs it drops', () => {
  const mine = '# Index\n- two\n- 3\n';
  assert.equal(mergeIndex(base, '# Index\n- x\n- y\n', mine), undefined);
  assert.equal(mergeIndex(base, '# Index\n- x\n- y\n', mine, true), mine);
});

test("a change that removes more than it adds stands over the other side's removal, whichever line it reworded", () => {
  assert.equal(
    mergeIndex(base, '# Index\n- one\n- three\n', '# Index\n- one\n- 2\n'),
    '# Index\n- one\n- 2\n',
  );
});

test('an index with a long unchanged run merges, at an overlap the merge settles too', () => {
  const rest = Array.from({ length: 200_000 }, (_, line) => `- ${line}\n`).join(
    '',
  );

  assert.equal(
    mergeIndex(
      `- obsolete\n- old wording\n${rest}`,
      `- old wording\n${rest}`,
      `- new wording\n${rest}`,
    ),
    `- new wording\n${rest}`,
  );
});

test("a last line left without a line ending gets one when the other side's lines follow it", () => {
  assert.equal(
    mergeIndex(
      '# Index\n- obsolete\n- old wording\n',
      '# Index\n- old wording\n- appended\n',
      '# Index\n- new wording',
    ),
    '# Index\n- new wording\n- appended\n',
  );

  assert.equal(
    mergeIndex('a\r\nb\r\n', 'a\r\nb\r\nc\r\n', 'a\r\nB'),
    'a\r\nB\r\nc\r\n',
  );
});

test('line endings and a missing final newline pass through', () => {
  assert.equal(
    mergeIndex('a\r\nb\r\nc', 'a\r\nB\r\nc', 'a\r\nb\r\nC'),
    'a\r\nB\r\nC',
  );
});
