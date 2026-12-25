import { useEffect, useState } from 'react';

/** steps a second for previews and spell casts. */
export const tickRate = 20;
export const tickMs = 1000 / tickRate;
/** the pentacle's steps a second; the spinner takes every other one so both draw on the same frames. */
export const turnRate = 15;
const listeners = new Map<(now: number) => void, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
let held = false;
// whole milliseconds times a rate stay exact, so a step boundary never floors to the step before it
const stepAt = (now: number, rate: number) => Math.floor((now * rate) / 1000);

function notify(now: number) {
  for (const listener of listeners.keys()) listener(now);
}

/**
 * sets the one timer for the fastest clock's next step. slower clocks read theirs on its wakes, so they add no frames of
 * their own.
 */
function arm(now: number) {
  if (!listeners.size || held) return;

  const rate = Math.max(...listeners.values());
  // notifying took time, so the delay counts from a fresh read; a clock set back meanwhile counts the step from it
  const later = Date.now();

  const deadline = Math.ceil(
    ((stepAt(Math.min(now, later), rate) + 1) * 1000) / rate,
  );

  timer = setTimeout(() => {
    timer = undefined;
    const now = Date.now();
    notify(now);
    arm(now);
  }, deadline - later);
}

/**
 * realigns the timer after a clock joins or leaves. every clock reads its step first, so one the old timer's grid
 * passed over still gets it; a clock whose step is unchanged keeps its existing state.
 */
function rearm() {
  const now = Date.now();
  clearTimeout(timer);
  timer = undefined;

  if (held) return;

  notify(now);
  arm(now);
}

/** a pane the terminal reports hidden holds every animation on its frame, since nobody sees the frames it would pay for. */
export function holdAnimations(hold: boolean): void {
  if (hold === held) return;

  held = hold;
  clearTimeout(timer);
  timer = undefined;

  if (hold) return;

  const now = Date.now();
  notify(now);
  arm(now);
}

function subscribe(listener: (now: number) => void, rate: number) {
  listeners.set(listener, rate);
  rearm();

  return () => {
    listeners.delete(listener);
    rearm();
  };
}

/**
 * steps since the epoch at `rate` a second. animations share one timer so their updates can batch before Ink's frame cap.
 * renders read the time as bare arithmetic, since the React Compiler caches a helper call by its arguments.
 */
export function useTick(rate: number, active = true): number {
  const [clock, setClock] = useState(() => ({
    rate,
    active,
    step: Math.floor((Date.now() * rate) / 1000),
  }));

  let step = clock.step;

  if (clock.rate !== rate || clock.active !== active) {
    step = Math.floor((Date.now() * rate) / 1000);
    setClock({ rate, active, step });
  }

  useEffect(() => {
    if (!active) return;

    const read = (now: number) => {
      const step = stepAt(now, rate);

      setClock((previous) =>
        previous.rate !== rate ||
        previous.active !== active ||
        previous.step === step
          ? previous
          : { ...previous, step },
      );
    };

    read(Date.now());

    return subscribe(read, rate);
  }, [rate, active]);

  return active ? step : Math.floor((Date.now() * rate) / 1000);
}
