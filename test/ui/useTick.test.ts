import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { Box, Text } from 'ink';
import { test, vi } from 'vitest';
import { holdAnimations, turnRate, useTick } from '../../src/ui/useTick.js';
import { show } from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';

function Clock({ rate, active }: { rate: number; active: boolean }) {
  return createElement(
    Text,
    null,
    `${active ? '' : 'paused '}${rate}:${useTick(rate, active)}`,
  );
}

test('animation clocks share one timer, retain their cadence and resume at current time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_023);
  let update!: (active: [boolean, boolean]) => void;

  function Clocks() {
    const [active, setActive] = useState<[boolean, boolean]>([true, true]);
    update = setActive;

    return createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Clock, { rate: 20, active: active[0] }),
      createElement(Clock, { rate: 10, active: active[1] }),
    );
  }

  const ui = show(createElement(Clocks));

  try {
    await until('both initial clocks', () => ui.text() === '20:2000\n10:1000');
    assert.equal(vi.getTimerCount(), 1);
    vi.advanceTimersByTime(27);
    await until('the faster clock', () => ui.text() === '20:2001\n10:1000');
    vi.advanceTimersByTime(50);
    await until('both clocks advance', () => ui.text() === '20:2002\n10:1001');
    update([false, true]);

    await until(
      'the first consumer pauses',
      () => ui.text() === 'paused 20:2002\n10:1001',
    );

    assert.equal(vi.getTimerCount(), 1);
    vi.advanceTimersByTime(100);

    await until(
      'only the active clock advances',
      () => ui.text() === 'paused 20:2002\n10:1002',
    );

    update([false, false]);

    await until(
      'the last consumer stops the timer',
      () => vi.getTimerCount() === 0,
    );

    vi.advanceTimersByTime(5000);
    update([true, false]);

    await until('reactivation uses the current time', () =>
      ui.text().startsWith('20:2104\n'),
    );

    assert.equal(vi.getTimerCount(), 1);
  } finally {
    ui.unmount();
  }

  await until('unmount stops the timer', () => vi.getTimerCount() === 0);
});

test('a hidden pane holds every clock without a timer, and showing it again resumes at the current time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);
  const ui = show(createElement(Clock, { rate: 20, active: true }));
  let later: ReturnType<typeof show> | undefined;

  try {
    await until('the clock starts', () => ui.text() === '20:2000');
    holdAnimations(true);
    assert.equal(vi.getTimerCount(), 0);
    vi.advanceTimersByTime(500);
    assert.equal(ui.text(), '20:2000');
    later = show(createElement(Clock, { rate: 10, active: true }));

    await until(
      'a clock mounted while hidden',
      () => later!.text() === '10:1005',
    );

    assert.equal(vi.getTimerCount(), 0);
    holdAnimations(false);
    await until('the clock resumes', () => ui.text() === '20:2010');
    assert.equal(vi.getTimerCount(), 1);
  } finally {
    holdAnimations(false);
    later?.unmount();
    ui.unmount();
  }
});

test('the pentacle and its half-rate spinner wake the timer together, 15 times a second', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);

  const ui = show(
    createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Clock, { rate: turnRate, active: true }),
      createElement(Clock, { rate: turnRate / 2, active: true }),
    ),
  );

  try {
    await until('both clocks', () => ui.text() === '15:1500\n7.5:750');

    // a step that starts between milliseconds wakes on the next one
    for (const wake of [
      67, 134, 200, 267, 334, 400, 467, 534, 600, 667, 734, 800, 867, 934, 1000,
    ]) {
      vi.advanceTimersToNextTimer();
      assert.equal(Date.now() - 100_000, wake);
    }

    await until(
      'both clocks after a second',
      () => ui.text() === '15:1515\n7.5:757',
    );
  } finally {
    ui.unmount();
  }
});

test('a slower clock beside a 20 Hz one reads its steps on the faster wakes and adds none', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);

  const ui = show(
    createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Clock, { rate: 20, active: true }),
      createElement(Clock, { rate: turnRate, active: true }),
    ),
  );

  try {
    await until('both clocks', () => ui.text() === '20:2000\n15:1500');

    for (let wake = 1; wake <= 20; wake++) {
      vi.advanceTimersToNextTimer();
      assert.equal(Date.now() - 100_000, wake * 50);
    }

    await until(
      'both clocks after a second',
      () => ui.text() === '20:2020\n15:1515',
    );
  } finally {
    ui.unmount();
  }
});

test('a clock that stops hands the remaining slower clock its own next wake', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);
  let stop!: () => void;

  function Clocks() {
    const [fast, setFast] = useState(true);
    stop = () => setFast(false);

    return createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Clock, { rate: 20, active: fast }),
      createElement(Clock, { rate: turnRate, active: true }),
    );
  }

  const ui = show(createElement(Clocks));

  try {
    await until('both clocks', () => ui.text() === '20:2000\n15:1500');
    vi.advanceTimersByTime(60);
    await until('the faster clock', () => ui.text() === '20:2001\n15:1500');
    stop();

    await until(
      'the faster clock stops',
      () => ui.text() === 'paused 20:2001\n15:1500',
    );

    vi.advanceTimersToNextTimer();
    assert.equal(Date.now() - 100_000, 67);

    await until(
      'the slower clock steps',
      () => ui.text() === 'paused 20:2001\n15:1501',
    );
  } finally {
    ui.unmount();
  }
});

test('a faster clock that starts realigns the pending wake to its own steps', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);
  let start!: () => void;

  function Clocks() {
    const [fast, setFast] = useState(false);
    start = () => setFast(true);

    return createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Clock, { rate: 20, active: fast }),
      createElement(Clock, { rate: turnRate, active: true }),
    );
  }

  const ui = show(createElement(Clocks));

  try {
    await until(
      'the slower clock',
      () => ui.text() === 'paused 20:2000\n15:1500',
    );

    vi.advanceTimersByTime(51);
    start();
    await until('both clocks', () => ui.text() === '20:2001\n15:1500');
    vi.advanceTimersToNextTimer();
    assert.equal(Date.now() - 100_000, 100);

    await until(
      'both clocks step together',
      () => ui.text() === '20:2002\n15:1501',
    );
  } finally {
    ui.unmount();
  }
});

test('a faster clock that stops between wakes delivers the step the slower clock passed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);
  let stop!: () => void;

  function Clocks() {
    const [fast, setFast] = useState(true);
    stop = () => setFast(false);

    return createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Clock, { rate: 20, active: fast }),
      createElement(Clock, { rate: turnRate, active: true }),
    );
  }

  const ui = show(createElement(Clocks));

  try {
    await until('both clocks', () => ui.text() === '20:2000\n15:1500');
    vi.advanceTimersByTime(70);
    await until('the faster clock', () => ui.text() === '20:2001\n15:1500');
    stop();

    await until(
      'the slower clock takes the step it passed',
      () => ui.text() === 'paused 20:2001\n15:1501',
    );

    vi.advanceTimersToNextTimer();
    assert.equal(Date.now() - 100_000, 134);
  } finally {
    ui.unmount();
  }
});
