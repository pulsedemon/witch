import { familiarOnlyIds } from '../../core/runtime/familiar-only.js';
import type { Snapshot } from '../../core/snapshot.js';
import { accountRows } from './status-rows.js';
import type { Account, Status } from './status-rows.js';
import { colors } from '../theme.js';
import { wrapLines } from '../wrap.js';

/** the text's width, which fits `  opencode · deepseek v4.1 flash · high` on one row; the pentacle centers in it, sized by `rows`, its shorter side. */
export const columns = 39;
export const rows = 11;
/** the text with the sidebar's border and padding. */
export const sidebarWidth = columns + 3;

/** render once so sidebar placement and its height budget use identical rows. */
function usageLines(
  accounts: readonly Account[],
  now: number,
  local?: string,
): string[] {
  const label = Math.max(8, ...accounts.map(({ id }) => id.length + 1));

  const lines = accounts.flatMap(({ id, reading }) =>
    accountRows(reading, now, true).flatMap((line, index) =>
      wrapLines(line, columns - label, true).map(
        (part, continuation) =>
          `${(index || continuation ? '' : id.toUpperCase()).padEnd(label)}${part}`,
      ),
    ),
  );

  if (local) lines.push('LOCAL'.padEnd(label) + local);

  return lines;
}

/** show LOCAL as soon as its check answers, even before the first account reading. usage moves to the status line when it cannot fit under the pentacle. */
export function usagePlacement(
  snapshot: Pick<Snapshot, 'agents' | 'accounts' | 'native' | 'conversation'>,
  sidebar: boolean,
  height: number,
  now = Date.now(),
  localAvailable?: boolean,
): {
  sidebar: readonly string[];
  status: Pick<Status, 'account' | 'others' | 'local'>;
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

  const local =
    localAvailable === undefined
      ? undefined
      : localAvailable
        ? colors.green('AVAILABLE')
        : colors.red('UNAVAILABLE');

  const lines = usageLines(accounts, now, local);

  if (sidebar && height >= rows + 1 + lines.length)
    return { sidebar: lines, status: {} };

  const live = snapshot.native?.agent ?? snapshot.conversation?.agent;

  return {
    sidebar: [],
    status: {
      local,
      account: live ? snapshot.accounts[live] : undefined,
      others: accounts.filter(({ id }) => id !== live),
    },
  };
}
