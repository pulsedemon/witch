import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { quote } from '../../../src/shell.js';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import { test, vi } from 'vitest';
import {
  runCommand,
  streamCommand,
} from '../../../src/core/repository/command.js';
import { screeningCommand } from '../../../src/core/review/repair-evidence.js';
import { checkTargets } from '../../../src/core/review/review-checks.js';
import {
  readGitHubReviews,
  readPublishedRefs,
} from '../../../src/core/review/github-reviews.js';
import {
  checkExpandedReviewBinding,
  checkRepairTree,
  repairEvidence,
  stageCommit,
  expandedTargets,
} from '../../../src/core/review/expanded-review.js';
import { setup } from '../../fixtures/feedback-reviews.js';
import { scriptedPr, scriptedReviews } from '../../fixtures/github-reviews.js';
import { committedReference } from '../../../src/core/review/review.js';
import { parseExpansion } from '../../../src/core/review/correction-replies.js';
import { snapshotTargets } from '../../../src/core/review/review-files.js';
import { git } from '../../fixtures/git.js';
import { scratch } from '../../fixtures/scratch.js';

vi.mock('../../../src/core/review/review-files.js', { spy: true });
vi.mock('../../../src/core/repository/command.js', { spy: true });

async function committed(files: Record<string, string>) {
  const root = await scratch('witch-committed-review-checks-');
  await git(root, 'init');
  await git(root, 'remote', 'add', 'origin', 'git@github.com:owner/repo.git');

  for (const [file, text] of Object.entries(files))
    await writeFile(join(root, file), text);

  await git(root, 'add', '-A');
  await git(root, 'commit', '-m', 'files');

  return { root, commit: await git(root, 'rev-parse', 'HEAD') };
}

test('a blob link checks existence without reading content unless it cites a line or heading', async () => {
  const { root, commit } = await committed({
    'x.ts': 'one\n',
    'metadata-only.txt': 'content\n',
  });

  await writeFile(
    join(root, 'plan.md'),
    `[a](https://github.com/owner/repo/blob/${commit}/gone.ts#L1)\n[b](https://github.com/owner/repo/blob/0000000/x.ts#L1)\n[c](https://github.com/other/repo/blob/${commit}/gone.ts)\n[d](https://github.com/owner/repo/blob/${commit}/metadata-only.txt)\n[e](https://github.com/owner/repo/blob/${commit}/gone.txt#top)\n`,
  );

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const command = vi.mocked(runCommand);
  command.mockClear();

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root })).map(
      ({ line, message }) => `${line}: ${message}`,
    ),
    [
      '1: link target gone.ts does not exist',
      '5: link target gone.txt does not exist',
    ],
  );

  assert.ok(
    command.mock.calls.some(
      ([, args]) =>
        args[0] === 'cat-file' && args.at(-1) === `${commit}:metadata-only.txt`,
    ),
  );

  assert.ok(
    !command.mock.calls.some(
      ([, args]) => args[0] === 'cat-file' && args[1] === 'blob',
    ),
  );
});

test('a citation in a link label uses only the linked revision, even across lines', async () => {
  const { root, commit } = await committed({ 'a.ts': 'one\ntwo\n' });
  const blob = `https://github.com/owner/repo/blob/${commit}/a.ts`;
  await writeFile(join(root, 'a.ts'), 'short\n');

  await writeFile(
    join(root, 'plan.md'),
    `[\`a.ts:2\`](${blob}#L2)\n[older\n\`a.ts:2\`][ref] and \`a.ts:2\`\n[\`a.ts:2\`](${blob}#L3)\n\n[ref]: ${blob}#L2\n`,
  );

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [
      [3, 'a.ts:2 is past the end of a.ts (1 line)'],
      [4, 'a.ts:3 is past the end of a.ts (2 lines)'],
    ],
  );
});

test('full, collapsed and shortcut references keep the code in their labels', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '[go][`ref`]\n[`abc`][]\n[`Ref`]\n\n[`ref`]: gone.md\n[`abc`]: missing.md\n[`xxx`]: plan.md\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [
      [1, 'link target gone.md does not exist'],
      [2, 'link target missing.md does not exist'],
      [3, 'link target gone.md does not exist'],
    ],
  );
});

