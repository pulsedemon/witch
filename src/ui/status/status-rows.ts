import { basename } from 'node:path';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type {
  AccountReading,
  Funding,
  Limit,
  Usage,
} from '../../agents/types.js';
import {
  current,
  fundingObservation,
  fundingText,
  includedPermission,
  untilReset,
} from '../../core/runtime/usage.js';
import {
  pullRequestForStatus,
  type Repository,
} from '../../core/repository/repository.js';
import type { PullRequest } from '../../core/repository/pull-requests.js';
import { hyperlink, linkify, oneLine, plain } from '../links.js';
import { colors, piped } from '../theme.js';
import { wrapLines } from '../wrap.js';

export interface Account {
  id: string;
  /** `undefined` until a reading arrives. */
  reading?: AccountReading;
}

export interface Status {
  model?: string;
  /** `null` omits the segment, for a shown model whose effort is unconfirmed; `undefined` shows the default. */
  effort?: string | null;
  usage: Usage;
  /** absent while the sidebar shows every runtime's account reading. */
  account?: AccountReading;
  /** other runtimes in installed order. */
  others?: readonly Account[];
  local?: string;
  /** epoch milliseconds. */
  openedAt?: number;
  cwd: string;
  repository?: Repository;
}

const white = colors.whiteBright;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const tokenCount = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

/** white until 40%, then warming through yellow to red by 60%. */
function bar(percent: number): string {
  const filled = Math.min(10, Math.floor((percent * 10) / 100));
  const cells = '█'.repeat(filled) + '░'.repeat(10 - filled);

  if (percent >= 60) return colors.rgb(255, 0, 0)(cells);

  if (percent >= 50)
    return colors.rgb(
      255,
      255 - Math.floor(((percent - 50) * 255) / 10),
      0,
    )(cells);

  if (percent >= 40)
    return colors.rgb(
      255,
      255,
      255 - Math.floor(((percent - 40) * 255) / 10),
    )(cells);

  return cells;
}

/** a time after `now`, from a clock read earlier or a future-dated observation, shows as 0M. */
function duration(milliseconds: number): string {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  const hours = Math.floor(minutes / 60);

  return hours > 0
    ? `${hours}H${String(minutes % 60).padStart(2, '0')}M`
    : `${minutes}M`;
}

/** a window that isn't current shows dim, with its age in place of the reset when `reset` is set. */
function windowText(
  limit: Limit,
  now: number,
  reset: boolean,
  label = limit.window,
): string {
  if (limit.percent === null) return colors.dim(`${label} UNKNOWN`);

  const percent = Math.round(limit.percent);

  if (!current(limit, now))
    return colors.dim(
      `${label} ${percent}%${reset ? `  ${duration(now - limit.observedAt)} OLD` : ''}`,
    );

  const left = reset ? untilReset(limit.resetsAt, now) : '';

  return `${label} ${limitColor(percent)(`${percent}%`)}${left && ` ${left}`}`;
}

function fundingRow(
  funding: Funding,
  creditBalance: AccountReading['creditBalance'],
  now: number,
): string {
  const text = plain(fundingText(funding, creditBalance));
  const observation = fundingObservation(funding, creditBalance);

  return current(observation, now)
    ? text
    : colors.dim(`${text} ${duration(now - observation.observedAt)} OLD`);
}

function spendingBlocked(
  account: AccountReading | undefined,
  now: number,
): boolean {
  return (
    account?.funding?.kind === 'credits' &&
    (account.funding.available || account.funding.unlimited) &&
    // the account's own denial, not a usage refusal, which also leaves credits unusable
    account.creditAccess?.state === 'unavailable' &&
    current(account.creditAccess, now)
  );
}

function hasFunding({ account, others }: Status): boolean {
  return !!(
    account?.funding || others?.some(({ reading }) => reading?.funding)
  );
}

