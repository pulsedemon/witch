import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Preview } from '../../src/core/preview.js';
import { previewLayout } from '../../src/ui/preview-layout.js';

const status = new Preview().show({
  title: 'Tall',
  frames: [Array(20).fill('frame')],
});

const open = { status, minimized: false };
const minimized = { status, minimized: true };

test('the open pane leaves the requested body rows and never exceeds the document', () => {
  assert.deepEqual(previewLayout(15, 2, 80, open), {
    preview: 13,
    body: 2,
    frameRows: 12,
  });

  assert.deepEqual(previewLayout(15, 6, 80, open), {
    preview: 9,
    body: 6,
    frameRows: 8,
  });

  assert.deepEqual(previewLayout(30, 6, 80, open), {
    preview: 21,
    body: 9,
    frameRows: 20,
  });

  assert.deepEqual(previewLayout(15, 2, 80), {
    preview: 0,
    body: 15,
    frameRows: 0,
  });
});

test('minimize releases the frame rows and only offers restore where the pane can open', () => {
  assert.deepEqual(previewLayout(15, 6, 80, minimized), {
    preview: 1,
    body: 14,
    frameRows: 0,
  });

  for (const pane of [open, minimized])
    for (const height of [6, 7])
      assert.deepEqual(previewLayout(height, 6, 80, pane), {
        preview: 0,
        body: height,
        frameRows: 0,
      });
});

test('stacked buttons occupy both available rows without allocating a frame', () => {
  assert.deepEqual(previewLayout(2, 0, 1, minimized), {
    preview: 2,
    body: 0,
    frameRows: 0,
  });

  assert.deepEqual(previewLayout(2, 0, 1, open), {
    preview: 2,
    body: 0,
    frameRows: 1,
  });

  assert.deepEqual(previewLayout(2, 0, 2, minimized), {
    preview: 1,
    body: 1,
    frameRows: 0,
  });
});