test('a slash after yield in a generator starts a regex but a slash after a yield property divides', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '`g.ts:2-3`\n`g.ts:1-3`\n`g.ts:5-6`\n`g.ts:10-11`\n`g.ts:13-14`\n`g.ts:17-18`\n`g.ts:23-24`\n`g.ts:28-29`\n',
    'g.ts':
      'function* matches(input: string) {\n  const text = input.trim();\n  yield /[{]/u.test(text);\n}\nconst ratio = item.yield / total(\n  1,\n  2,\n);\nclass Walker {\n  *walk(text: string) {\n    yield /[{]/u.test(text);\n  }\n  static *each(text: string) {\n    yield /[{]/u.test(text);\n  }\n}\nfunction* typed(): Generator<RegExp> & {} {\n  yield /[{]/u;\n}\nfunction* shaped(x: boolean) {\n  type T = { function(): void };\n  if (x) {\n    if (x) {\n      yield /[{]/u;\n    }\n  }\n}\nfunction* rates(item: { yield: number }) {\n  yield item.yield / total(\n    1);\n}\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [
      [2, 'range ends at line 3, but a block it opens closes at line 4'],
      [3, 'range ends at line 6, but a block it opens closes at line 8'],
      [4, 'range ends at line 11, but a block it opens closes at line 12'],
      [5, 'range ends at line 14, but a block it opens closes at line 15'],
      [6, 'range ends at line 18, but a block it opens closes at line 19'],
      [7, 'range ends at line 24, but a block it opens closes at line 25'],
      [8, 'range ends at line 29, but a block it opens closes at line 31'],
    ],
  );
});

test('a slash after a variable or parameter named yield outside a generator divides', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '`script.js:1-2`\n`nested.js:3-4`\n`nested.js:9-10`\n`nested.js:14-15`\n',
    'script.js':
      'const yield = 12;\nconst ratio = yield / total(\n  1, 2\n);\n',
    'nested.js':
      'function* outer() {\n  function inner(yield) {\n    return yield / total(\n      1, 2\n    );\n  }\n  function each(yield) {\n    log(yield)\n    if (yield) {\n      return [1].map((v) => yield / f(\n        v));\n    }\n    const v = yield ? log(yield) : 0;\n    if (v) {\n      return yield / f(\n        v);\n    }\n  }\n}\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [
      [1, 'range ends at line 2, but a block it opens closes at line 4'],
      [2, 'range ends at line 4, but a block it opens closes at line 5'],
      [3, 'range ends at line 10, but a block it opens closes at line 12'],
      [4, 'range ends at line 15, but a block it opens closes at line 17'],
    ],
  );
});

test('blob checks require an exact GitHub host, in any letter case and with its default port, in links and URL and scp-style origins', async () => {
  const { root, commit } = await committed({ 'a.ts': 'one\n' });

  await writeFile(
    join(root, 'plan.md'),
    `[line](https://github.com/owner/repo/blob/${commit}/a.ts#L2)\n[line](HTTPS://GitHub.com/owner/repo/blob/${commit}/a.ts#L2)\n[line](https://github.com:443/owner/repo/blob/${commit}/a.ts#L2)\n[line](https://github.com:0443/owner/repo/blob/${commit}/a.ts#L2)\n`,
  );

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const missing = Array(4).fill('a.ts:2 is past the end of a.ts (1 line)');

  for (const [origin, expected] of [
    ['ssh://git@notgithub.com/owner/repo.git', []],
    ['git@notgithub.com:owner/repo.git', []],
    ['https://example.com/github.com/owner/repo', []],
    ['ssh://git@GitHub.com:22/owner/repo.git', missing],
    ['git@GITHUB.COM:owner/repo.git', missing],
  ] as const) {
    await git(root, 'remote', 'set-url', 'origin', origin);
    const failures = await checkTargets(root, snapshot, { root });

    assert.deepEqual(
      failures.map(({ message }) => message),
      expected,
      origin,
    );
  }
});

