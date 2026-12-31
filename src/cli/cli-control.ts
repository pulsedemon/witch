import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliOptions, bindingOptions } from '../cli-options.js';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { previewBytes } from '../core/preview.js';
import { aborted, errorMessage } from '../errors.js';
import { claudeArguments } from './cli-familiar.js';
import { codexArguments } from './cli-codex-familiar.js';
import { localArguments, opencodeArguments } from './cli-opencode-familiar.js';
import {
  familiarOption,
  familiarRuntimeLabels,
  familiarRuntimes,
  type FamiliarRuntime,
} from '../agents/familiar-runtime.js';
import { reviewerArguments } from '../core/review/review.js';
import { gitHubCommit } from '../core/review/github-reviews.js';
import { interruptibleRead, readBytes } from '../core/review/review-files.js';
import { controlWindow } from '../persistence/control-window.js';
import {
  coordinationActionSchema,
  outgoingPatchBytes,
  referenceInput,
  repairDigest,
  repairHead,
  reviewDeclinesBytes,
  selectionStatus,
} from '../core/coordination/coordination-state.js';
import {
  callControl,
  controlBindingSchema,
  ControlWithdrawn,
} from '../persistence/control.js';
import type { ControlBinding, ControlOutcome } from '../persistence/control.js';
import { quote } from '../shell.js';
import { oneLine } from '../ui/links.js';
import { peerStatus } from '../ui/commands/peers.js';

/** `<runtime>:<model>`, splitting at the first colon so a model ID keeps its own. */
function choice(text: string | undefined) {
  if (text === undefined) return undefined;

  const colon = text.indexOf(':');

  if (colon <= 0 || colon === text.length - 1)
    throw new Error('Name a runtime and model as <runtime>:<model>.');

  return { runtime: text.slice(0, colon), model: text.slice(colon + 1) };
}

/** in the order the "choose exactly one" refusal lists them. */
const actionOptions = [
  'preview',
  'preview-status',
  'preview-close',
  'review',
  'peers',
  'claim',
  'release',
  'select-next',
  'recommend',
  'cancel-selection',
  'ask',
  'answer',
  'peer-request',
  'pause',
  'resume',
  'pause-status',
  'route',
  'ownership',
  'phase',
  'launch-familiar',
] as const;

function bindingOf(values: {
  [name in (typeof bindingOptions)[number]]?: string;
}) {
  return controlBindingSchema.parse({
    directory: values['control-dir'],
    conversation: values['control-conversation'],
    activation: values['control-activation'],
  });
}

type CommandValues = ReturnType<
  typeof parseArgs<{ options: typeof cliOptions }>
>['values'];

const reviewOptions = [
  'review-plan',
  'review-previous',
  'review-findings',
  'review-brief',
  'review-model',
  'review-effort',
] as const;

const reviewEvidence = [
  'declined',
  'outgoing',
  'expanded-base',
  'repair-head',
  'repair-digest',
] as const;

/** each runtime's check of the native arguments after `--`. */
const nativeArguments: Readonly<
  Record<FamiliarRuntime, (args: readonly string[]) => unknown>
> = {
  claude: claudeArguments,
  codex: codexArguments,
  opencode: opencodeArguments,
  local: localArguments,
};

