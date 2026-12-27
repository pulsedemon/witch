import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'vitest';
import { familiarRuntimeSchema } from '../../src/agents/familiar-runtime.js';
import type { ExhaustedLimit, Usage } from '../../src/agents/types.js';
import type {
  Reviewer,
  ReviewerResult,
} from '../../src/core/review/reviewers.js';
import type { FileReview } from '../../src/core/review/review.js';
import type { Routed } from '../../src/core/runtime/routing.js';
import { callControl } from '../../src/persistence/control.js';
import type { ControlOutcome } from '../../src/persistence/control.js';
import { quote } from '../../src/shell.js';
import { CommandBatches } from '../../src/ui/commands/command-batches.js';
import type { WitchCommand } from '../../src/ui/commands/commands.js';
import { FixtureAgent, TurnGate } from './agent.js';
import { orderedCleanup } from './cleanup.js';
import { unitCoordinationFixture } from './coordination.js';
import { when } from './coordinator.js';
import { scratch } from './scratch.js';
import { eventLog, written } from './within.js';

type ReviewerRoute = Routed & { runtime: 'claude' | 'codex' | 'opencode' };

export const claudeRoute: ReviewerRoute = {
  runtime: 'claude',
  model: 'claude-opus-5-5',
  reason: 'test',
};

export const codexRoute: ReviewerRoute = {
  runtime: 'codex',
  model: 'gpt-6.1-sol',
  reason: 'test',
};

interface Finding {
  line: number;
  blocking: boolean;
  summary?: string;
}

/** what one scripted reviewer reports. */
export interface Outcome {
  findings?: Finding[];
  verdicts?: FileReview['verdicts'];
  /** null for a reviewer that never registered. */
  status?: ReviewerResult['status'] | null;
  diagnostics?: string;
  code?: number | null;
  model?: string;
  report?: string;
}

export function resolved(...evidence: string[]): Pick<Outcome, 'verdicts'> {
  return {
    verdicts: evidence.map((proof, index) => ({
      blocker: index + 1,
      verdict: 'resolved',
      evidence: proof,
    })),
  };
}

export const target = Array.from(
  { length: 30 },
  (_, index) => `line ${index + 1}`,
);

/** the runtime a reviewer's name carries, as `review-<run>-<round>-<runtime>`. */
const runtimeOf = ({ name }: Reviewer) => name.split('-')[3]!;