test('an escaped angle bracket opens no HTML comment that would hide a link', async () => {
  const { root, commit } = await committed({
    'plan.md': '\\<!-- [gone](missing.md)\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [[1, 'link target missing.md does not exist']],
  );
});

test('a padded or double-backtick link label still names an identifier', async () => {
  const { root, commit } = await committed({
    'a.ts': 'one\n',
    'plan.md':
      '[` nope `](a.ts#L1)\n[``nope``](a.ts#L1)\n[`\nnope\n`](a.ts#L1)\n[`open`](b.ts#L1)\n',
    'b.ts': 'πopen\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [
      [1, '`nope` does not appear at a.ts:1'],
      [2, '`nope` does not appear at a.ts:1'],
      [3, '`nope` does not appear at a.ts:1'],
      [6, '`open` does not appear at b.ts:1'],
    ],
  );
});

test("a heading's slug drops a whole tag whose attribute holds a >", async () => {
  const { root, commit } = await committed({
    'plan.md': '# <span title="1>2">Hello</span>\n\n[x](#hello)\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), []);
});

test('committed mechanical checks ignore the untracked alias of a reviewed file', async () => {
  const text = '[obsolete](obsolete.md)\n';

  const { root, commit } = await committed({
    'plan.md': text,
  });

  await rename(join(root, 'plan.md'), join(root, 'obsolete.md'));
  await symlink('obsolete.md', join(root, 'plan.md'));
  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
    {
      file: 'plan.md',
      line: 1,
      message: 'link target obsolete.md does not exist',
    },
  ]);
});

test('committed citations require regular files and read executable file content', async () => {
  const { root } = await committed({
    'plan.md':
      '`folder:1`\n[folder](folder#L1)\n[alias](alias.md#target)\n[script](script.sh#L2)\n[directory](folder)\n',
    'target.md': '# Target\n',
    'script.sh': '#!/bin/sh\necho ready\n',
  });

  await mkdir(join(root, 'folder'));
  await writeFile(join(root, 'folder', 'file'), 'one\n');
  await symlink('target.md', join(root, 'alias.md'));
  await git(root, 'add', '-A');
  await git(root, 'update-index', '--chmod=+x', 'script.sh');
  await git(root, 'commit', '-m', 'add referenced entry types');
  const commit = await git(root, 'rev-parse', 'HEAD');
  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root, commit })).map(
      ({ line, message }) => [line, message],
    ),
    [
      [1, 'citation target folder is not a regular file'],
      [2, 'link target folder is not a regular file'],
      [3, 'link target alias.md is not a regular file'],
    ],
  );
});

test('list-item fences hide example links and leave following prose visible', async () => {
  const { root, commit } = await committed({
    'plan.md': '- ```md\n  [example](ignored.md)\n  ```\n[real](missing.md)\n',
    'nested.md':
      '- - ```md\n    [example](ignored.md)\n    ```\n  [real](absent.md)\n',
  });

  const snapshot = await snapshotTargets(
    root,
    ['plan.md', 'nested.md'],
    [root],
  );

  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
    {
      file: 'plan.md',
      line: 4,
      message: 'link target missing.md does not exist',
    },
    {
      file: 'nested.md',
      line: 4,
      message: 'link target absent.md does not exist',
    },
  ]);
});

test.for([' ', '\n  '])(
  'heading anchors resolve reference destinations separated by %j',
  async (separator) => {
    const { root, commit } = await committed({
      'plan.md': '[guide](guide.md#guide)\n[bad](guide.md#guideref)\n',
      'guide.md': `# [Guide][ref]\n\n[ref]:${separator}https://example.com/guide\n`,
    });

    const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

    assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
      {
        file: 'plan.md',
        line: 2,
        message: 'no heading in guide.md has the anchor #guideref',
      },
    ]);
  },
);

test('lazy quote continuations skip writing rules while checking links and citations', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '> quoted text\nmore — [here](missing.md) and `example.ts:9`\ncontinued — here\n    - quoted — text\n<span>Quoted CI text.</span>\n<div>Own CI text.</div>\n> # Heading\nOwn — text.\n> - # Heading\nOwn CI text.\n',
    'example.ts': 'export {}\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root, commit })).map(
      ({ line, message }) => [line, message],
    ),
    [
      [2, 'link target missing.md does not exist'],
      [2, 'example.ts:9 is past the end of example.ts (1 line)'],
      [6, 'uppercase CI in prose'],
      [8, 'em dash in prose'],
      [10, 'uppercase CI in prose'],
    ],
  );
});

