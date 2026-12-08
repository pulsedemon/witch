import assert from 'node:assert/strict';
import { createElement } from 'react';
import { test } from 'vitest';
import { App } from '../../src/ui/App.js';
import { sidebarWidth } from '../../src/ui/status/sidebar-layout.js';
import { fake, show } from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';

const badge = 'UPDATE AVAILABLE';

/** a build watch the test flips. */
function build(available: boolean) {
  const listeners = new Set<() => void>();

  return {
    snapshot: available,
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    set(next: boolean) {
      this.snapshot = next;

      for (const listener of listeners) listener();
    },
  };
}

function render(columns: number, watch?: ReturnType<typeof build>) {
  const { app } = fake({});

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      ...(watch ? { build: watch } : {}),
    }),
    columns,
  );

  return { ui, top: () => ui.text().split('\n')[0]! };
}

/** the top row's status as drawn with no badge, at a width that fits it. */
async function status() {
  const { ui, top } = render(100);
  await until('the top row', () => top().trim() !== '');
  const text = top().trimEnd();
  ui.unmount();

  return text;
}

test('a newer build ends the top row with the badge one column inside the main column edge, with or without the sidebar', async () => {
  for (const [columns, main] of [
    [100, 100],
    [140, 140 - sidebarWidth],
  ] as const) {
    const { ui, top } = render(columns, build(true));

    try {
      await until('the badge', () => top().includes(badge));
      assert.equal(top().indexOf(badge) + badge.length, main - 1);
      assert.match(top(), /^ \S/);
      assert.ok(top().startsWith(await status()));
    } finally {
      ui.unmount();
    }
  }
});

test('no newer build, or no watch, leaves the top row as it was', async () => {
  const expected = await status();

  for (const watch of [build(false), undefined]) {
    const { ui, top } = render(100, watch);

    try {
      await until('the top row', () => top().trim() !== '');
      assert.equal(top().trimEnd(), expected);
    } finally {
      ui.unmount();
    }
  }
});

test('a build published while the session runs redraws the top row with the badge', async () => {
  const watch = build(false);
  const { ui, top } = render(100, watch);

  try {
    await until('the top row', () => top().trim() !== '');
    assert.ok(!top().includes(badge));
    watch.set(true);
    await until('the badge', () => top().includes(badge));
  } finally {
    ui.unmount();
  }
});

test('a main column too narrow for its padding, the status, a space and the badge leaves the status whole and omits the badge', async () => {
  // the drawn status already holds the left padding column
  const text = await status();
  const fits = text.length + 1 + badge.length + 1;

  for (const [columns, shown] of [
    [fits, true],
    [fits - 1, false],
  ] as const) {
    const { ui, top } = render(columns, build(true));

    try {
      await until('the top row', () => top().trim() !== '');
      assert.equal(top().includes(badge), shown, `${columns} columns`);
      assert.ok(top().startsWith(text), `${columns} columns`);
    } finally {
      ui.unmount();
    }
  }
});