export function accountRows(
  account: AccountReading | undefined,
  now: number,
  reset: boolean,
): string[] {
  const rows =
    account?.limits.map((limit) => windowText(limit, now, reset)) ?? [];

  for (const limit of account?.modelLimits ?? [])
    rows.push(
      windowText(
        limit,
        now,
        reset,
        `${limit.window} ${plain(limit.model).toUpperCase()}`,
      ),
    );

  const included = includedPermission(account, now);

  if (included !== null)
    rows.push(included ? 'included usage allowed' : 'included usage denied');

  if (account?.funding)
    rows.push(fundingRow(account.funding, account.creditBalance, now));

  if (spendingBlocked(account, now)) rows.push('credit spending blocked');

  return rows.length ? rows : ['?'];
}

function limitColor(percent: number): (text: string) => string {
  return percent >= 90
    ? colors.red
    : percent >= 70
      ? colors.yellow
      : (text) => text;
}

function git(repository: Repository): string {
  const { branch, ahead, behind, staged, modified, conflicts, untracked } =
    repository;

  return [
    plain(branch),
    ...(ahead ? [`↑${ahead}`] : []),
    ...(behind ? [`↓${behind}`] : []),
    ...(staged ? [`+${staged}`] : []),
    ...(modified ? [`~${modified}`] : []),
    ...(conflicts ? [`!${conflicts}`] : []),
    ...(untracked ? [`?${untracked}`] : []),
  ].join(' ');
}

/** a conflict outlasts a failed read of its pull request, which shows it without checks. */
function pullRequest(
  request: PullRequest | undefined,
  conflict: Repository['conflict'],
  names: string | undefined,
  width: number,
): string | undefined {
  const shown = request ?? conflict?.pullRequest;

  if (!shown) return;

  const link = hyperlink(`PR#${shown.number}`, shown.url, '/');

  if (shown.state === 'MERGED') return `${link} ${colors.magenta('MERGED')}`;

  if (shown.state === 'CLOSED') return `${link} CLOSED`;

  const mark = !request
    ? ''
    : request.checks === 'passing'
      ? colors.green('✓')
      : request.checks === 'failing'
        ? colors.red('✗')
        : request.checks === 'none'
          ? colors.dim('NO CHECKS')
          : colors.yellow('…');

  const conflictMark = conflict ? colors.red('CONFLICT') : '';
  const identity = [link, mark, conflictMark].filter(Boolean).join(' ');

  if (!names) return identity;

  const prefix = identity + ' ' + colors.yellow('stale status: ');
  const compact = mark + ' ' + colors.yellow('stale: ');
  const first = graphemes.segment(names).containing(0)!.segment;
  const nameWidth = Math.min(stringWidth(names), stringWidth(first) + 1);

  const label =
    [prefix, compact, mark + ' !', '!'].find(
      (text) => stringWidth(text) + nameWidth <= width,
    ) ?? '';

  const result = label + colors.yellow(names);

  if (label === prefix) return result;

  const withLink = [result, link, conflictMark].filter(Boolean).join(' ');

  return stringWidth(withLink) <= width ? withLink : result;
}

function balanceRows(
  status: Status,
  now: number,
  width: number,
  budget = Infinity,
  allowDroppingDenial = false,
) {
  const rowsFor = (account: AccountReading, funding: Funding, label = '') => {
    const { creditBalance } = account;

    const text =
      label +
      plain(fundingText(funding, creditBalance)) +
      (current(fundingObservation(funding, creditBalance), now) ? '' : ' OLD');

    const balance = wrapLines(text, width, true);

    if (spendingBlocked(account, now)) {
      const marked = wrapLines(text + ' BLOCKED', width, true);

      if (!allowDroppingDenial || marked.length <= budget)
        return { rows: marked, fits: balance.length <= budget };
    }

    return { rows: balance, fits: balance.length <= budget };
  };

  if (status.account?.funding)
    return rowsFor(status.account, status.account.funding).rows;

  let fallback: string[] | undefined;

  for (const { id, reading } of status.others ?? []) {
    const funding = reading?.funding;

    if (!reading || !funding) continue;

    const { rows, fits } = rowsFor(
      reading,
      funding,
      plain(id).toUpperCase() + ' ',
    );

    if (!fits) {
      if (!fallback && !status.account) fallback = rows;

      continue;
    }

    const hasBalance =
      funding.kind === 'credits'
        ? reading.creditBalance !== undefined || funding.unlimited
        : funding.kind === 'extra-usage' && funding.used !== null;

    if (
      hasBalance &&
      current(fundingObservation(funding, reading.creditBalance), now)
    )
      return rows;

    if (!fallback || fallback.length > budget) fallback = rows;
  }

  return (
    fallback ??
    wrapLines(
      plain(accountRows(status.account, now, false).join(' ')),
      width,
      true,
    )
  );
}

