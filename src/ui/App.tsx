import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Box,
  Text,
  measureElement,
  useInput,
  useStdout,
  useWindowSize,
} from 'ink';
import type { DOMElement, ElementMetrics } from 'ink';
import stringWidth from 'string-width';
import type { UserRequest } from '../agents/types.js';
import type { Coordinator } from '../core/coordinator.js';
import type { Snapshot } from '../core/snapshot.js';
import type { JobWatch } from '../core/jobs/jobs.js';
import type { BuildWatch } from '../core/repository/build-watch.js';
import type { RepositoryWatch } from '../core/repository/repository.js';
import {
  agentActive,
  runningOnItsOwn,
} from '../core/coordination/coordination-state.js';
import { brews } from '../core/background-activity.js';
import { agentWorking, contextStart } from '../core/state.js';
import { modelKey, modelName } from '../core/runtime/models.js';
import type { StateStore } from '../persistence/store.js';
import { parseCommands, safeQueueMerge } from './commands/commands.js';
import type { View } from './commands/choices.js';
import { CommandView, useCommandViews } from './commands/CommandView.js';
import { CommandWindow } from './commands/CommandWindow.js';
import { chatLayout, toolHintLines } from './chat-layout.js';
import { Input } from './input/Input.js';
import { inputRows } from './input/input-layout.js';
import type { InputHandle } from './input/Input.js';
import type { InputBuffer } from './input/input-buffer.js';
import { Request } from './Request.js';
import { Preview } from './Preview.js';
import type { PreviewHandle } from './Preview.js';
import { usePreview } from './usePreview.js';
import { previewLayout } from './preview-layout.js';
import { Recovery, useDiscardPrompt } from './Recovery.js';
import { pageStart } from './scroll-page-layout.js';
import {
  canExpandDiff,
  diffExpansionHint,
  diffCopyRows,
} from './transcript/diff.js';
import type { Graphics } from './transcript/images.js';
import { TranscriptLayout } from './transcript/transcript-layout.js';
import type { ScrollAnchor } from './transcript/transcript-layout.js';
import { linkify, oneLine, plain } from './links.js';
import { useLiveState } from './useLiveState.js';
import { useDrafts } from './input/useDrafts.js';
import { usePromptHistory } from './input/usePromptHistory.js';
import { useCompletion } from './input/useCompletion.js';
import {
  sameBounds,
  useClick,
  useFrame,
  usePointer,
} from './terminal/mouse.js';
import type { Cell } from './terminal/mouse.js';
import type { Screen } from './terminal/screen.js';
import { scrollTarget, transcriptViewport } from './transcript/viewport.js';
import type { TranscriptViewport } from './transcript/viewport.js';
import { visibleRows } from './transcript/visible-rows.js';
import { useSelection } from './useSelection.js';
import { Activity } from './status/Activity.js';
import { agentActivity } from './status/agent-activity.js';
import { useCasting } from './status/cast.js';
import { elapsed } from './status/elapsed.js';
import { Sidebar } from './status/Sidebar.js';
import { sidebarWidth, usagePlacement } from './status/sidebar-layout.js';
import { TooltipLayer } from './Tooltip.js';
import type { delegation } from './commands/delegation.js';
import {
  StatusLine,
  useLocalAvailability,
  useStatusTime,
} from './status/StatusLine.js';
import { statusFooter } from './status/status-rows.js';
import { PhaseRow } from './status/PhaseRow.js';
import { useToolFocus } from './transcript/useToolFocus.js';
import { useExitConfirm } from './useExitConfirm.js';
import { useFlash } from './useFlash.js';
import { accent, colors, potion } from './theme.js';
import { wrapSourceLines } from './wrap.js';

const unwatched = () => () => {};
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const queueRowLimit = 4096;

/** rows the reminder and the pinned diff header take above the transcript. */
function reservedRows({
  pinned,
  header,
}: Pick<TranscriptViewport, 'pinned' | 'header'>): number {
  return Number(pinned) + Number(header !== undefined);
}

/** bound the text Ink measures on every redraw. Ink clips the marker and prompt together. */
function queuedPrompt(prompt: string, width: number) {
  const text = oneLine(prompt);

  for (const { segment, index } of graphemes.segment(text)) {
    // a single cell can contain an unbounded number of combining marks.
    if (text.length > queueRowLimit && index + segment.length >= queueRowLimit)
      return text.slice(0, index) + '…';

    width -= stringWidth(segment);

    if (width < 0) return text.slice(0, index + segment.length);
  }

  return text;
}

function queueMerges(
  snapshot: Pick<
    Snapshot,
    'queue' | 'commandsPending' | 'pendingCompaction' | 'skills'
  >,
  draft: string,
): boolean {
  return (
    !snapshot.commandsPending &&
    !snapshot.pendingCompaction &&
    safeQueueMerge(snapshot.queue, draft, snapshot.skills)
  );
}

/** the request the view draws: the head, or over recovery the head a native run asked, else the first no Witch turn owns. */
const drawnRequest = ({ phase, nativeRunning, requests }: Snapshot) =>
  phase !== 'recovery' || nativeRunning
    ? requests[0]
    : requests.find(({ replayed }) => replayed);

function sameRequest(request: UserRequest, current?: UserRequest) {
  return request.instance
    ? request.instance === current?.instance
    : request === current;
}

function coversRequest(view: View, snapshot: Snapshot) {
  if (view.kind === 'page')
    return (
      !!view.coveredRequest &&
      sameRequest(view.coveredRequest, snapshot.requests[0])
    );

  return (
    (view.kind === 'picker' || view.kind === 'chat') && !!view.coversRequest
  );
}

