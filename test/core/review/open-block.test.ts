import assert from 'node:assert/strict';
import { test } from 'vitest';
import { openBlock } from '../../../src/core/review/open-block.js';

test('a template interpolation or JSX expression the range opens must close inside it', () => {
  assert.equal(openBlock('const s = `${\n  1\n}`;\n', 1, 2, true), 3);
  assert.equal(openBlock('const e = <div>{\n  1\n}</div>;\n', 1, 2, true), 3);
});

test('a slash starts a regex after an arrow across a comment, a control head, an operand keyword or an operator', () => {
  assert.equal(
    openBlock('const f = () => /* c */ /[{]/;\nf(\n  1);\n', 1, 2, true),
    3,
  );

  assert.equal(
    openBlock(
      'if (x) /[{]/.test(y);\nthrow /[{]/;\nlet k = a + /[{]/.source * /[{]/.source;\n',
      1,
      3,
      true,
    ),
    undefined,
  );
});

test('a slash after the second plus of an increment divides', () => {
  assert.equal(openBlock('let q = i++ / f(\n  1);\n', 1, 1, true), 2);
});

test('outside JSX a slash after an angle bracket starts a regex', () => {
  assert.equal(
    openBlock('const r = />[{]/;\nconst q = a < /[{]/.source;\n', 1, 2, false),
    undefined,
  );
});

test('a JSX element name can start with an underscore', () => {
  assert.equal(
    openBlock('const e = <_Box> ( </_Box>;\nf(\n  1);\n', 1, 2, true),
    3,
  );
});
