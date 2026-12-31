import type {
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKAssistantMessage,
  SDKTaskStartedMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { commandLifecycle, resultInputs } from './turn.js';
import { acknowledged, skillCasts } from './spells.js';
import { reportedDiff } from './diff.js';
import { reportedModel } from './models.js';
import { claudeTitle } from './tool-title.js';
import { mergeCasts } from '../familiar-report.js';
import type { TurnText } from '../turn-text.js';
import type { Cast, SessionOptions, SkillCall, Subagent } from '../types.js';

export class ClaudeProjection {
  private currentMessage = '';
  private readonly subagents = new Map<string, Subagent>();
  /** the subagents still running, kept beside the rows so a settlement needn't scan every finished one. */
  private readonly running = new Set<string>();
  private readonly pendingCasts = new Map<string, string>();
  /** the commands Witch sent, by input uuid, oldest first. each can open one row for the ambient task it forks. */
  private readonly dispatches = new Map<string, SkillCall>();
  /** the input that sent each forked command whose row is open, by task id. */
  private readonly forks = new Map<string, string>();
  private readonly workflows = new Set<string>();
  /** the task ids the last live set listed. a foreground familiar is never listed, so only a task listed before can end by leaving it. */
  private listed = new Set<string>();
  private readonly runs = new Map<string, string>();
  /** the run each ended task last had, if it had one. */
  private readonly ended = new Map<string, string | undefined>();
  /** the message each familiar's report comes from; its later blocks arrive as frames of their own. */
  private readonly reportMessages = new Map<string, string>();
  /** the text and tool events each main-thread frame produced, by the frame's uuid, which is how Claude Code names what a refusal fallback withdraws. */
  private readonly produced = new Map<string, string[]>();
  /** the frame whose text each message's row shows. a fallback's replacement can keep the refused message's id, and withdrawing the refused frames must leave its text. */
  private readonly textFrames = new Map<string, string>();
  /** one entry per registration, so a function registered again is a new listener. */
  private readonly settledListeners = new Set<{ listener: () => undefined }>();
  /** the listeners registered when the last holder ended, taken before its event so one that event adds waits. */
  private releasing: { listener: () => undefined }[] | undefined;
  private held = false;

  constructor(
    private readonly options: Pick<
      SessionOptions,
      'cwd' | 'commandPrefixes' | 'onEvent'
    >,
    private readonly messages: () => TurnText | undefined,
    private readonly startedHolder: () => void,
    private readonly settledHolder: () => void,
  ) {}

  hasSubagent(id: string): boolean {
    return this.subagents.has(id);
  }

  /** a hook's report of the effort a task subagent's current run requests; a report for no running row is dropped. */
  effort(id: string, level: string): void {
    const subagent = this.subagents.get(id);

    if (subagent?.status === 'running' && subagent.effort !== level)
      this.subagent({ ...subagent, effort: level });
  }

  /** a spell is announced once Claude Code starts its input; a built-in command has no cast. */
  dispatched(input: string, skill: SkillCall): void {
    this.dispatches.set(input, skill);

    if (!skill.builtin) this.pendingCasts.set(input, skill.name);
  }

  lifecycle(input: string, state: string): void {
    if (state === 'cancelled' || state === 'discarded' || state === 'refused')
      this.expired([input]);
  }

  /** the inputs can no longer fork a command, and a forked command's row still open for one of them ends as `failed` says. */
  expired(inputs: readonly (string | undefined)[], failed = true): void {
    for (const input of inputs) if (input) this.dispatches.delete(input);

    for (const [id, input] of this.forks)
      if (inputs.includes(input)) this.forkEnded(id, failed);
  }

  /** calls `listener` whenever the workflows and task subagents holding the session have all ended. */
  onSettled(listener: () => undefined): () => void {
    const entry = { listener };
    this.settledListeners.add(entry);

    return () => this.settledListeners.delete(entry);
  }

  /** reports a task that may have ended to the session, and a settlement to the listeners still registered. */
  private settled(): void {
    const listeners = this.releasing;
    this.releasing = undefined;

    if (listeners) {
      this.held = false;

      for (const entry of listeners)
        if (this.settledListeners.has(entry)) entry.listener();
    }

    this.settledHolder();
  }

  private released(): void {
    if (this.held && !this.holding)
      this.releasing ??= [...this.settledListeners];
  }

  get holding(): boolean {
    return this.workflows.size > 0 || this.running.size > 0;
  }

  receive(message: SDKMessage): void {
    if (message.type === 'system') this.task(message);
    else if (
      message.type === 'stream_event' &&
      message.parent_tool_use_id === null
    )
      this.streamed(message);
    else if (
      message.type === 'assistant' &&
      message.parent_tool_use_id === null
    )
      this.assistant(message);
    else if (
      message.type === 'assistant' &&
      !(message.agent_id && this.subagents.has(message.agent_id))
    ) {
      // an ambient worker's or an unattributed nested cast is shown as the main agent's
      this.cast(skillCasts(message.message.content));
    } else if (message.type === 'assistant' && message.agent_id)
      this.subagentFrame(message);
    else if (message.type === 'user' && message.parent_tool_use_id === null)
      this.toolResults(message);
    // print mode never backgrounds a forked command, so its input's result follows the fork's end even when its notification is lost
    else if (message.type === 'result')
      this.expired(
        resultInputs(message),
        message.subtype !== 'success' || message.is_error,
      );
  }

  private task(message: Extract<SDKMessage, { type: 'system' }>): void {
    if (message.subtype === 'task_started' && this.holds(message))
      this.hold(message);
    else if (
      // a model's Skill call names its tool use, so only a command Witch sent forks without one
      message.subtype === 'task_started' &&
      message.task_type === 'local_agent' &&
      message.ambient &&
      message.tool_use_id === undefined
    )
      this.forkStarted(message.task_id, message.description);
    else if (message.subtype === 'background_tasks_changed') {
      const listed = new Set(message.tasks.map(({ task_id }) => task_id));

      // a missed task_started still holds, but a stale set can't revive a run that ended
      for (const task of message.tasks)
        if (this.holds(task) && !this.endedRun(task)) this.hold(task);

      // registry removal or a full output queue can omit the task notification.
      for (const id of this.listed) {
        if (listed.has(id)) continue;

        this.ended.set(id, this.runs.get(id));
        this.workflows.delete(id);
        this.released();
        const subagent = this.subagents.get(id);

        if (subagent?.status === 'running')
          this.subagent({ ...subagent, status: 'stopped' });
      }

      this.listed = listed;
      this.settled();
    } else if (message.subtype === 'task_notification') {
      if (this.forks.has(message.task_id))
        this.forkEnded(message.task_id, message.status !== 'completed');

      if (this.late(message)) return;

      this.ended.set(
        message.task_id,
        message.run_id ?? this.runs.get(message.task_id),
      );

      this.workflows.delete(message.task_id);
      this.released();
      const subagent = this.subagents.get(message.task_id);

      if (subagent) this.subagent({ ...subagent, status: message.status });

      this.settled();
    } else if (message.subtype === 'model_refusal_fallback')
      this.retract(message.retracted_message_uuids ?? []);
  }

  /** ambient tasks are housekeeping, such as forked-skill workers. a task already holding holds again only for a later run, since a live set can list it before its task_started. */
  private holds(
    task: Pick<
      SDKTaskStartedMessage,
      'task_id' | 'run_id' | 'task_type' | 'ambient'
    >,
  ): boolean {
    const run = this.runs.get(task.task_id);

    const holding =
      this.workflows.has(task.task_id) || this.running.has(task.task_id);

    return (
      (task.task_type === 'local_agent' ||
        task.task_type === 'local_workflow') &&
      !task.ambient &&
      !this.late(task) &&
      (!holding || Boolean(task.run_id && run && task.run_id > run))
    );
  }

  private hold(
    task: Pick<
      SDKTaskStartedMessage,
      | 'task_id'
      | 'run_id'
      | 'task_type'
      | 'description'
      | 'subagent_type'
      | 'parent_task_id'
    >,
  ): void {
    if (task.run_id) this.runs.set(task.task_id, task.run_id);

    // a workflow holds off idle as a familiar does, though its agents never reach the stream
    if (task.task_type === 'local_workflow') {
      this.workflows.add(task.task_id);
      this.options.onEvent({ type: 'workflow-started' });
    } else {
      this.subagent({
        id: task.task_id,
        parent: task.parent_task_id,
        name: task.description,
        kind: task.subagent_type ?? '',
        runtime: 'claude',
        status: 'running',
        run: task.run_id,
      });
    }

    this.held = true;
    this.startedHolder();
  }

  /** only a later run id proves a listed task isn't the run that already ended. */
  private endedRun({ task_id, run_id }: { task_id: string; run_id?: string }) {
    if (!this.ended.has(task_id)) return false;

    const run = this.ended.get(task_id);

    return !run_id || !run || run_id <= run;
  }

  /** the oldest sent command the task's description names opens a row, since Claude Code shows no other sign it runs. */
  private forkStarted(id: string, description: string): void {
    const sent = [...this.dispatches].find(
      ([, { name }]) => description === `/${name}`,
    );

    if (!sent) return;

    const [input, { name, args }] = sent;
    this.dispatches.delete(input);
    this.forks.set(id, input);

    this.options.onEvent({
      type: 'tool',
      id,
      title: args ? `/${name} ${args}` : `/${name}`,
      text: '',
      done: false,
    });
  }

  private forkEnded(id: string, failed: boolean): void {
    this.forks.delete(id);

    this.options.onEvent({
      type: 'tool',
      id,
      title: '',
      text: '',
      done: true,
      ...(failed ? { failed: true } : {}),
    });
  }

  private streamed(message: SDKPartialAssistantMessage): void {
    const event = message.event;

    if (event.type === 'message_start') this.currentMessage = event.message.id;

    if (
      event.type === 'content_block_delta' &&
      event.delta.type === 'text_delta'
    ) {
      const text = event.delta.text;
      const id = this.currentMessage;
      this.messages()?.append(id, text);
      this.options.onEvent({ type: 'text', id, text });
    }

    if (
      (event.type === 'content_block_start' &&
        event.content_block.type === 'thinking') ||
      (event.type === 'content_block_delta' &&
        event.delta.type === 'thinking_delta')
    )
      this.options.onEvent({ type: 'reasoned' });
  }

  private assistant(message: SDKAssistantMessage): void {
    const id = message.message.id;
    this.retract(message.supersedes ?? []);

    const text = message.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');

    this.produced.set(message.uuid, [
      ...(text ? [id] : []),
      ...message.message.content.flatMap((block) =>
        block.type === 'tool_use' ? [block.id] : [],
      ),
    ]);

    if (text) {
      this.textFrames.set(id, message.uuid);
      this.messages()?.replace(id, text);
      this.options.onEvent({ type: 'text', id, text, replace: true });
    }

    for (const block of message.message.content) {
      if (block.type === 'tool_use')
        this.options.onEvent({
          type: 'tool',
          id: block.id,
          ...claudeTitle(
            block.name,
            block.input,
            this.options.cwd,
            this.options.commandPrefixes,
          ),
          text: JSON.stringify(block.input, null, 2),
          done: false,
        });
    }

    this.cast(skillCasts(message.message.content));
  }

  private subagentFrame(message: SDKAssistantMessage): void {
    const subagent = this.subagents.get(message.agent_id!)!;
    const model = reportedModel(message.message.model) || subagent.model;
    let { activity, tools = 0, report } = subagent;

    for (const block of message.message.content)
      if (block.type === 'tool_use') {
        activity = claudeTitle(block.name, block.input, this.options.cwd).title;
        tools++;
      } else if (block.type === 'text') {
        report =
          report && this.reportMessages.get(subagent.id) === message.message.id
            ? `${report}\n${block.text}`
            : block.text;

        this.reportMessages.set(subagent.id, message.message.id);
      }

    const spells = mergeCasts(
      subagent.spells,
      skillCasts(message.message.content),
    );

    if (
      model !== subagent.model ||
      tools !== (subagent.tools ?? 0) ||
      report !== subagent.report ||
      spells
    )
      this.subagent({
        ...subagent,
        model,
        activity,
        tools,
        report,
        ...(spells ? { spells } : {}),
      });
  }

  private toolResults(message: Extract<SDKMessage, { type: 'user' }>): void {
    if (!Array.isArray(message.message.content)) return;

    // use each result's own report block, replacing result text with its diff.
    const diff = reportedDiff(message.tool_use_result, this.options.cwd);

    if (message.uuid)
      this.produced.set(
        message.uuid,
        message.message.content.flatMap((block) =>
          block.type === 'tool_result' ? [block.tool_use_id] : [],
        ),
      );

    for (const block of message.message.content) {
      if (block.type !== 'tool_result') continue;

      const parts =
        typeof block.content === 'string'
          ? [{ type: 'text' as const, text: block.content }]
          : (block.content ?? []);

      const images: string[] = [];

      const texts = parts.flatMap((part) => {
        if (part.type === 'image' && part.source.type === 'base64') {
          images.push(
            `data:${part.source.media_type};base64,${part.source.data}`,
          );

          return [];
        }

        return [
          part.type === 'text' ? part.text : JSON.stringify(part, null, 2),
        ];
      });

      this.options.onEvent({
        type: 'tool',
        id: block.tool_use_id,
        title: '',
        text: diff ? '' : texts.join('\n'),
        done: true,
        ...(images.length ? { images } : {}),
        ...(diff ? { diff } : {}),
        ...(block.is_error ? { failed: true } : {}),
      });
    }
  }

  private subagent(subagent: Subagent): void {
    this.subagents.set(subagent.id, subagent);

    if (subagent.status === 'running') this.running.add(subagent.id);
    else this.running.delete(subagent.id);

    this.released();
    // a copy, so a caller can't change the row the running index follows
    this.options.onEvent({ type: 'subagent', subagent: { ...subagent } });
  }

  private retract(uuids: readonly string[]): void {
    const ids = uuids.flatMap((uuid) =>
      (this.produced.get(uuid) ?? []).filter(
        (id) => (this.textFrames.get(id) ?? uuid) === uuid,
      ),
    );

    for (const uuid of uuids) this.produced.delete(uuid);

    if (!ids.length) return;

    for (const id of ids) this.messages()?.delete(id);

    this.options.onEvent({ type: 'retracted', ids: [...new Set(ids)] });
  }

  private cast(casts: Cast[]): void {
    for (const cast of casts) this.options.onEvent({ type: 'spell', cast });
  }

  /** a sent spell counts once Claude starts its input, which can come before init announces lifecycle support. */
  started(message: SDKMessage): void {
    if (!this.pendingCasts.size) return;

    const lifecycle = commandLifecycle.safeParse(message);

    const uuids = lifecycle.success
      ? lifecycle.data.state === 'started'
        ? [lifecycle.data.command_uuid]
        : []
      : (acknowledged.safeParse(message).data?.user_message_uuids ?? []);

    for (const uuid of uuids) {
      const name = this.pendingCasts.get(uuid);

      if (name === undefined) continue;

      this.pendingCasts.delete(uuid);
      this.cast([{ id: uuid, name }]);
    }
  }

  /** run ids sort in the order the runs opened, so a frame naming an earlier run is late. */
  private late({ task_id, run_id }: { task_id: string; run_id?: string }) {
    const run = this.runs.get(task_id);

    return Boolean(run_id && run && run_id < run);
  }
}
