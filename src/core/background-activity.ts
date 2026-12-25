import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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

/** the background commands that show as brews: a command shows as its familiars while any of them runs. */
export function brews(
  state: Pick<Snapshot, 'subagents' | 'backgroundCommands'>,
): BackgroundCommand[] {
  return state.backgroundCommands.filter(
    ({ familiars }) =>
      !state.subagents.some(
        ({ id, status }) => status === 'running' && familiars?.includes(id),
      ),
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
  const { familiars = [] } = { ...previous, ...command };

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
      // its familiars' rows cover a command that launched any: a familiar's wrapper exits with that familiar's result a
      // moment after its last report. only a failure or stop after they all completed adds a row
      rows:
        !familiars.length ||
        (command.status !== 'completed' &&
          state.subagents.every(
            ({ id, status }) =>
              status === 'completed' || !familiars.includes(id),
          ))
          ? [brewRow(`Brew ${command.status}`, command.status === 'failed')]
          : [],
    };
  }

  if (!previous)
    return {
      state: { backgroundCommands: [...state.backgroundCommands, command] },
      // a command first listed after it launched familiars is covered by their rows
      rows: familiars.length ? [] : [brewRow('Brew started')],
    };

  if (
    !command.familiars?.length ||
    isDeepStrictEqual(previous.familiars, command.familiars)
  )
    return;

  // the command stays listed after its familiars end, since a script can keep running or launch another
  return {
    state: {
      backgroundCommands: state.backgroundCommands.with(index, command),
    },
    rows: previous.familiars?.length ? [] : [brewRow('Brew became familiar')],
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
