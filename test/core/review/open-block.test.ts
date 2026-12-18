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

test('a slash divides after an increment, even across a comment, after type arguments and after a word ending in a keyword', () => {
  assert.equal(openBlock('let q = i++ / f(\n  1);\n', 1, 1, true), 2);

  assert.equal(
    openBlock('let r = value++ /* note */ / total(\n  1);\n', 1, 1, true),
    2,
  );

  assert.equal(
    openBlock('const r = value<number> / divisor(\n  1);\n', 1, 1, false),
    2,
  );

  assert.equal(openBlock('const r = πin / total(\n  1);\n', 1, 1, true), 2);
});

test('a slash starts a regex after a division and before a `>` outside a tag', () => {
  assert.equal(
    openBlock('const n = a / /[{]/.source.length;\nf(\n  1);\n', 1, 2, true),
    3,
  );

  assert.equal(
    openBlock('function* g() {\n  yield />[{]/;\n}\n', 1, 2, true),
    3,
  );
});

test('a method reads yield by the star before its own name', () => {
  // generators: a method named like a control keyword, a private name, and one after a field without a semicolon
  for (const head of ['*if()', '*#walk()', 'field\n  *g()'])
    assert.equal(
      openBlock(
        `class A {\n  ${head} {\n    yield /[{]/;\n  }\n}\n`,
        head.split('\n').length + 1,
        head.split('\n').length + 2,
        true,
      ),
      head.split('\n').length + 3,
      head,
    );

  assert.equal(
    openBlock(
      'const o = {\n  ratio(yield) {\n    return yield / total(\n      1);\n  },\n};\n',
      3,
      3,
      true,
    ),
    4,
  );
});

test("a generator's return type keeps its header through parentheses, type arguments and type operators", () => {
  for (const type of [
    '() => void',
    '{ m(): void }',
    'Generator<RegExp, keyof { done: boolean }>',
    'Generator<RegExp, readonly { done: boolean }[]>',
    'keyof { done: boolean }',
  ])
    assert.equal(
      openBlock(`function* g(): ${type} {\n  yield /[{]/;\n}\n`, 1, 2, false),
      3,
      type,
    );
});

test("a control statement's head drops a call's pending return type", () => {
  assert.equal(
    openBlock(
      'function* g(c) {\n  const v = c ? f(x) : y\n  if (v) {\n    yield /[{]/;\n  }\n}\n',
      3,
      4,
      true,
    ),
    5,
  );
});

test('outside JSX a slash after an angle bracket starts a regex', () => {
  assert.equal(
    openBlock('const r = />[{]/;\nconst q = a < /[{]/.source;\n', 1, 2, false),
    undefined,
  );
});

test("a JSX element name can start with an underscore, and a type parameter's extends can meet a brace", () => {
  assert.equal(
    openBlock('const e = <_Box> ( </_Box>;\nf(\n  1);\n', 1, 2, true),
    3,
  );

  assert.equal(
    openBlock(
      'const f = <_T extends{}>(x: _T) => x;\nconst z = f(\n  1);\n',
      1,
      2,
      true,
    ),
    3,
  );
});