test('a branch move after mode lookup preserves the verified blob', async () => {
  const { root, commit } = await committed({ 'guide.md': '# Original\n' });
  await git(root, 'branch', 'moving', commit);
  await writeFile(join(root, 'guide.md'), '# Later\n');
  await git(root, 'commit', '-am', 'change guide');
  const read = vi.mocked(runCommand);

  const { runCommand: original } = await vi.importActual<{
    runCommand: typeof runCommand;
  }>('../../../src/core/repository/command.js');

  read.mockImplementationOnce(async (...args) => {
    const entry = await original(...args);
    await git(root, 'branch', '-f', 'moving', 'HEAD');

    return entry;
  });

  assert.deepEqual(await committedReference(root, 'moving', 'guide.md', true), {
    text: '# Original\n',
  });
});

test('an empty commit during the correction snapshot invalidates the expansion handoff', async () => {
  const corrected = { 'guide.md': 'corrected text\n' };
  const { root, commit: tip } = await committed(corrected);

  const original = await vi.importActual<{
    snapshotTargets: typeof snapshotTargets;
  }>('../../../src/core/review/review-files.js');

  vi.mocked(snapshotTargets).mockImplementationOnce(async (...args) => {
    const snapshot = await original.snapshotTargets(...args);
    await git(root, 'commit', '--allow-empty', '-m', 'advance during snapshot');

    return snapshot;
  });

  const expansion = {
    root,
    tip,
    corrected,
    discovery: { texts: corrected, blockers: [], declined: [] },
  };

  assert.equal(
    await checkExpandedReviewBinding(
      { cwd: root, expansion },
      new AbortController().signal,
    ),
    'the prepared review commit changed',
  );
});

test('feedback polling reads rules for the full base branch including slashes and hashes', async () => {
  const github = scriptedReviews();
  github.first.baseRefName = 'release/x#2026';
  github.final(github.first);

  const parameters = {
    review_on_push: false,
    review_draft_pull_requests: true,
  };

  const reviews = await readGitHubReviews(
    scriptedPr,
    '/checkout',
    new AbortController().signal,
    async (command, args, options) => {
      if (!args[3]?.includes('/rules/branches/'))
        return github.run(command, args, options);

      assert.equal(
        args[3],
        'repos/team/project/rules/branches/release%2Fx%232026?per_page=100',
      );

      return {
        stdout: JSON.stringify([[{ type: 'copilot_code_review', parameters }]]),
      };
    },
  );

  assert.deepEqual(reviews.copilotRules, [parameters]);
});

test('a commit during the published ref check invalidates the continuation', async (t) => {
  const { cwd, source } = await setup(t);
  const tip = await git(cwd, 'rev-parse', 'HEAD');

  const batch = {
    id: randomUUID(),
    claim: randomUUID(),
    owner: randomUUID(),
    packet: join(cwd, 'packet'),
    result: join(cwd, 'result'),
    items: [],
    pullRequest: source.pullRequest,
  };

  vi.mocked(readPublishedRefs).mockImplementationOnce(async () => {
    await git(
      cwd,
      'commit',
      '--allow-empty',
      '-m',
      'advance during published ref check',
    );

    return { pullRequest: source.pullRequest, baseCommit: tip };
  });

  assert.equal(
    await checkExpandedReviewBinding(
      { cwd, verification: { tip, base: tip, batch } },
      new AbortController().signal,
    ),
    'the prepared review commit changed',
  );
});

