import { performance } from 'node:perf_hooks';
import type { EventLoopUtilization } from 'node:perf_hooks';

/** record an exchange when syncing its reply finishes this long after the request write began. */
export const slowExchange = 10_000;

/** `timer` includes the initial scan and recovery after a watch error. */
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

/** step times are ms relative to the request write. a pass can start earlier. */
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
  /** active time over the `window` ms ending at the listing pass's start. `age` is the write time minus the baseline sample time in ms, negative for a later sample. */
  loop: { active: number; window: number; age: number };
}

/**
 * at most one sample per second keeps about four minutes of history at full capacity, enough for the default exchange windows.
 * the host samples libuv's idle counters on its own events and its owner's tick to avoid a dedicated timer.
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
