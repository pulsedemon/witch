import { z } from 'zod';
import type { JsonRpc } from './json-rpc.js';

const featurePage = z.object({
  data: z.array(z.object({ name: z.string(), enabled: z.boolean() })),
  nextCursor: z.string().nullish(),
});

/** a failed read counts as off, which leaves choices waiting for the turn as they would without the feature. */
async function readStepSwitching(
  rpc: JsonRpc,
  threadId: string,
): Promise<boolean> {
  let cursor: string | null | undefined;

  try {
    do {
      const page = featurePage.parse(
        await rpc.request('experimentalFeature/list', { threadId, cursor }),
      );

      const feature = page.data.find(
        ({ name }) => name === 'step_model_switching',
      );

      if (feature) return feature.enabled;

      cursor = page.nextCursor;
    } while (cursor);
  } catch {
    return false;
  }

  return false;
}

/** a Codex thread's model and effort requests, and the turn-level ones its `step_model_switching` feature allows; Witch reads that feature and never writes it. */
export class CodexModelSettings {
  /** the feature's value once `readStepSwitching` has run. */
  stepSwitching = false;
  private reading?: Promise<boolean>;
  private notification?: ReturnType<typeof Promise.withResolvers<void>>;
  private saving?: Promise<void>;

  constructor(
    private readonly rpc: JsonRpc,
    private readonly threadId: () => string,
  ) {}

  async readStepSwitching(): Promise<void> {
    this.reading ??= readStepSwitching(this.rpc, this.threadId());
    this.stepSwitching = await this.reading;
  }

  /** a choice made during a turn that is still saving for later turns; a new turn waits for it before its model request. */
  get saved(): Promise<void> | undefined {
    return this.saving;
  }

  get waiting(): boolean {
    return !!this.notification;
  }

  notified(): void {
    this.notification?.resolve();
  }

  failed(error: Error): void {
    this.notification?.reject(error);
  }

  /**
   * with `turnId`, the turn's next model request takes the choice before the thread keeps it for later turns, and a
   * refusal changes neither. `changed` is read again before the thread update, since Codex notifies only on a change.
   */
  async update(
    model: string,
    effort: string | null | undefined,
    changed: () => boolean,
    turnId?: string,
  ): Promise<void> {
    if (turnId === undefined || !changed())
      return this.updateThread(model, effort, changed);

    const saving = (async () => {
      // the turn update reads a `null` effort as unchanged, so only the thread update carries one
      await this.rpc.request('turn/settings/update', {
        threadId: this.threadId(),
        turnId,
        model,
        ...(effort != null && { effort }),
      });

      await this.updateThread(model, effort, changed);
    })();

    this.saving = saving.catch(() => {});

    try {
      await saving;
    } finally {
      this.saving = undefined;
    }
  }

  private async updateThread(
    model: string,
    effort: string | null | undefined,
    changed: () => boolean,
  ): Promise<void> {
    if (!changed()) return;

    this.notification = Promise.withResolvers<void>();

    try {
      await Promise.all([
        this.rpc.request('thread/settings/update', {
          threadId: this.threadId(),
          model,
          effort,
        }),
        this.notification.promise,
      ]);
    } finally {
      this.notification = undefined;
    }
  }
}
