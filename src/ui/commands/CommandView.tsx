import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, flushSync } from 'ink';
import type { Key } from 'ink';
import { dirname, join } from 'node:path';
import { runningCommand } from '../../core/background-activity.js';
import type { Coordinator } from '../../core/coordinator.js';
import type { JobWatch } from '../../core/jobs/jobs.js';
import { modelKey, modelTarget } from '../../core/runtime/models.js';
import { agentLabel } from '../../core/snapshot.js';
import type { CoordinationSnapshot } from '../../core/coordination/coordination-state.js';
import { errorMessage } from '../../errors.js';
import {
  CommandBatches,
  commandText,
  type CommandResult,
} from './command-batches.js';
import { commands } from './commands.js';
import type { WitchCommand, CommandName } from './commands.js';
import type { Picker, View } from './choices.js';
import { conversationLabel } from './conversations.js';
import { delegation } from './delegation.js';
import { permissionsPage } from './permissions.js';
import { elapsed } from '../status/elapsed.js';
import { helpText } from './help.js';
import { Input } from '../input/Input.js';
import { hyperlink, linkify, oneLine, plain } from '../links.js';
import { useLiveState } from '../useLiveState.js';
import { markdown } from '../transcript/markdown.js';
import { chooseModel } from './model-choice.js';
import { coordinationText } from './peers.js';
import { ScrollPage } from '../ScrollPage.js';
import { pageStart, pageTop } from '../scroll-page-layout.js';
import type { PagePosition } from '../scroll-page-layout.js';
import { useFrame } from '../terminal/mouse.js';
import { piped } from '../theme.js';
import { usePicker } from './usePicker.js';
import { wrapSourceLines } from '../wrap.js';
import type { WrappedLines } from '../wrap.js';

