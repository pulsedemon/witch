import type { ConversationRecord } from '../state.js';
import {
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
  constructor(
    private readonly record: () => ConversationRecord | undefined,
    private readonly save: () => Promise<void>,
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

  async claimed(
    claim: TaskClaim,
    input: ClaimInput,
    opened?: string,
    prior?: string,
    separate = false,
    previousReferences?: readonly string[],
  ): Promise<void> {
    const record = this.record();

    if (!record || claim.owner.conversation !== record.id) return;

    const project = claim.owner.project;
    const key = taskReference(input.reference, project);
    const work = this.work(claim) ?? { claim: claim.id, items: {} };
    const existing = work.items[key];

    const priorKey =
      prior === undefined ? undefined : taskReference(prior, project);

    const previous = priorKey === undefined ? undefined : work.items[priorKey];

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
        ...(previous?.references ?? []),
        ...(prior === undefined ? [] : [prior]),
      ].map((reference) => [taskReference(reference, project), reference]),
    );

    if (priorKey !== undefined && priorKey !== key) delete work.items[priorKey];

    const unassigned = new Set([
      ...(work.unassigned ?? []),
      ...claim.references.filter(
        (reference) => !known.has(reference) && !references.has(reference),
      ),
      ...(previousReferences ?? []).filter(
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

    record.taskWork = work;

    if (record.releasedPullRequests?.includes(key))
      record.releasedPullRequests = record.releasedPullRequests.filter(
        (reference) => reference !== key,
      );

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