function familiarMode(
  values: CommandValues,
  positionals: string[],
  args: string[],
  separator: number,
) {
  const runtime =
    familiarRuntimes.find(
      (candidate) => values[familiarOption(candidate)] !== undefined,
    ) ?? 'claude';

  const option = familiarOption(runtime);
  const label = familiarRuntimeLabels[runtime];
  const plan = values['review-plan'];
  const brief = values['review-brief'];
  const model = values['review-model']?.trim();
  const effort = values['review-effort']?.trim();
  const review = reviewOptions.some((key) => values[key] !== undefined);

  const allowed = new Set([
    ...bindingOptions,
    option,
    'report-file',
    'opencode-homes',
    'familiar-detach',
    'familiar-run',
    'familiar-carrier',
    ...(review
      ? reviewOptions
      : values.lean
        ? ['lean', 'review-deny']
        : ['lean']),
  ]);

  if (
    Object.keys(values).some((key) => !allowed.has(key)) ||
    (review
      ? separator >= 0 || positionals.length > 0
      : separator < 0 || positionals.length !== args.length - separator - 1)
  )
    throw new Error(
      review
        ? 'Plan review supplies its own native arguments and cannot include other Witch options or prompts.'
        : `${label} familiar mode requires -- before native arguments and cannot include other Witch options or prompts.`,
    );

  if (values['opencode-homes'] === '')
    throw new Error("Option '--opencode-homes' needs a directory");

  if (!values[option]?.trim() || !values['report-file'])
    throw new Error(
      `${label} familiar mode requires a task name and --report-file.`,
    );

  const run = values['familiar-run'];
  const carrier = Number(values['familiar-carrier']);

  if (
    (run === undefined) !== (values['familiar-carrier'] === undefined) ||
    (run !== undefined &&
      (!/^[0-9a-f-]{36}$/.test(run) ||
        !Number.isSafeInteger(carrier) ||
        carrier <= 0))
  )
    throw new Error(
      'A detached familiar run is started by its carrier, with --familiar-run and --familiar-carrier.',
    );

  const binding = bindingOf(values);
  binding.directory = resolve(binding.directory);
  let reviewInput;
  let native = positionals;

  if (review) {
    if (runtime === 'local' && values['review-effort'] !== undefined)
      throw new Error(
        'Local models take no effort setting. Omit --review-effort.',
      );

    if (!plan || !brief || !model || (!effort && runtime !== 'local'))
      throw new Error(
        runtime === 'local'
          ? 'Local plan review needs --review-plan, --review-brief and --review-model.'
          : 'Plan review needs --review-plan, --review-brief, --review-model and --review-effort.',
      );

    const previous = values['review-previous'];
    const findings = values['review-findings'];

    if (findings !== undefined && !previous)
      throw new Error('--review-findings requires --review-previous.');

    if (model.startsWith('-'))
      throw new Error('Plan review needs a routed model ID.');

    if (effort?.startsWith('-'))
      throw new Error('Plan review needs a routed effort.');

    reviewInput = {
      plan: resolve(plan),
      brief: resolve(brief),
      model,
      ...(previous !== undefined && { previous: resolve(previous) }),
      ...(findings !== undefined && { findings: resolve(findings) }),
    };

    native = reviewerArguments(runtime, model, effort);
  } else {
    nativeArguments[runtime](positionals);
  }

  return {
    runtime,
    binding,
    name: values[option].trim(),
    reportFile: resolve(values['report-file']),
    args: native,
    lean: review || values.lean === true,
    denied: values['review-deny']?.map((path) => resolve(path)),
    review: reviewInput,
    // a plan review's completion needs its carrying command's exit, so it never detaches
    detach: values['familiar-detach'] === true && !review,
    runner: run === undefined || review ? undefined : { run, carrier },
    opencodeHomes:
      values['opencode-homes'] === undefined
        ? undefined
        : resolve(values['opencode-homes']),
  };
}

/** a Witch still running an earlier build accepts a `github:` reference only as its URL. */
function sent(value: string | undefined): string | undefined {
  return value === undefined ? undefined : referenceInput(value);
}

