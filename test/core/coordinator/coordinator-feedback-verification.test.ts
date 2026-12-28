import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  realpath,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import * as context from '../../../src/core/review/review-context.js';
import * as files from '../../../src/persistence/open-file.js';
import type { ReviewerResult } from '../../../src/core/review/reviewers.js';
import { when } from '../../fixtures/coordinator.js';
import { git } from '../../fixtures/coordination.js';
import {
  blockedWriter,
  record,
  setup,
} from '../../fixtures/feedback-reviews.js';
import { claudeRoute } from '../../fixtures/review-harness.js';

const followUp = 'Continue the task that requested /review,';
const original = '# Plan\n\nShip the feature.\n';
const corrected = '# Plan\n\nShip the feature behind a flag.\n';

const fenced = (value: unknown) =>
  `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');

interface Round {
  cwd: string;
  brief: string;
  commands: string[];
}

/**
 * a feedback batch whose discovery reports one blocker on plan.md. `correct` runs in the discovery correction turn,
 * which replies with `screened`, by default the digest of the corrected text.
 */
async function verifying(
  t: TestContext,
  {
    before,
    correct = (root: string) => writeFile(join(root, 'plan.md'), corrected),
    screened = { 'plan.md': sha256(corrected) },
    rounds = [],
    verify,
  }: {
    before?: (root: string) => Promise<void>;
    correct?: (root: string) => Promise<void>;
    screened?: Record<string, string>;
    /** each reviewer launch, recorded as it starts. */
    rounds?: Round[];
    /** runs while the verification reviewers would read their copy. */
    verify?: (round: Round) => Promise<void>;
  } = {},
) {
  const x = await setup(t);
  const root = x.cwd;

  const at = async (...args: string[]) =>
    (await git('-C', root, ...args)).stdout.trim();

  await writeFile(join(root, 'plan.md'), original);
  await writeFile(join(root, 'helper.md'), 'helper\n');
  await at('add', 'plan.md', 'helper.md');
  await at('commit', '-m', 'base');
  await before?.(root);
  const initial = await at('rev-parse', 'HEAD');
  x.source.pullRequest.commit = initial;
  x.source.baseCommit = initial;

  const repository = {
    ...x.repository,
    pullRequest: { ...x.source.pullRequest },
  };

  x.a.coordination.updateRepository(repository);
  x.c.feedback.updateRepository(repository);

  const save = () =>
    record(x.f, x.a).then((state) => state.copilotReviews![0]!);

  const writeBlocked = blockedWriter(save);

  const completed = (report: object): ReviewerResult => ({
    code: 0,
    status: 'completed',
    model: claudeRoute.model,
    report: fenced(report),
  });

  x.a.coordination.ownFamiliars.reviewers = x.c.reviewers;

  x.a.coordination.router = async () => ({
    kind: 'route',
    routes: [claudeRoute],
  });

  x.c.reviewers.run = async ({ cwd, reviewers }) => {
    const commands = reviewers.map(({ command }) => command);
    const briefFile = /< '([^']+)'$/.exec(commands[0]!)![1]!;
    rounds.push({ cwd, brief: await readFile(briefFile, 'utf8'), commands });

    if (rounds.length === 2) await verify?.(rounds[1]!);

    if (rounds.length === 1) {
      const finding = {
        file: 'plan.md',
        line: 3,
        blocking: true,
        summary: 'the plan ships the feature to everyone at once',
        correction: 'ship it behind a flag',
      };

      return [completed({ findings: [finding] })];
    }

    const verdict = { blocker: 1, verdict: 'resolved', evidence: 'flagged' };

    return [completed({ findings: [], verdicts: [verdict] })];
  };

  x.a.a.refuseSteer = true;

  x.a.a.reply = (prompt) =>
    prompt.includes('outside these targets')
      ? fenced({ declined: [], expand: [], screened })
      : undefined;

  x.a.a.onSend = async (prompt) => {
    if (
      prompt.startsWith('Witch started this turn to handle review feedback')
    ) {
      await writeFile(join(root, 'plan.md'), `${original}\nDraft.\n`);
      await at('commit', '-am', 'feedback fix');
      await writeFile(join(root, 'plan.md'), original);
      await at('commit', '-am', 'restore the plan');

      await x.a.coordination.requestReview!('plan.md', undefined, {
        outgoingPatch: 'diff --git a/plan.md b/plan.md\n',
      });
    } else if (prompt.includes('outside these targets')) await correct(root);
    else if (prompt.startsWith(followUp)) await writeBlocked('review ended');
  };

  await x.observe();

  await when(x.c, () =>
    x.c.snapshot.items.some(({ text }) =>
      /0 handled, 0 pending, \d+ blocked/.test(text),
    ),
  );

  const notices = x.c.snapshot.items.map(({ text }) => text).join('\n');

  return { root, rounds, notices, inputs: x.a.a.inputs };
}

/** the completed discovery round stays in the outcome the continuation reads. */
function assertDiscoveryKept(
  run: Awaited<ReturnType<typeof verifying>>,
  reason: RegExp,
) {
  const outcome = run.inputs.find(({ prompt }) => prompt.startsWith(followUp));
  const report = outcome?.familiarReports?.join('\n') ?? '';
  assert.match(report, reason);
  assert.match(report, / · 1 round · .* · reports in /);
}

test('unexpanded feedback verification reviewers read a copy without Git history', async (t) => {
  let copy: Record<string, string | undefined> = {};

  const run = await verifying(t, {
    before: async (root) => {
      await writeFile(join(root, 'removed.txt'), 'synthetic history marker');
      await git('-C', root, 'add', 'removed.txt');
      await git('-C', root, 'commit', '-qm', 'record marker');
      await git('-C', root, 'rm', '-q', 'removed.txt');
      await git('-C', root, 'commit', '-qm', 'drop marker');
      await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
      await writeFile(join(root, 'ignored.txt'), 'ignored');
    },
    verify: async ({ cwd }) => {
      const read = (name: string) =>
        readFile(join(cwd, name), 'utf8').catch(() => undefined);

      copy = {
        '.git/HEAD': await read('.git/HEAD'),
        'removed.txt': await read('removed.txt'),
        'ignored.txt': await read('ignored.txt'),
        'plan.md': await read('plan.md'),
      };
    },
  });

  assert.equal(run.rounds.length, 2, run.notices);
  const { cwd, brief, commands } = run.rounds[1]!;
  const root = await realpath(run.root);
  assert.notEqual(cwd, root);

  assert.deepEqual(copy, {
    '.git/HEAD': undefined,
    'removed.txt': undefined,
    'ignored.txt': undefined,
    'plan.md': corrected,
  });

  assert.doesNotMatch(brief, /synthetic history marker/);

  for (const command of commands) {
    assert.ok(command.includes(`--review-deny '${root}'`));
    assert.ok(command.includes(`--review-deny '${join(root, '.git')}'`));
  }

  assert.match(run.notices, /settled: round 2/);
});

test('a non-target edit during the discovery correction stops verification before launch', async (t) => {
  const run = await verifying(t, {
    correct: async (root) => {
      await writeFile(join(root, 'plan.md'), corrected);
      await writeFile(join(root, 'helper.md'), 'changed after the listing\n');
    },
  });

  assert.equal(run.rounds.length, 1);
  assert.match(run.notices, /Review stopped: The working tree changed/);
});

test('a target that differs from the correction digests stops verification before launch', async (t) => {
  const run = await verifying(t, { screened: { 'plan.md': sha256(original) } });
  assert.equal(run.rounds.length, 1);
  assert.match(run.notices, /edits do not match its screened digests/);
});

test.for(['edited', 'removed'] as const)(
  'a target %s while verification stages its copy stops before launch',
  async (change, t) => {
    const open = files.openWithoutSymlinks;
    const rounds: Round[] = [];
    let edited = false;

    vi.spyOn(files, 'openWithoutSymlinks').mockImplementation(
      async (path, ...rest) => {
        // the verification copy opens non-target files only after discovery's reviewers ran
        if (
          !edited &&
          rounds.length === 1 &&
          String(path).endsWith('helper.md')
        ) {
          edited = true;
          const target = join(dirname(String(path)), 'plan.md');

          if (change === 'edited') await writeFile(target, 'edited\n');
          else await unlink(target);
        }

        return open(path, ...rest);
      },
    );

    const run = await verifying(t, { rounds });
    assert.equal(edited, true);
    assert.equal(run.rounds.length, 1);
    assert.match(run.notices, /Review stopped: The working tree changed/);
    assertDiscoveryKept(run, /The working tree changed/);
  },
);

test('a listing that fails before the discovery correction stops verification as a staging refusal', async (t) => {
  vi.spyOn(context, 'checkoutListing').mockRejectedValueOnce(
    Object.assign(new Error('EACCES: permission denied, scandir'), {
      code: 'EACCES',
    }),
  );

  const run = await verifying(t);
  assert.equal(run.rounds.length, 1);

  assert.match(
    run.notices,
    /Review stopped: The working-tree copy could not be staged: EACCES/,
  );

  assertDiscoveryKept(run, /could not be staged: EACCES/);
});

test('verification sends mechanical failures to reviewers instead of a correction turn', async (t) => {
  const broken = `${corrected}\nRead [the guide](missing.md).\n`;

  const run = await verifying(t, {
    correct: (root) => writeFile(join(root, 'plan.md'), broken),
    screened: { 'plan.md': sha256(broken) },
  });

  assert.equal(run.rounds.length, 2, run.notices);
  assert.match(run.rounds[1]!.brief, /Assess these mechanical findings/);
  assert.match(run.rounds[1]!.brief, /missing\.md/);

  assert.equal(
    run.inputs.some(({ prompt }) =>
      prompt.includes('fix the mechanical check failures'),
    ),
    false,
  );
});

test('a listing that times out stopping Git ends the review before the discovery correction', async (t) => {
  vi.spyOn(context, 'checkoutListing').mockRejectedValueOnce(
    new NativeStopTimeout(),
  );

  const run = await verifying(t);
  assert.equal(run.rounds.length, 1);
  assert.match(run.notices, /The previous review outcome is uncertain/);

  assert.equal(
    run.inputs.some(({ prompt }) => prompt.includes('outside these targets')),
    false,
  );
});

test('an ignored reference that changes while verification stages its copy stops before launch', async (t) => {
  const linked = `${corrected}\nRead [the guide](guide.md).\n`;
  const open = files.openWithoutSymlinks;
  const rounds: Round[] = [];
  let edited = false;

  vi.spyOn(files, 'openWithoutSymlinks').mockImplementation(
    async (path, ...rest) => {
      if (
        !edited &&
        rounds.length === 1 &&
        String(path).endsWith('helper.md')
      ) {
        edited = true;
        await writeFile(join(dirname(String(path)), 'guide.md'), '# Flags\n');
      }

      return open(path, ...rest);
    },
  );

  const run = await verifying(t, {
    before: async (root) => {
      await writeFile(join(root, '.gitignore'), 'guide.md\n');
      await writeFile(join(root, 'guide.md'), '# Guide\n');
    },
    correct: (root) => writeFile(join(root, 'plan.md'), linked),
    screened: { 'plan.md': sha256(linked) },
    rounds,
  });

  assert.equal(edited, true);
  assert.equal(run.rounds.length, 1);
  assert.match(run.notices, /Review stopped: The working tree changed/);
});

test('an ignored reference that changes while verification reviewers run stops the review', async (t) => {
  const linked = `${corrected}\nRead [the guide](guide.md).\n`;
  let guide = '';

  const run = await verifying(t, {
    before: async (root) => {
      guide = join(root, 'guide.md');
      await writeFile(join(root, '.gitignore'), 'guide.md\n');
      await writeFile(guide, '# Guide\n');
    },
    correct: (root) => writeFile(join(root, 'plan.md'), linked),
    screened: { 'plan.md': sha256(linked) },
    verify: () => writeFile(guide, '# Flags\n'),
  });

  assert.equal(run.rounds.length, 2, run.notices);
  assert.match(run.notices, /Review stopped: The working tree changed/);
  assert.doesNotMatch(run.notices, /settled/);
  assertDiscoveryKept(run, /The working tree changed/);
});

test('a copy that fails while verification stages it keeps the discovery round in the outcome', async (t) => {
  const open = files.openWithoutSymlinks;
  const rounds: Round[] = [];

  vi.spyOn(files, 'openWithoutSymlinks').mockImplementation(
    async (path, ...rest) => {
      if (rounds.length === 1 && String(path).endsWith('helper.md'))
        throw Object.assign(new Error('EIO: i/o error, open'), {
          code: 'EIO',
        });

      return open(path, ...rest);
    },
  );

  const run = await verifying(t, { rounds });
  assert.equal(run.rounds.length, 1);

  assert.match(
    run.notices,
    /Review stopped: The working-tree copy could not be staged: EIO/,
  );

  assertDiscoveryKept(run, /could not be staged: EIO/);
});

test('verification tells reviewers which checked references their copy omits', async (t) => {
  const linked = `${corrected}\nRead [the guide](guide.md) and [the helper](helper.md).\n`;

  const run = await verifying(t, {
    before: async (root) => {
      await writeFile(join(root, '.gitignore'), 'guide.md\n');
      await writeFile(join(root, 'guide.md'), '# Guide\n');
    },
    correct: (root) => writeFile(join(root, 'plan.md'), linked),
    screened: { 'plan.md': sha256(linked) },
  });

  assert.equal(run.rounds.length, 2, run.notices);
  assert.match(run.rounds[1]!.brief, /your copy omits them.*\n- guide\.md\n/);
  assert.doesNotMatch(run.rounds[1]!.brief, /- helper\.md/);
  assert.doesNotMatch(run.rounds[0]!.brief, /your copy omits them/);
});

test('verification lists a link through an omitted symbolic link to a copied file', async (t) => {
  const linked = `${corrected}\nRead [the alias](alias.md).\n`;

  const run = await verifying(t, {
    before: async (root) => {
      await writeFile(join(root, '.gitignore'), 'alias.md\n');
      await symlink('helper.md', join(root, 'alias.md'));
    },
    correct: (root) => writeFile(join(root, 'plan.md'), linked),
    screened: { 'plan.md': sha256(linked) },
  });

  assert.equal(run.rounds.length, 2, run.notices);
  assert.match(run.rounds[1]!.brief, /your copy omits them.*\n- alias\.md\n/);
  assert.doesNotMatch(run.rounds[1]!.brief, /- helper\.md/);
});

test('a file saved inside a linked directory while reviewers run leaves verification settled', async (t) => {
  const linked = `${corrected}\nSee [the docs](docs).\n`;
  let docs = '';

  const run = await verifying(t, {
    before: async (root) => {
      docs = join(root, 'docs');
      await mkdir(docs);
      await writeFile(join(docs, 'guide.md'), '# Guide\n');
      await writeFile(join(root, '.gitignore'), 'docs/scratch.md\n');
    },
    correct: (root) => writeFile(join(root, 'plan.md'), linked),
    screened: { 'plan.md': sha256(linked) },
    verify: () => writeFile(join(docs, 'scratch.md'), 'notes\n'),
  });

  assert.equal(run.rounds.length, 2, run.notices);
  assert.match(run.notices, /settled: round 2/);
});