test('expanded merge coverage compares committed entries without invoking a merge driver', async (t) => {
  const { cwd, source } = await setup(t);
  const run = (...args: string[]) => git(cwd, ...args);

  const write = (path: string, value: string) =>
    writeFile(join(cwd, path), value);

  const commit = async (message: string) => {
    await run('add', '.');
    await run('commit', '-m', message);

    return run('rev-parse', 'HEAD');
  };

  await write('.gitattributes', 'value.txt merge=probe\n');
  await write('value.txt', 'original\n');
  const initial = await commit('initial');
  await write('value.txt', 'proposed\n');
  const proposed = await commit('proposed');
  await run('switch', '-c', 'upstream', initial);
  await write('value.txt', 'upstream\n');
  source.baseCommit = await commit('upstream');
  source.pullRequest.commit = initial;
  await run('switch', 'feat/reviews');
  await write('value.txt', 'resolved\n');
  await run('add', 'value.txt');
  const tree = await run('write-tree');

  const merge = await run(
    'commit-tree',
    tree,
    '-p',
    proposed,
    '-p',
    source.baseCommit,
    '-m',
    'resolved',
  );

  await run('update-ref', 'HEAD', merge);
  const marker = join(cwd, 'driver-ran');
  await run('config', 'merge.probe.driver', `touch ${quote(marker)}`);

  const target = await expandedTargets(
    cwd,
    source.pullRequest,
    { tip: proposed, base: source.baseCommit },
    merge,
    ['value.txt'],
    new AbortController().signal,
  );

  assert.deepEqual(await target.checkTexts({ 'value.txt': 'resolved\n' }), {
    'value.txt': 'resolved\n',
  });

  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('a merge dropping a published addition supplies its deletion patch', async (t) => {
  const { cwd, source } = await setup(t);
  const at = (...args: string[]) => git(cwd, ...args);
  await writeFile(join(cwd, 'mode.sh'), 'exit 0\n');
  await at('add', 'mode.sh');
  await at('commit', '-m', 'add script');
  const base = await at('rev-parse', 'HEAD');
  await at('switch', '-c', 'base');
  await at('commit', '--allow-empty', '-m', 'advance base');
  source.baseCommit = await at('rev-parse', 'HEAD');
  await at('switch', 'feat/reviews');
  await writeFile(join(cwd, 'published.md'), 'published evidence\n');
  await at('add', 'published.md');
  await at('update-index', '--chmod=+x', 'mode.sh');
  await at('commit', '-m', 'publish addition and make script executable');
  const published = (source.pullRequest.commit = await at('rev-parse', 'HEAD'));

  const tip = await at(
    'commit-tree',
    await at('rev-parse', base + '^{tree}'),
    '-p',
    published,
    '-p',
    source.baseCommit,
    '-m',
    'take base tree',
  );

  await at('update-ref', 'HEAD', tip);

  const coverage = await expandedTargets(
    cwd,
    source.pullRequest,
    { tip: published, base: source.baseCommit },
    tip,
    ['mode.sh'],
    new AbortController().signal,
  );

  assert.deepEqual(coverage.deleted, ['published.md']);
  assert.match(coverage.history, /old mode 100755\nnew mode 100644/);
  assert.match(coverage.removals, /^-published evidence$/m);
});

test('literal HTML hides examples and container definitions resolve at their use lines', async () => {
  const text = [
    '<pre class="sample">',
    '> # False heading',
    '[example](absent.md) CI',
    '</pre>',
    '',
    '[quoted][q]',
    '[listed][l]',
    '[heading](#false-heading)',
    '',
    '> [q]: missing-q.md',
    '',
    '- [l]: missing-l.md',
  ].join('\n');

  const { root, commit } = await committed({ 'plan.md': text });
  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(
    (await checkTargets(root, snapshot, { root, commit })).map(
      ({ line, message }) => [line, message],
    ),
    [
      [6, 'link target missing-q.md does not exist'],
      [7, 'link target missing-l.md does not exist'],
      [8, 'no heading in plan.md has the anchor #false-heading'],
    ],
  );
});

test('expanded verification shows removed text from a deletion on the published pull request', async (t) => {
  const { cwd, source } = await setup(t);
  const at = (...args: string[]) => git(cwd, ...args);
  const head = () => at('rev-parse', 'HEAD');

  await writeFile(
    join(cwd, 'old.md'),
    'x'.repeat(1024 * 1024) + '\nold evidence\n',
  );

  await writeFile(join(cwd, '.gitattributes'), 'old.md -diff\n');
  await at('add', 'old.md', '.gitattributes');
  await at('commit', '-m', 'base evidence');
  source.baseCommit = await head();
  await at('rm', 'old.md');
  await at('commit', '-m', 'remove evidence on the published branch');
  source.pullRequest.commit = await head();
  await at('commit', '--allow-empty', '-m', 'prepare feedback');
  const prepared = await head();
  await at('commit', '--allow-empty', '-m', 'prepare the successor');

  const expanded = await expandedTargets(
    cwd,
    source.pullRequest,
    { tip: prepared, base: source.baseCommit },
    await head(),
    [],
    new AbortController().signal,
  );

  assert.deepEqual(expanded.deleted, ['old.md']);
  assert.match(expanded.removals, /^-old evidence$/m);
});

test.for(['shutdown', 'byte limit'] as const)(
  'deletion patch reader reports %s',
  async (fault, t) => {
    const { cwd, source } = await setup(t);
    const at = (...args: string[]) => git(cwd, ...args);
    const file = join(cwd, 'old.md');
    await writeFile(file, 'obsolete\n');
    await at('add', 'old.md');
    await at('commit', '-m', 'base');
    const published = await at('rev-parse', 'HEAD');
    source.baseCommit = source.pullRequest.commit = published;
    await at('commit', '--allow-empty', '-m', 'prepare feedback');
    const prepared = await at('rev-parse', 'HEAD');
    await at('rm', 'old.md');
    await at('commit', '-m', 'delete old file');

    const native = await vi.importActual<{
      streamCommand: typeof streamCommand;
    }>('../../../src/core/repository/command.js');

    const timeout = new NativeStopTimeout();

    vi.mocked(streamCommand).mockImplementation((command, args, options) => {
      if (!args.includes('--diff-filter=D'))
        return native.streamCommand(command, args, options);

      const output =
        fault === 'byte limit'
          ? Readable.from([Buffer.allocUnsafe(64 * 1024 * 1024 + 1)])
          : new Readable({
              read() {
                this.destroy(
                  Object.assign(new Error('pipe closed'), {
                    code: 'ERR_STREAM_PREMATURE_CLOSE',
                  }),
                );
              },
            });

      const finished =
        fault === 'shutdown'
          ? Promise.reject<void>(timeout)
          : Promise.resolve();

      void finished.catch(() => {});

      return { input: new Writable(), output, finished, close: async () => {} };
    });

    try {
      await assert.rejects(
        expandedTargets(
          cwd,
          source.pullRequest,
          { tip: prepared, base: published },
          await at('rev-parse', 'HEAD'),
          [],
          new AbortController().signal,
        ),
        (error) =>
          fault === 'shutdown'
            ? error === timeout
            : error instanceof Error &&
              /combined 64 MiB limit/.test(error.message),
      );
    } finally {
      vi.mocked(streamCommand).mockImplementation(native.streamCommand);
    }
  },
);

test('expanded verification preserves reverted text and executable mode changes in review evidence', async (t) => {
  const { cwd, source } = await setup(t);
  const at = (...args: string[]) => git(cwd, ...args);
  const head = () => at('rev-parse', 'HEAD');
  const file = join(cwd, 'mode.txt');
  await writeFile(file, 'original\n');
  await at('add', 'mode.txt');
  await at('commit', '-m', 'base');
  source.baseCommit = source.pullRequest.commit = await head();
  await writeFile(file, 'intermediate\n');
  await at('add', 'mode.txt');
  await at('update-index', '--chmod=+x', 'mode.txt');
  await at('commit', '-m', 'intermediate change');
  const prepared = await head();
  await at('checkout', source.baseCommit, '--', 'mode.txt');
  await at('commit', '-m', 'restore original');

  const result = await expandedTargets(
    cwd,
    source.pullRequest,
    { tip: prepared, base: source.baseCommit },
    await head(),
    ['mode.txt'],
    new AbortController().signal,
  );

  assert.match(result.history, /^\+intermediate$/m);
  assert.match(result.history, /^-intermediate$/m);
  assert.match(result.history, /old mode 100644\nnew mode 100755/);
  assert.match(result.history, /old mode 100755\nnew mode 100644/);
});

test('continued definitions, lazy blockquotes and linked reference images report each missing target once', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '[one]:\n  one.md\n[two]: two.md\n\n[two]\n\n> [wrap](\nmissing.md)\n\n# [![Alt](missing.png) [note]][guide]\n\n[guide]: guide.md\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ message }) => message),
    ['two.md', 'missing.md', 'missing.png', 'guide.md'].map(
      (path) => `link target ${path} does not exist`,
    ),
  );
});