function controlAction(
  name: Exclude<(typeof actionOptions)[number], 'preview' | 'review'>,
  values: CommandValues,
): unknown {
  switch (name) {
    case 'preview-status':
      return { kind: 'preview-status' };

    case 'preview-close':
      return { kind: 'preview-close', preview: values['preview-close'] };

    case 'peers':
      return { kind: 'peers' };

    case 'claim':
      return {
        kind: 'claim',
        openedPr: values['opened-pr'],
        prWork: sent(values['pr-work']),
        withClaim: sent(values['with-claim']),
        input: {
          reference: sent(values.claim),
          summary: values.summary,
          aliases: values.alias?.map((value) => referenceInput(value)),
        },
      };

    case 'recommend':
      return {
        kind: 'recommend',
        selection: values.selection,
        input: {
          reference: sent(values.recommend),
          summary: values.summary,
          aliases: values.alias?.map((value) => referenceInput(value)),
        },
        ...(values['runner-up'] && {
          runnersUp: values['runner-up'].map((value) => referenceInput(value)),
        }),
      };

    case 'release':
      return values.reference
        ? {
            kind: 'release-references',
            claim: values.release,
            references: values.reference.map((value) => referenceInput(value)),
          }
        : { kind: 'release', claim: values.release };

    case 'select-next':
      return { kind: 'select-next', turn: values['select-next'] };

    case 'cancel-selection':
      return {
        kind: 'cancel-selection',
        selection: values['cancel-selection'],
      };

    case 'ask':
      return { kind: 'ask', claim: values.ask, message: values.message };

    case 'answer':
      return {
        kind: 'answer',
        request: values.answer,
        message: values.message,
      };

    case 'peer-request':
      return { kind: 'peer-request', request: values['peer-request'] };

    case 'pause':
      return { kind: 'pause', to: values.to };

    case 'resume':
      return { kind: 'resume', pause: values.resume };

    case 'pause-status':
      return { kind: 'pause-status', pause: values['pause-status'] };

    case 'phase':
      return { kind: 'phase', phase: values.phase, turn: values['phase-turn'] };

    case 'launch-familiar':
      return {
        kind: 'launch-familiar',
        turn: values['launch-familiar'],
        message: values.message,
      };

    case 'route':
      return {
        kind: 'route',
        work: values.route,
        of: choice(values.of),
        named: choice(values.named),
        tier: values.tier,
        ...(values['sit-out'] && { sitOut: values['sit-out'] }),
      };

    case 'ownership':
      return { kind: 'ownership', repository: values.ownership };

    default:
      return name satisfies never;
  }
}

