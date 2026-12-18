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

  for (const name of ['πin', '𐐀in', '\\u{62}in'])
    assert.equal(
      openBlock(`const r = ${name} / total(\n  1);\n`, 1, 1, true),
      2,
      name,
    );
});

test('a slash starts a regex after an increment and a plus, and in a for-of head', () => {
  assert.equal(
    openBlock('let k = x+++/[{]/.source;\nf(\n  1);\n', 1, 2, true),
    3,
  );

  assert.equal(
    openBlock('for (const x of /[{]/.source) {\n  f(x);\n}\n', 1, 3, true),
    undefined,
  );

  for (const binding of ['const of', '(x)'])
    assert.equal(
      openBlock(`for (${binding} of /[{]/.source) {\n  f(x);\n}\n`, 1, 3, true),
      undefined,
      binding,
    );

  // a variable named `of`, after the loop's own `of` or in a classic loop, divides
  assert.equal(
    openBlock('for (const n of of / total(\n  1)\n) {}\n', 1, 1, true),
    3,
  );

  for (const head of ['let n = of', '; typeof of'])
    assert.equal(
      openBlock(`for (${head} / total(\n  1,\n  2)\n; ; ) {}\n`, 1, 2, true),
      4,
      head,
    );
});

test('a hashbang and a line comment ended by U+2028 or a bare CR hide no code', () => {
  assert.equal(openBlock('#!/usr/bin/env node (\nf(\n  1);\n', 1, 2, true), 3);
  assert.equal(openBlock('let a = 1; // note\u2028f(\n  1);\n', 1, 1, true), 2);

  assert.equal(
    openBlock('let k = x// note\u2028in /[{]/;\nf(\n  1);\n', 1, 2, true),
    3,
  );

  assert.equal(openBlock('#! node\rf(\n  1,\n  2\n)\n', 1, 2, true), 4);
});

test('a range past its end closes where its block does, though another opens on that line', () => {
  assert.equal(
    openBlock(
      'function first() {\n  a();\n} function next() {\n  b();\n}\n',
      1,
      2,
      true,
    ),
    3,
  );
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

  // a method's body can start on the next line
  assert.equal(
    openBlock(
      'function* g() {\n  const o = {\n    ratio(yield)\n    {\n      return yield / total(\n        1);\n    },\n  };\n}\n',
      5,
      5,
      true,
    ),
    6,
  );

  // an object after a conditional's `:` holds methods too
  assert.equal(
    openBlock(
      'function* g(flag) {\n  const o = flag ? null : {\n    ratio(yield) {\n      return yield / total(\n        1);\n    },\n  };\n}\n',
      4,
      4,
      true,
    ),
    5,
  );

  // a generator method can be named `function`
  assert.equal(
    openBlock(
      'const o = {\n  *function() {\n    yield /[{]/;\n  },\n};\n',
      2,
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
    'Generator<RegExp, { if(): void }>',
  ])
    assert.equal(
      openBlock(`function* g(): ${type} {\n  yield /[{]/;\n}\n`, 1, 2, false),
      3,
      type,
    );
});

test('a for-await loop and a block after a call keep the generator they sit in', () => {
  assert.equal(
    openBlock(
      'async function* g(xs) {\n  for await (const x of xs) {\n    yield /[({]/.test(x);\n  }\n}\n',
      2,
      3,
      true,
    ),
    4,
  );

  assert.equal(
    openBlock(
      'async function* g(xs) {\n  for/**/await (const x of xs) {\n    yield /[({]/.test(x);\n  }\n}\n',
      2,
      3,
      true,
    ),
    4,
  );

  assert.equal(
    openBlock(
      'function* g() {\n  f()\n  {\n    yield /[{]/;\n  }\n}\n',
      3,
      4,
      true,
    ),
    5,
  );

  // a label's brace opens a block, and a property named `class` opens nothing after it
  for (const before of ['outer: {\n', 'const o = { class: 1 };\n{\n']) {
    const block = before.split('\n').length + 2;

    assert.equal(
      openBlock(
        `function* g() {\n${before}f()\n{\nyield /[{]/;\n}\n}\n}\n`,
        block,
        block + 1,
        true,
      ),
      block + 2,
      before,
    );
  }
});

test("a call's ternary colon is no return type", () => {
  assert.equal(
    openBlock(
      'function* g(c) {\n  const v = c ? f() : 0\n  {\n    yield /[{]/;\n  }\n}\n',
      3,
      4,
      true,
    ),
    5,
  );
});

test("a method's return type in a generator's class doesn't take the generator's blocks", () => {
  assert.equal(
    openBlock(
      'function* g() {\n  class A {\n    m(): { a: 1 } {\n      return 1;\n    }\n  }\n  if (x) {\n    yield /[{]/;\n  }\n}\n',
      7,
      8,
      false,
    ),
    9,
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

  assert.equal(
    openBlock(
      'const e = <Box extends="button"> ( </Box>;\nf(\n  1);\n',
      1,
      2,
      true,
    ),
    3,
  );

  for (const attribute of ['extends', 'extends-mode="button"'])
    assert.equal(
      openBlock(
        `const e = <Box ${attribute}> ( </Box>;\nf(\n  1);\n`,
        1,
        2,
        true,
      ),
      3,
      attribute,
    );

  assert.equal(
    openBlock(
      'const f = <T extends /* c */ object>(x: T) => x;\nconst z = f(\n  1);\n',
      1,
      2,
      true,
    ),
    3,
  );
});
