import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import type { JsonRpc } from './json-rpc.js';

const featurePage = z.object({
  data: z.array(z.object({ name: z.string(), enabled: z.boolean() })),
  nextCursor: z.string().nullish(),
});

const featureDeadline = {
  milliseconds: 10_000,
  message: 'Codex did not list its features.',
};

/** `undefined` when the read failed, so the next turn reads again. */
async function readStepSwitching(
  rpc: JsonRpc,
  threadId: string,
): Promise<boolean | undefined> {
  let cursor: string | null | undefined;

  try {
    do {
      const page = featurePage.parse(
        await rpc.request(
          'experimentalFeature/list',
          { threadId, cursor },
          { deadline: featureDeadline },
        ),
      );

      const feature = page.data.find(
        ({ name }) => name === 'step_model_switching',
      );

      if (feature) return feature.enabled;

      cursor = page.nextCursor;
    } while (cursor);
  } catch {
    return undefined;
  }

  return false;
}

/** a Codex thread's model and effort requests, and the turn-level ones its `step_model_switching` feature allows; Witch reads that feature and never writes it. */
export class CodexModelSettings {
  private switching = false;
  private reading?: Promise<boolean | undefined>;
  private notification?: ReturnType<typeof Promise.withResolvers<void>>;
  private saving?: Promise<void>;

  constructor(
    private readonly rpc: JsonRpc,
    private readonly threadId: () => string,
  ) {}

  /** the feature's value from the last successful `readStepSwitching`, which each turn start retries until one succeeds; until then, choices wait for the turn. */
  get stepSwitching(): boolean {
    return this.switching;
  }

  async readStepSwitching(): Promise<void> {
    const reading = (this.reading ??= readStepSwitching(
      this.rpc,
      this.threadId(),
    ));

    const enabled = await reading;

    if (enabled === undefined && this.reading === reading)
      this.reading = undefined;

    this.switching = enabled ?? false;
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
   * with `turn`, the turn's next model request takes the choice before the thread keeps it for later turns, and a
   * refusal changes neither: a thread update that fails puts the turn back on `turn.restore`, apart from an effort
   * the thread had none of, which a turn update can't clear. `changed` is read again before the thread update.
   */
  async update(
    model: string,
    effort: string | null | undefined,
    changed: () => boolean,
    turn?: { id: string; restore: { model: string; effort?: string } },
  ): Promise<void> {
    if (!turn || !changed()) return this.updateThread(model, effort, changed);

    const saving = (async () => {
      await this.updateTurn(turn.id, model, effort);

      try {
        await this.updateThread(model, effort, changed);
      } catch (error) {
        const restored = await this.updateTurn(
          turn.id,
          turn.restore.model,
          turn.restore.effort,
        ).then(
          () => true,
          () => false,
        );

        if (restored) throw error;

        throw new Error(
          `${errorMessage(error)}; Codex also refused to put the running turn back, so it keeps ${model}.`,
          { cause: error },
        );
      }
    })();

    this.saving = saving.catch(() => {});

    try {
      await saving;
    } finally {
      this.saving = undefined;
    }
  }

  /** the turn update reads a `null` effort as unchanged, so only the thread update carries one. */
  private async updateTurn(
    turnId: string,
    model: string,
    effort: string | null | undefined,
  ): Promise<void> {
    await this.rpc.request('turn/settings/update', {
      threadId: this.threadId(),
      turnId,
      model,
      ...(effort != null && { effort }),
    });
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
