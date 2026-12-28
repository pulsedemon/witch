import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  AgentSession,
  BackgroundCommand,
  Subagent,
} from '../agents/types.js';
import { beforeDeadline, stopDeadline } from '../agents/shutdown.js';
import { brews, hasFamiliar } from './background-activity.js';
import type { ConversationOutput } from './conversation-output.js';
import { interruptedFamiliarContext } from './handoff.js';
import { readPlanInput, reviewDirectory } from './review/review-files.js';
import type { Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';

/** the round header of a reviewer whose inputs still match the digests it reported. */
async function roundHeader({ reviewInputs, reviewDigests }: Subagent) {
  if (!reviewInputs || !reviewDigests) return;

  const { plan, brief, scope } = reviewInputs;
  const directory = await reviewDirectory(scope.cwd, scope.identity);

  const read = (file: string) =>
    readPlanInput(
      file,
      [directory.path, scope.scratch],
      join(scope.scratch, 'control'),
    );

  const [draft, notes] = await Promise.all([read(plan), read(brief)]);
  await directory.verify();
  const header = notes.toString('utf8').split('\n', 1)[0]!;

  if (
    !isUtf8(draft) ||
    !isUtf8(notes) ||
    !/^Review round [1-9]\d*\b/.test(header) ||
    header.length > 2048
  )
    return;

  const digest = (bytes: Buffer) =>
    createHash('sha256').update(bytes).digest('hex');

  if (
    digest(draft) !== reviewDigests.planSha256 ||
    digest(notes) !== reviewDigests.briefSha256
  )
    return;

  return header;
}

/** a source can close on its interrupt receipt, before the handoff exists. */
export class SwitchWork {
  private readonly reviewers = new Map<string, Subagent>();
  private readonly started = new Map<string, number>();
  private finished = false;
  private retained = false;
  private closed = false;
  private stopped = false;
  private readonly drained = new Set<string>();
  constructor(
    private readonly source: AgentSession,
    private readonly snapshot: () => Snapshot,
    private readonly publish: ConversationOutput['background'],
  ) {
    this.capture();

    if (source.commands) source.commands.switching = this.tracks;
  }

  capture() {
    const state = this.snapshot();

    for (const command of brews(state))
      this.started.set(command.id, command.startedAt);

    for (const reviewer of state.subagents) this.observe(reviewer);
  }

  observe(reviewer: Subagent) {
    if (!reviewer.planReview) return;

    const known = this.reviewers.get(reviewer.id);
    // a completed reviewer keeps its inputs, since a buffered exit can still fail it
    const overturned = known?.status === 'completed';
    const ended = reviewer.status !== 'running';
    // a stop is the switch's interrupt; once the switch closes the mailbox a failure can be the switch's too
    const stopped = reviewer.status === 'stopped';

    if (
      !ended ||
      (known &&
        (reviewer.status === 'completed' ||
          overturned ||
          stopped ||
          this.closed))
    ) {
      if (ended && reviewer.status === 'failed' && !overturned)
        this.drained.add(reviewer.id);

      this.reviewers.set(reviewer.id, { ...known, ...reviewer });
    } else this.reviewers.delete(reviewer.id);
  }

  closeAdmission() {
    this.closed = true;
  }

  /** a drain the switch rolls back closed nothing, so the failures seen during it are the reviewers' own. */
  openAdmission() {
    this.closed = false;

    for (const id of this.drained) this.reviewers.delete(id);

    this.drained.clear();
  }

  private interrupted() {
    return [...this.reviewers.values()].filter(
      ({ status }) => status !== 'completed',
    );
  }

  /** whether the switch stops a brew or a reviewer, so an idle source stays idle. */
  get stops(): boolean {
    return this.started.size > 0 || this.stopped || !!this.interrupted().length;
  }

  readonly tracks = (id: string, startedAt: number) =>
    this.started.get(id) === startedAt;

  receive(command: BackgroundCommand) {
    const state = this.snapshot();

    // a brew first listed while the interrupt is in flight, or a run replacing a settled one, is still the source's to stop
    if (command.status === 'running' && !this.finished) {
      if (hasFamiliar(state, command)) this.started.delete(command.id);
      else if (!command.awaitingExit || this.started.has(command.id))
        this.started.set(command.id, command.startedAt);
    }

    if (!this.tracks(command.id, command.startedAt)) return false;

    if (command.status !== 'running') this.started.delete(command.id);

    if (command.status === 'stopped') this.stopped = true;

    this.publish({
      type: 'command',
      command:
        command.status === 'stopped'
          ? { ...command, runtimeSwitch: true }
          : command,
    });

    return true;
  }

  finish(result: 'disconnected' | 'cancelled') {
    if (this.finished) return;

    this.finished = true;

    if (this.source.commands) delete this.source.commands.switching;

    if (result === 'cancelled') return;

    for (const command of this.snapshot().backgroundCommands) {
      if (!this.tracks(command.id, command.startedAt)) continue;

      this.stopped = true;

      const confirmed = this.source.commands?.terminated?.(
        command.id,
        command.startedAt,
      );

      this.publish({
        type: 'command',
        command: command.failure
          ? { ...command, status: 'failed', error: command.failure }
          : {
              ...command,
              status: confirmed ? 'stopped' : 'failed',
              runtimeSwitch: true,
            },
      });
    }
  }

  /** whether it added a record; only the first call does. */
  async retain(conversation: ConversationRecord): Promise<boolean> {
    if (this.retained) return false;

    this.retained = true;

    // reviewers of one round can read their own copies of the same bytes
    const groups = Map.groupBy(this.interrupted(), (reviewer) =>
      reviewer.reviewDigests
        ? `${reviewer.reviewDigests.planSha256} ${reviewer.reviewDigests.briefSha256}`
        : reviewer.id,
    );

    const deadline = stopDeadline();

    for (const reviewers of groups.values()) {
      const headers = await Promise.all(
        reviewers.map((reviewer) =>
          beforeDeadline(roundHeader(reviewer), deadline).catch(
            () => undefined,
          ),
        ),
      );

      // equal digests mean equal briefs, so every copy that still verifies has the same header
      const verified = reviewers.filter((_, index) => headers[index]);
      const round = headers.find(Boolean);

      const record =
        round &&
        JSON.stringify({
          ...reviewers[0]!.reviewDigests,
          round,
          inputs: verified.map(({ reviewInputs }) => ({
            plan: reviewInputs!.plan,
            brief: reviewInputs!.brief,
          })),
        });

      const context = record
        ? interruptedFamiliarContext(reviewers, record)!
        : 'The runtime switch interrupted a plan review. Witch could not verify its round record. Leave review incomplete. Reviewers: ' +
          JSON.stringify(reviewers.map(({ name, run }) => ({ name, run })));

      (conversation.interruptedPlans ??= []).push(context);
    }

    return groups.size > 0;
  }
}