export function App({
  coordinator,
  repository,
  build,
  onExit,
  onRestart,
  initialPrompt,
  graphics,
  screen,
  jobs,
  store,
  policy,
  checkConnection,
  checkLaunch,
  checkLocal,
  copy,
}: {
  coordinator: Coordinator;
  /** the project's Git status for the status line, which leaves Git out without it. */
  repository?: Pick<RepositoryWatch, 'snapshot' | 'subscribe'>;
  /** whether a newer build waits for `/restart`, which the top row never shows without it. */
  build?: Pick<BuildWatch, 'snapshot' | 'subscribe'>;
  /** draws images in the transcript, which leaves them out without it. */
  graphics?: Graphics;
  screen?: Screen;
  /** the agents' and `!` commands' jobs, which /jobs lists and stops; it lists none without them. */
  jobs?: Pick<JobWatch, 'list' | 'stop'>;
  /** keeps the prompts ↑ recalls across runs; without it, ↑ recalls only this run's. */
  store?: Pick<StateStore, 'prompts' | 'addPrompt'>;
  /** where /delegation reads and saves the routing policy; without it, /delegation shows the default and refuses a change. */
  policy?: Parameters<typeof delegation>[1];
  /** whether opencode's provider is connected, which /delegation asks the pinned opencode without it. */
  checkConnection?: Parameters<typeof delegation>[3];
  /** why an opencode familiar can't start in a directory; without it, /delegation offers opencode whatever the conversation's directory. */
  checkLaunch?: Parameters<typeof delegation>[4];
  checkLocal?: (signal: AbortSignal) => Promise<boolean>;
  onExit(): void;

  /** replaces Witch with a fresh one on this conversation; /restart does nothing without it. */
  onRestart?(): void;

  /** puts text on the clipboard, where Cmd+C sends the visible text selection, and calls `copied` once the clipboard holds it. */
  copy?(text: string, copied: () => void): void;
  /** sent once loading and cleanup end idle with nothing reported and tools unfocused, or ahead of a prompt submitted while waiting; otherwise left as the draft. */
  initialPrompt?: string;
}) {
  const subscription = useMemo(
    () => (notify: () => void) => {
      let scheduled: ReturnType<typeof setTimeout> | undefined;

      const unsubscribe = coordinator.subscribe(() => {
        if (scheduled !== undefined) return;

        scheduled = setTimeout(() => {
          scheduled = undefined;
          notify();
        }, 40);
      });

      return () => {
        clearTimeout(scheduled);
        unsubscribe();
      };
    },
    [coordinator],
  );

  const state = useSyncExternalStore(subscription, () => coordinator.snapshot);
  const held = state.heldAnswer;
  const native = state.native;
  const model = native?.model;

  // the reported pair rather than the requested effort, which a model selection updates only after the new model reports
  const effort =
    native?.effortModel === undefined
      ? native?.nativeEffort === undefined
        ? native?.effort
        : native.nativeEffort
      : model && model === native.effortModel
        ? native.nativeEffort
        : null;

  const repositoryStatus = useSyncExternalStore(
    repository?.subscribe ?? unwatched,
    () => repository?.snapshot,
  );

  const update = useSyncExternalStore(
    build?.subscribe ?? unwatched,
    () => build?.snapshot ?? false,
  );

  const coordination = useSyncExternalStore(
    coordinator.coordination?.subscribe ?? unwatched,
    () => coordinator.coordination?.snapshot,
  );

  const imageLoads = useSyncExternalStore(
    graphics?.subscribe ?? unwatched,
    () => graphics?.version,
  );

  const preview = usePreview(coordinator.coordination?.preview);
  const output = useStdout();
  const size = useWindowSize();
  const columns = Math.max(1, size.columns);
  const sidebar = columns - sidebarWidth >= 80;
  const width = sidebar ? columns - sidebarWidth : columns;
  const padding = width >= 7 ? 1 : 0;
  const bodyWidth = width - padding * 2;
  const footerPadding = width >= 3 ? 1 : 0;
  const height = Math.max(1, size.rows);
  const phaseRows = Number(height > 2);
  const statusTime = useStatusTime(state.accounts);
  const local = useLocalAvailability(checkLocal, statusTime);
  const usage = usagePlacement(state, sidebar, height, statusTime, local);
  // the compiler needs the native fallback's string type to memoize its consumers.
  const cwd = state.conversation?.cwd ?? String(process.cwd());
  const [top, topRef, setAnchor] = useLiveState<ScrollAnchor | null>(null);

  const [seen, seenRef, setSeen] = useLiveState({
    conversation: state.conversation?.id,
    items: state.items,
  });

  const setTop = (anchor: ScrollAnchor | null) => {
    if (topRef.current === null || anchor === null)
      setSeen({ conversation: state.conversation?.id, items: state.items });

    setAnchor(anchor);
  };

  const commandViews = useCommandViews({
    coordinator,
    jobs,
    policy,
    checkConnection,
    checkLaunch,
    onExit,
    onRestart,
    toEnd: () => setTop(null),
  });

  const {
    view,
    viewRef,
    leaving,
    leavingRef,
    batches,
    dismissPicker,
    pageScroll,
    setPageScroll,
  } = commandViews;

  const toolFocus = useToolFocus(state.conversation?.id);
  const exit = useExitConfirm(onExit);
  const [copied, showCopied] = useFlash(1000);
  const composer = useRef<InputHandle>(null);
  const previewHandle = useRef<PreviewHandle>(null);

  const run = (operation: Promise<unknown>, failed?: () => void) => {
    void operation.catch((error: unknown) => {
      failed?.();
      coordinator.report(error);
    });
  };

  const { browsing, recall, recalled, recalledLive, remember, browse, reset } =
    usePromptHistory({
      store,
      cwd,
      directory: state.conversation?.cwd,
      composer,
      run,
    });

  const { drafts, draftOf, draftToAppend, merged, setDraft } = useDrafts(
    coordinator,
    recall,
  );

  const [buffer, bufferRef, setBuffer] = useLiveState<InputBuffer>({
    value: '',
    cursor: 0,
  });

  const pendingPrompt = useRef(initialPrompt);
  const [layout] = useState(() => new TranscriptLayout(graphics));

  const transcript = useMemo(
    () =>
      layout.render(
        state.items,
        bodyWidth,
        toolFocus.expanded,
        toolFocus.fullDiffs,
        imageLoads,
      ),
    [
      layout,
      state.items,
      bodyWidth,
      toolFocus.expanded,
      toolFocus.fullDiffs,
      imageLoads,
    ],
  );

  const casting = useCasting(state.items);
  const transcriptBox = useRef<DOMElement>(null);
  const newMessagesBox = useRef<DOMElement>(null);

  const drawnNewMessages = useRef<{
    node: DOMElement;
    bounds: ElementMetrics;
  }>(undefined);

  const pressedNewMessages = useRef<Cell>(undefined);
  const liveAgent = state.native?.agent ?? state.conversation?.agent;

  /** a draft belongs to its conversation, so typing waits for the load or a switch to open one. */
  const composerOpen = (snapshot: Snapshot, leaving: string | undefined) =>
    !!snapshot.conversation &&
    snapshot.conversation.id !== leaving &&
    !['closing', 'error'].includes(snapshot.phase);

  const composerPhase = composerOpen(state, leaving);
  const working = agentWorking(state.phase);
  const active = agentActive(state);
  const own = runningOnItsOwn(state);
  const agent = agentActivity(state);

  const completion = useCompletion({
    open: view.kind === 'chat' && composerPhase && held === undefined,
    focused: toolFocus.focused,
    focusedRef: toolFocus.focusedRef,
    liveAgent,
    skills: state.skills,
    buffer,
    bufferRef,
    recalled,
    recalledLive,
    composer,
    projectFiles: () => coordinator.projectFiles(),
    run,
  });

  const { list, listSelected } = completion;
  const selectedTool = toolFocus.selectedTool(transcript);

  const diffHint =
    toolFocus.focused && selectedTool?.diff && canExpandDiff(selectedTool.diff)
      ? diffExpansionHint(toolFocus.fullDiffs.has(selectedTool.id))
      : undefined;

  const recovering = state.phase === 'recovery';

  const requestHidden = recovering
    ? !drawnRequest(state)
    : coversRequest(view, state);

  const request = requestHidden ? undefined : drawnRequest(state);
  const chat = view.kind === 'chat' && !request && !recovering;
  const toolHint = toolFocus.focused ? toolHintLines(bodyWidth, diffHint) : [];

  useFrame(() => {
    if (!chat && !request) previewHandle.current = null;

    const node = newMessagesBox.current;

    drawnNewMessages.current = node
      ? { node, bounds: measureElement(node) }
      : undefined;
  });

  const controls = {
    anchored: top !== null && seen.conversation === state.conversation?.id,
    working: active,
    pending:
      state.pendingCompaction || !!state.pendingModel || !!state.pendingMemory,
    message: agent !== undefined,
    list: list?.items.length ?? 0,
    hints: toolHint.length,
  };

  const chatHeight = height - phaseRows;
  const desired = chatLayout(chatHeight, bodyWidth, controls);

  const release = chat
    ? desired.commands + (controls.anchored ? 0 : desired.gap)
    : 0;

  const {
    lines: status,
    errors: errorRows,
    yielded,
  } = statusFooter(
    {
      ...usage.status,
      model: model && liveAgent ? modelName(state, liveAgent, model) : model,
      effort,
      usage: state.usage,
      openedAt: state.openedAt,
      cwd,
      repository: repositoryStatus,
    },
    statusTime,
    {
      width: width - 2 * footerPadding,
      height,
      headerRows: phaseRows,
      error: state.error,
      bodyRows: Math.min(chatHeight, chat ? desired.minimumRows : 6),
      release,
    },
  );

  const bodyHeight = height - phaseRows - status.length - errorRows.length;
  const draftWidth = bodyWidth - (desired.border ? 4 : 0);

  const draftRows = useMemo(
    () => inputRows(buffer.value, draftWidth, true),
    [buffer.value, draftWidth],
  );

  const bodyControls = {
    ...controls,
    // keep the lone spare row for the transcript only if the complete footer still fits.
    yielded:
      yielded && chatHeight - desired.minimumRows === 1
        ? Math.min(yielded + 1, release)
        : yielded,
    composerBeforeRelease: Math.min(desired.composer, draftRows),
  };

  const fitted = chatLayout(bodyHeight, bodyWidth, bodyControls);
  const { list: listRows, transcript: minimumTranscriptRows } = fitted;

  // from the height rather than the last render, so a key read with the `/` that opens a list sees it
  const completionFits =
    chatLayout(bodyHeight, bodyWidth, { ...bodyControls, list: 1 }).list > 0;

  const shownList = (current: InputBuffer) =>
    completionFits ? completion.liveList(current) : undefined;

  const composerWidth = bodyWidth - (fitted.border ? 4 : 0);

  const wrappedInputRows = useMemo(
    () =>
      composerWidth === draftWidth
        ? draftRows
        : inputRows(buffer.value, composerWidth, true),
    [buffer.value, composerWidth, draftWidth, draftRows],
  );

  const composerRows = Math.min(fitted.composer, wrappedInputRows);
  const previewHeight = fitted.content - composerRows;

  // the transcript keeps at least half, so the reply a preview is shown for stays readable
  const previewSpace = previewLayout(
    previewHeight,
    Math.max(
      minimumTranscriptRows,
      Math.ceil((previewHeight - state.queue.length) / 2),
    ) + state.queue.length,
    bodyWidth,
    chat ? preview : undefined,
  );

  const freeRows = previewSpace.body;
  const listFirst = Math.max(0, listSelected - listRows + 1);

  const queued = useMemo(
    () => state.queue.map((prompt) => queuedPrompt(prompt, bodyWidth)),
    [state.queue, bodyWidth],
  );

  const boundary = state.items[contextStart(state.items) - 1];
  const clearedAt = boundary && transcript.starts.get(boundary.id);

  const viewport = (anchor: ScrollAnchor | null, read = seen) =>
    transcriptViewport({
      anchor,
      read,
      conversation: state.conversation?.id,
      items: state.items,
      queue: state.queue.length,
      freeRows,
      minimumRows: minimumTranscriptRows,
      transcript,
      clearedAt,
    });

  const {
    pinned,
    header,
    newMessages,
    queueRows,
    height: transcriptHeight,
    top: scrollTop,
  } = viewport(top);

  const scrollTo = (row: number | null) =>
    setTop(row === null ? null : (transcript.anchorAt(row) ?? null));

  const focusedStart = toolFocus.focused
    ? selectedTool && transcript.starts.get(selectedTool.id)
    : undefined;

  const previousFocus = useRef<{
    focused: boolean;
    minimized?: string;
    visibleTool?(): string | undefined;
  }>({ focused: false });

  // Tab and Restore can both cost transcript rows. Restore must respect a
  // deliberate scroll away from the focused tool.
  useLayoutEffect(() => {
    const before = previousFocus.current;

    const visible = (top: number, height: number) =>
      focusedStart !== undefined &&
      focusedStart >= top &&
      focusedStart < top + height;

    previousFocus.current = {
      focused: toolFocus.focused,
      minimized: chat && preview?.minimized ? preview.status.id : undefined,
      visibleTool() {
        // a wheel report can move the anchor in the same read as Restore.
        const current = viewport(topRef.current, seenRef.current);

        return visible(current.top, current.height)
          ? selectedTool?.id
          : undefined;
      },
    };

    if (focusedStart === undefined || visible(scrollTop, transcriptHeight))
      return;

    if (
      !before.focused ||
      (chat &&
        preview &&
        !preview.minimized &&
        before.minimized === preview.status.id &&
        before.visibleTool?.() === selectedTool?.id)
    )
      scrollTo(focusedStart);
  });

  /** scrolls from the latest position, so two page keys in one read move two pages. */
  const scrollBy = (rows: number, page = false) => {
    const current = viewport(topRef.current, seenRef.current);
    const { top, followTop } = current;
    const next = scrollTarget(current, rows, page);

    // an anchored view can reach the bottom after output shrinks without resuming follow mode
    if (next !== top || (next === followTop && topRef.current !== null))
      setTop(next === followTop ? null : (transcript.anchorAt(next) ?? null));

    return next !== top;
  };

  const currentConversation = () =>
    coordinator.snapshot.conversation?.id === state.conversation?.id;

  const chatShown = () =>
    currentConversation() &&
    viewRef.current.kind === 'chat' &&
    (viewRef.current.coversRequest || !coordinator.snapshot.requests.length) &&
    coordinator.snapshot.phase !== 'recovery';

  const onNewMessages = ({ column, row }: Cell) => {
    const drawn = drawnNewMessages.current;

    if (!drawn || drawn.node !== newMessagesBox.current || !chatShown())
      return false;

    const { x, y, width, height } = drawn.bounds;

    return (
      column >= x &&
      column < x + width &&
      row >= y &&
      row < y + height &&
      sameBounds(drawn.bounds, measureElement(drawn.node))
    );
  };

  const markerAt = (anchor: ScrollAnchor, column: number) => {
    const item = transcript.items.find(({ id }) => id === anchor.item);

    return item?.kind === 'tool' &&
      column < 3 &&
      transcript.rowOf(anchor) === transcript.starts.get(item.id)
      ? item
      : undefined;
  };

  const copySelection = (text: string) => copy?.(text, showCopied);

  const selection = useSelection({
    source: {
      ...transcript,
      rowOf: (anchor: ScrollAnchor) =>
        transcript.starts.has(anchor.item)
          ? transcript.rowOf(anchor)
          : undefined,
      sameAnchor: (a: ScrollAnchor, b: ScrollAnchor) =>
        a.item === b.item && a.line === b.line && a.offset === b.offset,
    },
    identity: state.conversation?.id,
    continueDragOnChange: true,
    width,
    bodyWidth,
    box: transcriptBox,
    top: scrollTop,
    shown: chatShown,
    viewport: () => {
      const current = viewport(topRef.current, seenRef.current);

      return {
        ...current,
        originShift: reservedRows(current) - reservedRows({ pinned, header }),
      };
    },
    scrollBy,
    covers: () => !!pressedNewMessages.current,
    previewHandle,
    copy: copySelection,
    markerAt: (anchor, column) => !!markerAt(anchor, column),
  });

  const busy = working || ['editing', 'closing'].includes(state.phase);

  /** `composer` marks a submission the composer clears once it returns. */
  const submit = (text: string, composer = false): boolean => {
    // Enter while tools are focused toggles a tool, and one the composer would refuse keeps the draft, even in the
    // same read as the Tab or switch before it. a lone `!` has no command to run
    if (
      toolFocus.focusedRef.current ||
      !composerOpen(coordinator.snapshot, leavingRef.current) ||
      /^!\s*$/.test(text)
    )
      return false;

    const found = parseCommands(text, coordinator.snapshot.skills);

    if (found) {
      remember(text);
      commandViews.submit(found);

      return true;
    }

    setTop(null);
    // a prompt sent while the load connects would otherwise run ahead of the one Witch started with
    const initial = pendingPrompt.current;
    pendingPrompt.current = undefined;

    if (initial !== undefined) submit(initial);

    remember(text);
    run(coordinator.send(text, { composer }));

    return true;
  };

  const draft =
    (browsing.index === -1 ? draftOf(drafts, state) : browsing.texts.get(-1)) ??
    '';

  const draftEmpty = draft.length === 0;
  /** the conversation the composer shows, whose draft and returned prompts it writes. */
  const shownConversation = state.conversation?.id ?? '';

  /** puts text back ahead of the draft, with the cursor after the text while the composer shows; it ends browsing, so the draft is the one typed before it. */
  const prepend = (text: string) => {
    const value = merged(text);
    reset();

    if (composer.current) composer.current.set({ value, cursor: text.length });
    else setDraft(shownConversation, value);
  };

  /** puts the queue back ahead of the draft, as Claude Code's ↑ does. */
  const unqueue = () => {
    const snapshot = coordinator.snapshot;

    if (!snapshot.queue.length) return false;

    if (snapshot.phase !== 'error' && !queueMerges(snapshot, draftToAppend()))
      return false;

    const text = snapshot.queue.join('\n');

    if (!coordinator.unqueue(shownConversation, merged(text)).length)
      return false;

    prepend(text);

    return true;
  };

  /** puts a prompt Claude took back unread ahead of the draft, under the same safe-merge rule as the queue. */
  const giveBack = () => {
    // live, since a hold an earlier effect of this render took isn't in `state` yet; another conversation's slot is refused
    const snapshot = coordinator.snapshot;
    const text = snapshot.takenBack;

    if (
      snapshot.heldAnswer !== undefined ||
      text === undefined ||
      (snapshot.phase !== 'error' &&
        !queueMerges({ ...snapshot, queue: [text] }, draftToAppend()))
    )
      return;

    if (coordinator.giveBack(shownConversation, merged(text))) prepend(text);
  };

  const changeComposer = (value: string, cursor: number) => {
    if (held !== undefined) {
      setBuffer({ value, cursor });

      return;
    }

    const previous = bufferRef.current;
    const next = { value, cursor };
    setDraft(shownConversation, value);
    setBuffer(next);
    completion.changed(previous, next);
  };

  /** ↑ on the first line takes the queue back, or else shows an older prompt; ↓ on the last line shows a newer one. */
  const arrow = (direction: 'up' | 'down', current: InputBuffer) =>
    // arrows while tools are focused move through tools, even in the same read as Tab
    toolFocus.focusedRef.current ||
    (completionFits && completion.move(direction, current)) ||
    (direction === 'up'
      ? !current.value.slice(0, current.cursor).includes('\n') &&
        (coordinator.snapshot.queue.length
          ? (unqueue(), true)
          : browse('up', current))
      : !current.value.slice(current.cursor).includes('\n') &&
        browse('down', current));

  /** Enter runs the selected command or skill, and inserts a file without sending; a send starts browsing again at the newest. */
  const submitComposer = (text: string) => {
    // the Enter that follows a picker choice in one read was typed before the chosen command's view could open
    if (commandViews.chosenInRead.current) return false;

    if (held !== undefined) {
      if (parseCommands(text, coordinator.snapshot.skills)) return false;

      const original = state.queue[held]!;

      if (
        coordinator.composer.resolve(shownConversation, held, original, text)
      ) {
        reset();

        // withdrawing the first of two identical answers leaves the same editor mounted.
        if (
          coordinator.snapshot.heldAnswer === held &&
          coordinator.snapshot.queue[held] === original
        )
          composer.current?.set({ value: original, cursor: original.length });
      }

      return false;
    }

    if (coordinator.snapshot.heldAnswer !== undefined) return false;

    const open = shownList(bufferRef.current);

    if (open?.kind === 'file') {
      completion.complete(open);

      return false;
    }

    const accepted = submit(
      open ? `/${open.items[completion.selectedIndex(open)]!.name}` : text,
      true,
    );

    if (accepted) reset();

    return accepted;
  };

  useEffect(() => {
    setTop(null);
    const id = state.conversation?.id ?? '';

    return () => {
      // the shown prompt became this conversation's draft, so the one typed before browsing goes back
      const { index, texts } = recall.current;

      if (index !== -1) setDraft(id, texts.get(-1)!);

      reset();
    };
  }, [state.conversation?.id]);

  useEffect(() => {
    const prompt = pendingPrompt.current;

    if (
      prompt === undefined ||
      state.phase === 'starting' ||
      state.phase === 'cleaning'
    )
      return;

    pendingPrompt.current = undefined;

    if (state.phase !== 'idle' || state.error || !submit(prompt))
      prepend(prompt);
  }, [state.phase]);

  // a queued turn that never reached the agent comes back to edit, or to copy once nothing will run it. rechecked on
  // every snapshot, since a hold can start and end between renders
  useEffect(() => {
    if (
      (state.phase === 'error' ||
        (state.phase === 'idle' && !state.queueOwned && held === undefined)) &&
      state.queue.length
    )
      unqueue();
  }, [state, draftEmpty]);

  // rechecked on every snapshot, since a hold can start and end between renders, and on every edit
  useEffect(giveBack, [state, draft]);
  const recovery = recovering ? state.recovery : undefined;
  const [submitted, setSubmitted] = useState<typeof recovery>();

  const [confirming, confirmingRef, setConfirming] = useLiveState<
    { recovery: NonNullable<typeof recovery> } | undefined
  >(undefined);

  const confirmDiscard = !!recovery && confirming?.recovery === recovery;
  const changed = !!submitted && submitted !== recovery;
  const ready = useRef(false);

  useEffect(() => {
    if (state.phase === 'recovery') setPageScroll(pageStart);
  }, [state.phase]);

  useLayoutEffect(() => {
    if (!recovery) {
      if (state.phase !== 'editing') setSubmitted(undefined);

      return;
    }

    ready.current = false;

    const timer = setTimeout(() => {
      ready.current = true;
    }, 500);

    return () => clearTimeout(timer);
  }, [recovery, state.phase]);

  const conflict = recovery?.kind === 'conflict';
  const waiting = !!recovery && !!state.nativeRunning;

  const confirmation = useDiscardPrompt(
    confirmDiscard && !waiting && !request ? confirming : undefined,
    size,
    bodyWidth,
    bodyHeight,
  );

  const pageLines = useMemo(() => {
    const root = recovery?.root ?? cwd;

    const explanation = conflict
      ? `${recovery.paths.length ? `Conflicting paths:\n${recovery.paths.map(plain).join('\n')}` : 'This conflict has no single path.'}\n\nCommit that could not be published:`
      : '';

    const diff = diffCopyRows(
      wrapSourceLines(linkify(recovery?.diff ?? '', root), bodyWidth),
    );

    return explanation
      ? [...wrapSourceLines(linkify(explanation, root), bodyWidth), ...diff]
      : diff;
  }, [recovery, conflict, cwd, bodyWidth]);

  usePointer((pointer, cell, presses) => {
    if (pointer === 'press')
      pressedNewMessages.current = onNewMessages(cell) ? cell : undefined;
    else if (pointer === 'release') pressedNewMessages.current = undefined;

    selection.point(pointer, cell, presses);
  });

  useClick(() => {
    if (
      pressedNewMessages.current &&
      onNewMessages(pressedNewMessages.current) &&
      viewport(topRef.current, seenRef.current).newMessages
    ) {
      pressedNewMessages.current = undefined;
      setTop(null);
    }

    const pressed = selection.pressed();
    const tool = pressed && markerAt(pressed.anchor, pressed.column);

    if (tool) toolFocus.toggle(tool, transcript.members(tool.id));
  });

  const stopTurn = () => {
    run(coordinator.interrupt());
    batches.cancel();
    dismissPicker(false);
  };

  useInput((input, key) => {
    if (key.eventType === 'release') return;

    // keep a buffered Ctrl+L in its text event. splitting it out can turn a pasted carriage return into Enter.
    if ((key.ctrl && input === 'l') || input.includes('\f')) {
      if (screen) graphics?.retransmit();

      return screen?.redraw(output);
    }

    if (key.ctrl && input === 'c') {
      const live = coordinator.snapshot;

      if (live.phase === 'closing') return onExit();

      if (request) {
        if (!currentConversation()) return;

        const first = drawnRequest(live);

        if (first && sameRequest(request, first)) {
          if (live.phase === 'recovery' || first.replayed)
            run(
              coordinator.respond(first.id, {
                decision:
                  first.decisions?.includes('cancel') === false
                    ? 'decline'
                    : 'cancel',
              }),
            );
          else stopTurn();
        } else if (
          !recovering &&
          live.phase !== 'recovery' &&
          !request.replayed &&
          (agentWorking(live.phase) || live.nativeRunning)
        )
          stopTurn();

        return;
      }

      if (recovering && drawnRequest(live)) return;

      if (recovering) onExit();
      else if (
        busy ||
        state.requests.length ||
        batches.pending ||
        coordinator.snapshot.waitingForUsage
      ) {
        stopTurn();
      } else if (
        viewRef.current.kind === 'chat' &&
        !toolFocus.focusedRef.current &&
        composerOpen(state, leavingRef.current) &&
        bufferRef.current.value
      )
        composer.current?.set({ value: '', cursor: 0 });
      else exit.press();

      return;
    }

    if (selection.key(input, key)) return;

    if (request) {
      if (!recovering && key.ctrl && input === 'p')
        run(commandViews.showCommands(true));

      return;
    }

    const modified = key.ctrl || key.meta || key.super;

    if (state.phase === 'recovery') {
      if (drawnRequest(coordinator.snapshot)) return;

      if (
        key.escape &&
        !modified &&
        (state.pendingModel ||
          coordinator.switchAwaitingRecovery ||
          coordinator.reviewFollowUpActive)
      ) {
        run(coordinator.interrupt());
        batches.cancel();

        return;
      }

      if (
        !recovery ||
        key.eventType === 'repeat' ||
        modified ||
        coordinator.snapshot.recovery !== recovery ||
        coordinator.snapshot.nativeRunning
      )
        return;

      if (!ready.current) return;

      // plain terminals cannot distinguish a delayed repeat from a fresh press
      if (changed) {
        if (key.return) setSubmitted(undefined);

        return;
      }

      // a cancel and a new discard can arrive in one read before Ink redraws.
      const pending = confirmingRef.current;
      const confirmingDiscard = pending?.recovery === recovery;

      if (confirmingDiscard) {
        if (key.escape || input === 'n') setConfirming(undefined);

        if (input !== 'y' || !confirmation?.accepts(pending)) return;
      } else if (input === 'd' && recovery.confirmDiscard) {
        setConfirming({ recovery });

        return;
      }

      const decision =
        confirmingDiscard || input === 'd'
          ? 'discard'
          : input === 'a' &&
              recovery.kind === 'pending' &&
              !recovery.discardOnly
            ? 'accept'
            : input === 'k' && recovery.kind === 'conflict'
              ? 'keep'
              : undefined;

      if (decision) {
        setConfirming(undefined);
        setSubmitted(recovery);
        run(coordinator.recoverMemory(decision));
      }

      return;
    }

    const open = shownList(bufferRef.current);

    if (open && (key.tab || key.escape)) {
      if (key.tab) completion.complete(open);
      else completion.dismiss();

      return;
    }

    // a list too short to draw takes Tab, so it neither completes unseen nor focuses tools
    if (key.tab && completion.liveList(bufferRef.current)) return;

    if (key.escape) {
      const current = viewRef.current;

      // Escape while Models opens over a request drops the command, as it dismisses a picker
      if (current.kind === 'chat' && current.coversRequest) {
        batches.cancel(false);
        dismissPicker();
      } else if (current.kind !== 'chat') dismissPicker();
      else if (toolFocus.focusedRef.current) toolFocus.setFocused(false);
      else if (
        busy ||
        batches.pending ||
        coordinator.snapshot.waitingForUsage ||
        coordinator.reviewFollowUpActive ||
        state.phase === 'cleaning' ||
        coordinator.snapshot.sourceReserved ||
        // a memory edit can start or leave its pending row for editing before the next render
        coordinator.snapshot.pendingMemory ||
        coordinator.snapshot.phase === 'editing'
      ) {
        run(coordinator.interrupt());
        batches.cancel();
      }

      return;
    }

    if (key.ctrl && input === 'p') {
      // inside a picker that covers a request, Ctrl+P keeps the request covered
      run(commandViews.showCommands(state.requests.length > 0));

      return;
    }

    if (commandViews.handleKey(input, key)) return;

    if (key.pageUp) scrollBy(-1, true);

    if (key.pageDown) scrollBy(1, true);

    if (key.tab) toolFocus.setFocused(!toolFocus.focusedRef.current);

    if (toolFocus.focusedRef.current)
      toolFocus.key(input, key, transcript, (id) =>
        id === null
          ? setTop(null)
          : scrollTo(transcript.starts.get(id) ?? null),
      );
  });

  let body;

  if (request)
    body = (
      <Request
        key={request.instance ?? request.id}
        request={request}
        recovering={recovering}
        copy={copySelection}
        current={() =>
          currentConversation() &&
          sameRequest(request, drawnRequest(coordinator.snapshot))
        }
        preview={preview}
        previewHandle={previewHandle}
        width={bodyWidth}
        height={bodyHeight}
        cwd={cwd}
        respond={(response, failed) => {
          const { snapshot } = coordinator;
          const live = snapshot.requests.find(({ id }) => id === request.id);

          if (
            (request.instance || live?.instance) &&
            (!currentConversation() ||
              !sameRequest(request, drawnRequest(snapshot)))
          )
            return failed();

          run(coordinator.respond(request.id, response), failed);
        }}
      />
    );
  else if (state.phase === 'recovery') {
    body = (
      <Recovery
        confirmation={confirmation?.hints}
        waiting={waiting}
        discardOnly={recovery?.discardOnly}
        changed={changed}
        identity={recovery}
        copy={copySelection}
        current={() =>
          currentConversation() &&
          coordinator.snapshot.phase === 'recovery' &&
          coordinator.snapshot.recovery === recovery &&
          !drawnRequest(coordinator.snapshot)
        }
        conflict={conflict}
        lines={pageLines}
        height={bodyHeight}
        width={bodyWidth}
        scroll={pageScroll}
        setScroll={setPageScroll}
      />
    );
  } else if (view.kind !== 'chat') {
    body = (
      <CommandView
        views={commandViews}
        copy={copySelection}
        current={() =>
          currentConversation() &&
          coordinator.snapshot.phase !== 'recovery' &&
          (!coordinator.snapshot.requests.length ||
            (viewRef.current.kind !== 'chat' &&
              coversRequest(viewRef.current, coordinator.snapshot)))
        }
        width={bodyWidth}
        height={bodyHeight}
        cwd={cwd}
        coordination={coordination}
      />
    );
  } else {
    const visible = visibleRows(transcript.lines, {
      top: scrollTop,
      height: transcriptHeight,
      casting,
      starts: transcript.starts,
      selectedRow: focusedStart,
      ends: selection.ends,
      width: bodyWidth,
    });

    body = (
      <Box flexDirection="column" height={bodyHeight}>
        {pinned && (
          <Text wrap="truncate-end">
            Earlier messages shown here are outside the agent's context.
          </Text>
        )}
        {header !== undefined && <Text wrap="truncate-end">{header}</Text>}
        <Box ref={transcriptBox} height={transcriptHeight} overflow="hidden">
          <Text>
            {state.items.length
              ? visible.join('\n')
              : colors.dim(
                  'Start a conversation. Use /model to choose a Codex or Claude Code model.\nShared memory carries verified preferences between conversations.\nCtrl+P opens commands; /help lists keyboard controls.',
                )}
          </Text>
        </Box>
        <Preview
          ref={previewHandle}
          pane={preview}
          width={bodyWidth}
          layout={previewSpace}
        />
        <Box height={fitted.message} overflow="hidden" flexShrink={0}>
          {agent?.message && (
            <Text dimColor wrap="truncate-end">
              {`${elapsed(Math.max(0, statusTime - agent.message.at))} AGO · ${agent.message.text}`}
            </Text>
          )}
        </Box>
        {fitted.pending > 0 && (
          <Text dimColor wrap="truncate-end">
            Pending:{' '}
            {[
              ...(state.pendingCompaction ? ['/compact'] : []),
              ...(state.pendingModel
                ? [
                    `/model ${modelKey(state.pendingModel)}${state.pendingModel.effort ? ` ${state.pendingModel.effort}` : ''}`,
                  ]
                : []),
              ...(state.pendingMemory
                ? [
                    `memory ${state.pendingMemory.action} ${oneLine(state.pendingMemory.note ?? 'project essentials')}`,
                  ]
                : []),
            ].join('; ')}
          </Text>
        )}
        {queueRows > 0 && (
          <Box height={queueRows} flexDirection="column" overflow="hidden">
            {queued.slice(0, queueRows).map((prompt, index) => (
              <Text key={index} dimColor wrap="truncate-end">
                {index === held
                  ? `Edit reply without its question ❯ ${prompt}`
                  : `❯ ${prompt}`}
              </Text>
            ))}
          </Box>
        )}
        <CommandWindow items={state.items} height={fitted.commands} />
        <Box
          height={fitted.gap}
          overflow="hidden"
          flexShrink={0}
          justifyContent="center"
        >
          {newMessages && fitted.gap > 0 && (
            <Box ref={newMessagesBox}>
              <Text color={accent} inverse>
                {' ↓ New messages '}
              </Text>
            </Box>
          )}
        </Box>
        <Box height={fitted.activity} overflow="hidden" flexShrink={0}>
          {active && (
            <Activity
              key={state.activityStartedAt}
              startedAt={state.activityStartedAt}
              compacting={state.phase === 'running' && state.nativeCompacting}
              quietSince={agent?.quietSince}
              reasonedAt={agent?.reasonedAt}
              doing={agent?.doing}
              own={own}
            />
          )}
        </Box>
        <Box
          borderStyle={fitted.border ? 'bold' : undefined}
          borderColor={
            toolFocus.focused
              ? 'gray'
              : buffer.value.startsWith('!')
                ? potion
                : accent
          }
          height={composerRows + (fitted.border ? 2 : 0)}
          paddingX={fitted.border ? 1 : 0}
          flexShrink={0}
        >
          <Input
            key={
              held === undefined
                ? shownConversation
                : JSON.stringify([shownConversation, held, state.queue[held]])
            }
            width={composerWidth}
            height={composerRows}
            shell={held === undefined}
            active={!toolFocus.focused && composerPhase}
            ref={composer}
            initialValue={
              held === undefined
                ? (draftOf(drafts, state) ?? '')
                : state.queue[held]
            }
            placeholder={
              held !== undefined
                ? 'Press Enter to remove this reply'
                : state.waitingForUsage
                  ? 'Waiting for included usage. Esc stops delivery.'
                  : state.queue.length
                    ? queueMerges(state, draft)
                      ? 'Press ↑ to edit queued messages'
                      : 'Messages remain queued'
                    : undefined
            }
            onChange={changeComposer}
            onSubmit={submitComposer}
            onArrow={held === undefined ? arrow : undefined}
            shiftArrows={selection.active}
            onPaste={coordinator.paste}
          />
        </Box>
        {list ? (
          <Box height={listRows} flexDirection="column" overflow="hidden">
            {(list.kind === 'file'
              ? list.items.map((path) => `@${path}`)
              : list.items.map(
                  ({ name, argumentHint, description }) =>
                    `/${name}${argumentHint ? ` ${argumentHint}` : ''} ${description}`,
                )
            )
              .slice(listFirst, listFirst + listRows)
              .map((text, row) => (
                <Text
                  key={listFirst + row}
                  inverse={listFirst + row === listSelected}
                  wrap="truncate-end"
                >
                  {/* Ink keeps OSC 8 links, so a project's file name or skill description could forge one */}
                  {oneLine(text)}
                </Text>
              ))}
          </Box>
        ) : (
          toolFocus.focused && (
            <Box height={listRows} overflow="hidden">
              <Text dimColor>{toolHint.slice(0, listRows).join('\n')}</Text>
            </Box>
          )
        )}
      </Box>
    );
  }

  return (
    <Box width={size.columns} height={size.rows} overflow="hidden">
      <TooltipLayer>
        <Box width={columns} height={height}>
          <Box flexDirection="column" width={width} height={height}>
            <Box
              height={phaseRows}
              flexShrink={0}
              paddingX={padding}
              overflow="hidden"
            >
              <PhaseRow
                state={state}
                reading={top !== null && view.kind === 'chat'}
                counts={!sidebar}
                exitArmed={exit.armed}
                copied={copied}
                update={update}
                width={bodyWidth}
              />
            </Box>
            <Box
              flexDirection="column"
              height={bodyHeight}
              flexShrink={0}
              paddingX={padding}
              overflow="hidden"
            >
              {body}
            </Box>
            {errorRows.length > 0 && (
              <Box
                height={errorRows.length}
                paddingX={footerPadding}
                overflow="hidden"
              >
                <Text color="red">{errorRows.join('\n')}</Text>
              </Box>
            )}
            <StatusLine lines={status} padding={footerPadding} />
          </Box>
          {sidebar && (
            <Sidebar
              height={height}
              activity={coordinator.pentacle}
              brews={brews(state)}
              subagents={state.subagents}
              models={state.models}
              peers={coordination?.peers}
              usage={usage.sidebar}
            />
          )}
        </Box>
      </TooltipLayer>
    </Box>
  );
}
