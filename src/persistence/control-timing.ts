import { performance } from 'node:perf_hooks';
import type { EventLoopUtilization } from 'node:perf_hooks';

/** an exchange whose reply lands this long after its request's write began is recorded: a third of a control window. */
export const slowExchange = 10_000;

/** a change in the inbox, a settled handler, or a timer: an answered request's expiry, a failed read's retry, the watched fallback or the unwatched poll. */
export type PassCause = 'change' | 'settled' | 'timer';

export interface Pass {
  cause: PassCause;
  /** when the pass was first asked for, which a pass still running delays. */
  requested: number;
  started: number;
  listed?: number;
  ended?: number;
  loop: LoopSample;
}

interface LoopSample {
  at: number;
  utilization: EventLoopUtilization;
}

/** a host's steps for one request, in `Date.now()` time. */
export interface Exchange {
  created: number;
  pass: Pass;
  /** the pass before the listing one, which can hold a request written while it ran. */
  previous?: Pass;
  checked: number;
  read: number;
  handled?: number;
  settled?: number;
  written?: number;
  synced?: number;
  loop: LoopSample;
}

/** one slow or expired exchange; step times are ms after its request's write began, and a step it never reached is absent. */
export interface ControlTiming {
  action: string;
  version: number;
  outcome: 'replied' | 'expired';
  pass: {
    cause: PassCause;
    requested: number;
    started: number;
    listed?: number;
  };
  previous?: { started: number; ended?: number };
  checked: number;
  read: number;
  handled?: number;
  settled?: number;
  written?: number;
  synced?: number;
  /** the event loop's active time from a sample `age` ms before the write began to the listing pass's start, `window` ms later. */
  loop: { active: number; window: number; age: number };
}

/**
 * event-loop utilization samples kept at most one a second for about four minutes, longer than any exchange lives. reading
 * libuv's idle counters needs no timer, so a host samples on its own events and its owner's existing tick.
 */
export class LoopSamples {
  private readonly samples: LoopSample[] = [];

  take(): LoopSample {
    const sample = {
      at: Date.now(),
      utilization: performance.eventLoopUtilization(),
    };

    const last = this.samples.at(-1);

    if (!last || sample.at - last.at >= 1000) {
      this.samples.push(sample);

      if (this.samples.length > 256) this.samples.shift();
    }

    return sample;
  }

  /** the latest sample at or before `at`, else the oldest kept. */
  before(at: number): LoopSample {
    return (
      this.samples.findLast((sample) => sample.at <= at) ??
      this.samples[0] ??
      this.take()
    );
  }
}

export function controlTiming(
  exchange: Exchange,
  request: { version: number; action: { kind: string } },
  outcome: ControlTiming['outcome'],
): ControlTiming {
  const { created, pass, previous } = exchange;
  // a request can arrive after the listing starts, with another sample in between
  const baseline = exchange.loop.at > pass.loop.at ? pass.loop : exchange.loop;
  // birth times carry fractions of a millisecond
  const since = (at: number) => Math.round(at - created);

  const after = (at: number | undefined) =>
    at === undefined ? undefined : since(at);

  return {
    action: request.action.kind,
    version: request.version,
    outcome,
    pass: {
      cause: pass.cause,
      requested: since(pass.requested),
      started: since(pass.started),
      listed: after(pass.listed),
    },
    previous: previous && {
      started: since(previous.started),
      ended: after(previous.ended),
    },
    checked: since(exchange.checked),
    read: since(exchange.read),
    handled: after(exchange.handled),
    settled: after(exchange.settled),
    written: after(exchange.written),
    synced: after(exchange.synced),
    loop: {
      active: Math.round(
        performance.eventLoopUtilization(
          pass.loop.utilization,
          baseline.utilization,
        ).active,
      ),
      window: pass.loop.at - baseline.at,
      age: Math.round(created - baseline.at),
    },
  };
}
