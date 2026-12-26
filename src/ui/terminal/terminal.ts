import type { SessionCoordination } from '../../core/coordination/coordination.js';
import type { Coordinator } from '../../core/coordinator.js';
import {
  sessionStatus,
  liveBackground,
} from '../../core/coordination/coordination-state.js';
import type { Snapshot } from '../../core/snapshot.js';
import type { NotificationSchedule } from '../../persistence/notifications.js';
import { oneLine } from '../links.js';
import { bounded } from '../../bounded.js';

const titleBytes = 240;

function waiting(snapshot: Snapshot) {
  const conversation = snapshot.conversation?.id ?? '';
  const request = snapshot.requests[0];

  if (request)
    return {
      key: `${conversation}/request/${request.id}`,
      reason: {
        approval: 'Approval required',
        question: 'Answer needed',
        elicitation: 'Input required',
      }[request.kind],
    };

  // recovery takes no decision while a native run is active
  if (
    (snapshot.phase === 'recovery' && !snapshot.nativeRunning) ||
    snapshot.phase === 'error'
  )
    return {
      key: `${conversation}/${snapshot.phase}`,
      reason:
        snapshot.phase === 'recovery'
          ? 'Memory recovery required'
          : 'Restart required',
    };

  return undefined;
}

/** a Witch-started answer turn doesn't hold back a user turn's completion. */
function settled(snapshot: Snapshot): boolean {
  return (
    (snapshot.phase === 'idle' || !!snapshot.answering) &&
    !snapshot.queue.length &&
    !snapshot.requests.length &&
    !snapshot.recovery &&
    !snapshot.error
  );
}

/** a self-started run's completion waits for the session to rest: nothing Witch or the native agent still runs. */
function runSettled(snapshot: Snapshot): boolean {
  return (
    snapshot.phase === 'idle' &&
    !snapshot.nativeRunning &&
    !snapshot.automatic &&
    !liveBackground(snapshot) &&
    settled(snapshot)
  );
}

interface DesktopAlert {
  reason: () => string | undefined;
  /** the latest run completion that joined it; an earlier one can't hold once a later run cleared its completion. */
  joined?: () => string | undefined;
  timer?: ReturnType<typeof setTimeout>;
}

const valid = (alert: DesktopAlert) => alert.reason() ?? alert.joined?.();

