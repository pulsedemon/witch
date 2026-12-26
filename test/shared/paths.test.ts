import assert from 'node:assert/strict';
import { test } from 'vitest';
import { shownPath, within } from '../../src/paths.js';
import { oneLine } from '../../src/ui/links.js';

test('within holds for a path itself and the paths under it', () => {
  assert.equal(within('/a/b', '/a/b'), true);
  assert.equal(within('/a/b/c', '/a/b'), true);
  assert.equal(within('/a', '/a/b'), false);
});

test('within rejects a sibling that shares a name prefix', () => {
  assert.equal(within('/a/bc', '/a/b'), false);
});

test('within holds for every path under the filesystem root', () => {
  assert.equal(within('/a', '/'), true);
});

test('shownPath leaves UTF-8 text as it is', () => {
  assert.equal(shownPath(Buffer.from('a bé\u{fffd}')), 'a bé\u{fffd}');
});

test('shownPath spells a backslash in a UTF-8 path, so a name that reads \\xff differs from the byte', () => {
  assert.equal(shownPath(Buffer.from('a\\xff')), 'a\\x5cxff');

  assert.notEqual(
    shownPath(Buffer.from('a\\xff')),
    shownPath(Buffer.from([0x61, 0xff])),
  );
});

test('shownPath spells a space at either end or beside another space, which oneLine would merge', () => {
  assert.equal(shownPath(Buffer.from(' a  b c ')), '\\x20a\\x20\\x20b c\\x20');

  assert.equal(
    shownPath(Buffer.from([0x61, 0xff, 0x20, 0x20, 0x62])),
    'a\\xff\\x20\\x20b',
  );
});

test('shownPath spells a control character and whitespace other than a space in a UTF-8 path as their bytes', () => {
  assert.equal(
    shownPath(Buffer.from('a\tb\r\nc\u0001d')),
    'a\\x09b\\x0d\\x0ac\\x01d',
  );

  assert.equal(
    shownPath(Buffer.from('a\u00a0b\u2003c\u0085d\u2062e')),
    'a\\xc2\\xa0b\\xe2\\x80\\x83c\\xc2\\x85d\\xe2\\x81\\xa2e',
  );

  assert.equal(shownPath(Buffer.from('a \tb')), 'a \\x09b');
});

test('oneLine leaves a shown path as it is, so no two names read alike on one line', () => {
  const names = [
    Buffer.from('a b'),
    Buffer.from('a  b'),
    Buffer.from(' a '),
    Buffer.from('a\tb'),
    Buffer.from('a\nb'),
    Buffer.from('a \tb'),
    Buffer.from('a\u00a0b'),
    Buffer.from('a\u3000b'),
    Buffer.from('a\u0001b'),
    Buffer.from('a\u001b[31mb'),
    Buffer.from('a\u2062b'),
    Buffer.from('ab'),
    Buffer.from([0x61, 0x20, 0x20, 0xff]),
    Buffer.from([0x61, 0xff, 0x20, 0x62]),
  ];

  const shown = names.map(shownPath);

  for (const text of shown) assert.equal(oneLine(text), text);

  assert.equal(new Set(shown).size, names.length);
});

test('shownPath spells each byte of a path that is not UTF-8 outside printable ASCII, and each backslash, as hex', () => {
  assert.equal(
    shownPath(Buffer.from([0x61, 0x20, 0x5c, 0xc3, 0xa9, 0xff, 0x7e, 0x7f])),
    'a \\x5c\\xc3\\xa9\\xff~\\x7f',
  );
});
