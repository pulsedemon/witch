import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  AgentSession,
  BackgroundCommand,
  Subagent,
} from '../agents/types.js';
import { beforeDeadline, stopDeadline } from '../agents/shutdown.js';
import { brews } from './background-activity.js';
import type { ConversationOutput } from './conversation-output.js';
import { interruptedFamiliarContext } from './handoff.js';
import { readPlanInput, reviewDirectory } from './review/review-files.js';
import type { Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';

async function roundRecord({
  plan,
  brief,
  scope,
}: NonNullable<Subagent['reviewInputs']>) {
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

  return JSON.stringify({
    plan,
    brief,
    planSha256: digest(draft),
    briefSha256: digest(notes),
    round: header,
  });
}

/** a source can close on its interrupt receipt, before the handoff exists. */
export class SwitchWork {
  private readonly reviewers = new Map<string, Subagent>();
  private readonly started = new Map<string, number>();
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

    for (const reviewer of state.subagents)
      if (reviewer.planReview && reviewer.status === 'running')
        this.reviewers.set(reviewer.id, reviewer);
  }

  readonly tracks = (id: string, startedAt: number) =>
    this.started.get(id) === startedAt;

  receive(command: BackgroundCommand) {
    if (!this.tracks(command.id, command.startedAt)) return false;

    if (command.status === 'running' && command.familiars?.length)
      this.started.delete(command.id);

    this.publish({
      type: 'command',
      command:
        command.status === 'stopped'
          ? { ...command, runtimeSwitch: true }
          : command,
    });

    return true;
  }

  finish(result: 'closed' | 'unknown' | 'cancelled') {
    if (this.source.commands) delete this.source.commands.switching;

    if (result === 'cancelled') return;

    for (const command of this.snapshot().backgroundCommands) {
      if (!this.tracks(command.id, command.startedAt)) continue;

      const confirmed = result === 'closed';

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

  async retain(handoff: NonNullable<ConversationRecord['handoff']>) {
    const groups = Map.groupBy(
      this.reviewers.values(),
      (reviewer) => reviewer.reviewInputs?.plan ?? reviewer.id,
    );

    const deadline = stopDeadline();

    for (const [plan, reviewers] of groups) {
      const inputs = reviewers[0]!.reviewInputs;

      const record =
        inputs &&
        (await beforeDeadline(roundRecord(inputs), deadline).catch(
          () => undefined,
        ));

      const context = record
        ? interruptedFamiliarContext(reviewers, record)!
        : 'The runtime switch interrupted a plan review. Witch could not verify its round record. Leave review incomplete. Reviewers: ' +
          JSON.stringify(reviewers.map(({ name, run }) => ({ name, run })));

      handoff.interruptedPlans = [
        ...(handoff.interruptedPlans ?? []).filter(
          (previous) => previous.plan !== plan,
        ),
        { plan, context },
      ];
    }
  }
}