export function parseCommand(args = process.argv.slice(2)) {
  const separator = args.indexOf('--');

  const parsed = parseArgs({
    args,
    options: cliOptions,
    allowPositionals: true,
    strict: true,
  });

  const { values, positionals } = parsed;

  const reporting =
    familiarRuntimes.some(
      (runtime) => values[familiarOption(runtime)] !== undefined,
    ) ||
    values['report-file'] !== undefined ||
    values['opencode-homes'] !== undefined ||
    values['familiar-detach'] !== undefined ||
    values['familiar-run'] !== undefined ||
    values['familiar-carrier'] !== undefined ||
    values.lean !== undefined ||
    values['review-deny'] !== undefined ||
    reviewOptions.some((key) => values[key] !== undefined);

  if (reporting) {
    return {
      ...parsed,
      control: undefined,
      familiar: familiarMode(values, positionals, args, separator),
      spawn: undefined,
    };
  }

  // the tabs start Witch on its default state directory and take only the prompt
  if (values.spawn !== undefined) {
    if (
      !/^[1-9]\d*$/.test(values.spawn) ||
      !Number.isSafeInteger(Number(values.spawn))
    )
      throw new Error('--spawn needs a positive number of worktrees.');

    if (Object.keys(values).length > 1)
      throw new Error('--spawn cannot include other options.');

    return {
      ...parsed,
      control: undefined,
      familiar: undefined,
      spawn: Number(values.spawn),
    };
  }

  // answered from Git in the working directory, so the control prefix an agent appends it to goes unused
  if (values['merge-collisions'] !== undefined) {
    const allowed: readonly string[] = [
      'merge-collisions',
      'json',
      ...bindingOptions,
    ];

    if (
      !values['merge-collisions'] ||
      positionals.length ||
      Object.keys(values).some((name) => !allowed.includes(name))
    )
      throw new Error(
        '--merge-collisions needs a commit and takes only --json and the control prefix.',
      );

    return {
      ...parsed,
      control: undefined,
      familiar: undefined,
      spawn: undefined,
    };
  }

  if (values.apply && values['recover-directory'] === undefined)
    throw new Error('--apply requires --recover-directory.');

  if (
    values['recover-directory'] !== undefined &&
    (!values['recover-directory'] ||
      positionals.length ||
      values.continue ||
      values.help)
  )
    throw new Error(
      '--recover-directory needs a saved directory and cannot include prompts, --continue or --help.',
    );

  const controls = [
    ...bindingOptions,
    ...actionOptions,
    ...reviewEvidence,
    'summary',
    'alias',
    'opened-pr',
    'pr-work',
    'with-claim',
    'reference',
    'selection',
    'runner-up',
    'message',
    'to',
    'of',
    'phase-turn',
    'named',
    'tier',
    'sit-out',
    'json',
  ] as const;

  if (!controls.some((name) => values[name] !== undefined))
    return {
      ...parsed,
      control: undefined,
      familiar: undefined,
      spawn: undefined,
    };

  const flags = actionOptions.map((name) => `--${name}`);

  for (const option of reviewEvidence)
    if (values[option] !== undefined && values.review === undefined)
      throw new Error(`--${option} requires --review.`);

  if (
    values['repair-digest'] !== undefined &&
    values['repair-head'] === undefined
  )
    throw new Error('--repair-digest requires --repair-head.');

  if (
    values['expanded-base'] !== undefined &&
    values['repair-head'] !== undefined
  )
    throw new Error('--expanded-base cannot accompany --repair-head.');

  if (values['repair-head'] !== undefined) {
    if (values['repair-digest'] === undefined)
      throw new Error('--repair-head requires --repair-digest.');

    if (values.outgoing !== undefined)
      throw new Error('--outgoing cannot accompany --repair-head.');
  }

  if (values.reference && values.release === undefined)
    throw new Error('--reference requires --release.');

  const actions = actionOptions.filter((name) => values[name] !== undefined);

  if (actions.length !== 1)
    throw new Error(
      `Choose exactly one control action: ${flags.slice(0, -1).join(', ')} or ${flags.at(-1)}.`,
    );

  if (!values.pause && values.to) throw new Error('--to requires --pause.');

  if (
    values.route === undefined &&
    (values.of !== undefined ||
      values.named !== undefined ||
      values.tier !== undefined)
  )
    throw new Error('--of, --named and --tier require --route.');

  if (values['sit-out'] && values.route !== 'review')
    throw new Error('--sit-out requires --route review.');

  if (values.tier !== undefined && values.named !== undefined)
    throw new Error(
      "--tier and --named can't be combined; a named model sets its own tier.",
    );

  if (
    positionals.length ||
    values.continue ||
    values.help ||
    values['recover-directory'] !== undefined ||
    values['state-dir'] !== undefined
  )
    throw new Error(
      'Control commands cannot include prompts, --continue, --help, --state-dir or --recover-directory.',
    );

  if (bindingOptions.some((name) => !values[name]))
    throw new Error(
      'Use the complete control prefix from the current Witch context.',
    );

  if (
    values.claim === undefined &&
    values.recommend === undefined &&
    (values.summary !== undefined || values.alias)
  )
    throw new Error('--summary and --alias require --claim or --recommend.');

  if (values.recommend !== undefined && !values.selection)
    throw new Error('--recommend requires --selection.');

  if (
    (values['opened-pr'] && !values.claim) ||
    (values['pr-work'] !== undefined && !values['opened-pr'])
  )
    throw new Error(
      '--opened-pr requires --claim, and --pr-work requires --opened-pr.',
    );

  if (values['with-claim'] !== undefined && !values.claim)
    throw new Error('--with-claim requires --claim.');

  if (values.recommend === undefined && values.selection !== undefined)
    throw new Error('--selection requires --recommend.');

  if (values.recommend === undefined && values['runner-up'])
    throw new Error('--runner-up requires --recommend.');

  if (
    (values.claim !== undefined || values.recommend !== undefined) &&
    !values.summary?.trim()
  )
    throw new Error('--claim and --recommend require a nonblank --summary.');

  const asking = values.ask !== undefined || values.answer !== undefined;

  if ((values.phase !== undefined) !== (values['phase-turn'] !== undefined))
    throw new Error('--phase and --phase-turn must be supplied together.');

  const launching = values['launch-familiar'] !== undefined;

  if (asking && values.message === undefined)
    throw new Error('--ask and --answer require --message.');

  if (launching && values.message === undefined)
    throw new Error('--launch-familiar requires --message.');

  if (!asking && !launching && values.message !== undefined)
    throw new Error('--message requires --ask, --answer or --launch-familiar.');

  const binding = bindingOf(values);
  const name = actions[0]!;

  const action =
    name === 'preview'
      ? { kind: 'preview-file' as const, file: resolve(values.preview!) }
      : name === 'review'
        ? {
            kind: 'review-files' as const,
            files: values.review!,
            declined: values.declined,
            outgoing: values.outgoing,
            expandedBase: gitHubCommit
              .optional()
              .parse(values['expanded-base'], {
                error: () =>
                  '--expanded-base requires a full GitHub commit ID.',
              }),
            head: repairHead.optional().parse(values['repair-head']),
            digest: repairDigest.optional().parse(values['repair-digest']),
          }
        : coordinationActionSchema.parse(controlAction(name, values));

  return {
    ...parsed,
    control: { binding, action, json: !!values.json },
    familiar: undefined,
    spawn: undefined,
  };
}

