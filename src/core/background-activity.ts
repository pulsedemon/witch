import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEvent, BackgroundCommand } from '../agents/types.js';
import type { Snapshot } from './snapshot.js';
import { updateFamiliar } from './familiars.js';
import { castRow } from './spells.js';
import type { DisplayUpdate } from './state.js';
import { removalWindow, usageWaitMs } from '../persistence/control-window.js';

type BackgroundState = Pick<
  Snapshot,
  'subagents' | 'backgroundCommands' | 'models' | 'exitingFamiliars'
>;

/** allow for mailbox removal, opencode's usage save and 500 ms for the wrapper to exit. */
export const familiarExitGraceMs = removalWindow + usageWaitMs + 500;

type ActivityUpdate = {
  state: Partial<BackgroundState>;
  rows: DisplayUpdate[];
};

type BackgroundEvent = Extract<AgentEvent, { type: 'subagent' | 'command' }>;

/** the events that mark every running familiar and listed background command stopped once their session closes, or failed with a command's reported failure; `owned` familiars belong to Witch, not the session. */
export function stoppedActivity(
  state: BackgroundState,
  owned: (id: string) => boolean,
): BackgroundEvent[] {
  return [
    ...state.subagents
      .filter(({ id, status }) => status === 'running' && !owned(id))
      .map((subagent): BackgroundEvent => {
        const failure = state.backgroundCommands.find(
          (command) =>
            command.failure && command.familiars?.includes(subagent.id),
        )?.failure;

        return {
          type: 'subagent',
          subagent: failure
            ? {
                ...subagent,
                status: 'failed',
                report: [subagent.report, failure].filter(Boolean).join('\n'),
              }
            : { ...subagent, status: 'stopped' },
        };
      }),
    ...state.backgroundCommands.map((command): BackgroundEvent => ({
      type: 'command',
      command: command.failure
        ? { ...command, status: 'failed', error: command.failure }
        : { ...command, status: 'stopped' },
    })),
  ];
}

/** a running or exiting familiar covers its command in the sidebar. */
export function brews(
  state: Pick<
    BackgroundState,
    'subagents' | 'backgroundCommands' | 'exitingFamiliars'
  >,
): BackgroundCommand[] {
  return state.backgroundCommands.filter(
    (command) => runningCommand(command) && !hasFamiliar(state, command),
  );
}

export function runningCommand(command: BackgroundCommand): boolean {
  return command.status === 'running' && !command.awaitingExit;
}

function covered(
  state: Pick<BackgroundState, 'subagents' | 'exitingFamiliars'>,
  command: Snapshot['backgroundCommands'][number],
): boolean {
  return command.coveredUntilExit || hasFamiliar(state, command);
}

export function hasFamiliar(
  state: Pick<BackgroundState, 'subagents' | 'exitingFamiliars'>,
  command: BackgroundCommand,
): boolean {
  return (command.familiars ?? []).some(
    (id) =>
      state.exitingFamiliars?.has(id) ||
      state.subagents.some(
        (agent) => agent.id === id && agent.status === 'running',
      ),
  );
}

function brewRow(
  cwd: string,
  command: BackgroundCommand,
  title: string,
  failed = false,
) {
  return taskRow(
    cwd,
    randomUUID(),
    [title, command.description],
    command.error,
    failed,
  );
}

export function expireFamiliarExit(
  state: BackgroundState,
  id: string,
  end: string,
  cwd: string,
): ActivityUpdate | undefined {
  if (state.exitingFamiliars?.get(id) !== end) return;

  const exitingFamiliars = new Map(state.exitingFamiliars);
  exitingFamiliars.delete(id);
  const next = { ...state, exitingFamiliars };

  return {
    state: { exitingFamiliars },
    rows: state.backgroundCommands.flatMap((command) =>
      command.familiars?.includes(id) && !covered(next, command)
        ? [brewRow(cwd, command, 'Brew started')]
        : [],
    ),
  };
}

