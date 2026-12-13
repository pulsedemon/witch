/** an inline link's optional title, in double or single quotes or parentheses, which may escape its delimiter. */
const linkTitle = String.raw`(?:\s+(?:"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|\((?:[^()\\]|\\[^])*\)))?`;
const punctuation = /[!-/:-@[-`{-~]/.source;
const bareCharacter = String.raw`(?:\\(?:${punctuation}|(?!${punctuation}))|[^()\x00-\x20\x7f\\])`;

// CommonMark allows a nesting limit of three balanced pairs
const bareDestination = [1, 2, 3].reduce(
  (inner) => String.raw`(?:${bareCharacter}|\(${inner}\))*`,
  `${bareCharacter}*`,
);

const angleDestination = String.raw`<(?:\\[<>\\]|\\(?![<>\\])|[^<>\\\r\n])*>`;
const destination = String.raw`(${angleDestination}|(?!<)${bareDestination})`;
const linkSuffix = String.raw`\]\(\s*${destination}${linkTitle}\s*\)`;
// a label may hold one level of balanced brackets
const labelText = String.raw`(?:\\[^]|[^[\]\\]|\[(?:\\[^]|[^[\]\\])*\])*`;

export const linkDefinition = new RegExp(
  String.raw`^ {0,3}\[(${labelText})\]:\s*(?=\S)${destination}${linkTitle}[ \t]*(?=\r?(?:\n|$))`,
);

export const linkEscape = new RegExp(String.raw`\\(${punctuation})`, 'g');

/** CommonMark matches reference labels case-insensitively with whitespace collapsed. */
export function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** maps each label opener to its matching closer, including labels nested inside images. */
export function labelEnds(text: string) {
  const stack: number[] = [];
  const ends = new Map<number, number>();

  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') stack.push(i);
    else if (text[i] === ']' && stack.length) ends.set(stack.pop()!, i);
  }

  return ends;
}

export const inlineSuffix = () => new RegExp(linkSuffix, 'dy');
