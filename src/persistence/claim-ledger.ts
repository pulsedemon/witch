import { randomUUID } from 'node:crypto';
import {
  claimInputSchema,
  taskReference,
} from '../core/coordination/coordination-state.js';
import type {
  ClaimInput,
  ClaimOwner,
  TaskClaim,
} from '../core/coordination/coordination-state.js';
import type { ProcessIdentity } from '../core/state.js';
import type { Ledger } from './coordination.js';

export function sameOwner(left: ClaimOwner, right: ClaimOwner): boolean {
  return (
    left.conversation === right.conversation && left.project === right.project
  );
}

export function claimInput(owner: ClaimOwner, input: ClaimInput) {
  const { reference, aliases = [], summary } = claimInputSchema.parse(input);

  return {
    references: [
      ...new Set(
        [reference, ...aliases].map((value) =>
          taskReference(value, owner.project),
        ),
      ),
    ],
    summary,
  };
}

export function refuseConflict(
  ledger: Ledger,
  owner: ClaimOwner,
  input: ReturnType<typeof claimInput>,
): void {
  const conflict = ledger.claims.find(
    (claim) =>
      claim.owner.conversation !== owner.conversation &&
      claim.references.some((value) => input.references.includes(value)),
  );

  if (conflict) throw new ClaimConflict(conflict);
}

export function overlaps(
  claim: TaskClaim,
  owner: ClaimOwner,
  input: ReturnType<typeof claimInput>,
): boolean {
  return (
    sameOwner(claim.owner, owner) &&
    input.references.some((value) => claim.references.includes(value))
  );
}

/** a conversation's active claim and its suggestion, which may sit beside each other. */
export function ownEntries(claims: readonly TaskClaim[], conversation: string) {
  const own = claims.filter(
    (claim) => claim.owner.conversation === conversation,
  );

  return {
    active: own.find((claim) => !claim.suggestion),
    suggestion: own.find((claim) => claim.suggestion),
  };
}

/** reserves `input` for `owner`. beside an active claim, naming the suggestion promotes it and `replace` drops it. */
export function reserve(
  ledger: Ledger,
  owner: ClaimOwner,
  input: ReturnType<typeof claimInput>,
  process: ProcessIdentity,
  replace: boolean,
): TaskClaim {
  refuseConflict(ledger, owner, input);
  const { active, suggestion } = ownEntries(ledger.claims, owner.conversation);
  const adjacent = suggestion && overlaps(suggestion, owner, input);
  const promoted = active && adjacent ? suggestion : undefined;
  const target = active ?? (adjacent ? suggestion : undefined);

  if (active && !promoted && !overlaps(active, owner, input))
    throw new Error('Release the current task before claiming another.');

  if (
    promoted &&
    [active, promoted].some(
      (entry) => entry?.transfer || entry?.automaticTransfer,
    )
  )
    throw new Error(
      'Wait for the pending task transfer before promoting the suggestion.',
    );

  if (target) {
    target.references = [
      ...new Set([
        ...target.references,
        ...input.references,
        ...(promoted?.references ?? []),
      ]),
    ];

    target.summary = input.summary;
    target.process = process;
    delete target.suggestion;

    if (active && suggestion && (promoted || replace))
      ledger.claims.splice(ledger.claims.indexOf(suggestion), 1);

    return target;
  }

  if (suggestion) ledger.claims.splice(ledger.claims.indexOf(suggestion), 1);

  return add(ledger, owner, input, process);
}

export function add(
  ledger: Ledger,
  owner: ClaimOwner,
  input: ReturnType<typeof claimInput>,
  process: ProcessIdentity,
): TaskClaim {
  const claim: TaskClaim = {
    id: randomUUID(),
    owner,
    ...input,
    createdAt: Date.now(),
    process,
  };

  ledger.claims.push(claim);

  return claim;
}

export class ClaimConflict extends Error {
  constructor(readonly claim: TaskClaim) {
    super(
      `Task already reserved by ${claim.owner.conversation}: ${claim.summary}`,
    );
  }
}