/**
 * source launches need absolute loader and config paths when a tool changes directories; the task mailbox's prefix also asks its
 * host to arbitrate. `opencodeHomes` goes in the familiar prefix only: the directory where an opencode familiar's server gets its home.
 */
export function controlPrefix(
  binding: ControlBinding,
  entry: string,
  arbitrated = false,
  opencodeHomes?: string,
): string {
  const source = /\.tsx?$/.test(entry);

  return [
    ...(source || arbitrated ? ['env'] : []),
    ...(arbitrated ? ['WITCH_CONTROL_PROTOCOL=2'] : []),
    ...(source
      ? [`TSX_TSCONFIG_PATH=${resolve(dirname(entry), '..', 'tsconfig.json')}`]
      : []),
    process.execPath,
    ...(source
      ? [
          // the preload imports TypeScript before tsx, so it needs Node's type stripping even where NODE_OPTIONS turns it off
          '--experimental-strip-types',
          '--import',
          pathToFileURL(
            resolve(dirname(entry), '..', 'scripts', 'inherited-flags.mjs'),
          ).href,
          '--import',
          import.meta.resolve('tsx'),
        ]
      : []),
    entry,
    '--control-dir',
    binding.directory,
    '--control-conversation',
    binding.conversation,
    '--control-activation',
    binding.activation,
    ...(opencodeHomes === undefined ? [] : ['--opencode-homes', opencodeHomes]),
  ]
    .map(quote)
    .join(' ');
}

const actionIssue = z.object({
  code: z.literal('invalid_union'),
  path: z.tuple([z.literal('action')]),
  errors: z.array(z.array(z.object({ discriminator: z.string().optional() }))),
});

/** whether a host's error is its request schema refusing the action's kind, which it reports as zod's JSON issue list. */
function refusedActionKind(message: string): boolean {
  let issues: unknown;

  try {
    issues = JSON.parse(message);
  } catch {
    return false;
  }

  return (
    Array.isArray(issues) &&
    issues.some((issue) =>
      actionIssue
        .safeParse(issue)
        .data?.errors.flat()
        .some(({ discriminator }) => discriminator === 'kind'),
    )
  );
}

