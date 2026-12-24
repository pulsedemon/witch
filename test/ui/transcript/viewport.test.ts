import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  scrollTarget,
  transcriptViewport,
} from '../../../src/ui/transcript/viewport.js';

/** 20 rows whose file header is row 9, body rows 10 to 15 and next file's header row 17, body row 18. */
function view(
  top: number | null,
  {
    freeRows = 5,
    minimumRows = 2,
    clearedAt = undefined as number | undefined,
  } = {},
) {
  return transcriptViewport({
    anchor: top === null ? null : { item: 'item', line: top, offset: 0 },
    read: { conversation: 'c', items: [] },
    conversation: 'c',
    items: [],
    queue: 0,
    freeRows,
    minimumRows,
    transcript: {
      lines: Array.from({ length: 20 }, () => ''),
      rowOf: (anchor) => anchor.line,
      stickyHeader: (row) =>
        row >= 10 && row <= 15 ? 'A' : row === 18 ? 'B' : undefined,
    },
    clearedAt,
  });
}

test('the header row never takes the transcript below its reserved rows', () => {
  assert.deepEqual([view(12).header, view(12).height], ['A', 4]);

  assert.deepEqual(
    [view(12, { freeRows: 2 }).header, view(12, { freeRows: 2 }).height],
    [undefined, 2],
  );

  const archived = view(12, { freeRows: 3, clearedAt: 19 });

  assert.deepEqual(
    [archived.pinned, archived.header, archived.height],
    [true, undefined, 2],
  );
});

test('the bottom frame reaches the last row without pinning a header above a separator', () => {
  // the plain bottom top, 15, is the first file's last body row, whose frame with its header ends on row 18
  const bottom = view(null);
  assert.equal(bottom.followTop, 16);
  assert.equal(bottom.top, 16);
  assert.equal(bottom.header, undefined);
  assert.ok(bottom.top + bottom.height >= 20);
});

test('scrolling skips no row when the destination pins or drops a header', () => {
  // rows 5 to 9 show, so the next page starts on row 10 under its header
  assert.equal(scrollTarget(view(5), 1, true), 10);
  // from the separator, row 11 under a header would end on row 14 and skip 15
  assert.equal(scrollTarget(view(16), -1, true), 12);
  // rows 9 to 13 show; one row down must reveal 14 though the header takes a row
  assert.equal(scrollTarget(view(9), 1), 11);
  assert.equal(scrollTarget(view(11), -1), 10);
});