test('a blank line ends the table block even after a nested pre opener', async () => {
  const { root, commit } = await committed({
    'plan.md': '<table><tr><td>\n<pre>\n```\n\n[guide](missing.md)\n</pre>\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
    {
      file: 'plan.md',
      line: 5,
      message: 'link target missing.md does not exist',
    },
  ]);
});

test('a quoted blank line lets the next reference definition open a block', async () => {
  const { root, commit } = await committed({
    'plan.md': '> Intro\n>\n> [guide]: missing.md\n>\n> [guide]\n',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  assert.deepEqual(await checkTargets(root, snapshot, { root, commit }), [
    {
      file: 'plan.md',
      line: 5,
      message: 'link target missing.md does not exist',
    },
  ]);
});

test('quoted HTML ends at the container boundary and quote markers separate inline paragraphs', async () => {
  const { root, commit } = await committed({
    'plan.md': [
      '> <div>Quoted content</div>',
      'Own CI text.',
      '',
      '> unmatched `',
      '>',
      '> [guide](missing.md) `',
      '',
      '[![Badge [nightly]](badge.svg)](build.md)',
    ].join('\n'),
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ line, message }) => [line, message]),
    [
      [2, 'uppercase CI in prose'],
      [6, 'link target missing.md does not exist'],
      [8, 'link target badge.svg does not exist'],
      [8, 'link target build.md does not exist'],
    ],
  );
});