export function updateBackgroundActivity(
  state: BackgroundState,
  event: BackgroundEvent,
  cwd: string,
): ActivityUpdate | undefined {
  if (event.type === 'subagent') {
    const index = state.subagents.findIndex(
      ({ id }) => id === event.subagent.id,
    );

    const update = updateFamiliar(
      state.subagents[index],
      event.subagent,
      state,
    );

    if (!update) return;

    const subagents = [...state.subagents];
    subagents[index < 0 ? subagents.length : index] = update.entry;
    const previous = state.subagents[index];
    const { id, status, rows } = update.entry;
    const ended = previous?.status === 'running' && status !== 'running';

    const exitingFamiliars =
      ended || (state.exitingFamiliars?.has(id) && status === 'running')
        ? new Map(state.exitingFamiliars)
        : undefined;

    if (ended && rows.end) exitingFamiliars?.set(id, rows.end);
    else exitingFamiliars?.delete(id);

    return {
      state: { subagents, ...(exitingFamiliars && { exitingFamiliars }) },
      rows: [
        ...(event.subagent.spells ?? []).map((cast) =>
          castRow(cast, cwd, event.subagent.name),
        ),
        ...update.notices.map((text): DisplayUpdate => ({
          id: randomUUID(),
          kind: 'notice',
          text,
          cwd,
        })),
        ...update.rows.map(({ id, title, text, failed, replace }) =>
          taskRow(cwd, id, title, text, failed, replace),
        ),
      ],
    };
  }

  const index = state.backgroundCommands.findIndex(
    ({ id }) => id === event.command.id,
  );

  const previous = state.backgroundCommands[index];
  const wasHidden = previous && covered(state, previous);

  const command =
    event.command.awaitingExit &&
    (wasHidden || hasFamiliar(state, event.command))
      ? { ...event.command, coveredUntilExit: true }
      : event.command;

  const hidden = covered(state, command);

  if (command.status !== 'running') {
    if (!previous) return;

    const error = command.error;

    const unreported =
      error &&
      !state.subagents.some(
        (agent) =>
          agent.status === 'failed' &&
          command.familiars?.includes(agent.id) &&
          agent.report?.includes(error),
      );

    return {
      state: {
        backgroundCommands: state.backgroundCommands.filter(
          ({ id }) => id !== command.id,
        ),
      },
      rows:
        (wasHidden || hidden) && !unreported
          ? []
          : [
              brewRow(
                cwd,
                command,
                command.runtimeSwitch
                  ? command.status === 'stopped'
                    ? 'Brew stopped for runtime switch'
                    : 'Brew shutdown unconfirmed'
                  : `Brew ${command.status}`,
                command.status === 'failed',
              ),
            ],
    };
  }

  if (!previous)
    return {
      state: { backgroundCommands: [...state.backgroundCommands, command] },
      rows: hidden ? [] : [brewRow(cwd, command, 'Brew started')],
    };

  if (
    previous.awaitingExit === command.awaitingExit &&
    previous.failure === command.failure &&
    previous.carrier === command.carrier &&
    (!command.familiars?.length ||
      isDeepStrictEqual(previous.familiars, command.familiars))
  )
    return;

  return {
    state: {
      backgroundCommands: state.backgroundCommands.with(index, {
        ...command,
        firstListing: previous.firstListing ?? previous,
      }),
    },
    rows:
      !wasHidden && hidden
        ? [brewRow(cwd, command, 'Brew became familiar')]
        : wasHidden && !hidden
          ? [brewRow(cwd, command, 'Brew started')]
          : [],
  };
}

function taskRow(
  cwd: string,
  id: string,
  title: string[],
  text = '',
  failed = false,
  replace = false,
): DisplayUpdate {
  return {
    id,
    kind: 'tool',
    title: title.filter(Boolean).join('  '),
    text,
    done: true,
    ...(failed ? { failed: true } : {}),
    ...(replace ? { replace: true } : {}),
    cwd,
  };
}