/** cancellation writes nothing, so a failed stdout cannot force a second shutdown. */
export function watchTerminal(
  coordinator: Pick<Coordinator, 'snapshot' | 'subscribe' | 'report'>,
  coordination: Pick<SessionCoordination, 'snapshot' | 'subscribe'> | undefined,
  write: (data: string) => void,
  schedule?: NotificationSchedule,
): () => void {
  let stopped = false;
  let title = '';
  let active: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let conversationId = coordinator.snapshot.conversation?.id;
  let delivered = coordinator.snapshot.completedTurn;
  let pending: ReturnType<typeof setImmediate> | undefined;
  let deliveredRun = coordinator.snapshot.completedRun;
  let pendingRun: ReturnType<typeof setImmediate> | undefined;
  let disabled = false;
  let desktop: DesktopAlert | undefined;
  /** a written alert whose schedule save hasn't returned, which a run's alert waits out even once it lapses. */
  let saving: DesktopAlert | undefined;

  const message = (reason: string) =>
    `\u001b]777;notify;Witch;${bounded(`${reason}: ${taskName()}`, titleBytes)}\u001b\\`;

  function cancelDesktop() {
    clearTimeout(desktop?.timer);
    desktop = undefined;
  }

  /** `join` lets an alert still waiting for its desktop write carry this reason too, so either keeps it valid. */
  function notify(reason: () => string | undefined, join = false) {
    const current = reason();

    if (current === undefined) return;

    if (!schedule) {
      write(`${message(current)}\u0007`);

      return;
    }

    write('\u0007');

    if (disabled) return;

    if (desktop) {
      if (join) desktop.joined = reason;

      return;
    }

    const alert: DesktopAlert = { reason };
    desktop = alert;

    const attempt = () => {
      void schedule
        .attempt(
          () => {
            if (stopped || desktop !== alert) return undefined;

            const current = valid(alert);

            return current === undefined ? undefined : message(current);
          },
          (data) => {
            saving = alert;
            write(data);
          },
        )
        .then((retry) => {
          const saved = saving === alert;

          if (saved) saving = undefined;

          if (desktop !== alert) {
            if (saved) update();

            return;
          }

          if (retry === undefined) {
            desktop = undefined;
            // a run completion that couldn't join the written alert takes the free slot
            update();
          } else {
            alert.timer = setTimeout(attempt, retry);
            alert.timer.unref();
          }
        })
        .catch((error: unknown) => {
          if (saving === alert) saving = undefined;

          if (stopped || disabled) return;

          disabled = true;
          cancelDesktop();
          coordinator.report(error);
        });
    };

    attempt();
  }

  function taskName(): string {
    const conversation = coordinator.snapshot.conversation;
    const claim = coordination?.snapshot.ownClaim;

    return (
      oneLine(
        (claim?.owner.conversation === conversation?.id
          ? claim?.summary
          : conversation?.title) ?? '',
      ).trim() || 'New conversation'
    );
  }

  function update() {
    if (stopped) return;

    const snapshot = coordinator.snapshot;

    if (snapshot.phase === 'closing') {
      stop();

      return;
    }

    if (desktop && valid(desktop) === undefined) cancelDesktop();

    const conversation = snapshot.conversation;

    if (conversation?.id !== conversationId) {
      conversationId = conversation?.id;
      delivered = snapshot.completedTurn;
      deliveredRun = snapshot.completedRun;
      clearImmediate(pending);
      pending = undefined;
      clearImmediate(pendingRun);
      pendingRun = undefined;
      cancelDesktop();
    }

    const status = snapshot.requests.length
      ? 'waiting'
      : snapshot.phase === 'cleaning' && snapshot.cleaningTitle
        ? snapshot.cleaningTitle
        : sessionStatus(snapshot);

    const next = bounded(
      `Witch | ${status}${conversation ? ` | ${taskName()}` : ''}`,
      titleBytes,
    );

    if (next !== title) {
      title = next;
      write(`\u001b]2;${title}\u001b\\`);
    }

    const wait = waiting(snapshot);

    if (wait?.key !== active) {
      clearInterval(timer);
      timer = undefined;
      active = wait?.key;

      if (wait) {
        const reason = () => {
          const current = waiting(coordinator.snapshot);

          return current?.key === wait.key ? current.reason : undefined;
        };

        notify(reason);
        timer = setInterval(() => notify(reason), 15_000);
        timer.unref();
      }
    }

    const completed = snapshot.completedTurn;
    const run = snapshot.completedRun;

    if (
      snapshot.phase === 'recovery' ||
      snapshot.phase === 'error' ||
      snapshot.error
    ) {
      delivered = completed;
      deliveredRun = run;
    }

    if (!completed || completed === delivered || !settled(snapshot)) {
      clearImmediate(pending);
      pending = undefined;
    } else if (!pending) {
      const owner = conversationId;

      const current = () => {
        const latest = coordinator.snapshot;

        return (
          latest.conversation?.id === owner &&
          latest.completedTurn === completed &&
          settled(latest)
        );
      };

      pending = setImmediate(() => {
        pending = undefined;

        if (stopped || !current()) return;

        delivered = completed;
        notify(() => (current() ? 'Turn complete' : undefined));
      });

      pending.unref();
    }

    if (!run || run === deliveredRun || !runSettled(snapshot)) {
      clearImmediate(pendingRun);
      pendingRun = undefined;
    } else if (!pendingRun) {
      const owner = conversationId;

      // once scheduled it cancels as a turn's does, riding through a peer answer, and when a familiar runs or a background command is listed
      const current = () => {
        const latest = coordinator.snapshot;

        return (
          latest.conversation?.id === owner &&
          latest.completedRun === run &&
          settled(latest) &&
          !liveBackground(latest)
        );
      };

      pendingRun = setImmediate(() => {
        pendingRun = undefined;

        if (
          stopped ||
          !current() ||
          !runSettled(coordinator.snapshot) ||
          saving
        )
          return;

        deliveredRun = run;
        notify(() => (current() ? 'Turn complete' : undefined), true);
      });

      pendingRun.unref();
    }
  }

  const unsubscribe = coordinator.subscribe(update);
  const unsubscribeCoordination = coordination?.subscribe(update);

  function stop() {
    if (stopped) return;

    stopped = true;
    unsubscribe();
    unsubscribeCoordination?.();
    clearInterval(timer);
    clearImmediate(pending);
    clearImmediate(pendingRun);
    cancelDesktop();
  }

  update();

  return stop;
}
