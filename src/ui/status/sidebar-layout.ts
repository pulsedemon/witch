import { familiarOnlyIds } from '../../core/runtime/familiar-only.js';
import type { Snapshot } from '../../core/snapshot.js';
import { accountRows } from './status-rows.js';
import type { Account, Status } from './status-rows.js';
import { wrapLines } from '../wrap.js';

/** the text's width, which fits `  opencode · deepseek v4.1 flash · high` on one row; the pentacle centers in it, sized by `rows`, its shorter side. */
export const columns = 39;
export const rows = 11;
/** the text with the sidebar's border and padding. */
export const sidebarWidth = columns + 3;

/** render once so sidebar placement and its height budget use identical rows. */
function usageLines(accounts: readonly Account[], now: number): string[] {
  const label = Math.max(8, ...accounts.map(({ id }) => id.length + 1));

  return accounts.flatMap(({ id, reading }) =>
    accountRows(reading, now, true).flatMap((line, index) =>
      wrapLines(line, columns - label, true).map(
        (part, continuation) =>
          `${(index || continuation ? '' : id.toUpperCase()).padEnd(label)}${part}`,
      ),
    ),
  );
}

/** every installed runtime's usage, and each familiar-only runtime's that has a reading, once any has reported, under the pentacle when it fits there and otherwise on the status line. */
export function usagePlacement(
  snapshot: Pick<Snapshot, 'agents' | 'accounts' | 'native' | 'conversation'>,
  sidebar: boolean,
  height: number,
  now = Date.now(),
): {
  sidebar: readonly string[];
  status: Pick<Status, 'account' | 'others'>;
} {
  const readings = [
    ...snapshot.agents
      .filter(({ installed }) => installed)
      .map(({ id }) => ({ id, reading: snapshot.accounts[id] })),
    ...familiarOnlyIds.flatMap((id) => {
      const reading = snapshot.accounts[id];

      return reading ? [{ id, reading }] : [];
    }),
  ];

  const accounts = readings.some(({ reading }) => reading) ? readings : [];
  const lines = usageLines(accounts, now);

  if (sidebar && height >= rows + 1 + lines.length)
    return { sidebar: lines, status: {} };

  const live = snapshot.native?.agent ?? snapshot.conversation?.agent;

  return {
    sidebar: [],
    status: {
      account: live ? snapshot.accounts[live] : undefined,
      others: accounts.filter(({ id }) => id !== live),
    },
  };
}
