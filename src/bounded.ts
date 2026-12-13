/** cut to at most `limit` UTF-8 bytes, ellipsis included, without splitting a code point. */
export function bounded(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;

  let bytes = Buffer.byteLength('…');
  let prefix = '';

  for (const point of text) {
    bytes += Buffer.byteLength(point);

    if (bytes > limit) break;

    prefix += point;
  }

  return `${prefix}…`;
}
