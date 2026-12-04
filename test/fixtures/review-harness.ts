import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'vitest';
import type { Usage } from '../../src/agents/types.js';
import type {
  Reviewer,
  ReviewerResult,
} from '../../src/core/review/reviewers.js';
import type { Routed } from '../../src/core/runtime/routing.js';
import { CommandBatches } from '../../src/ui/commands/command-batches.js';
import type { WitchCommand } from '../../src/ui/commands/commands.js';
import { FixtureAgent } from './agent.js';
import { orderedCleanup } from './cleanup.js';
import { unitCoordinationFixture } from './coordination.js';
import { scratch } from './scratch.js';
import { until } from './within.js';

export const claudeRoute: Routed = {
  runtime: 'claude',
  model: 'claude-opus-5-5',
  reason: 'test',
};

export const codexRoute: Routed = {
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
  /** null for a reviewer that never registered. */
  status?: ReviewerResult['status'] | null;
  diagnostics?: string;
  code?: number | null;
  model?: string;
  report?: string;
}

export const target = Array.from(
  { length: 30 },
  (_, index) => `line ${index + 1}`,
);

/** the runtime a reviewer's name carries, as `review-<run>-<round>-<runtime>`. */
const runtimeOf = ({ name }: Reviewer) => name.split('-')[3]!;

export async function harness(
  t: TestContext,
  options: { usage?: Usage; plan?: string } = {},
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

  const { coordinator, coordination } = await f.start(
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
    outcome: (round: number, reviewer: { runtime: string }) => Outcome;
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
    const sitOut = action.kind === 'route' ? (action.sitOut ?? []) : [];
    const standing = routes.filter(({ runtime }) => !sitOut.includes(runtime));

    return standing.length === routes.length || !standing.length
      ? { kind: 'route', routes }
      : {
          kind: 'route',
          routes: standing,
          sittingOut: sitOut
            .filter((runtime) =>
              routes.some((route) => route.runtime === runtime),
            )
            .map((runtime) => ({ runtime, reason: 'asked to sit out' })),
        };
  };

  const rounds: {
    reviewers: Reviewer[];
    brief: string;
    signal: AbortSignal;
  }[] = [];

  coordinator.reviewers.run = async ({ reviewers, signal }) => {
    const briefFile = /< '([^']+)'$/.exec(reviewers[0]!.command)![1]!;

    rounds.push({
      reviewers: [...reviewers],
      brief: await readFile(briefFile, 'utf8'),
      signal,
    });

    await state.during?.();
    await state.hold;

    return reviewers.map((reviewer) => {
      const outcome = state.outcome(rounds.length, {
        runtime: runtimeOf(reviewer),
      });

      const model = /'--model' '([^']+)'|'model="([^"]+)"'/.exec(
        reviewer.command,
      )!;

      return {
        code: outcome.code === undefined ? 0 : outcome.code,
        ...(outcome.status === null
          ? {}
          : { status: outcome.status ?? 'completed' }),
        ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
        model: outcome.model ?? model[1] ?? model[2]!,
        report:
          outcome.report ??
          `Report.\n\n\`\`\`json\n${JSON.stringify({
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
    });
  };

  /** the edit each correction turn makes, by its index among them. */
  const corrections: ((prompt: string) => Promise<void>)[] = [];

  claude.onSend = async (prompt) => {
    if (!prompt.includes('Witch review')) return;

    const index = claude.inputs.filter(({ prompt }) =>
      prompt.includes('Witch review'),
    ).length;

    await corrections[index - 1]?.(prompt);
  };

  const correctionPrompts = () =>
    claude.inputs
      .filter(({ prompt }) => prompt.includes('Witch review'))
      .map(({ prompt }) => prompt);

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
    claude,
    codex,
    cwd,
    lines,
    setLines,
    actions,
    state,
    rounds,
    corrections,
    correctionPrompts,
    notices,
    notice,
    publishOutside,
  };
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

  const idle = () => until('the batches', () => !runner.pending, 500);

  return { ran, submit, idle };
}

export const names = (round: { reviewers: Reviewer[] }) =>
  round.reviewers.map(runtimeOf);
