import assert from 'node:assert/strict';
import { act } from 'react';
import { vi } from 'vitest';
import { ENTER, show } from './ui.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

export type Terminal = ReturnType<typeof show>;

/** a frame can precede the effects that attach its input handlers and release timers. */
export const change = <T>(update: () => T) => act(async () => update());

export const mount = (...args: Parameters<typeof show>) =>
  change(() => show(...args));

export const write = (ui: Terminal, data: string) =>
  change(() => ui.stdin.write(data));

export const advance = (ms: number) =>
  act(() => vi.advanceTimersByTimeAsync(ms));

export async function openCommand(
  ui: Terminal,
  command: string,
  expected: string,
) {
  await write(ui, command);
  assert.ok(ui.text().includes(`┃ ${command}`), ui.text());
  await write(ui, ENTER);
  assert.ok(ui.text().includes(expected), ui.text());
}