export async function harness(
  t: TestContext,
  options: {
    usage?: Usage;
    plan?: string;
    processCommand?: (reviewer: Reviewer) => string;
  } = {},
  createFixture = unitCoordinationFixture,
) {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = await scratch('witch-review-tmp-');

  t.onTestFinished(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });

  const f = await createFixture(orderedCleanup(t.onTestFinished));
  const claude = new FixtureAgent('claude');
  const codex = new FixtureAgent('codex');

  if (options.usage) claude.connectUsage = options.usage;

  const { coordinator, coordination, binding } = await f.start(
    'A',
    {},
    [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
  );

  const cwd = coordinator.snapshot.conversation!.cwd;
  const plan = join(cwd, 'plan.md');
  await writeFile(plan, options.plan ?? `${target.join('\n')}\n`);
  const lines = async () => (await readFile(plan, 'utf8')).split('\n');

  const setLines = async (edits: Record<number, string>) => {
    const text = await lines();

    for (const [line, value] of Object.entries(edits))
      text[Number(line) - 1] = value;

    await writeFile(plan, text.join('\n'));
  };

  const actions: unknown[] = [];

  const state: {
    routes: (round: number) => Routed[];
    outcome: (
      round: number,
      reviewer: { runtime: string; name: string },
    ) => Outcome;
    /** a round's reviewers wait for this before reporting, when set. */
    hold?: Promise<void>;
    during?: () => Promise<void>;
  } = {
    routes: () => [claudeRoute, codexRoute],
    outcome: () => ({}),
  };

  coordination.router = async (action) => {
    actions.push(action);
    const routes = state.routes(actions.length);

    return { kind: 'route', routes };
  };

  const {
    events: rounds,
    record,
    received,
  } = eventLog<{
    /** the reviewers' working directory. a staged one is removed once they finish. */
    cwd: string;
    reviewers: Reviewer[];
    targets?: readonly string[];
    brief: string;
    signal: AbortSignal;
    collected: ReturnType<typeof eventLog<number>>;
  }>();

  const run = coordinator.reviewers.run.bind(coordinator.reviewers);

  coordinator.reviewers.run = async (input) => {
    const { cwd, reviewers, targets, signal } = input;
    const briefFile = /< '([^']+)'$/.exec(reviewers[0]!.command)![1]!;
    const collected = eventLog<number>();

    record({
      cwd,
      collected,
      reviewers: [...reviewers],
      targets,
      brief: await readFile(briefFile, 'utf8'),
      signal,
    });

    const { processCommand } = options;

    if (processCommand)
      return run({
        ...input,
        settled: (index, result) => {
          input.settled?.(index, result);
          collected.record(index);
        },
        reviewers: reviewers.map((reviewer) => ({
          ...reviewer,
          command: processCommand(reviewer),
        })),
      });

    await state.during?.();
    await state.hold;

    return reviewers.map((reviewer, index) => {
      const outcome = state.outcome(rounds.length, {
        runtime: runtimeOf(reviewer),
        name: reviewer.name,
      });

      const model = /'--model' '([^']+)'|'model="([^"]+)"'/.exec(
        reviewer.command,
      )!;

      const result = {
        code: outcome.code === undefined ? 0 : outcome.code,
        ...(outcome.status === null
          ? {}
          : { status: outcome.status ?? 'completed' }),
        ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
        model: outcome.model ?? model[1] ?? model[2]!,
        report:
          outcome.report ??
          `Report.\n\n\`\`\`json\n${JSON.stringify({
            ...(outcome.verdicts && { verdicts: outcome.verdicts }),
            findings: (outcome.findings ?? []).map(
              ({ line, blocking, summary }) => ({
                file: 'plan.md',
                line,
                blocking,
                summary: summary ?? `issue on line ${line}`,
                correction: `fix line ${line}`,
              }),
            ),
          })}\n\`\`\``,
      };

      input.settled?.(index, result);

      return result;
    });
  };

  /** the edit each correction turn makes, by its index among them. */
  const corrections: ((prompt: string) => Promise<void>)[] = [];
  const isCorrection = (prompt: string) => prompt.startsWith('Witch review:');

  const correctionInputs = () =>
    claude.inputs.filter(({ prompt }) => isCorrection(prompt));

  claude.onSend = async (prompt) => {
    if (isCorrection(prompt))
      await corrections[correctionInputs().length - 1]?.(prompt);
  };

  const correctionPrompts = () =>
    correctionInputs().map(({ prompt }) => prompt);

  const correctionReports = () =>
    correctionInputs().map(({ familiarReports }) =>
      familiarReports?.join('\n'),
    );

  const notices = () =>
    coordinator.snapshot.items
      .filter(({ kind }) => kind === 'notice')
      .map(({ text }) => text ?? '');

  const notice = (start: string) =>
    notices().find((text) => text.startsWith(start));

  /** publishes a conflicting shared-memory note from another conversation. */
  const publishOutside = async (text: string) => {
    const id = 'outsider';

    await mkdir(join(f.root, 'state', 'conversations', id), {
      recursive: true,
    });

    const other = f.memory.workspace(
      join(f.root, 'state', 'conversations', id),
      id,
    );

    await other.ensureWorktree();
    await other.scope(cwd);
    const path = `${(await f.memory.scopePaths(cwd)).project}/notes.md`;
    await mkdir(join(other.root, path, '..'), { recursive: true });
    await writeFile(join(other.root, path), text);
    await other.commit('chore(memory): save outside notes');
    await other.publish();
  };

  return {
    f,
    coordinator,
    coordination,
    binding,
    claude,
    codex,
    cwd,
    lines,
    setLines,
    actions,
    state,
    rounds,
    waitForRound: (number: number) =>
      received(() => rounds.length >= number, t.signal),
    corrections,
    correctionInputs,
    correctionReports,
    correctionPrompts,
    notices,
    notice,
    publishOutside,
  };
}