/** limited footers keep the live balance and spending denial ahead of other account details. */
export function statusLines(
  status: Status,
  now: number,
  width = Infinity,
  maxRows = Infinity,
  allowDroppingDenial = false,
): [string, string, ...string[]] {
  const { usage, repository } = status;
  const context = Math.floor(usage.context ?? 0);
  const model = plain(status.model || '?').toUpperCase();

  const effort =
    status.effort === null
      ? []
      : [plain(status.effort || 'default').toUpperCase()];

  const capacity =
    usage.contextWindow === undefined
      ? ''
      : ` (${tokenCount.format(usage.contextWindow)})`;

  const others = (status.others ?? []).map(({ id, reading }) =>
    [id.toUpperCase(), ...accountRows(reading, now, false)].join(' '),
  );

  const first = (reset: boolean, includeLocal = true) => {
    const limits = status.account
      ? accountRows(status.account, now, reset).join(' ')
      : '';

    return piped([
      white(model),
      ...effort,
      duration(now - (status.openedAt ?? now)),
      ...(limits ? [limits] : []),
      ...others,
      ...(includeLocal && status.local ? [`LOCAL ${status.local}`] : []),
    ]);
  };

  const full = first(true);
  const compact = stringWidth(full) > width ? first(false) : full;
  const funded = hasFunding(status);
  const selected = pullRequestForStatus(repository);

  const names =
    selected?.state === 'OPEN'
      ? selected.staleChecks?.map((name) => oneLine(name).trim()).join(', ')
      : undefined;

  const request = pullRequest(selected, repository?.conflict, names, width);

  const checkout = [
    `${white('CTX')} ${context}%${capacity} ${bar(context)}`,
    white(hyperlink(oneLine(basename(status.cwd)), status.cwd, status.cwd)),
    ...(repository ? [white(git(repository))] : []),
  ];

  const edits = `${usage.lines?.added ?? 0}+/${usage.lines?.removed ?? 0}-`;
  const details = piped([...checkout, ...(request ? [white(request)] : [])]);

  const lines: [string, string, ...string[]] = [
    compact,
    piped([details, edits]),
  ];

  if (funded) lines.splice(0, 1, ...wrapLines(compact, width, true));
  else if (status.local && maxRows > 2 && stringWidth(compact) > width) {
    lines.splice(0, 1, first(false, false), `LOCAL ${status.local}`);
  }

  if (funded && lines.length > maxRows) {
    const pointer = wrapLines('Details: /delegation', width, true);

    const balance = balanceRows(
      status,
      now,
      width,
      Math.max(1, maxRows - pointer.length),
      allowDroppingDenial,
    );

    const fallback = [...balance, ...pointer] as [string, string, ...string[]];

    if (fallback.length < maxRows) fallback.unshift(piped([model, ...effort]));

    return fallback;
  }

  if (request && names && stringWidth(details) >= width) {
    // hard-wrap long names so the first row can show a prefix.
    const rows = wrapAnsi(white(request), width, {
      hard: true,
      wordWrap: false,
    }).split('\n');

    const visible = rows.slice(0, Math.max(1, maxRows - lines.length + 1));
    const last = visible.length - 1;

    if (visible.length < rows.length) visible[last] += '…';
    else if (stringWidth(visible[last]!) < width - 1)
      visible[last] = piped([visible[last]!, ...checkout, edits]);

    lines.splice(-1, 1, ...visible);
  }

  return lines;
}

