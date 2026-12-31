import type { ConversationRecord } from '../state.js';
import {
  claimReference,
  referenceInput,
  referenceLabel,
  taskReference,
  type ClaimInput,
  type TaskClaim,
} from './coordination-state.js';

type Work = NonNullable<ConversationRecord['taskWork']>;

export function openedPullRequest(reference: string): string {
  const value = reference.trim().replace(/\/+$/, '');

  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/i.test(value))
    throw new Error('--opened-pr requires a full GitHub pull request URL.');

  return value;
}

export class PullRequestWork {
  /** when this process first registered each pull request, by conversation. a registration it didn't witness has no entry. */
  private readonly registered = new Map<string, number>();
  private readonly sawUpstream = new Set<string>();

  constructor(
    private readonly record: () => ConversationRecord | undefined,
    private readonly save: (retryable?: boolean) => Promise<void>,
  ) {}

  private work(claim: TaskClaim | undefined): Work | undefined {
    const record = this.record();

    if (!claim || claim.suggestion || claim.owner.conversation !== record?.id)
      return;

    return record.taskWork?.claim === claim.id ? record.taskWork : undefined;
  }

  opened(claim: TaskClaim | undefined): string[] {
    const work = this.work(claim);

    if (!claim || !work) return [];

    return Object.entries(work.items).flatMap(([reference, item]) =>
      item.opened && claim.references.includes(reference) ? [item.opened] : [],
    );
  }

  /** only the first registration can establish an upper bound on the branch's creation time. */
  fresh(claim: TaskClaim, input: ClaimInput): boolean {
    const key = taskReference(input.reference, claim.owner.project);
    const record = this.record();

    return (
      !record?.taskWork?.items[key]?.opened &&
      !record?.previouslyOpenedPullRequests?.includes(key) &&
      !this.blocked(key)
    );
  }

  /** records the registration this process just made. */
  witness(conversation: string, url: string, at: number): void {
    this.registered.set(`${conversation}\n${claimReference(url, '')}`, at);
  }

  /** when this process registered the pull request, unless its open head showed an upstream before or since. */
  registeredAt(conversation: string, url: string): number | undefined {
    const key = claimReference(url, '');

    if (!key || this.sawUpstream.has(key)) return;

    return this.registered.get(`${conversation}\n${key}`);
  }

  /** an open head can show tracking before or after the tool registers the pull request. */
  observeUpstream(url: string): void {
    const key = claimReference(url, '');

    if (key) this.sawUpstream.add(key);
  }

  /** the one expired opened item whose references can be restored without its original project. */
  restorable() {
    const work = this.record()?.taskWork;

    if (!work || work.unassigned?.length) return;

    const entries = Object.entries(work.items);

    if (entries.length !== 1) return;

    const [key, item] = entries[0]!;

    if (
      !item.opened ||
      this.blocked(key) ||
      claimReference(item.opened, '') !== key ||
      !key.startsWith('github:') ||
      !item.references.every((value) =>
        claimReference(value, '')?.startsWith('github:'),
      ) ||
      !item.references.some((value) => claimReference(value, '') === key)
    )
      return;

    return { key, reference: item.opened, aliases: item.references };
  }

  async releaseExpired(): Promise<void> {
    const record = this.record();
    const item = this.restorable();

    if (!record || !item) return;

    const previous = record.releasedPullRequests;
    record.releasedPullRequests = [...(previous ?? []), item.key];

    try {
      await this.save(true);
    } catch (error) {
      record.releasedPullRequests = previous;

      throw error;
    }
  }

  blocked(reference: string): boolean {
    return this.record()?.releasedPullRequests?.includes(reference) ?? false;
  }

  prior(
    claim: TaskClaim | undefined,
    reference: string,
    project: string,
  ): void {
    const key = taskReference(reference, project);

    if (
      !claim?.references.includes(key) ||
      this.work(claim)?.items[key]?.opened
    )
      throw new Error(
        '--pr-work must name held work that has no opened pull request.',
      );
  }