export const follow = 'Continue the task that requested /review';

/** a `state.during` that sends `prompt` while the reviewers run and keeps it queued behind the review. unheld, it would be answered during the review. */
export const queueBehindReview =
  (
    h: Pick<Awaited<ReturnType<typeof harness>>, 'coordinator'>,
    prompt: string,
  ) =>
  () => {
    const release = h.coordinator.holdPromptDelivery();
    void h.coordinator.send(prompt);
    // the reviewers return in this turn of the event loop, which closes their prompt window
    setImmediate(release);

    return Promise.resolve();
  };

export const idle = (h: Awaited<ReturnType<typeof harness>>) =>
  when(
    h.coordinator,
    () =>
      h.coordinator.snapshot.phase === 'idle' &&
      !h.coordinator.snapshot.automatic,
  );

/** waits until no drain runs, since one can start its next step after the phase reads idle. */
export async function settled(h: Awaited<ReturnType<typeof harness>>) {
  const { delivery } = h.coordinator as unknown as {
    delivery: { drained?: Promise<void> };
  };

  for (;;) {
    await idle(h);

    if (!delivery.drained) return;

    await delivery.drained;
  }
}

export const followUps = (h: Awaited<ReturnType<typeof harness>>) =>
  h.claude.inputs.filter(({ prompt }) => prompt.startsWith(follow));

/** the follow-up's outcome, sent as an untrusted report since it quotes reviewer output. */
export const reported = (h: Awaited<ReturnType<typeof harness>>) =>
  followUps(h)[0]!.familiarReports!.join('\n');

export function reviewedDigests(prompt: string, source: 'checkout' | 'commit') {
  const evidence =
    /Reviewed target SHA-256 digests by checkout-relative path \((checkout|commit)\): (\{[^\n]+\})/.exec(
      prompt,
    );

  assert.ok(evidence, prompt);
  assert.equal(evidence[1], source);

  return JSON.parse(evidence[2]!) as Record<string, string>;
}

/** a `Work` turn whose agent issues the request, held open so the test controls when it ends. */
export async function requesting(
  t: Parameters<typeof harness>[0],
  files: string,
  options: Parameters<typeof harness>[1] & {
    beforeRequest?: (cwd: string) => Promise<void>;
  } = {},
  declined?: string,
) {
  const h = await harness(t, options);
  await options.beforeRequest?.(h.cwd);
  const binding = await h.binding();
  const gate = new TurnGate();
  h.claude.gate = gate;
  h.claude.refuseSteer = true;
  let reply: ControlOutcome | undefined;
  const onSend = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work')
      reply = await callControl(
        binding,
        declined === undefined
          ? { kind: 'review', files }
          : { kind: 'review-declined', files, declined },
      );
    else await onSend?.(prompt);
  };

  const working = h.coordinator.send('Work');
  await gate.entered;

  return { h, binding, gate, working, reply: () => reply };
}

export async function requestAndContinue(
  h: Awaited<ReturnType<typeof harness>>,
  outgoingPatch?: string,
  admitted?: () => Promise<unknown>,
  files = 'plan.md',
) {
  const binding = await h.binding();
  const count = followUps(h).length;
  const onSend = h.claude.onSend;
  let reply: ControlOutcome | undefined;

  h.claude.onSend = async (prompt) => {
    if (prompt !== 'Work') return onSend?.(prompt);

    h.claude.onSend = onSend;

    reply = await callControl(binding, {
      kind: 'review',
      files,
      outgoingPatch,
    });

    await admitted?.();
  };

  await h.coordinator.send('Work');
  assert.equal(reply?.kind === 'review' && reply.admitted, true);
  await when(h.coordinator, () => followUps(h).length > count);
  await settled(h);
}

