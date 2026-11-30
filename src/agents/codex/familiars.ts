import { z } from 'zod';
import { object } from './config.js';
import { completedTurn, itemTitle, turnId, untooled } from './items.js';
import { castSkills } from './spells.js';
import { mergeCasts } from '../familiar-report.js';
import { withEffort } from '../familiar-requests.js';
import type { Notification } from './commands.js';
import type { JsonRpc } from './json-rpc.js';
import type { SessionOptions, Subagent } from '../types.js';

const spawnSource = z.object({
  subAgent: z.object({
    thread_spawn: z.object({ agent_path: z.string().nullish() }),
  }),
});

const spawnActivity = z.object({
  type: z.literal('subAgentActivity'),
  kind: z.literal('started'),
  agentThreadId: z.string(),
  model: z.string().nullish(),
  reasoningEffort: z.string().nullish(),
});

export class CodexFamiliars {
  private readonly subagents = new Map<string, Subagent>();
  /** each settings notification stores a new `settings` object, so a read can tell one arrived during it even when the values repeat. */
  private readonly subagentModels = new Map<
    string,
    { settings?: { configured?: string; effort?: string }; rerouted?: string }
  >();

  constructor(
    private readonly rpc: JsonRpc,
    private readonly options: Pick<SessionOptions, 'cwd' | 'onEvent'>,
    private readonly mainThread: () => string,
    private readonly closing: () => boolean,
  ) {}

  has(thread: string): boolean {
    return this.subagents.has(thread);
  }

  get active(): boolean {
    return [...this.subagents.values()].some(
      (agent) => agent.status === 'running',
    );
  }

  /** ahead of the familiar filters, since a cast or spawn reaches no familiar's run or arrives on its parent's thread. */
  observe(
    message: Notification,
    threadId: string | undefined,
    index: ReadonlyMap<string, string>,
  ): void {
    this.spawn(message);
    this.cast(message, threadId, index);
  }

  /** a cast from a familiar's earlier turn or unknown thread still counts. */
  private cast(
    message: Notification,
    threadId: string | undefined,
    index: ReadonlyMap<string, string>,
  ): void {
    if (!message.item) return;

    const turn = String(message.params.turnId);

    for (const { path, name } of castSkills(message.item, index)) {
      const cast = {
        id: `${threadId ?? this.mainThread()}/${turn}/${path}`,
        name,
      };

      const subagent = threadId && this.subagents.get(threadId);
      const spells = subagent && mergeCasts(subagent.spells, [cast]);

      if (!subagent) this.options.onEvent({ type: 'spell', cast });
      else if (spells) this.subagent({ ...subagent, spells });
    }
  }

  /** a spawn reports the child's model and effort on its parent's thread, which can arrive before or after the child's first turn starts. */
  private spawn(message: Notification): void {
    const spawned =
      message.method === 'item/started' &&
      spawnActivity.safeParse(message.item).data;

    if (!spawned) return;

    const id = spawned.agentThreadId;
    const identity = this.subagentModels.get(id);

    // settings or a thread read already reported newer values
    if (identity?.settings) return;

    const settings = {
      configured: spawned.model ?? undefined,
      effort: spawned.reasoningEffort ?? undefined,
    };

    // a seed, filled in place so a pending thread read still replaces it
    if (identity) identity.settings = settings;
    else this.subagentModels.set(id, { settings });

    const subagent = this.subagents.get(id);
    const model = subagent?.model ?? settings.configured;

    if (subagent)
      this.subagent(
        withEffort(
          { ...subagent, ...(model ? { model } : {}) },
          settings.effort,
        ),
      );
  }