export function useCommandViews({
  coordinator,
  jobs,
  policy,
  checkConnection,
  checkLaunch,
  onExit,
  onRestart,
  toEnd,
}: {
  coordinator: Coordinator;
  jobs?: Pick<JobWatch, 'list' | 'stop'>;
  policy?: Parameters<typeof delegation>[1];
  checkConnection?: Parameters<typeof delegation>[3];
  checkLaunch?: Parameters<typeof delegation>[4];
  onExit(): void;

  onRestart?(): void;

  toEnd(): void;
}) {
  const [view, viewRef, setView] = useLiveState<View>({ kind: 'chat' });
  const [batches] = useState(() => new CommandBatches(coordinator));

  const {
    picker,
    dismissPicker,
    choose,
    changeQuery,
    choices,
    selected,
    pickerInput,
    chosenInRead,
    moveSelection,
    drawRows,
    close,
  } = usePicker({
    view,
    viewRef,
    setView,
    report: (error) => coordinator.report(error),
  });

  useEffect(
    () => () => {
      close();
      batches.close();
    },
    [batches],
  );

  const [pageScroll, setPageScroll] = useState<PagePosition>(pageStart);

  const openPage = (next: View) => {
    setPageScroll(pageStart);
    setView(next);
  };

  /** the open permissions page, which follows the live session: a later report from the runtime replaces its text. */
  const permissionsOpen = useRef<View | undefined>(undefined);

  /** the last restart warning: its page and lines, the rows frames have shown at one width and the lines shown in full. */
  const restartWarning = useRef<
    | {
        page: View;
        lines: readonly WarningLine[];
        rows?: { width: number; seen: Set<number> };
        shown: Set<number>;
      }
    | undefined
  >(undefined);

  const permissions = permissionsPage(coordinator.snapshot);

  // through setView, which keeps the scroll position, and also while a request covers the page
  useEffect(() => {
    const shown = viewRef.current;

    if (
      shown !== permissionsOpen.current ||
      shown.kind !== 'page' ||
      shown.text === permissions
    )
      return;

    const next = { ...shown, text: permissions };
    permissionsOpen.current = next;
    setView(next);
  }, [permissions]);

  const [leaving, leavingRef, setLeaving] = useLiveState<string | undefined>(
    undefined,
  );

  /** a task refusal stays transient, but stops the command batch that requested it. */
  const changeTask = async (operation: Promise<void>): Promise<boolean> => {
    try {
      await operation;

      if (viewRef.current.kind === 'chat')
        openPage({ kind: 'coordination', mode: 'task' });

      return true;
    } catch (error) {
      coordinator.notice(errorMessage(error), { save: false });

      return false;
    }
  };

  /** a switch shows the old conversation until the next opens, so its draft cannot go to the new one. */
  const leave = async (operation: () => Promise<void>) => {
    if (coordinator.snapshot.phase !== 'idle') return operation();

    setLeaving(coordinator.snapshot.conversation?.id);

    return operation().finally(() => setLeaving(undefined));
  };

  const showMemory = async (active: () => boolean) => {
    const memory = await coordinator.memoryView();

    const notes = await coordinator.memory.catalog(
      memory.revision,
      memory.scope,
    );

    const noteChoices = await Promise.all(
      notes.map(async (note) => ({
        id: note.path,
        label: `${note.path}${note.deleted ? ' (deleted)' : ''}`,
        search: note.deleted
          ? ''
          : await coordinator.memory.read(memory.revision, note.path),
        cwd: memory.root,
      })),
    );

    if (!active()) return false;

    return picker(
      'Shared memory',
      [{ id: '+', label: 'Edit project essentials' }, ...noteChoices],
      (file) => {
        if (file === '+') return coordinator.editMemory();

        if (notes.find((note) => note.path === file)?.deleted)
          return showHistory(file, active);

        openPage({
          kind: 'page',
          title: file,
          text: noteChoices.find((choice) => choice.id === file)!.search,
          link: memory.root && join(memory.root, file),
          note: file,
        });
      },
    );
  };

  const showHistory = async (file: string, active = () => true) => {
    const memory = await coordinator.memoryView();
    const history = await coordinator.memory.history(memory.revision, file);

    if (!active()) return false;

    return picker(
      'Restore a memory version',
      history.map((item) => ({
        id: item.revision,
        label: `${item.revision.slice(0, 8)} ${item.subject}`,
      })),
      (revision) => coordinator.restoreMemory(file, revision),
    );
  };

  const showJobs = async (active: () => boolean) => {
    const found = (await jobs?.list()) ?? [];

    if (!active()) return false;

    if (!found.length) {
      openPage({ kind: 'page', title: 'Jobs', text: 'No jobs are running.' });

      return true;
    }

    return picker(
      'Jobs · choose one to stop',
      found.map((job) => ({
        id: String(job.group),
        label: `${Math.round(job.cpu)}% CPU · ${elapsed(Date.now() - job.startedAt)} · ${job.command}`,
      })),
      (id) => {
        if (active())
          return jobs!.stop(found.find(({ group }) => String(group) === id)!);

        openPage({
          kind: 'page',
          title: 'Jobs',
          text: 'The /jobs command was canceled. Press Ctrl+P and choose /jobs to stop the job.',
        });

        return false;
      },
    );
  };

  /** a request covered while Models opens shows again when Models doesn't open. */
  const uncoverRequest = () => {
    const current = viewRef.current;

    if (current.kind === 'chat' && current.coversRequest)
      setView({ kind: 'chat' });
  };

  const executeCommand = async (
    { name, argument }: WitchCommand,
    active: () => boolean,
    seen: WarningSeen,
  ): Promise<CommandResult> => {
    switch (name) {
      case 'new':
        await leave(() => coordinator.newConversation(argument || undefined));

        break;

      case 'sessions': {
        const conversations = await coordinator.conversations();

        if (!active()) return false;

        return picker(
          'Conversations',
          conversations.map((conversation) => ({
            id: conversation.id,
            label: conversationLabel(conversation),
            cwd: conversation.cwd,
          })),
          (id) => {
            toEnd();

            return leave(() => coordinator.selectConversation(id));
          },
        );
      }

      case 'peers':
        openPage({ kind: 'coordination', mode: 'peers' });

        break;

      case 'task':
        if (argument === 'release')
          return changeTask(coordinator.releaseTask());

        if (/^take\s+\S/.test(argument))
          return changeTask(coordinator.takeTask(argument.slice(4).trim()));

        if (argument) {
          coordinator.notice(
            'Use /task, /task release or /task take <reference>.',
            { save: false },
          );

          return false;
        }

        openPage({ kind: 'coordination', mode: 'task' });

        break;

      case 'model': {
        const covered = coordinator.snapshot.requests[0];

        const modelPicker: Picker = (title, choices, choose, options) =>
          picker(
            title,
            choices,
            (id) => {
              if (active()) return choose(id);

              // the picker already uncovered the request, which would take an Escape later in Enter's read
              flushSync(() =>
                openPage({
                  kind: 'page',
                  title: 'Models',
                  coveredRequest: covered,
                  text: 'The pending choice was canceled. Press Ctrl+P and choose /model to try again.',
                }),
              );

              return false;
            },
            { ...options, coversRequest: true },
          );

        const host = {
          coordinator,
          picker: modelPicker,
          toChat(handoff: boolean) {
            setView({ kind: 'chat' });

            if (handoff) toEnd();
          },
        };

        if (argument) {
          const [id, effort] = argument.split(/\s+/);
          await chooseModel(host, id!, effort);

          break;
        }

        let refreshed: boolean;

        try {
          refreshed = await coordinator.refreshModels();
        } catch (error) {
          uncoverRequest();

          throw error;
        }

        if (!refreshed || !active()) {
          uncoverRequest();

          return false;
        }

        const { native, conversation, models } = coordinator.snapshot;
        const agent = native?.agent ?? conversation!.agent;

        // claude reports its resolved id, which the catalog may list only by the alias the session stores
        const current = [native?.model, conversation!.sessions[agent]?.model]
          .map((id) => id && modelKey({ agent, id }))
          .find((key) => models.some((model) => modelKey(model) === key));

        return modelPicker(
          'Models · type an ID or choose one',
          models.map((model) => ({
            id: modelKey(model),
            label: `${agentLabel(coordinator.snapshot.agents, model.agent)} · ${model.label}`,
            exact: model.id,
          })),
          (id) => chooseModel(host, id, undefined, active),
          { custom: true, current },
        );
      }

      case 'delegation': {
        const text = await delegation(
          argument,
          policy,
          coordinator,
          checkConnection,
          checkLaunch,
          active,
        );

        if (!text || !active()) return false;

        openPage({ kind: 'page', title: 'Delegation', text });

        break;
      }

      case 'permissions': {
        const page: View = {
          kind: 'page',
          title: 'Permissions',
          text: permissionsPage(coordinator.snapshot),
          // a path is shown as it is, and Markdown would read `a*b*c` as emphasis
          styled: true,
        };

        permissionsOpen.current = page;
        openPage(page);

        break;
      }

      case 'review':
        return coordinator.review(argument);

      case 'compact':
        return coordinator.compact();

      case 'clear':
        await coordinator.clear();

        break;

      case 'memory':
        return showMemory(active);

      case 'jobs':
        return showJobs(active);

      case 'help':
        openPage({
          kind: 'page',
          title: 'Keyboard help',
          text: helpText(),
          styled: true,
        });

        break;

      case 'restart': {
        // the running /restart leads the commands that never ran
        const [, ...dropped] = batches.cancel(false);
        const stopping = stoppedByRestart(coordinator.snapshot);

        if (onRestart && stopping.some(({ run }) => !seen.runs.has(run))) {
          const lines = restartWarningLines(stopping, [
            ...seen.unreported,
            ...dropped,
          ]);

          const page: View = {
            kind: 'page',
            title: 'Restart',
            text: lines.map(({ text }) => text).join('\n'),
            styled: true,
          };

          restartWarning.current = { page, lines, shown: new Set() };
          openPage(page);
        } else onRestart?.();

        break;
      }

      case 'exit':
        batches.cancel(false);
        onExit();

        break;

      default:
        return name satisfies never;
    }

    return true;
  };

  const canNavigate = ({ name, argument }: WitchCommand): boolean => {
    if (name !== 'model') return name === 'jobs';

    const state = coordinator.snapshot;

    if (!state.conversation) return false;

    const id = argument.split(/\s+/)[0];

    if (!id) return true;

    try {
      return (
        modelTarget(
          id,
          state.conversation.agent,
          state.agents.map((agent) => agent.id),
          state,
        ).agent !== state.conversation.agent
      );
    } catch {
      // normal command execution reports an invalid choice in batch order.
      return false;
    }
  };

  /** a /restart is judged by what frames had shown of the last warning when it was sent, since a frame can show that page before a queued repeat runs. */
  const submit = (input: readonly WitchCommand[]) => {
    const warning = restartWarning.current;
    const seen: WarningSeen = { runs: new Set(), unreported: new Set() };

    warning?.lines.forEach((line, index) => {
      const shown = warning.shown.has(index);

      if ('run' in line && shown) seen.runs.add(line.run);

      if (line.command && !shown) seen.unreported.add(line.command);
    });

    batches.submit(
      input,
      (command, active) => executeCommand(command, active, seen),
      canNavigate,
    );
  };

  const command = (name: CommandName) => submit([{ name, argument: '' }]);

  const handleKey = (input: string, key: Key): boolean => {
    const modified = key.ctrl || key.meta || key.super;

    if (view.kind === 'picker') {
      moveSelection(key);

      return true;
    }

    if (view.kind !== 'chat') {
      if (view.kind === 'page' && view.note && !modified) {
        if (input === 'e') {
          setView({ kind: 'chat' });

          void coordinator
            .editMemory(view.note)
            .catch((error: unknown) => coordinator.report(error));
        }

        if (input === 'h') {
          void showHistory(view.note, () => viewRef.current === view).catch(
            (error: unknown) => coordinator.report(error),
          );
        }
      }

      return true;
    }

    return false;
  };

  return {
    view,
    viewRef,
    leaving,
    leavingRef,
    batches,
    pageScroll,
    setPageScroll,
    pickerInput,
    chosenInRead,
    choices,
    selected,
    drawRows,
    changeQuery,
    choose,
    dismissPicker,
    handleKey,
    showCommands: (modelsOnly = false) =>
      picker(
        'Commands',
        commands
          .filter(({ id }) => !modelsOnly || id === 'model')
          .map(({ id, label, aliases = [] }) => ({
            id,
            label: `${[id, ...aliases].map((name) => `/${name}`).join(', ')}  ${label}`,
          })),
        (id) => command(id as CommandName),
        { coversRequest: modelsOnly, coversChoice: modelsOnly },
      ),
    submit,
    /** records what a frame shows of a restart warning, so what a request, another view or the page's edge hides never counts. */
    drew: (
      shown: View,
      lines: WrappedLines,
      width: number,
      scroll: PagePosition,
      height: number,
    ) => {
      const warning = restartWarning.current;

      if (warning?.page !== shown) return;

      // rows number one wrapping: kept while a request covers the page, started over at another width
      if (warning.rows?.width !== width)
        warning.rows = { width, seen: new Set() };

      for (const line of shownLines(lines, scroll, height, warning.rows.seen))
        warning.shown.add(line);
    },
  };
}