function describe(outcome: ControlOutcome): string {
  switch (outcome.kind) {
    case 'familiar-registered':

    case 'familiar-pending':

    case 'familiar-updated':

    case 'familiar-request-pending':

    case 'familiar-response':
      return outcome.kind;

    case 'familiar-launched':
      return `Launched Claude workspace familiar ${outcome.run}. Witch delivers its report in this conversation.`;

    case 'claimed':
      return `${outcome.claim.suggestion ? 'Suggested' : 'Claimed'}: ${oneLine(outcome.claim.summary)}\nClaim id: ${outcome.claim.id}${outcome.warning ? `\nWarning: ${outcome.warning}` : ''}`;

    case 'selection':
      return `Selection ${outcome.selection.ticket.id}: ${outcome.selection.position === 1 ? 'ready' : `queued #${outcome.selection.position}`}`;

    case 'selection-cancelled':
      return `Selection ${outcome.selection} cancelled.`;

    case 'released':
      return 'Task released.';

    case 'references-released':
      return `Released references: ${outcome.references.map(oneLine).join(', ')}\n${outcome.claim ? `Remaining references: ${outcome.claim.references.map(oneLine).join(', ')}\nClaim id: ${outcome.claim.id}` : 'Task released.'}`;

    case 'conflict':
      return `${outcome.message}${outcome.owner ? `\nCheckout: ${outcome.owner.cwd}` : ''}\nClaim id: ${outcome.claim.id}`;

    case 'error':
      return outcome.message;

    case 'peer-request': {
      const { request, status } = outcome;

      return [
        `Peer request ${request.id} from ${oneLine(request.from)} to ${oneLine(request.to)} about ${oneLine(request.reference)}: ${status}`,
        `Request: ${oneLine(request.message)}`,
        ...(request.answer
          ? [`Answer: ${oneLine(request.answer.message)}`]
          : status === 'attempted'
            ? [
                "The owner's Witch took this request for its one answer turn; no answer is recorded yet.",
              ]
            : status === 'undeliverable'
              ? ['The owner no longer holds that claim.']
              : []),
      ].join('\n');
    }

    case 'pause':
      return [
        `Pause ${outcome.pause.id} from ${oneLine(outcome.pause.from)}`,
        ...Object.entries(outcome.statuses).map(
          ([conversation, status]) => `${oneLine(conversation)}: ${status}`,
        ),
      ].join('\n');

    case 'route':
      return [
        ...outcome.routes.map(
          ({ runtime, model, reason, effort }) =>
            `Route: ${runtime} ${model}${effort ? ` effort ${effort}` : ''}\nReason: ${reason}`,
        ),
        ...(outcome.folded ?? []).map(
          ({ runtime, model, reason, from }) =>
            `Passed over: ${from} for ${runtime} ${model}\nReason: ${reason}`,
        ),
        ...(outcome.dropped ?? []).map(
          ({ runtime, reason }) => `Left out: ${runtime}\nReason: ${reason}`,
        ),
        ...(outcome.sittingOut ?? []).map(
          ({ runtime, reason }) => `Sitting out: ${runtime}\nReason: ${reason}`,
        ),
      ].join('\n');

    case 'ownership':
      return [
        `Ownership: ${outcome.repository} ${outcome.standing}`,
        ...(outcome.private === undefined
          ? []
          : [`Visibility: ${outcome.private ? 'private' : 'public'}`]),
        ...(outcome.reason ? [`Reason: ${oneLine(outcome.reason)}`] : []),
      ].join('\n');

    case 'phase':
      return outcome.decision + ': ' + outcome.reason;

    case 'preview':
      return [
        ...(outcome.closed === false
          ? ['Preview close refused: the ID is not current.']
          : []),
        outcome.preview
          ? `Preview ${outcome.preview.id}: ${oneLine(outcome.preview.title)} | ${outcome.preview.placement ? `${outcome.preview.placement.rows} of ${outcome.preview.rows} rows placed` : 'not placed'}`
          : 'No preview is open.',
      ].join('\n');

    case 'review':
      return 'Review admitted. It runs after this turn.';

    case 'peers': {
      const snapshot = outcome.snapshot;

      return (
        [
          ...(snapshot.error
            ? [`Coordination unavailable: ${snapshot.error}`]
            : []),
          ...(snapshot.ownClaim
            ? [
                `${snapshot.ownClaim.suggestion ? 'Suggested task' : 'Current task'}: ${oneLine(snapshot.ownClaim.summary)} (${snapshot.ownClaim.id})`,
              ]
            : []),
          ...(snapshot.ownSuggestion
            ? [
                `Suggested task: ${oneLine(snapshot.ownSuggestion.summary)} (${snapshot.ownSuggestion.id})`,
              ]
            : []),
          ...(snapshot.ownSelection
            ? [
                `Selection ${snapshot.ownSelection.ticket.id}: ${selectionStatus(snapshot.ownSelection)}`,
              ]
            : []),
          ...snapshot.peers.flatMap((peer) => [
            `${oneLine(peer.claim?.summary ?? peer.presence.title)} | ${oneLine(peer.presence.agent)} | ${peerStatus(peer)} | ${oneLine(peer.presence.cwd)} | ${oneLine(peer.presence.id)}`,
            ...(peer.suggestion
              ? [
                  `Suggested task: ${oneLine(peer.suggestion.summary)} (${peer.suggestion.id})`,
                ]
              : []),
          ]),
          ...snapshot.reservations.map(
            ({ claim, status }) =>
              `${oneLine(claim.summary)} | ${status} | ${oneLine(claim.owner.conversation)} | ${claim.id}`,
          ),
          ...snapshot.unregistered.map(
            (peer) =>
              `${oneLine(peer.title)} | unregistered | ${oneLine(peer.cwd)} | ${oneLine(peer.id)}`,
          ),
        ].join('\n') || 'No other sessions in this project.'
      );
    }
  }
}