  /**
   * `previous` is the suggestion the request promotes, or else this conversation's claim before it. a promoted
   * suggestion is the work the user asked to start: its references join the claimed work, or stay one item of their
   * own beside `separate` work or an active claim.
   */
  async claimed(
    claim: TaskClaim,
    input: ClaimInput,
    opened?: string,
    prior?: string,
    separate = false,
    previous?: TaskClaim,
  ): Promise<void> {
    const record = this.record();

    if (!record || claim.owner.conversation !== record.id) return;

    const project = claim.owner.project;
    const key = taskReference(input.reference, project);
    const work = this.work(claim) ?? { claim: claim.id, items: {} };

    // earlier builds misread the stored form in a checkout whose name has consecutive spaces, but not the short label
    const promoted = previous?.suggestion
      ? previous.references.map((value) => {
          const input = referenceInput(value);
          const label = referenceLabel(input, project);

          return taskReference(label, project) === value ? label : input;
        })
      : [];

    if (separate && promoted[0])
      work.items[taskReference(promoted[0], project)] ??= {
        references: promoted,
      };

    const existing = work.items[key];

    const priorKey =
      prior === undefined ? undefined : taskReference(prior, project);

    const priorItem =
      priorKey === undefined ? undefined : holder(work, priorKey, project);

    const carried = priorItem === undefined ? undefined : work.items[priorItem];

    const known = new Set(
      Object.values(work.items).flatMap((item) =>
        item.references.map((reference) => taskReference(reference, project)),
      ),
    );

    if (
      !opened &&
      !separate &&
      !input.aliases?.length &&
      !existing &&
      known.has(key)
    )
      return;

    const references = new Map(
      [
        input.reference,
        ...(input.aliases ?? []),
        ...(existing?.references ?? []),
        ...(carried?.references ?? []),
        ...(prior === undefined ? [] : [prior]),
        ...(separate ? [] : promoted),
      ].map((reference) => [
        taskReference(reference, project),
        referenceInput(reference),
      ]),
    );

    if (priorItem !== undefined && priorItem !== key)
      delete work.items[priorItem];

    const unassigned = new Set([
      ...(work.unassigned ?? []),
      ...claim.references.filter(
        (reference) => !known.has(reference) && !references.has(reference),
      ),
      ...(previous && !previous.suggestion ? previous.references : []).filter(
        (reference) => !known.has(reference),
      ),
    ]);

    if (priorKey !== undefined) unassigned.delete(priorKey);

    unassigned.delete(key);
    work.unassigned = [...unassigned];

    work.items[key] = {
      references: [...references.values()],
      opened: opened ?? existing?.opened,
    };

    // a new claim can displace expired work or clear a release without making the pr new again
    const priorOpeners = new Set(record.previouslyOpenedPullRequests);

    if (record.taskWork && record.taskWork !== work)
      for (const [reference, item] of Object.entries(record.taskWork.items))
        if (item.opened) priorOpeners.add(reference);

    record.taskWork = work;

    if (record.releasedPullRequests?.includes(key)) {
      priorOpeners.add(key);

      record.releasedPullRequests = record.releasedPullRequests.filter(
        (reference) => reference !== key,
      );
    }

    if (priorOpeners.size)
      record.previouslyOpenedPullRequests = [...priorOpeners];

    await this.save();
  }

  async preventRebinding(
    claim: TaskClaim,
    references: readonly string[],
  ): Promise<boolean> {
    const record = this.record();
    const work = this.work(claim);

    if (!record || !work) return false;

    const released = references.filter(
      (reference) => work.items[reference]?.opened && !this.blocked(reference),
    );

    if (!released.length) return false;

    (record.releasedPullRequests ??= []).push(...released);
    await this.save();

    return true;
  }

  async released(
    claim: TaskClaim,
    references: readonly string[],
  ): Promise<void> {
    const record = this.record();
    const work = this.work(claim);

    if (!record || !work) return;

    let changed = false;

    if (work.unassigned?.some((reference) => references.includes(reference))) {
      work.unassigned = work.unassigned.filter(
        (reference) => !references.includes(reference),
      );

      changed = true;
    }

    for (const [key, item] of Object.entries(work.items)) {
      if (references.includes(key)) {
        if (item.opened && !this.blocked(key))
          (record.releasedPullRequests ??= []).push(key);

        delete work.items[key];
        changed = true;
      } else {
        const retained = item.references.filter(
          (reference) =>
            !references.includes(taskReference(reference, claim.owner.project)),
        );

        if (retained.length !== item.references.length) {
          item.references = retained;
          changed = true;
        }
      }
    }

    if (changed) await this.save();
  }

  finishing(claim: TaskClaim, url: string): string[] | undefined {
    const work = this.work(claim);
    const project = claim.owner.project;
    const key = taskReference(url, project);
    const item = work?.items[key];

    if (!work || !item?.opened || !claim.references.includes(key)) return;

    const continuing = new Set(
      Object.entries(work.items).flatMap(([other, value]) =>
        other === key || !claim.references.includes(other)
          ? []
          : value.references.map((reference) =>
              taskReference(reference, project),
            ),
      ),
    );

    for (const reference of work.unassigned ?? []) continuing.add(reference);

    return item.references.filter((reference) => {
      const normalized = taskReference(reference, project);

      return (
        claim.references.includes(normalized) &&
        (normalized === key || !continuing.has(normalized))
      );
    });
  }
}

/** the item keyed by `reference`, or else the one item without an opened pull request that lists it. */
function holder(
  work: Work,
  reference: string,
  project: string,
): string | undefined {
  if (work.items[reference]) return reference;

  const listing = Object.entries(work.items).filter(
    ([, item]) =>
      !item.opened &&
      item.references.some(
        (value) => taskReference(value, project) === reference,
      ),
  );

  return listing.length === 1 ? listing[0]![0] : undefined;
}