/** a replacement can share a command's id and start time, but never its first listing. */
function stoppedByRestart({
  backgroundCommands,
  subagents,
  unlistedCommands,
}: Coordinator['snapshot']): { run: unknown; label: string }[] {
  return [
    ...backgroundCommands.filter(runningCommand).map((command) => ({
      run: command.unlisted ?? command.firstListing ?? command,
      label: `background command ${oneLine(command.description)}`,
    })),
    ...unlistedCommands.map((command) => ({
      run: command,
      label: `unconfirmed background command ${oneLine(command.description)}`,
    })),
    ...subagents
      .filter(({ status }) => status === 'running')
      .map(({ rows, name }) => ({
        run: rows.start,
        label: `familiar ${oneLine(name)}`,
      })),
  ];
}

/** a line of the restart warning's page, with the run it names or the dropped command it shows. */
interface WarningLine {
  text: string;
  run?: unknown;
  command?: WitchCommand;
}

/** what frames had shown of a restart warning: the runs a repeated /restart counts for, and the dropped commands it still owes a report. */
interface WarningSeen {
  runs: Set<unknown>;
  unreported: Set<WitchCommand>;
}

/** the restart warning's page, shown as written: what a restart stops, how to go ahead and the commands it dropped. */
function restartWarningLines(
  stopping: readonly { run: unknown; label: string }[],
  dropped: readonly WitchCommand[],
): WarningLine[] {
  return [
    { text: 'A restart stops this running work:' },
    ...stopping.map(({ run, label }) => ({ text: `  ${label}`, run })),
    { text: '' },
    {
      text: 'To go ahead, close this page and run /restart again. It warns again for a running background command or familiar this page has not shown.',
    },
    ...(dropped.length
      ? [
          { text: '' },
          { text: 'These commands did not run:' },
          // as typed, less terminal controls. only a command's first line is indented: a copy would carry any other indent into the argument
          ...dropped.flatMap((command) =>
            plain(commandText(command))
              .split(/\r\n?|\n/)
              .map((text, line) => ({
                text: line ? text : `  ${text}`,
                command,
              })),
          ),
        ]
      : []),
  ];
}