/** the file's text, refused when it is not a regular file, over `limit`, not UTF-8 or blank. a stalled filesystem can hold any step, close included, so `expired` releases the command and leaves the request to settle. */
export async function readReviewText(
  path: string,
  limit: number,
  option: string,
  expired = AbortSignal.timeout(controlWindow),
  openFile = open,
): Promise<string> {
  const label = `The ${option} file`;
  let bytes: Buffer | undefined;

  try {
    bytes = await interruptibleRead(async () => {
      // one nonblocking open, so a fifo or a file that grows can't stall or outgrow the read
      const file = await openFile(
        resolve(path),
        constants.O_RDONLY | constants.O_NONBLOCK,
      );

      try {
        if (!(await file.stat()).isFile()) return undefined;

        return await readBytes(file, limit + 1);
      } finally {
        await file.close();
      }
    }, expired);
  } catch (error) {
    if (error !== expired.reason) throw error;

    throw new Error(
      `${label} could not be read within ${controlWindow / 1000} seconds.`,
      { cause: error },
    );
  }

  if (!bytes) throw new Error(`${label} must be a regular file.`);

  if (bytes.length > limit)
    throw new Error(`${label} must fit within ${limit / 1024} KiB.`);

  if (!isUtf8(bytes)) throw new Error(`${label} must use UTF-8.`);

  const text = bytes.toString('utf8');

  if (!text.trim()) throw new Error(`${label} is blank.`);

  return text;
}

async function readPatch(path: string | undefined) {
  if (path === undefined) return;

  const text = await readReviewText(path, outgoingPatchBytes, '--outgoing');

  if (text.includes('\0'))
    throw new Error('The --outgoing file contains a NUL byte.');

  return text;
}

export function writeControl(outcome: ControlOutcome, json: boolean): number {
  const code =
    outcome.kind === 'conflict' ? 2 : outcome.kind === 'error' ? 1 : 0;

  const stream = json || code === 0 ? process.stdout : process.stderr;
  stream.write(`${json ? JSON.stringify(outcome) : describe(outcome)}\n`);

  return code;
}