/** reviewers whose wrappers wait on a fifo, so each one's terminal update and process exit can be released separately. */
export async function gatedReviewers(
  t: TestContext,
  routes: ReviewerRoute[],
  createFixture?: Parameters<typeof harness>[2],
) {
  const h = await harness(
    t,
    {
      processCommand: ({ name }) => {
        writeFileSync(join(h.rounds.at(-1)!.cwd, name + '.pid'), '');
        const gate = quote(name + '.exit');

        return `mkfifo ${gate} || exit
exec 3<> ${gate}
echo $$ > ${quote(name + '.pid')}
read -r code <&3
exit "$code"`;
      },
    },
    createFixture,
  );

  h.state.routes = () => routes;
  h.coordination.ownFamiliars.reviewers = h.coordinator.reviewers;
  const binding = h.coordination.familiarBinding();

  const registerRound = async (number: number) => {
    await h.waitForRound(number);
    const { reviewers, brief, cwd } = h.rounds[number - 1]!;

    const workers = await Promise.all(
      reviewers.map(async (reviewer) => {
        const { name, reportFile, route } = reviewer;
        const runtime = familiarRuntimeSchema.parse(runtimeOf(reviewer));
        const model = route!.model;
        const run = randomUUID();
        let pid = 0;
        const file = join(cwd, name + '.pid');

        await written(
          file,
          async () => {
            pid = Number(await readFile(file, 'utf8'));

            return pid > 0;
          },
          t.signal,
        );

        const registration = await callControl(binding, {
          kind: 'familiar-register',
          run,
          name,
          runtime,
        });

        assert.equal(registration.kind, 'familiar-registered');

        const publish = async (
          status: 'completed' | 'stopped' | 'failed',
          report: string,
          exhausted?: ExhaustedLimit,
        ) => {
          await writeFile(reportFile, report);

          const reply = await callControl(binding, {
            kind: 'familiar-update',
            run,
            sequence: 1,
            progress: {
              status,
              model,
              report,
              ...(exhausted && { exhausted }),
            },
          });

          assert.equal(reply.kind, 'familiar-updated');
        };

        return {
          name,
          registration,
          pid,
          reportFile,
          publish,
          exit: (code = 0) =>
            writeFile(join(cwd, name + '.exit'), `${code}\n`, {
              flag: constants.O_WRONLY | constants.O_NONBLOCK,
            }),
        };
      }),
    );

    return { workers, brief };
  };

  return { h, registerRound };
}

/** a typed review whose first round's reviewers are gated as in `gatedReviewers`. */
export async function gatedReview(t: TestContext, routes: ReviewerRoute[]) {
  const { h, registerRound } = await gatedReviewers(t, routes);
  const reviewing = h.coordinator.review('plan.md');
  const { workers, brief } = await registerRound(1);

  return { h, reviewing, workers, brief, registerRound };
}

/** runs commands as the UI's batches do, recording the ones that ran. */
export function batches(h: Awaited<ReturnType<typeof harness>>) {
  const ran: string[] = [];
  const runner = new CommandBatches(h.coordinator);

  const submit = (commands: WitchCommand[]) =>
    runner.submit(commands, async ({ name, argument }) => {
      ran.push(name);

      return name === 'review' ? h.coordinator.review(argument) : true;
    });

  const idle = () => when(h.coordinator, () => !runner.pending);

  return { ran, submit, idle };
}

export const names = (round: { reviewers: Reviewer[] }) =>
  round.reviewers.map(runtimeOf);
