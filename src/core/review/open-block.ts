/**
 * where a block the range opens closes, when the range ends inside it. lexing starts at line 1 so string, comment and
 * regex state carries into the range; depth counts from the range's first line, ignoring closers of earlier blocks.
 */
export function openBlock(
  text: string,
  start: number,
  end: number,
  jsx: boolean,
): number | 'never' | undefined {
  let depth = 0;
  let line = 1;

  let state:
    | 'code'
    | 'line'
    | 'block'
    | 'regex'
    | "'"
    | '"'
    | '`'
    | 'tag'
    | 'attribute'
    | 'text' = 'code';

  let klass = false;
  // the last significant character and word in code, which decide whether a `/` starts a regex
  let previous = '';
  let word = '';
  let gap = false;
  // whether that character ends an `=>`, after which an expression starts
  let arrow = false;
  // a backslash before a line ending, LF or CRLF, continues a string onto the next line
  let continued = false;
  // a JSX attribute's quote, whether the tag closes an element, and the elements open in the current JSX tree
  let quote = '';
  let closing = false;
  let elements = 0;
  // every brace in code, and the count each open template interpolation or JSX expression started at, so its `}` returns
  let braces = 0;
  // `yield` names a variable only outside generators, so it divides only outside every function or in a body a
  // `function` keyword without `*` opens; any other body, such as a method's, may be a generator's
  const bodies: { braces: number; generator: boolean }[] = [];
  // each open `(`: whether it follows a control keyword, and after a `function` keyword whether it's a generator's
  const groups: { control: boolean; generator?: boolean }[] = [];
  let signature: 'function' | 'generator' | undefined;

  // after a non-control `)`, the body `{` it opens, directly or after a `:` return type at the same nesting
  let header:
    | { parens: number; braces: number; generator?: boolean; typed: boolean }
    | undefined;

  const returns: {
    braces: number;
    state: '`' | 'tag' | 'text';
    elements: number;
    closing: boolean;
  }[] = [];

  const expression = (from: '`' | 'tag' | 'text') => {
    returns.push({ braces, state: from, elements, closing });

    if (line >= start) depth++;

    state = 'code';
    // an expression starts where a `/` opens a regex
    previous = '{';
    word = '';
  };

  const operand = (index: number) =>
    previous === '' ||
    '(,=:[!&|?{};*%^~'.includes(previous) ||
    // unlike the second `+` of `i++`
    ((previous === '+' || previous === '-') &&
      text[before(text, index) - 1] !== previous) ||
    (previous === '>' && arrow) ||
    // in JSX they also end a tag or start a closing one
    (!jsx && (previous === '<' || previous === '>')) ||
    keyword.test(word) ||
    (word === 'yield' && bodies.at(-1)?.generator === true);

  const settled = () =>
    line < end ? false : depth === 0 ? (line === end ? 'ok' : line) : false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];

    if (char === '\n') {
      const done = settled();

      if (done === 'ok') return;

      if (done) return done;

      if (
        !continued &&
        (state === 'line' ||
          state === 'regex' ||
          state === "'" ||
          state === '"')
      )
        state = 'code';

      continued = false;
      klass = false;
      gap = true;
      line++;

      continue;
    }

    if (state === 'line') continue;

    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code';
        index++;
      }

      continue;
    }

    if (state === 'regex') {
      if (char === '\\') index++;
      else if (char === '[') klass = true;
      else if (char === ']') klass = false;
      else if (char === '/' && !klass) {
        state = 'code';
        previous = 'x';
      }

      continue;
    }

    if (state === 'attribute') {
      if (char === quote) state = 'tag';

      continue;
    }

    if (state === 'tag') {
      if (char === '"' || char === "'") {
        state = 'attribute';
        quote = char;
      } else if (char === '{') expression('tag');
      else if (char === '>') {
        if (closing) elements--;
        else if (text[before(text, index)] !== '/') elements++;

        if (elements > 0) state = 'text';
        else {
          state = 'code';
          previous = 'x';
          word = '';
        }
      }

      continue;
    }

    // JSX text holds no delimiters, only tags and expressions
    if (state === 'text') {
      if (char === '{') expression('text');
      else if (char === '<') {
        state = 'tag';
        closing = next === '/';
      }

      continue;
    }

    if (state !== 'code') {
      if (
        char === '\\' &&
        (next === '\n' || `${next}${text[index + 2]}` === '\r\n')
      ) {
        continued = true;

        if (next === '\r') index++;
      } else if (char === '\\') index++;
      else if (state === '`' && char === '$' && next === '{') {
        expression('`');
        index++;
      } else if (char === state) {
        state = 'code';
        previous = 'x';
      }

      continue;
    }

    if (char === '}' && returns.at(-1)?.braces === braces) {
      ({ state, elements, closing } = returns.pop()!);

      if (line >= start && depth > 0) depth--;

      continue;
    }

    if (char === '/' && next === '/') {
      state = 'line';

      continue;
    }

    if (char === '/' && next === '*') {
      state = 'block';
      index++;

      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      state = char;
      word = '';

      continue;
    }

    if (
      jsx &&
      char === '<' &&
      operand(index) &&
      ((element.lastIndex = index), element.test(text))
    ) {
      state = 'tag';
      closing = false;
      elements = 0;

      continue;
    }

    if (char === '/' && !(jsx && next === '>') && operand(index)) {
      state = 'regex';
      word = '';
      klass = false;

      continue;
    }

    if (/\s/.test(char)) {
      gap = true;

      continue;
    }

    if (word === 'function' && (gap || !/[\w$]/.test(char)))
      signature = 'function';

    if (char === '*' && signature === 'function') signature = 'generator';
    else if (char === '(') {
      groups.push({
        control: control.test(word),
        generator:
          signature === undefined ? undefined : signature === 'generator',
      });

      signature = undefined;
    } else if (!/[\w$]/.test(char)) signature = undefined;

    if (header && (braces < header.braces || groups.length < header.parens))
      header = undefined;
    else if (
      header &&
      braces === header.braces &&
      groups.length === header.parens
    ) {
      // a `{` after a type operator opens a type literal in the return type
      if (char === '{' && !(header.typed && ':|&<,[?'.includes(previous))) {
        bodies.push({ braces, generator: header.generator !== false });
        header = undefined;
      } else if (char === ':') header.typed = true;
      else if (char !== '{' && (!header.typed || char === ';'))
        header = undefined;
    }

    if (!/[\w$]/.test(char)) word = '';
    else if (previous === '.') word = '.' + char;
    else if (!gap && /[\w$]/.test(previous)) word += char;
    else word = char;

    gap = false;
    arrow = previous === '=' && char === '>';
    previous = char;

    if (char === '{') braces++;
    else if (char === '}') {
      braces--;

      if (bodies.at(-1)?.braces === braces) bodies.pop();
    } else if (char === ')') {
      const group = groups.pop();

      // a statement, which can open with a regex, follows a control keyword's head
      if (group?.control) previous = ';';
      else if (group)
        header = {
          parens: groups.length,
          braces,
          generator: group.generator,
          typed: false,
        };
    }

    if (line < start) continue;

    if (char === '{' || char === '(' || char === '[') depth++;
    else if ((char === '}' || char === ')' || char === ']') && depth > 0)
      depth--;
  }

  const done = settled();

  if (done === 'ok') return;

  return done || 'never';
}

/** a tag opening an element or fragment, unlike a `<T,>`, `<T = U>` or `<T extends U>` type parameter list. */
const element =
  /<(?:>|[\p{ID_Start}_$](?![\p{ID_Continue}$]*\s*(?:,|=|extends\s)))/uy;

/** a keyword an operand follows, so a `/` after it starts a regex. */
const keyword =
  /^(?:return|throw|typeof|void|delete|case|in|instanceof|else|do)$/;

/** a keyword whose parenthesized head a block follows, unlike a function's parameter list. */
const control = /^(?:if|for|while|switch|catch|with)$/;

/** the index of the last non-space character before `index`. */
function before(text: string, index: number): number {
  let at = index - 1;

  while (at >= 0 && /\s/.test(text[at]!)) at--;

  return at;
}