/** adds the rows a frame shows of a page to `seen`, and returns the lines whose every row has been seen. */
function shownLines(
  lines: WrappedLines,
  scroll: PagePosition,
  height: number,
  seen: Set<number>,
): number[] {
  const count = lines.reduce((rows, line) => rows + line.length, 0);
  const top = pageTop(lines, scroll, count, height);

  for (let row = top; row < Math.min(count, top + height); row++) seen.add(row);

  let next = 0;

  return lines.flatMap((line, index) => {
    const first = next;
    next += line.length;

    return line.every((_, part) => seen.has(first + part)) ? [index] : [];
  });
}

function pageContent(
  view: View,
  cwd: string,
  coordination: CoordinationSnapshot | undefined,
): { title: string; text: string } | undefined {
  switch (view.kind) {
    case 'page':
      return {
        // a note's file name can hold a line break, and Ink keeps OSC 8 links
        title: oneLine(view.title),
        text: view.styled
          ? view.text
          : markdown(
              view.text,
              cwd,
              view.note === undefined
                ? cwd
                : view.link
                  ? dirname(view.link)
                  : null,
            ),
      };

    case 'coordination':
      return {
        title: view.mode === 'peers' ? 'Repository sessions' : 'Current task',
        text: coordinationText(coordination, view.mode),
      };

    case 'chat':

    case 'picker':
      return;
  }
}

