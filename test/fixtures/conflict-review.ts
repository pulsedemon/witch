import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'vitest';
import type { Finding } from '../../src/core/review/review.js';
import { callControl } from '../../src/persistence/control.js';
import { git } from './coordination.js';
import { when } from './coordinator.js';
import { identity } from './git.js';
import { checkPrefix, failing, repairPrefix, setup } from './pr-repair.js';
import { claudeRoute, codexRoute, follow } from './review-harness.js';
import { scratch } from './scratch.js';

export const sha256 = (text: string | Buffer) =>
  createHash('sha256').update(text).digest('hex');

export const file = 'ratio.js';

export const source = (label: string, divisor: string) =>
  `const label = "${label}";\n\n\n\n\nconst divisor = ${divisor};\nexport const ratio = 12 / divisor;\n`;

export const merged = source('both', '0');

export const inherited: Finding = {
  file,
  line: 7,
  blocking: false,
  summary: 'division by zero',
  correction: 'guard the divisor',
  inherited:
    'the merged base already divides by 0 + 0 independently of the label',
};

/** pull request #7's branch and its `base`, which both changed `ratio.js` since their common ancestor. */
export async function branches(
  t: TestContext,
  baseText: string,
  large = false,
) {
  const s = await setup(t);

  const at = async (...args: string[]) =>
    (await git('-C', s.cwd, ...identity, ...args)).stdout;

  const write = (name: string, text: string) =>
    writeFile(join(s.cwd, name), text);

  const head = async () => (await at('rev-parse', 'HEAD')).trim();

  const commit = async (message: string) => {
    await at('add', '.');
    await at('commit', '-m', message);

    return head();
  };

  const padding = large ? '// ' + 'x'.repeat(512 * 1024) + '\n' : '';

  const client = (limit: number) =>
    `import { scale } from "./helper.js";\nconst limit = ${limit};\nexport const result = 12 / (scale - limit);\n`;

  if (large) await write('client.js', client(2));

  await write('helper.js', padding + 'export const scale = 1;\n');
  await write(file, source('original', '2'));
  await commit('common ancestor');
  await at('branch', 'base');

  if (large) await write('client.js', client(3));

  await write(file, source('feature', '2'));
  const published = await commit('feature label');
  await at('switch', 'base');
  await write(file, baseText);
  await write('helper.js', padding + 'export const scale = 3;\n');
  const base = await commit('change divisor on base');
  await at('switch', 'feat/x');
  // compute the requester's digest independently of the host and the checkout's merge settings
  const cwd = await scratch('screened-merge-');

  const env = {
    PATH: process.env.PATH,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_GRAFT_FILE: '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  };

  const objects = (
    await at('rev-parse', '--path-format=absolute', '--git-path', 'objects')
  ).trimEnd();

  const format = published.length === 64 ? 'sha256' : 'sha1';

  execFileSync(
    'git',
    ['init', '--bare', '--template=', '--object-format=' + format],
    {
      cwd,
      env,
      stdio: 'pipe',
    },
  );

  const log = (published: string, tip: string) =>
    execFileSync(
      'git',
      [
        '--no-replace-objects',
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'core.abbrev=' + tip.length,
        '-c',
        'core.quotePath=false',
        'log',
        '--first-parent',
        '--reverse',
        '--remerge-diff',
        '--patch',
        '--text',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--no-renames',
        '--ignore-submodules=none',
        '--unified=0',
        '--no-relative',
        '--full-index',
        '--no-notes',
        '--no-decorate',
        '--no-show-signature',
        '--format=commit %H %P',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        published + '..' + tip,
        '--',
      ],
      {
        cwd,
        env: {
          ...env,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
        },
        maxBuffer: 4 * 1024 * 1024,
        stdio: 'pipe',
      },
    );

  return {
    s,
    at,
    write,
    head,
    commit,
    log,
    base,
    published,
  };
}

/** a conflict repair's merge of `base`, resolved in `ratio.js`. */
export async function merge(
  t: TestContext,
  baseDivisor = '0 + 0',
  large = false,
) {
  const m = await branches(t, source('main', baseDivisor), large);
  const { at, write, commit } = m;
  await assert.rejects(at('merge', '--no-edit', 'base'), { code: 1 });
  assert.equal(await at('diff', '--name-only', '--diff-filter=U'), file + '\n');
  await write(file, merged);
  const tip = await commit('resolve label');

  return {
    ...m,
    prefix: repairPrefix,
    tip,
  };
}

/** a check repair's fix to `ratio.js`, after a clean merge of `base` unless `mergeFirst` is false. */
export async function checkMerge(
  t: TestContext,
  baseDivisor: string,
  fixed: string,
  mergeFirst = true,
) {
  const m = await branches(t, source('original', baseDivisor));
  const { at, write, commit, base } = m;

  if (mergeFirst) await at('merge', '--no-ff', '--no-edit', base);

  await write(file, fixed);
  const tip = await commit('fix the check');

  return {
    ...m,
    prefix: checkPrefix,
    tip,
  };
}

type Merge = Awaited<ReturnType<typeof merge>>;

type Report = {
  findings: Finding[];
};

export const json = (value: unknown) =>
  '```json\n' + JSON.stringify(value) + '\n```';

/**
 * requests `m`'s review from the turn its prefix starts, with `report` as the one reviewer's answer, and waits for the
 * continuation. any prefix but a repair's is an ordinary prompt, sent on a pull request Witch read as mergeable.
 */
export async function review(
  m: Merge,
  report: (brief: string) => Report | Promise<Report>,
  {
    files = file,
    repairHead = m.tip,
    repairDigest,
    inspect,
    correct,
    declined,
    reply,
    failReviewer,
    drift,
  }: {
    files?: string;
    repairHead?: string;
    repairDigest?: string;
    inspect?: (cwd: string, brief: string) => Promise<void>;
    correct?: string;
    declined?: string;
    reply?: string | ((prompt: string, report: string) => string);
    failReviewer?: boolean;
    drift?: string;
  } = {},
) {
  const { s, write } = m;
  const digest = repairDigest ?? sha256(m.log(m.published, repairHead));

  const rounds: {
    brief: string;
    prepared: string;
    helper: string;
    targets?: readonly string[];
  }[] = [];

  s.x.coordination.router = async () => ({
    kind: 'route',
    routes: failReviewer ? [claudeRoute, codexRoute] : [claudeRoute],
  });

  s.c.reviewers.run = async ({ cwd, reviewers, targets }) => {
    const path = /< '([^']+)'$/.exec(reviewers[0]!.command)![1]!;
    const brief = await readFile(path, 'utf8');

    rounds.push({
      brief,
      prepared: await readFile(join(cwd, file), 'utf8'),
      helper: await readFile(join(cwd, 'helper.js'), 'utf8'),
      targets,
    });

    await inspect?.(cwd, brief);
    const answer = await report(brief);

    return reviewers.map((reviewer, index) =>
      index === 0
        ? {
            code: 0,
            status: 'completed',
            model: reviewer.route!.model,
            report: json(answer),
          }
        : {
            code: 1,
            status: 'failed',
            model: reviewer.route!.model,
            report: 'second reviewer failed',
          },
    );
  };

  const inputs = s.x.a.inputs;

  s.x.a.reply = (prompt) => {
    if (!prompt.startsWith('Witch review:')) return;

    if (typeof reply === 'function')
      return reply(prompt, inputs.at(-1)!.familiarReports!.join('\n'));

    if (reply !== undefined) return reply;

    if (correct === undefined)
      return json({ fixed: [], declined: [], screened: {} });

    return json({
      fixed: [],
      declined: [],
      screened: { [files]: sha256(correct) },
    });
  };

  const binding = await s.x.binding();
  const continuation = () => inputs.find((i) => i.prompt.startsWith(follow));

  const helper = files.split(' ').includes('helper.js')
    ? undefined
    : await readFile(join(s.cwd, 'helper.js'), 'utf8');

  let refused: string | undefined;

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(m.prefix)) {
      const result = await callControl(binding, {
        kind: 'review-remerge',
        files,
        declined,
        repairHead,
        repairDigest: digest,
      }).catch(String);

      // an ordinary turn that throws here ends idle with no error and no continuation to wait for
      if (typeof result === 'string' || result.kind !== 'review') {
        refused = JSON.stringify(result);

        return;
      }

      if (helper !== undefined) await write('helper.js', 'temporary edit\n');

      if (drift) await write(file, drift);
    } else if (prompt.startsWith('Witch review:') && correct !== undefined) {
      await write(files, correct);
    } else if (prompt.startsWith(follow) && helper !== undefined)
      await write('helper.js', helper);
  };

  const fields = { commit: m.published, base: 'base' };

  if (m.prefix === checkPrefix) s.observe(failing(s, fields));
  else if (m.prefix === repairPrefix) s.observe(s.read(fields));
  else {
    s.observe(s.read({ ...fields, mergeable: 'MERGEABLE' }));
    void s.c.send(m.prefix);
  }

  await when(
    s.c,
    () =>
      refused !== undefined ||
      !!s.c.snapshot.error ||
      (s.c.snapshot.phase === 'idle' &&
        !s.c.snapshot.automatic &&
        !!continuation()),
  );

  assert.equal(refused, undefined);
  assert.ifError(s.c.snapshot.error);
  const outcome = continuation()!;

  const corrections = inputs.filter((i) =>
    i.prompt.startsWith('Witch review:'),
  );

  return {
    rounds,
    corrections,
    prompt: outcome.prompt,
    result: outcome.familiarReports!.join('\n'),
  };
}
