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
  // the significant character before that word, a `*` when it names a generator method
  let lead = '';
  // the word before that one when only space separates them, as `for` before `await`
  let former = '';
  // whether that character ends an `=>`, after which an expression starts, or an `++` or `--`, after which one doesn't
  let arrow = false;
  let doubled = false;
  // a backslash before a line ending, LF or CRLF, continues a string onto the next line
  let continued = false;
  // a JSX attribute's quote, whether the tag closes an element, and the elements open in the current JSX tree
  let quote = '';
  let closing = false;
  let elements = 0;
  // every brace in code, and the count each open template interpolation or JSX expression started at, so its `}` returns
  let braces = 0;
  // `yield` names a variable only outside generators, so it divides only outside every function or in a function or
  // method body without a `*`; a body whose head isn't read, such as a computed method name's, may be a generator's
  const bodies: { braces: number; generator: boolean }[] = [];
  // each open `{`: whether it opens an object literal, where a word before `(` names a method rather than a call; a
  // class body needs no entry, since its strict code never names a variable `yield`
  const members: boolean[] = [];
  // each open `{`'s count of `?` still waiting for their `:`, which tells a conditional's `:` from a label's
  const questions: number[] = [0];
  // whether the last `:` closed a conditional
  let conditional = false;

  // each open `(`: whether it follows a control keyword or `for`, whether a generator's parameters follow it, and
  // whether it follows a plain word, which may be a call rather than a method
  const groups: {
    control: boolean;
    loop: boolean;
    // whether the loop's `of` or a `;` has passed, after which `of` is a variable
    separated?: boolean;
    generator?: boolean;
    call: boolean;
  }[] = [];

  let signature: 'function' | 'generator' | undefined;

  // after a non-control `)`, the body `{` it opens, directly or after a `:` return type at the same nesting, where
  // `<` counts open type arguments
  let header:
    | {
        parens: number;
        braces: number;
        call: boolean;
        generator?: boolean;
        typed: boolean;
        angles: number;
      }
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

  // the `of` between a for-of loop's binding and its iterable, not a variable named `of`
  const separator = () =>
    word === 'of' &&
    groups.at(-1)?.loop === true &&
    !groups.at(-1)!.separated &&
    (identifier.test(lead) || ')]}'.includes(lead)) &&
    !declaration.test(former) &&
    !keyword.test(former);

  const operand = () =>
    previous === '' ||
    '(,=:[!&|?{};*%^~/'.includes(previous) ||
    ((previous === '+' || previous === '-') && !doubled) ||
    (previous === '>' && arrow) ||
    // in JSX a `<` can start a closing tag
    (!jsx && previous === '<') ||
    keyword.test(word) ||
    separator() ||
    (word === 'yield' && bodies.at(-1)?.generator === true);

  const settled = () =>
    line < end ? false : depth === 0 ? (line === end ? 'ok' : line) : false;

  // a hashbang is a comment
  if (text.startsWith('#!')) state = 'line';

  for (let index = 0; index < text.length; index++) {
    let char = text[index]!;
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

    if (state === 'line') {
      // JavaScript also ends a line comment at these terminators, though citations count only LF lines
      if (
        char === '\u2028' ||
        char === '\u2029' ||
        (char === '\r' && next !== '\n')
      ) {
        state = 'code';
        gap = true;
      }

      continue;
    }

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

      if (depth === 0 && line > end) return line;

      continue;
    }

    if (char === '/' && next === '/') {
      state = 'line';

      continue;
    }

    if (char === '/' && next === '*') {
      state = 'block';
      gap = true;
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
      operand() &&
      ((element.lastIndex = index), element.test(text))
    ) {
      state = 'tag';
      closing = false;
      elements = 0;

      continue;
    }

    if (char === '/' && operand()) {
      state = 'regex';
      word = '';
      klass = false;

      continue;
    }

    if (/\s/.test(char)) {
      gap = true;

      continue;
    }

    // an escape is part of an identifier
    if (char === '\\' && next === 'u') {
      if (text[index + 2] !== '{') index += 5;
      else {
        const close = text.indexOf('}', index);
        index = close < 0 ? text.length : close;
      }

      char = '_';
    }

    const part = identifier.test(char);

    // after a `*`, `function` names a generator method
    if (word === 'function' && (gap || !part) && lead !== '*')
      signature = 'function';

    const member =
      char === '{' &&
      ((previous !== '' && '(,=[?'.includes(previous)) ||
        // a property's or a conditional's `:` opens an object, a label's a block
        (previous === ':' && (members.at(-1) === true || conditional)) ||
        word === 'return' ||
        word === 'yield');

    if (char === '*' && signature === 'function') signature = 'generator';
    else if (char === '(') {
      const method = /^[$_#\p{ID_Start}]/u.test(word);
      const loop = word === 'for' || (word === 'await' && former === 'for');

      const control =
        !(method && lead === '*') && (loop || controls.test(word));

      // a control head ends a pending call's ternary, though not a return type's method named like a keyword
      if (
        control &&
        header?.braces === braces &&
        header.parens === groups.length
      )
        header = undefined;

      groups.push({
        control,
        loop,
        generator:
          signature !== undefined
            ? signature === 'generator'
            : method && !control
              ? lead === '*'
              : undefined,
        call:
          signature === undefined &&
          method &&
          !control &&
          lead !== '*' &&
          !members.at(-1),
      });

      signature = undefined;
    } else if (!part) signature = undefined;

    if (header && (braces < header.braces || groups.length < header.parens))
      header = undefined;
    else if (
      header &&
      braces === header.braces &&
      groups.length === header.parens
    ) {
      // in a return type, a `{` in type arguments or after a type operator opens a type literal
      if (
        char === '{' &&
        !(
          header.typed &&
          (header.angles > 0 ||
            ':|&<,[?'.includes(previous) ||
            typeOperator.test(word))
        )
      ) {
        // a block after a call is a statement, not a method body
        if (!header.call)
          bodies.push({ braces, generator: header.generator !== false });

        header = undefined;
      } else if (char === ':' && !header.call) header.typed = true;
      else if (header.typed && char === '<') header.angles++;
      else if (header.typed && char === '>' && previous !== '=')
        header.angles = Math.max(0, header.angles - 1);
      else if (char !== '{' && (!header.typed || char === ';'))
        header = undefined;
    }

    if (!part) word = '';
    else if (!gap && identifier.test(previous)) word += char;
    else {
      if (separator()) groups.at(-1)!.separated = true;

      lead = previous;
      former = word;
      word = previous === '.' ? '.' + char : char;
    }

    // a conditional's `?`, unlike `?.` and `??`
    if (char === '?' && next !== '.' && next !== '?' && previous !== '?')
      questions[questions.length - 1]!++;
    else if (char === ':') {
      conditional = questions.at(-1)! > 0;

      if (conditional) questions[questions.length - 1]!--;
    } else if (char === ';') {
      questions[questions.length - 1] = 0;

      // a `;` in a loop's head makes it a classic loop
      if (groups.at(-1)?.loop) groups.at(-1)!.separated = true;
    }

    arrow = previous === '=' && char === '>';

    doubled =
      (char === '+' || char === '-') && previous === char && !gap && !doubled;

    gap = false;
    previous = char;

    if (char === '{') {
      braces++;
      members.push(member);
      questions.push(0);
    } else if (char === '}') {
      braces--;
      members.pop();

      if (questions.length > 1) questions.pop();

      if (bodies.at(-1)?.braces === braces) bodies.pop();
    } else if (char === ')') {
      const group = groups.pop();

      // a statement, which can open with a regex, follows a control keyword's head
      if (group?.control) previous = ';';
      // a `)` inside a return type leaves the signature's header pending
      else if (group && !header?.typed)
        header = {
          parens: groups.length,
          braces,
          call: group.call,
          generator: group.generator,
          typed: false,
          angles: 0,
        };
    }

    if (line < start) continue;

    if (char === '{' || char === '(' || char === '[') depth++;
    else if ((char === '}' || char === ')' || char === ']') && depth > 0) {
      depth--;

      // past the range, a block opened later on this line doesn't move the close
      if (depth === 0 && line > end) return line;
    }
  }

  const done = settled();

  if (done === 'ok') return;

  return done || 'never';
}