test('checkout, feedback and repair checks resolve dense headings and exact cited lines alike', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '[guide](guide.md#guide)\n[repeat](guide.md#guide-1)\n[section](guide.md#two-lines)\n[bad](guide.md#missing)\n`last` in `data.txt:2-3`\n`first` in `data.txt:2-3`\n[end](data.txt#L4)\n',
    'guide.md':
      '# [Guide][ref]\n' +
      'x\n'.repeat(4100) +
      '\n'.repeat(32768) +
      'Two\nlines\n===\n\n# Guide\n\n[ref]:\n  https://example.com\n',
    'data.txt': 'first\nsecond\nlast',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);

  const { references: checks } = await checkRepairTree(
    root,
    commit,
    snapshot.texts,
    new AbortController().signal,
  );

  for (const scope of [
    { root },
    { root, commit },
    { root, repair: checks() },
  ]) {
    const failures = await checkTargets(root, snapshot, scope);

    assert.deepEqual(
      failures.map(({ line, message }) => [line, message]),
      [
        [4, 'no heading in guide.md has the anchor #missing'],
        [6, '`first` does not appear at data.txt:2-3'],
        [7, 'data.txt:4 is past the end of data.txt (3 lines)'],
      ],
    );
  }
});

test('repair reference reads preserve cancellation and unconfirmed Git cleanup', async () => {
  const { root, commit } = await committed({ a: 'x' });
  const controller = new AbortController();

  const { references: checks } = await checkRepairTree(
    root,
    commit,
    {},
    controller.signal,
  );

  const timeout = new NativeStopTimeout();

  vi.mocked(streamCommand).mockImplementationOnce(() => ({
    input: new PassThrough(),
    output: Readable.from([]),
    finished: Promise.resolve(),
    close: async () => {
      throw timeout;
    },
  }));

  await assert.rejects(checks()('a', true), (error) => error === timeout);
  controller.abort();

  await assert.rejects(
    checks()('a', true),
    (error) => error === controller.signal.reason,
  );
});

test('staging and each repair check reject a blob larger than their remaining budget before reading its body', async () => {
  const { root, commit } = await committed({ a: 'x', b: 'y' });
  const stage = join(await scratch('review-tree-budget-'), 'stage');
  const { signal } = new AbortController();

  const { references: checks } = await checkRepairTree(
    root,
    commit,
    {},
    signal,
  );

  const native = await vi.importActual<{ streamCommand: typeof streamCommand }>(
    '../../../src/core/repository/command.js',
  );

  let requests = 0;

  vi.mocked(streamCommand).mockImplementation((command, args, options) => {
    if (!args.includes('--batch'))
      return native.streamCommand(command, args, options);

    const output = new PassThrough();

    const input = new Writable({
      write(chunk, _encoding, done) {
        const oid = chunk.toString().trim();
        requests++;

        if (requests === 1) output.write(`${oid} blob 1\nx\n`);
        else output.end(`${oid} blob ${256 * 1024 * 1024}\n`);

        done();
      },
    });

    return {
      input,
      output,
      finished: Promise.resolve(),
      close: async () => {
        output.destroy();
        input.destroy();
      },
    };
  });

  try {
    await assert.rejects(
      stageCommit(root, commit, stage, signal, {
        kind: 'committed review context',
      }),
      /256 MiB limit/,
    );

    assert.deepEqual(await readdir(stage), ['a']);
    requests = 0;
    const read = checks();
    assert.equal(await read('a', true), 'x');
    await assert.rejects(read('b', true), /256 MiB limit/);
    // a fresh pass can read the full allowance, so it reaches the missing body
    await assert.rejects(checks()('b', true), /incomplete blob/);
  } finally {
    vi.mocked(streamCommand).mockImplementation(native.streamCommand);
  }
});