export async function runControl(
  call: NonNullable<ReturnType<typeof parseCommand>['control']>,
): Promise<number> {
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  const waiting = call.action.kind === 'select-next';
  // a host from an older build never sets this, and gets version 1 requests
  const arbitrated = process.env.WITCH_CONTROL_PROTOCOL === '2';

  const send = (action: Parameters<typeof callControl>[1]) =>
    callControl(
      call.binding,
      action,
      undefined,
      undefined,
      arbitrated,
      undefined,
      true,
    );

  if (waiting) {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }

  try {
    let action;

    if (call.action.kind === 'preview-file') {
      const bytes = await readFile(call.action.file);

      if (bytes.length > previewBytes)
        throw new Error(
          `Preview documents must fit within ${previewBytes / 1024 ** 2} MiB.`,
        );

      if (!isUtf8(bytes)) throw new Error('Preview documents must use UTF-8.');

      action = {
        kind: 'preview' as const,
        document: JSON.parse(bytes.toString('utf8')),
      };
    } else if (call.action.kind === 'review-files') {
      const { files, outgoing, head, digest, expandedBase } = call.action;

      const outgoingPatch =
        expandedBase === undefined ? await readPatch(outgoing) : undefined;

      const declined =
        call.action.declined === undefined
          ? undefined
          : await readReviewText(
              call.action.declined,
              reviewDeclinesBytes,
              '--declined',
            );

      if (expandedBase !== undefined)
        action = {
          kind: 'review-expanded' as const,
          files,
          expandedBase,
          declined,
        };
      else if (head !== undefined)
        action = {
          kind: 'review-remerge' as const,
          files,
          declined,
          repairHead: head,
          repairDigest: digest!,
        };
      else if (declined !== undefined)
        action = {
          kind: 'review-declined' as const,
          files,
          outgoingPatch,
          declined,
        };
      else action = { kind: 'review' as const, files, outgoingPatch };
    } else action = call.action;

    let outcome: ControlOutcome = await send(action);

    if (
      (action.kind === 'review-declined' ||
        action.kind === 'review-remerge' ||
        action.kind === 'review-expanded') &&
      outcome.kind === 'error' &&
      refusedActionKind(outcome.message)
    )
      outcome = {
        ...outcome,
        message:
          action.kind === 'review-expanded'
            ? 'This Witch predates --expanded-base. Ask your user to run /restart and resume feedback. Wait for a fresh expansion request before using --expanded-base.'
            : `This Witch predates ${action.kind === 'review-remerge' ? '--repair-digest' : '--declined'}. Ask your user to run /restart, then request the review again.`,
      };

    let position: number | undefined;
    let selection: string | undefined;

    while (waiting && outcome.kind === 'selection') {
      const { ticket } = outcome.selection;
      selection = ticket.id;

      if (stopped.signal.aborted || outcome.selection.position === 1) break;

      if (position !== outcome.selection.position) {
        position = outcome.selection.position;
        process.stderr.write(`Selection ${ticket.id}: queued #${position}\n`);
      }

      await delay(1000, undefined, { signal: stopped.signal }).catch(
        (error: unknown) => {
          if (!aborted(error)) throw error;
        },
      );

      // an interrupt waits for the poll's window, up to 2 * controlWindow
      if (!stopped.signal.aborted)
        outcome = await send({
          kind: 'selection-status',
          selection: ticket.id,
        }).catch((error: unknown): ControlOutcome => ({
          kind: 'error',
          message:
            error instanceof ControlWithdrawn
              ? `${errorMessage(error)} Selection ${ticket.id} is still queued. Run --select-next again to keep it.`
              : errorMessage(error),
        }));
    }

    if (stopped.signal.aborted && selection) {
      writeControl(
        await send({
          kind: 'cancel-selection',
          selection,
        }).catch((error: unknown) => {
          if (!(error instanceof ControlWithdrawn)) throw error;

          throw new Error(
            `${errorMessage(error)} Selection ${selection} is not cancelled. Run --cancel-selection ${selection}.`,
          );
        }),
        call.json,
      );

      return 130;
    }

    return writeControl(outcome, call.json);
  } catch (error) {
    return writeControl(
      { kind: 'error', message: errorMessage(error) },
      call.json,
    );
  } finally {
    if (waiting) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}