/** a tag opening an element or fragment, unlike a `<T,>`, `<T = U>` or `<T extends U>` type parameter list. */
const element =
  /<(?:>|[\p{ID_Start}_$](?![\p{ID_Continue}$]*(?:\s*[,=]|\s+extends(?![\p{ID_Continue}$:-]|\s*(?:[=>]|\/(?![/*]))))))/uy;

/** a character of a JavaScript identifier or private name. */
const identifier = /[$#\p{ID_Continue}\uD800-\uDFFF]/u;
/** a declaration keyword, after which a for-of loop's `of` is the binding's name. */
const declaration = /^(?:const|let|var|using)$/;
/** a type keyword an operand follows, so a `{` after it in a return type opens a type literal. */
const typeOperator = /^(?:keyof|typeof|extends|infer|is)$/;

/** a keyword an operand follows, so a `/` after it starts a regex. */
const keyword =
  /^(?:return|throw|typeof|void|delete|case|in|instanceof|else|do)$/;

/** a keyword whose parenthesized head a block follows, unlike a function's parameter list. */
const controls = /^(?:if|for|while|switch|catch|with)$/;

/** the index of the last non-space character before `index`. */
function before(text: string, index: number): number {
  let at = index - 1;

  while (at >= 0 && /\s/.test(text[at]!)) at--;

  return at;
}
