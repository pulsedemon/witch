import assert from 'node:assert/strict';
import { createElement } from 'react';
import { Box, Text } from 'ink';
import { test } from 'vitest';
import { Tooltip, TooltipLayer } from '../../src/ui/Tooltip.js';
import { settle, show } from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';

const long = 'a familiar identity much wider than its row';

/** a 20-column row at `left`, `top`, whose text is `text`. */
function row(text: string, left: number, top: number) {
  return createElement(
    Box,
    { position: 'absolute', left, top, width: 20 },
    createElement(Tooltip, {
      text,
      children: createElement(Text, { wrap: 'truncate-end' }, text),
    }),
  );
}

function mount(text: string, left: number, top: number, rows = 10) {
  return show(
    createElement(
      Box,
      { width: 60, height: rows },
      createElement(TooltipLayer, null, row(text, left, top)),
    ),
    60,
    rows,
  );
}

/** a pointer moving to a zero-based cell with no button held. */
const hover = (column: number, row: number) =>
  `\u001b[<35;${column + 1};${row + 1}M`;

const lines = (text: string) => text.split('\n');

test('hovering a truncated row shows its full text on the row below, and moving off clears it', async () => {
  const ui = mount(long, 2, 3);

  try {
    await until('row', () => lines(ui.text())[3]!.includes('a familiar'));
    ui.stdin.write(hover(5, 3));
    await until('tip', () => lines(ui.text())[4]!.includes(long));
    assert.equal(lines(ui.text())[4]!.indexOf(long), 3);
    ui.stdin.write(hover(40, 8));
    await until('cleared', () => !ui.text().includes(long));
  } finally {
    ui.unmount();
  }
});

test('hovering a row that fits shows no tip', async () => {
  const ui = mount('fits', 2, 3);

  try {
    await until('row', () => ui.text().includes('fits'));
    ui.stdin.write(hover(3, 3));
    await settle();
    assert.equal(ui.text().split('fits').length, 2);
    assert.equal(lines(ui.text())[4]!.trim(), '');
  } finally {
    ui.unmount();
  }
});

test('a tip near the right edge moves left to end inside the terminal', async () => {
  const ui = mount(long, 40, 3);

  try {
    await until('row', () => lines(ui.text())[3]!.includes('a familiar'));
    ui.stdin.write(hover(45, 3));
    await until('tip', () => lines(ui.text())[4]!.includes(long));
    // the bubble's one-cell padding takes the terminal's last column
    assert.equal(lines(ui.text())[4]!.indexOf(long) + long.length, 59);
  } finally {
    ui.unmount();
  }
});

test('a tip with no room below its row shows above it', async () => {
  const ui = mount(long, 2, 9);

  try {
    await until('row', () => lines(ui.text())[9]!.includes('a familiar'));
    ui.stdin.write(hover(5, 9));
    await until('tip', () => lines(ui.text())[8]!.includes(long));
  } finally {
    ui.unmount();
  }
});