function overflowSummary(count: number, width: number): string {
  const full = `+${count} more rows`;

  if (full.length <= width) return full;

  const compact = `+${count}`;

  if (compact.length <= width) return compact;

  return String(count).length <= width ? String(count) : '…';
}

/** errors and account details share the footer budget without taking the composer's reserved rows. */
function fitFooter(
  status: Status,
  now: number,
  width: number,
  height: number,
  available: number,
  allowBalanceOnly: boolean,
  error?: string,
  released = false,
): { lines: string[]; errors: string[] } {
  if (!available) return { lines: [], errors: [] };

  const minimum = minimumStatusRows(status, now, width);
  const text = error ? linkify(plain(error), status.cwd) : '';
  const errorLines = text ? wrapLines(text, width) : [];
  const maxErrors = Math.floor(height / 3);

  if (
    allowBalanceOnly &&
    available <= minimum &&
    errorLines.length > 0 &&
    errorLines.length <= maxErrors &&
    hasFunding(status)
  ) {
    const budget = available - errorLines.length;
    const balance = balanceRows(status, now, width, budget, true);

    if (balance.length <= budget) return { errors: errorLines, lines: balance };
  }

  const errorLimit = Math.max(0, Math.min(maxErrors, available - minimum));

  const prefix =
    errorLimit === 1 && errorLines.length > 1 && width > 1
      ? (wrapLines(text, width - 1)[0] ?? '')
      : '';

  const errors =
    errorLimit === 0
      ? []
      : errorLines.length <= errorLimit
        ? errorLines
        : errorLimit === 1
          ? [`${stringWidth(prefix) < width ? prefix : ''}…`]
          : [
              ...errorLines.slice(0, errorLimit - 1),
              overflowSummary(errorLines.length - errorLimit + 1, width),
            ];

  const budget = available - errors.length;

  const lines = statusLines(
    status,
    now,
    width,
    budget,
    allowBalanceOnly && !released,
  );

  if (lines.length <= budget) return { errors, lines };

  const balance =
    allowBalanceOnly && hasFunding(status)
      ? balanceRows(status, now, width, budget, true)
      : [];

  return { errors, lines: balance.length <= budget ? balance : [] };
}

function minimumStatusRows(status: Status, now: number, width: number) {
  if (!hasFunding(status)) return 2;

  const base = { ...status, repository: undefined };

  return Math.min(
    statusLines(base, now, width).length,
    statusLines(base, now, width, 2).length,
  );
}

/**
 * `release` rows of the body may go to the footer when its minimum status or an active error would be cut,
 * up to its minimum status rows and one error row. `yielded` is how many it took.
 */
export function statusFooter(
  status: Status,
  now: number,
  {
    width,
    height,
    error,
    bodyRows,
    headerRows = 1,
    release = 0,
  }: {
    width: number;
    height: number;
    error?: string;
    bodyRows: number;
    headerRows?: number;
    release?: number;
  },
): { lines: string[]; errors: string[]; yielded: number } {
  const available = Math.max(0, height - headerRows - bodyRows);

  const fitted = fitFooter(
    status,
    now,
    width,
    height,
    available,
    !release,
    error,
  );

  const shown = fitted.lines.length + fitted.errors.length;

  if (!release || (fitted.lines.length && (!error || fitted.errors.length)))
    return { ...fitted, yielded: 0 };

  const minimum = minimumStatusRows(status, now, width);
  const rows = Math.min(available + release, minimum + (error ? 1 : 0));

  const released = fitFooter(
    status,
    now,
    width,
    height,
    rows,
    true,
    error,
    true,
  );

  const displayed = released.lines.length + released.errors.length;

  return displayed > shown && released.lines.length
    ? { ...released, yielded: Math.max(0, displayed - available) }
    : { ...fitted, yielded: 0 };
}