  /** a thread's next turn can start before its last turn's items and end arrive, which then belong to no run. */
  receive(message: Notification, threadId: string): void {
    const subagent = this.subagents.get(threadId);
    const { params, item } = message;

    if (subagent && message.method === 'thread/settings/updated') {
      const settings = object.parse(params.threadSettings);
      const configured = z.string().parse(settings.model);
      const effort = z.string().nullish().parse(settings.effort) ?? undefined;
      const { rerouted } = this.subagentModels.get(threadId) ?? {};

      this.subagentModels.set(threadId, {
        settings: { configured, effort },
        rerouted,
      });

      this.subagent(
        withEffort({ ...subagent, model: rerouted ?? configured }, effort),
      );

      return;
    }

    if (subagent && message.method === 'model/rerouted') {
      if (params.turnId !== subagent.run) return;

      const rerouted = z.string().parse(params.toModel);

      this.subagentModels.set(threadId, {
        ...this.subagentModels.get(threadId),
        rerouted,
      });

      this.subagent({ ...subagent, model: rerouted });

      return;
    }

    if (subagent && item) {
      if (subagent.run !== undefined && params.turnId !== subagent.run) return;

      const type = z.string().parse(item.type);

      if (type === 'agentMessage') {
        if (
          message.method === 'item/completed' &&
          typeof item.text === 'string'
        )
          this.subagent({ ...subagent, report: item.text });
      } else if (message.method === 'item/started' && !untooled.includes(type))
        this.subagent({
          ...subagent,
          activity: itemTitle(type, item, this.options.cwd).title,
          tools: (subagent.tools ?? 0) + 1,
        });

      return;
    }

    if (
      message.method !== 'turn/started' &&
      message.method !== 'turn/completed'
    )
      return;

    // shown before a completion parses, so a malformed one still lists the thread
    if (!subagent || message.method === 'turn/started') {
      // a new turn is a new run, so it starts without the last one's activity, tool count and report
      const { id, parent, name, kind } = subagent ?? {
        id: threadId,
        parent: undefined,
        name: 'agent',
        kind: '',
      };

      const run = turnId.safeParse(message.params).data?.turn.id;
      const settings = this.subagentModels.get(threadId)?.settings;
      const { configured, effort } = settings ?? {};
      this.subagentModels.set(threadId, { settings });

      this.subagent({
        id,
        ...(parent === undefined ? {} : { parent }),
        name,
        kind,
        runtime: 'codex',
        ...(configured ? { model: configured } : {}),
        ...(effort ? { effort } : {}),
        status: 'running',
        ...(run ? { run } : {}),
      });

      void this.readSubagent(threadId, subagent !== undefined);
    }

    if (message.method === 'turn/completed') {
      const { turn } = completedTurn.parse(params);
      const current = this.subagents.get(threadId)!;

      if (current.run !== undefined && turn.id !== current.run) return;

      this.subagent({
        ...current,
        status:
          turn.status === 'completed'
            ? 'completed'
            : turn.status === 'interrupted'
              ? 'stopped'
              : 'failed',
      });
    }
  }

  /** a new child's effort came from its spawn report, so only an `inherited` one waits on the read to confirm it. */
  private async readSubagent(
    threadId: string,
    inherited: boolean,
  ): Promise<void> {
    const run = this.subagents.get(threadId)!.run;
    const identity = this.subagentModels.get(threadId);

    try {
      const { thread } = z
        .object({
          thread: z.object({
            parentThreadId: z.string().nullable(),
            agentRole: z.string().nullable(),
            model: z.string().nullish(),
            reasoningEffort: z.string().nullish(),
            source: z.unknown(),
          }),
        })
        .parse(await this.rpc.request('thread/read', { threadId }));

      const current = this.subagents.get(threadId)!;

      if (this.closing() || current.run !== run) return;

      const latest = this.subagentModels.get(threadId);

      // settings and reroutes received during the read supersede its model snapshot; only settings change effort
      const model =
        latest === identity && thread.model ? thread.model : undefined;

      const settled = latest?.settings === identity?.settings;

      const effort = settled
        ? (thread.reasoningEffort ?? undefined)
        : current.effort;

      // the read's configured model seeds the next run even when a reroute during it keeps the shown one
      if (settled)
        this.subagentModels.set(threadId, {
          ...latest,
          settings: {
            configured: thread.model ?? latest?.settings?.configured,
            effort,
          },
        });

      const parent =
        thread.parentThreadId === this.mainThread()
          ? undefined
          : (thread.parentThreadId ?? undefined);

      // a review child's source has no spawn metadata, and its effort still applies
      const path = spawnSource.safeParse(thread.source).data?.subAgent
        .thread_spawn.agent_path;

      const name = path
        ? path.split('/').at(-1)!.replaceAll('_', ' ')
        : current.name;

      const kind = thread.agentRole ?? '';

      if (
        current.parent === parent &&
        current.name === name &&
        current.kind === kind &&
        (!model || current.model === model) &&
        current.effort === effort
      )
        return;

      this.subagent(
        withEffort(
          { ...current, ...(model ? { model } : {}), parent, name, kind },
          effort,
        ),
      );
    } catch {
      // the subagent keeps its defaults, except an effort the read was to confirm for this run
      const current = this.subagents.get(threadId)!;
      const latest = this.subagentModels.get(threadId);

      if (
        !inherited ||
        this.closing() ||
        current.run !== run ||
        current.effort === undefined ||
        latest?.settings !== identity?.settings
      )
        return;

      this.subagentModels.set(threadId, {
        ...latest,
        settings: { ...latest?.settings, effort: undefined },
      });

      this.subagent(withEffort(current, undefined));
    }
  }

  private subagent(subagent: Subagent): void {
    this.subagents.set(subagent.id, subagent);
    this.options.onEvent({ type: 'subagent', subagent });
  }
}
