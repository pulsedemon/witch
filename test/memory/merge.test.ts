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

test('line endings and a missing final newline pass through', () => {
  assert.equal(
    mergeIndex('a\r\nb\r\nc', 'a\r\nB\r\nc', 'a\r\nb\r\nC'),
    'a\r\nB\r\nC',
  );
});
