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

/** a wrapper keeps running after its terminal report for its mailbox removal and, on opencode, its usage save; 500 ms more covers its command's usual exit. a wrapper that exits later shows as a brew. */
export const familiarExitGraceMs = removalWindow + usageWaitMs + 500;

type ActivityUpdate = {
  state: Partial<BackgroundState>;
  rows: DisplayUpdate[];
};

type BackgroundEvent = Extract<AgentEvent, { type: 'subagent' | 'command' }>;

/** the events that mark every running familiar and listed background command stopped once their session closes; `owned` familiars belong to Witch, not the session. */
export function stoppedActivity(
  state: BackgroundState,
  owned: (id: string) => boolean,
): BackgroundEvent[] {
  return [
    ...state.subagents
      .filter(({ id, status }) => status === 'running' && !owned(id))
      .map((subagent): BackgroundEvent => ({
        type: 'subagent',
        subagent: { ...subagent, status: 'stopped' },
      })),
    ...state.backgroundCommands.map((command): BackgroundEvent => ({
      type: 'command',
      command: { ...command, status: 'stopped' },
    })),
  ];
}

/** the background commands that show as brews: a running or exiting familiar covers its command. */
export function brews(
  state: Pick<
    BackgroundState,
    'subagents' | 'backgroundCommands' | 'exitingFamiliars'
  >,
): BackgroundCommand[] {
  return state.backgroundCommands.filter(
    (command) => !covered(state, command.familiars),
  );
}

function covered(
  state: Pick<BackgroundState, 'subagents' | 'exitingFamiliars'>,
  familiars: readonly string[] | undefined,
): boolean {
  return (
    familiars?.some(
      (id) =>
        state.exitingFamiliars?.has(id) ||
        state.subagents.some(
          (agent) => agent.id === id && agent.status === 'running',
        ),
    ) ?? false
  );
}

function brewRow(
  cwd: string,
  command: BackgroundCommand,
  title: string,
  failed = false,
) {
  return taskRow(cwd, randomUUID(), [title, command.description], '', failed);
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
      command.familiars?.includes(id) && !covered(next, command.familiars)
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

  const { command } = event;

  const index = state.backgroundCommands.findIndex(
    ({ id }) => id === command.id,
  );

  const previous = state.backgroundCommands[index];
  const { familiars = [] } = { ...previous, ...command };
  const hidden = covered(state, familiars);
  const wasHidden = previous && covered(state, previous.familiars);

  if (command.status !== 'running') {
    if (!previous) return;

    return {
      state: {
        backgroundCommands: state.backgroundCommands.filter(
          ({ id }) => id !== command.id,
        ),
      },
      rows:
        wasHidden || hidden
          ? []
          : [
              brewRow(
                cwd,
                command,
                `Brew ${command.status}`,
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
    !command.familiars?.length ||
    isDeepStrictEqual(previous.familiars, command.familiars)
  )
    return;

  return {
    state: {
      backgroundCommands: state.backgroundCommands.with(index, command),
    },
    rows:
      !wasHidden && hidden
        ? [brewRow(cwd, command, 'Brew became familiar')]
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