export function CommandView({
  views,
  width: bodyWidth,
  height: bodyHeight,
  cwd,
  coordination,
  copy,
  current,
}: {
  views: ReturnType<typeof useCommandViews>;
  width: number;
  height: number;
  cwd: string;
  coordination: CoordinationSnapshot | undefined;
  copy?(text: string): void;

  current?(): boolean;
}) {
  const {
    view,
    choices,
    selected,
    pageScroll,
    setPageScroll,
    pickerInput,
    changeQuery,
    choose,
    drawRows,
  } = views;

  const pageCoordination =
    view.kind === 'coordination' ? coordination : undefined;

  const { title, lines: pageLines } = useMemo(() => {
    const content = pageContent(view, cwd, pageCoordination);

    return {
      title: content?.title ?? '',
      lines: wrapSourceLines(content?.text ?? '', bodyWidth),
    };
  }, [view, cwd, pageCoordination, bodyWidth]);

  const pageHeading = Number(bodyHeight >= 3);
  const pageHint = Number(bodyHeight >= 2);

  const pageRows =
    bodyHeight - pageHeading - pageHint - Number(bodyHeight >= 4);

  useFrame(() => views.drew(view, pageLines, bodyWidth, pageScroll, pageRows));

  const page = (
    <ScrollPage
      width={bodyWidth}
      identity={view}
      copy={copy}
      current={() => (current?.() ?? true) && views.viewRef.current === view}
      lines={pageLines}
      height={pageRows}
      scroll={pageScroll}
      setScroll={setPageScroll}
      arrows
    />
  );

  const heading = Number(bodyHeight >= 4);
  const hint = Number(bodyHeight >= 3);

  const count = Math.max(
    0,
    bodyHeight - 1 - heading - hint - Number(bodyHeight >= 5),
  );

  // a layout effect, so the rest of the read that opened the picker sees its rows
  useLayoutEffect(() => {
    drawRows(view.kind === 'picker' ? count : 0);
  });

  if (view.kind === 'picker') {
    const first = Math.max(0, selected - count + 1);
    const empty = count > 0 && !choices.length;

    return (
      <Box flexDirection="column" height={bodyHeight}>
        <Box height={heading} flexShrink={0} overflow="hidden">
          <Text bold wrap="truncate-end">
            {plain(view.title)}
          </Text>
        </Box>
        <Box height={count} flexDirection="column" overflow="hidden">
          {empty && <Text dimColor> No matches</Text>}
          {choices.slice(first, first + count).map((choice, index) => {
            // a note name can hold a line break
            const label = ` ${oneLine(choice.label)}${choice.id === view.current ? ' · current' : ''} `;

            return (
              <Text
                key={choice.id}
                inverse={first + index === selected}
                wrap="truncate-end"
              >
                {choice.cwd ? linkify(label, choice.cwd) : label}
              </Text>
            );
          })}
        </Box>
        <Input
          ref={pickerInput}
          key={view.title}
          width={bodyWidth}
          height={1}
          active
          multiline={false}
          placeholder="Filter, then Enter"
          onChange={changeQuery}
          onSubmit={choose}
        />
        <Box height={hint} flexShrink={0} overflow="hidden">
          <Text dimColor wrap="truncate-end">
            {piped(['↑/↓ CHOOSE', 'ENTER SELECT', 'ESC BACK'])}
          </Text>
        </Box>
      </Box>
    );
  } else if (view.kind !== 'chat') {
    return (
      <Box flexDirection="column" height={bodyHeight}>
        {pageHeading > 0 && (
          <Text bold wrap="truncate-end">
            {view.kind === 'page' && view.link
              ? hyperlink(title, view.link, cwd)
              : title}
          </Text>
        )}
        {page}
        {pageHint > 0 && (
          <Text dimColor wrap="truncate-end">
            {piped([
              ...(view.kind === 'page' && view.note
                ? ['e EDIT', 'h HISTORY']
                : []),
              '↑/↓ SCROLL',
              'ESC BACK',
            ])}
          </Text>
        )}
      </Box>
    );
  }

  return null;
}
