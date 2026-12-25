import { randomUUID } from 'node:crypto';
import type { AgentEvent, BackgroundCommand } from '../agents/types.js';
import type { Snapshot } from './snapshot.js';
import { updateFamiliar } from './familiars.js';
import { castRow } from './spells.js';
import type { DisplayUpdate } from './state.js';

type BackgroundState = Pick<
  Snapshot,
  'subagents' | 'backgroundCommands' | 'models'
>;

type BackgroundEvent = Extract<AgentEvent, { type: 'subagent' | 'command' }>;

/** the events that mark every running familiar and brew stopped once their session closes; `owned` familiars belong to Witch, not the session. */
export function stoppedActivity(
  state: BackgroundState,
  owned: (id: string) => boolean,
): BackgroundEvent[] {
  const stopped = (command: BackgroundCommand): BackgroundEvent => ({
    type: 'command',
    command: { ...command, status: 'stopped' },
  });

  return [
    // a command behind its running familiar stops first, so it adds no end row beside that familiar's
    ...state.backgroundCommands
      .filter((command) => !isBrew(command, state.subagents))
      .map(stopped),
    ...state.subagents
      .filter(({ id, status }) => status === 'running' && !owned(id))
      .map((subagent): BackgroundEvent => ({
        type: 'subagent',
        subagent: { ...subagent, status: 'stopped' },
      })),
    ...brews(state).map(stopped),
  ];
}

/** the background commands that show as brews: a command shows as its familiar while that familiar runs. */
export function brews(
  state: Pick<Snapshot, 'subagents' | 'backgroundCommands'>,
): BackgroundCommand[] {
  return state.backgroundCommands.filter((command) =>
    isBrew(command, state.subagents),
  );
}

function isBrew(
  { familiar }: BackgroundCommand,
  subagents: Snapshot['subagents'],
): boolean {
  return (
    !familiar ||
    !subagents.some(({ id, status }) => id === familiar && status === 'running')
  );
}

export function updateBackgroundActivity(
  state: BackgroundState,
  event: BackgroundEvent,
  cwd: string,
): { state: Partial<BackgroundState>; rows: DisplayUpdate[] } | undefined {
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

    return {
      state: { subagents },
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

  const brewRow = (title: string, failed = false) =>
    taskRow(cwd, randomUUID(), [title, command.description], '', failed);

  if (command.status !== 'running') {
    if (!previous) return;

    return {
      state: {
        backgroundCommands: state.backgroundCommands.filter(
          ({ id }) => id !== command.id,
        ),
      },
      // a command still behind its running familiar ends with that familiar's row
      rows: isBrew({ ...previous, ...command }, state.subagents)
        ? [brewRow(`Brew ${command.status}`, command.status === 'failed')]
        : [],
    };
  }

  if (!previous)
    return {
      state: { backgroundCommands: [...state.backgroundCommands, command] },
      rows: isBrew(command, state.subagents) ? [brewRow('Brew started')] : [],
    };

  if (!command.familiar || previous.familiar === command.familiar) return;

  // the command stays listed after its familiar ends, since a script can keep running or launch another
  return {
    state: {
      backgroundCommands: state.backgroundCommands.with(index, command),
    },
    rows: previous.familiar ? [] : [brewRow('Brew became familiar')],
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
