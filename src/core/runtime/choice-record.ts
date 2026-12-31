import { Refusal } from '../../errors.js';
import { waitWhile } from '../snapshot.js';
import type { SessionLink } from '../session-link.js';
import type { SwitchHost } from '../switch-host.js';

/** the saved transcript rows of one accepted `/model` choice: its acceptance, a waiting choice's turn to interrupting, then the first outcome, so each choice ends once. */
export class ChoiceRecord {
  private state: 'new' | 'accepted' | 'settled' = 'new';
  private saved = false;
  private waiting = false;

  /** `notice` returns whether it saved the row. */
  constructor(
    private readonly label: string,
    private readonly notice: (text: string) => boolean,
  ) {}

  /** the outcome row reached the conversation's history, so no transient notice needs to repeat it. */
  get outcomeSaved(): boolean {
    return this.saved;
  }

  /** the first call writes, and so does a waiting choice's first interrupt; any other later call, such as the retry after memory recovery, writes nothing. */
  accept(timing?: 'waits' | 'interrupts'): void {
    if (this.state === 'accepted' && this.waiting && timing === 'interrupts') {
      this.waiting = false;

      this.notice(
        `Model choice: ${this.label}, now interrupts the current work`,
      );

      return;
    }

    if (this.state !== 'new') return;

    this.state = 'accepted';
    this.waiting = timing === 'waits';

    const next =
      timing === 'waits'
        ? ', waits for running work'
        : timing === 'interrupts'
          ? ', interrupts the current work'
          : '';

    this.notice(`Model choice: ${this.label}${next}`);
  }

  applied(): void {
    this.settle(`Model applied: ${this.label}`);
  }

  canceled(reason: string): void {
    this.settle(`Model choice canceled: ${reason}`);
  }

  /** a route that never waits, such as a change applied during a turn, accepts with its outcome. */
  private settle(text: string): void {
    if (this.state === 'settled') return;

    this.accept();
    this.state = 'settled';
    this.saved = this.notice(text);
  }
}

function interruptOnWork(link: SessionLink, wake: () => boolean) {
  const { ownedFamiliars } = link;
  let admissions = ownedFamiliars.unblockedCarriers;
  ownedFamiliars.armCarrierWakes();

  return {
    wake,
    observe() {
      if (
        !ownedFamiliars.publishingAdmission &&
        (ownedFamiliars.registering ||
          ownedFamiliars.carrierWakeSince(admissions)) &&
        !link.canInterrupt()
      ) {
        ownedFamiliars.cancelCarrierWakes();
        admissions = ownedFamiliars.unblockedCarriers;
      }
    },
    ready() {
      if (ownedFamiliars.switchWaiting) return false;

      if (
        (link.switchWork || ownedFamiliars.carrierWakeSince(admissions)) &&
        wake()
      )
        return true;

      admissions = ownedFamiliars.unblockedCarriers;

      return false;
    },
  };
}

export type RouteWake = ReturnType<typeof interruptOnWork>;

export async function waitForWork(
  host: SwitchHost,
  record: ChoiceRecord | undefined,
  work: (Promise<unknown> | undefined)[],
  current: () => boolean,
  ready: () => boolean,
  interrupt?: RouteWake,
): Promise<boolean> {
  const settled = Promise.allSettled(work);

  while (interrupt && current()) {
    const eligible = Promise.withResolvers<void>();

    const check = () => {
      if (current() && interrupt.ready()) eligible.resolve();
    };

    const unsubscribe = host.subscribe(() => queueMicrotask(check));

    try {
      check();

      if (await Promise.race([settled, eligible.promise])) break;

      if (current() && interrupt.ready()) return true;
    } finally {
      unsubscribe();
    }
  }

  if ((await settled).some(({ status }) => status === 'rejected')) {
    record?.canceled('the work it waited for failed');

    return false;
  }

  await waitWhile(host.subscribe, () => current() && !ready());

  if (!current() && !host.closed())
    record?.canceled(
      host.halted()
        ? 'the work it waited for failed'
        : 'the work it waited for stopped',
    );

  return current();
}

/** start the chosen route before another native update can invalidate it. */
export async function routeChoice<T>(
  interrupt: (() => boolean) | undefined,
  released: (work?: RouteWake) => Promise<boolean>,
  blocked: () => boolean,
  start: (active: boolean) => T,
  source?: {
    link: SessionLink;
    subscribe: SwitchHost['subscribe'];
    hasTask: () => boolean;
  },
): Promise<T> {
  const work = source && interrupt && interruptOnWork(source.link, interrupt);
  // native updates can start and end a blocker while the release is resolving
  const unsubscribe = work && source.subscribe(work.observe);

  try {
    if (interrupt?.()) return start(true);

    for (;;) {
      work?.observe();

      if (!(await released(work))) throw new Refusal('Model change canceled');

      const ready = work && source.hasTask() ? work.ready() : interrupt?.();

      if (ready) return start(true);

      if (!interrupt || !blocked()) return start(false);
    }
  } finally {
    unsubscribe?.();
  }
}