test('nested hyperlink candidates preserve the innermost link and its adjacent image', async () => {
  const { root, commit } = await committed({
    'plan.md':
      '[outer [middle [inner](inner.md)](middle.md)](outer.md) [![badge](icon.png)](guide.md)',
  });

  const snapshot = await snapshotTargets(root, ['plan.md'], [root]);
  const failures = await checkTargets(root, snapshot, { root, commit });

  assert.deepEqual(
    failures.map(({ message }) => message),
    ['inner.md', 'icon.png', 'guide.md'].map(
      (path) => `link target ${path} does not exist`,
    ),
  );
});

test('expansion selection uses the final parsed object rather than a quotation', () => {
  assert.deepEqual(
    parseExpansion(
      'The field `"expand": []` is empty.\n```json\n{"declined": []}\n```',
      [],
    ),
    [],
  );
});

test.for(['sha1', 'sha256'] as const)(
  'the %s screening commands and host use one Git outside the configured merge driver',
  async (format) => {
    const parent = await scratch('repair-objects-');
    const root = join(parent, 'objects: "sample"');
    await mkdir(root);
    await git(root, 'init', '--object-format=' + format);

    const commit = async (text: string) => {
      await writeFile(join(root, 'label'), text + '\n');
      await git(root, 'add', '.');
      await git(root, 'commit', '-m', text);

      return git(root, 'rev-parse', 'HEAD');
    };

    await writeFile(join(root, '.gitattributes'), 'label merge=probe\n');
    await commit('common');
    await git(root, 'branch', 'base');
    const published = await commit('published');
    await git(root, 'switch', 'base');
    const second = await commit('incoming');
    await git(root, 'switch', 'main');
    await assert.rejects(git(root, 'merge', '--no-edit', 'base'), { code: 1 });
    const head = await commit('resolved');
    const marker = join(parent, 'driver-marker');
    await git(root, 'config', 'merge.probe.driver', 'touch ' + quote(marker));
    const staging = await scratch('remerge-log-');
    const cwd = await scratch('screened-log-');
    const commands = screeningCommand().split('\n').slice(-2);

    const env = {
      published,
      head,
      format,
      width: String(head.length),
      alternate: JSON.stringify(
        await git(
          root,
          'rev-parse',
          '--path-format=absolute',
          '--git-path',
          'objects',
        ),
      ),
      PATH: '/usr/bin:/bin',
    };

    const run = (line: string) =>
      execFileSync('/bin/sh', ['-ec', line], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    run(commands[0]!);
    const expected = run(commands[1]!);
    const digest = createHash('sha256').update(expected).digest('hex');
    const signal = new AbortController().signal;

    const evidence = await repairEvidence(
      root,
      { published, head, digest },
      signal,
      { staging, contextCleanup: () => () => assert.fail('late removal') },
      1024 * 1024,
    );

    assert.equal(evidence?.log, expected.toString());
    assert.ok(evidence?.log.includes(`commit ${head} ${published} ${second}`));
    assert.match(evidence!.log, /remerge CONFLICT/);

    const hostGit = vi
      .mocked(streamCommand)
      .mock.calls.find(
        ([, args, options]) =>
          options.cwd?.startsWith(staging) && args.includes('--remerge-diff'),
      )?.[0];

    assert.ok(hostGit?.startsWith('/'));

    for (const command of commands)
      assert.ok(command.includes(quote(hostGit!)));

    assert.deepEqual(await readdir(staging), []);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  },
);

test('history staging refuses a collision with an existing prepared directory', async () => {
  const { root, commit } = await committed({ a: 'before' });
  await mkdir(join(root, 'versions'));
  await writeFile(join(root, 'versions', 'note'), 'prepared');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'add note');
  const tip = await git(root, 'rev-parse', 'HEAD');
  const signal = new AbortController().signal;
  const { entries } = await checkRepairTree(root, tip, {}, signal);
  const stage = join(await scratch('history-name-'), 'copy');

  await assert.rejects(
    stageCommit(
      root,
      tip,
      stage,
      signal,
      { kind: 'committed review context' },
      undefined,
      { directory: 'versions', commits: new Set([commit]), tip: entries },
    ),
    { code: 'EEXIST' },
  );

  assert.deepEqual(await readdir(join(stage, 'versions')), ['note']);
});
