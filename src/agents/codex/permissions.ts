import { isDeepStrictEqual } from 'node:util';
import type { PermissionState, SessionOptions } from '../types.js';
import type { JsonRpc } from './json-rpc.js';
import { RpcResponseError } from './json-rpc.js';
import {
  automaticReview,
  describe,
  differences,
  reported,
  restrictions,
} from './permission-settings.js';
import type { Report } from './permission-settings.js';

/** opens the thread with `fields` added to its parameters, and hands the reply to `accept` as its line arrives. */
export type OpenThread = (
  fields: Record<string, unknown>,
  accept?: (reply: unknown) => void,
) => Promise<unknown>;

/**
 * asks Codex for automatic review at every open of an owned thread and reports what Codex has. nothing is changed
 * live and nothing is restored: a thread that could not take it keeps its native settings, with the reasons.
 */
export class CodexPermissions {
  private actual?: Report;
  /** why the latest open carried no overrides. the thread's own settings can still have the reviewer in force. */
  private reasons: string[] = [];

  constructor(
    private readonly rpc: JsonRpc,
    private readonly options: SessionOptions,
    /** takes everything else the adapter reads from an open reply, once, before a later notification is read. */
    private readonly opened: (reply: unknown) => void,
  ) {}

  get state(): PermissionState {
    const details = describe(this.options, this.actual);
    const differing = differences(this.actual);
    // the latest report decides, whoever asked for what it names
    const inForce = !differing.length;

    return {
      ...details,
      inForce,
      restrictions: [
        ...differing,
        // why the open carried none of Witch's settings, apart from how the thread's settings differ now
        ...(!inForce && this.reasons.length
          ? [
              `Witch's settings were left out when the thread opened: ${this.reasons.join(' ')}`,
            ]
          : []),
        ...details.restrictions,
      ],
    };
  }

  /** whether a settings notification changed the report. one that names no complete permission settings changes nothing. */
  observe(settings: unknown): boolean {
    const next = reported(settings, this.actual);

    if (!next || isDeepStrictEqual(next, this.actual)) return false;

    this.actual = next;

    return true;
  }

  /** a cancelled preparation must not change the live thread's permission report. */
  async prepare() {
    const reasons = await restrictions(this.rpc, this.options.cwd);

    return (open: OpenThread) => this.open(open, reasons);
  }

  async open(open: OpenThread, prepared?: string[]): Promise<unknown> {
    // a notification in the same chunk as the reply is read after it, so the reply is taken here and nowhere later
    const accept = (reply: unknown) => {
      this.actual = reported(reply);
      this.opened(reply);
    };

    this.reasons = prepared ?? (await restrictions(this.rpc, this.options.cwd));

    if (this.reasons.length) return open({}, accept);

    try {
      return await open(automaticReview, accept);
    } catch (error) {
      // only a refusal proves the thread opened with none of the requested settings
      if (!(error instanceof RpcResponseError && error.refused)) throw error;

      this.reasons = ['Codex rejected the requested permission settings.'];

      return open({}, accept);
    }
  }
}
