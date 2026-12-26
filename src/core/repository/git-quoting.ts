const escapes: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
};

/** the bytes the text between a pair of Git's double quotes stands for, as Git quotes a path it calls unusual. */
export function quotedBytes(body: string): Buffer {
  return Buffer.concat(
    [...body.matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)].map(
      ([part, octal, char]) =>
        octal
          ? Buffer.from([parseInt(octal, 8)])
          : char
            ? Buffer.from([escapes[char] ?? char.charCodeAt(0)])
            : Buffer.from(part),
    ),
  );
}
