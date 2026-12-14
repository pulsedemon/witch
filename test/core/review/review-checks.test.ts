import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  access,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  symlink,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type * as NativeFiles from 'node:fs/promises';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { test, vi } from 'vitest';
import { runCommand } from '../../../src/core/repository/command.js';
import {
  checkTargets,
  reviewRoot,
} from '../../../src/core/review/review-checks.js';
import {
  interruptibleDirectory,
  snapshotTargets,
  receiptFile,
  verifyReviewReceipt,
} from '../../../src/core/review/review-files.js';
import { scratch } from '../../fixtures/scratch.js';
import { identity } from '../../fixtures/git.js';
import { until, within } from '../../fixtures/within.js';

const execute = promisify(execFile);
vi.mock('node:fs/promises', { spy: true });
vi.mock('../../../src/core/repository/command.js', { spy: true });

const checkFiles = async (cwd: string, files: readonly string[]) =>
  checkTargets(cwd, await snapshotTargets(cwd, files, [await realpath(cwd)]));

/** the failures for `plan.md`, or `target`, among the given files, as `line: message` rows. */
async function check(
  files: Record<string, string>,
  target = 'plan.md',
): Promise<string[]> {
  const root = await scratch('witch-review-checks-');

  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }

  return (await checkFiles(root, [target])).map(
    ({ line, message }) => `${line}: ${message}`,
  );
}

const a = 'function a() {\n  b();\n  c();\n}\n';

test('mechanical checks retain the admitted checkout root after it moves', async () => {
  const directory = await scratch('witch-review-bound-');
  const root = join(directory, 'original');
  const moved = join(directory, 'moved');
  await mkdir(root);
  await writeFile(join(root, 'source.ts'), 'one\n');
  await rename(root, moved);
  await symlink(moved, root);
  const target = { texts: { 'plan.md': '`source.ts:400`\n' }, canonical: {} };
  assert.deepEqual(await checkTargets(root, target, { root }), []);
});

test.each([
  ['timeout', { killed: true }],
  ['output limit', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }],
  ['signal', { code: null, signal: 'SIGTERM', killed: false }],
  ['spawn failure', { code: 'EACCES' }],
  ['cleanup failure', {}],
  // Escape interrupts a lookup whose Git process group then fails to stop
  ['cleanup failure after Escape', {}],
] as const)(
  'a blob lookup %s reaches the mechanical review caller',
  async (name, code) => {
    const { root, commit } = await committed('https://github.com/owner/repo', {
      'source.ts': 'one\n',
    });

    const command = vi.mocked(runCommand);

    const native = await vi.importActual<{ runCommand: typeof runCommand }>(
      '../../../src/core/repository/command.js',
    );

    const failure = Object.assign(new Error(`Git blob lookup ${name}`), code);
    const controller = new AbortController();

    command.mockImplementation((program, args, options) => {
      if (args[0] !== 'cat-file' || args[1] !== 'blob')
        return native.runCommand(program, args, options);

      if (name.endsWith('after Escape')) controller.abort();

      return Promise.reject(failure);
    });

    try {
      await assert.rejects(
        checkTargets(
          root,
          {
            texts: {
              'plan.md': `[source](https://github.com/owner/repo/blob/${commit}/source.ts#L1)\n`,
            },
            canonical: {},
          },
          { root, signal: controller.signal },
        ),
        failure,
      );
    } finally {
      command.mockReset();
    }
  },
);

test('mechanical checks skip a Unix socket citation', async () => {
  const root = await scratch('witch-review-socket-');

  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      // stdin ends with the worker, whose inherited stderr would otherwise keep Vitest waiting
      "import { createServer } from 'node:net'; process.stdin.resume().once('end', () => process.exit()); createServer().listen('n.sock', () => console.log('ready'));",
    ],
    { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] },
  );

  const closed = once(child, 'close');

  try {
    await within(once(child.stdout, 'data'), 3000, 'the socket');
    await writeFile(join(root, 'plan.md'), '`n.sock:1`\n[socket](n.sock#L1)\n');
    assert.deepEqual(await checkFiles(root, ['plan.md']), []);
  } finally {
    child.kill();
    await closed;
  }
});

test('receipt verification keeps the original canonical scratch root', async () => {
  const root = await scratch('witch-receipt-scope-');
  const bound = join(root, 'bound');
  const moved = join(root, 'moved');
  await mkdir(bound);
  const path = join(bound, 'receipt.json');
  const handle = await open(path, 'wx');
  const expected = '{"findings":[]}';

  try {
    await handle.writeFile(expected);
    const receipt = await receiptFile(path, handle);
    await rename(bound, moved);
    await symlink(moved, bound);

    await assert.rejects(
      verifyReviewReceipt(receipt, expected, bound),
      /outside the allowed directories/,
    );
  } finally {
    await handle.close();
  }
});

for (const change of ['unlink', 'chmod', 'replace'] as const) {
  test(`receipt verification rejects ${change} during its read`, async () => {
    const root = await scratch('witch-receipt-recheck-');
    const path = join(root, 'receipt.json');
    const expected = '{"findings":[]}';
    const handle = await open(path, 'wx');

    try {
      await handle.writeFile(expected);
      const receipt = await receiptFile(path, handle);
      const prototype = Object.getPrototypeOf(handle) as NativeFiles.FileHandle;
      const read = prototype.read;

      const spy = vi
        .spyOn(prototype, 'read')
        .mockImplementationOnce(async function (
          this: NativeFiles.FileHandle,
          ...args: Parameters<NativeFiles.FileHandle['read']>
        ) {
          const result = (await Reflect.apply(read, this, args)) as Awaited<
            ReturnType<NativeFiles.FileHandle['read']>
          >;

          if (change === 'unlink') await unlink(path);
          else if (change === 'chmod') await chmod(path, 0o400);
          else {
            await rename(path, join(root, 'original.json'));
            await writeFile(path, expected);
          }

          return result;
        });

      try {
        await assert.rejects(
          verifyReviewReceipt(receipt, expected, root),
          change === 'unlink'
            ? { code: 'ENOENT' }
            : change === 'chmod'
              ? /receipt changed while being read/
              : /receipt was replaced/,
        );
      } finally {
        spy.mockRestore();
      }
    } finally {
      await handle.close();
    }
  });
}

test('receipt verification reopens its final path without following a redirected parent', async () => {
  const root = await scratch('witch-receipt-parent-');
  const admitted = join(root, 'scratch');
  const parent = join(admitted, 'receipts');
  const moved = join(root, 'moved');
  const path = join(parent, 'receipt.json');
  await mkdir(parent, { recursive: true });
  const handle = await open(path, 'wx');
  const expected = '{"findings":[]}';
  let redirected = false;

  try {
    await handle.writeFile(expected);
    const receipt = await receiptFile(path, handle);
    const prototype = Object.getPrototypeOf(handle) as NativeFiles.FileHandle;
    const read = prototype.read;

    const native =
      await vi.importActual<typeof NativeFiles>('node:fs/promises');

    const lookup = vi.mocked(stat);

    const duringRead = vi
      .spyOn(prototype, 'read')
      .mockImplementationOnce(async function (
        this: NativeFiles.FileHandle,
        ...args: Parameters<NativeFiles.FileHandle['read']>
      ) {
        const result = (await Reflect.apply(read, this, args)) as Awaited<
          ReturnType<NativeFiles.FileHandle['read']>
        >;

        lookup.mockImplementationOnce(
          async (...statArgs: Parameters<typeof stat>) => {
            await rename(parent, moved);
            await symlink(moved, parent);
            redirected = true;

            return (await Reflect.apply(
              native.stat,
              native,
              statArgs,
            )) as Awaited<ReturnType<typeof stat>>;
          },
        );

        return result;
      });

    try {
      await assert.rejects(verifyReviewReceipt(receipt, expected, admitted));
      assert.equal(redirected, true);

      assert.equal(
        await readFile(join(moved, 'receipt.json'), 'utf8'),
        expected,
      );
    } finally {
      duringRead.mockRestore();
      lookup.mockReset();
    }
  } finally {
    await handle.close();
  }
});

test('the review root retains the exact checkout name from Git', async () => {
  const root = await scratch('witch-review-');
  const checkout = join(root, 'checkout ');
  await mkdir(checkout);
  await mkdir(checkout.trimEnd());
  await execute('git', ['init', '--quiet', checkout]);
  assert.equal(await reviewRoot(checkout), checkout);
});

test('a timed out checkout lookup does not hide its process failure', async () => {
  const root = await scratch('witch-review-');

  const failure = Object.assign(new Error('Checkout lookup timed out.'), {
    killed: true,
    code: null,
    stderr: 'fatal: not a git repository',
  });

  vi.mocked(runCommand).mockRejectedValueOnce(failure);
  await assert.rejects(reviewRoot(root), failure);
});

test.each(['during a read', 'before the next read'])(
  'cancellation %s closes the target and skips the next one',
  async (when) => {
    const root = await realpath(await scratch('witch-review-'));
    const path = join(root, 'first.md');
    await writeFile(path, 'first');
    const next = join(root, 'second.md');
    await writeFile(next, 'second');
    const probe = await open(path);
    const prototype = Object.getPrototypeOf(probe) as NativeFiles.FileHandle;
    await probe.close();
    const abort = new AbortController();
    const fault = new Error('Stop while reading the target');
    let descriptor: (() => number) | undefined;
    const resolve = vi.mocked(realpath);
    resolve.mockClear();

    const spy = vi
      .spyOn(prototype, 'readFile')
      .mockImplementationOnce(async function (
        this: NativeFiles.FileHandle,
        options,
      ) {
        assert.ok(options && typeof options === 'object');
        assert.equal(options.signal, abort.signal);
        descriptor = () => this.fd;
        abort.abort(fault);

        if (when === 'during a read') options.signal.throwIfAborted();

        return Buffer.from('first');
      });

    try {
      await assert.rejects(
        snapshotTargets(root, ['first.md', 'second.md'], [root], abort.signal),
        fault,
      );

      assert.equal(descriptor?.(), -1);

      assert.equal(
        resolve.mock.calls.some(([path]) => path === next),
        false,
      );
    } finally {
      spy.mockRestore();
    }
  },
);

test('target capture refuses malformed UTF-8 instead of changing its bytes', async () => {
  const root = await realpath(await scratch('witch-review-'));
  await writeFile(join(root, 'plan.md'), Buffer.from([0xff]));

  await assert.rejects(
    snapshotTargets(root, ['plan.md'], [root]),
    /Review target must use UTF-8/,
  );
});

test('mechanical checks skip private control references even inside the checkout', async () => {
  const root = await realpath(await scratch('witch-review-'));
  const control = join(root, 'control');
  await mkdir(control);
  await writeFile(join(control, 'private.md'), '# Private\n');

  const target = {
    texts: { 'plan.md': '[private](control/private.md#missing)\n' },
    canonical: {},
  };

  assert.deepEqual(await checkTargets(root, target, { root, control }), []);
});

test('a receipt in the private control directory fails host verification', async () => {
  const root = await realpath(await scratch('witch-review-'));
  const control = join(root, 'control');
  await mkdir(control);
  const path = join(control, 'receipt.json');
  const file = await open(path, 'wx');
  const contents = '{"findings":[]}';

  try {
    await file.writeFile(contents);
    const receipt = await receiptFile(path, file);

    await assert.rejects(
      verifyReviewReceipt(receipt, contents, root),
      /outside Witch control/,
    );
  } finally {
    await file.close();
  }
});

test('Escape releases a stalled review directory creation and removes the late directory', async () => {
  const root = await scratch('witch-review-');
  const abort = new AbortController();
  const created = Promise.withResolvers<string>();
  vi.mocked(mkdtemp).mockImplementationOnce(() => created.promise);
  const staging = interruptibleDirectory(join(root, 'review-'), abort.signal);
  abort.abort();
  await assert.rejects(staging, { name: 'AbortError' });
  const late = join(root, 'review-late');
  await mkdir(late);
  created.resolve(late);

  await until('the late staging removal', async () =>
    access(late).then(
      () => false,
      () => true,
    ),
  );
});

test('mechanical checks use the selected snapshot instead of rereading their target', async () => {
  const cwd = await scratch('witch-review-snapshot-');
  await writeFile(join(cwd, 'plan.md'), '# On disk\n');

  const failures = await checkTargets(cwd, {
    texts: { 'plan.md': 'see [rules](missing.md#target)\n' },
    canonical: {},
  });

  assert.deepEqual(
    failures.map(({ message }) => message),
    ['link target missing.md does not exist'],
  );
});

test('a link through another alias uses the canonical target snapshot', async () => {
  const cwd = await scratch('witch-review-alias-');
  const canonicalFile = join(cwd, 'plan.md');
  await writeFile(canonicalFile, 'see [the target](second.md#target)\n');
  await symlink(canonicalFile, join(cwd, 'alias.md'));
  await symlink(canonicalFile, join(cwd, 'second.md'));
  const snapshot = await snapshotTargets(cwd, ['alias.md'], [cwd]);
  await writeFile(canonicalFile, '# Target\n');

  assert.deepEqual(await checkTargets(cwd, snapshot), [
    {
      file: 'alias.md',
      line: 1,
      message: 'no heading in second.md has the anchor #target',
    },
  ]);
});

test('links and citations cannot check text beyond the checkout', async () => {
  const cwd = await scratch('witch-review-references-');
  const outside = join(await scratch('witch-review-outside-'), 'outside.md');
  await writeFile(outside, '# Outside\n');
  await symlink(outside, join(cwd, 'link.md'));

  await writeFile(
    join(cwd, 'plan.md'),
    'see [linked file](link.md#missing) and `link.md:500`\n',
  );

  assert.deepEqual(await checkFiles(cwd, ['plan.md']), []);
});

test('an inaccessible sibling reference has no bearing on the checkout review', async () => {
  const cwd = await scratch('witch-review-reference-');
  const sibling = await scratch('witch-review-inaccessible-');
  const target = join(sibling, 'outside.md');
  await writeFile(target, '# Outside\n');

  await writeFile(
    join(cwd, 'plan.md'),
    `see [outside](${relative(cwd, target)}#absent)\n`,
  );

  await chmod(sibling, 0o000);

  try {
    assert.deepEqual(await checkFiles(cwd, ['plan.md']), []);
  } finally {
    await chmod(sibling, 0o700);
  }
});

test('a multiline link to a missing heading reports the line where the link starts', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '# Plan\n\n> see [rules](\n> rules.md#missing-heading)\n',
      'rules.md': '# Witch commands and compaction\n',
    }),
    ['3: no heading in rules.md has the anchor #missing-heading'],
  );
});

test('link to an existing heading passes', async () => {
  assert.deepEqual(
    await check({
      'plan.md': 'see [rules](rules.md#witch-commands-and-compaction)\n',
      'rules.md': '# Witch commands and compaction\n',
    }),
    [],
  );
});

test("a heading's slug keeps underscores and drops markup", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#base_path_pattern) [b](#route-now)\n\n# BASE_PATH_PATTERN\n\n## `route()` _now_\n',
    }),
    [],
  );
});

test('a repeated heading gets a numbered slug', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '[a](#setup-1) [b](#setup-2)\n\n# Setup\n\n# Setup\n',
    }),
    ['1: no heading in plan.md has the anchor #setup-2'],
  );
});

test('a repeated heading skips a numbered slug another heading took', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#setup-1) [b](#setup-2) [c](#setup-3)\n\n# Setup\n\n# Setup-1\n\n# Setup\n',
    }),
    ['1: no heading in plan.md has the anchor #setup-3'],
  );
});

test('a setext heading has a slug', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '[a](#first-part)\n\nFirst part\n==========\n' }),
    [],
  );
});

test('a setext heading spans its paragraph lines and starts after a rule or indented code', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#two-line-title) [b](#ruled) [c](#spaced) [d](#tabbed) [e](#title)\n\nTwo line\ntitle\n=====\n\n***\nRuled\n=====\n\n    code\nSpaced\n======\n\n \tcode\nTabbed\n======\n',
    }),
    ['1: no heading in plan.md has the anchor #title'],
  );
});

test('a heading in a blockquote, opening a list item or indented under one has an anchor, and a setext run stays within one quote depth', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](r.md#quoted) [b](r.md#listed) [c](r.md#setext-quoted) [d](r.md#code) [e](r.md#mixed) [f](r.md#deep) [g](r.md#nested) [h](r.md#item-code)\n',
      'r.md':
        '> ## Quoted\n\n- ## Listed\n\n> Setext\n> quoted\n> ---\n\n    # code\n\nMixed\n> ---\n\n- a\n\n    ## Deep\n  - c\n    ## Nested\n\n        # item code\n',
    }),
    [
      '1: no heading in r.md has the anchor #code',
      '1: no heading in r.md has the anchor #mixed',
      '1: no heading in r.md has the anchor #item-code',
    ],
  );
});

test('a heading inside fenced code is not an anchor', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '[a](#hidden)\n\n```\n# Hidden\n```\n' }),
    ['1: no heading in plan.md has the anchor #hidden'],
  );
});

test('a link shown in fenced code or an inline code span is not checked', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '```\n[a](#nowhere)\n```\n\nuse `[a](missing.md)` here\n',
    }),
    [],
  );
});

test('a line opening with a code span in triple backticks opens no fence', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '```example```\n[a](missing.md)\n' }),
    ['2: link target missing.md does not exist'],
  );
});

test('a link inside an HTML comment is not checked, and one beside it is', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        'a <!-- [b](gone.md) --> c\nd <!-- [e](gone.md)\n[f](gone.md) --> [g](lost.md)\n<!-- h --> [i](missing.md)\n',
    }),
    [
      '3: link target lost.md does not exist',
      '4: link target missing.md does not exist',
    ],
  );
});

test('a comment delimiter in a code span opens no comment', async () => {
  assert.deepEqual(
    await check({
      'plan.md': 'Use `<!--` to open a comment.\n[a](missing.md)\n',
    }),
    ['2: link target missing.md does not exist'],
  );
});

test('a backtick inside an HTML comment or tag starts no code span, and one after a bare angle bracket does', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        'a <!-- ` --> use `code`.\n[a](missing.md)\n[b](#real)\n\n<a title="`" id="real"></a> use `code`.\nMap<string, `a — b`> is no tag\n',
    }),
    ['2: link target missing.md does not exist'],
  );
});

test("a comment delimiter or a > quoted in a tag's attribute opens no comment and doesn't end the tag", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '<span title="<!--">ok</span>\n[a](missing.md)\n<span title="> `">x</span> [b](lost.md) `ok`\n',
    }),
    [
      '2: link target missing.md does not exist',
      '3: link target lost.md does not exist',
    ],
  );
});

test("a tag's id counts with a quoted > before it or in single quotes", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#real) [b](#single)\n\n<a title=">" id="real"></a> <a id=\'single\'></a>\n',
    }),
    [],
  );
});

test("an id= quoted inside another attribute's value is not an anchor, and a name is one only on an <a>", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '<a title=\'example id="ghost"\'></a><span NAME="spanned"></span><A name="real"></A><div ID="box"></div>\n\n[g](#ghost) [s](#spanned) [r](#real) [b](#box)\n',
    }),
    [
      '3: no heading in plan.md has the anchor #ghost',
      '3: no heading in plan.md has the anchor #spanned',
    ],
  );
});

test('an escaped backtick opens no code span', async () => {
  assert.deepEqual(await check({ 'plan.md': '\\` [a](missing.md) `ok`\n' }), [
    '1: link target missing.md does not exist',
  ]);
});

test('a link written inside an HTML attribute is not checked, and one beside the tag is', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '<span title="[example](missing.md)">Example</span> [real](gone.md)\n',
    }),
    ['1: link target gone.md does not exist'],
  );
});

test('an escaped opening bracket starts no link, and an escaped backslash before one does', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '\\[sample](missing.md)\n\\\\[real](gone.md)\n' }),
    ['2: link target gone.md does not exist'],
  );
});

test("a link's text may hold balanced brackets, and a link inside it is the link while the outer brackets are text", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        'see [the [draft]](gone.md)\nsee [a [b](gone.md)](plan.md) [a [b][r]](gone.md)\n\n[r]: plan.md\n',
    }),
    [
      '1: link target gone.md does not exist',
      '2: link target gone.md does not exist',
    ],
  );
});

test('reference links are checked where they are used, through the first definition of their label, which is not prose', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        'see [guide][Ref] and [ref][]\nand [REF] but not [other]\nsee [guide][PR] and [x][CI]\nsee [outer [inner][i]][o]\nand [z]\ntext\n[z]: gone.md\n\n[ref]: gone.md "t"\n[ref]: rules.md\n[pr]: plan.md\n[unused]: docs/PR.md\n[i]: gone.md\n[o]: plan.md\n',
    }),
    [
      '1: link target gone.md does not exist',
      '1: link target gone.md does not exist',
      '2: link target gone.md does not exist',
      '3: uppercase CI in prose',
      '4: link target gone.md does not exist',
    ],
  );
});

test('a code span runs across the lines of its paragraph but not into the next block', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        'run `a\nPR\n[y]: gone.md\nplan.md:9\nb` now\n# head `x\nPR `y\n',
    }),
    ['7: uppercase PR in prose'],
  );
});

test('an angle-bracketed link destination is read as the path inside it', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '[license](<LICENSE>) [gone](<GONE>)\n',
      LICENSE: 'x\n',
    }),
    ['1: link target GONE does not exist'],
  );
});

test('an angle-bracketed destination may hold spaces and a closing parenthesis, in links and writing rules', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](<my guide.md#gone>) [b](<guide) PR.md>) [c](<missing draft.md>)\n',
      'my guide.md': '# Guide\n',
      'guide) PR.md': 'x\n',
    }),
    [
      '1: no heading in my guide.md has the anchor #gone',
      '1: link target missing draft.md does not exist',
    ],
  );
});

test('a fence inside a blockquote is code until its quote ends', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '> ```md\n> [example](missing.md)\n> ```\n> [quoted](gone.md)\n\n> ```\n> [open](away.md)\n\n[after](lost.md)\n',
    }),
    [
      '4: link target gone.md does not exist',
      '9: link target lost.md does not exist',
    ],
  );
});

test('a link target with balanced parentheses is read whole, in links and writing rules', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](src/app/(auth)/page.tsx) [b](docs/(archive)/CI.md) [c](src/(gone)/x.ts)\n',
      'src/app/(auth)/page.tsx': 'x\n',
      'docs/(archive)/CI.md': 'x\n',
    }),
    ['1: link target src/(gone)/x.ts does not exist'],
  );
});

test("a heading's slug drops a whole link target and inline tags", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#guide) [b](#overview) [c](#custom)\n\n## [Guide](docs/Guide_(draft).md)\n\n## <a name="custom"></a>Overview\n',
      'docs/Guide_(draft).md': 'x\n',
    }),
    [],
  );
});

test("a heading's code span keeps its brackets, link syntax and underscores in the slug", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#promiset) [b](#labeltarget) [c](#__dirname) [d](#the-details-element)\n\n## `Promise<T>`\n\n## `[label](target)`\n\n## `__dirname`\n\n## The `<details>` element\n',
    }),
    [],
  );
});

test('writing rules skip HTML tags', async () => {
  assert.deepEqual(await check({ 'plan.md': '<a id="CI"></a> CI\n' }), [
    '1: uppercase CI in prose',
  ]);
});

test('an empty fragment and #top need no heading', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '# Plan\n\n[a](#) [b](#top) [c](#Top)\n' }),
    [],
  );
});

test("a heading's character references slug as the characters they stand for, outside code spans", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#a--b) [b](#x-amp-y) [c](#c-d) [d](#ef)\n\n## A &amp; B\n\n## `x &amp; y`\n\n## C&#32;D\n\n## E&#99999999;F\n',
    }),
    [],
  );
});

test('character references decode in heading slugs, link targets and anchor attributes', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#résumé) [b](#café) [c](A&amp;B.md)\n\n## R&eacute;sum&eacute;\n\n<a id="caf&eacute;"></a>\n',
      'A&B.md': 'x\n',
    }),
    [],
  );
});

test("a heading's unpaired underscores stay in its slug", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#_id) [b](#the-_id-field) [c](#__dirname) [d](#bold-text)\n\n## _id\n\n## The _id field\n\n## __dirname\n\n## __bold__ text\n',
    }),
    [],
  );
});

test('the space an emoji leaves at the start of a heading stays in its slug', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '[a](#-unicode-emoji)\n\n# 😄 unicode emoji\n' }),
    [],
  );
});

test('a protocol-relative link is not a local path', async () => {
  assert.deepEqual(await check({ 'plan.md': '[a](//example.com/docs)\n' }), []);
});

test('an id quoted in a code span is not an anchor, and one in a tag is', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](#example) [b](#real)\n\nUse `id="example"` here. <a id="real"></a>\n',
    }),
    ['1: no heading in plan.md has the anchor #example'],
  );
});

test('a git failure other than a missing repository or origin stops the checks, which no target but markdown reach', async () => {
  const root = await scratch('witch-review-checks-');
  await execute('git', ['init', '-q'], { cwd: root });
  await writeFile(join(root, '.git', 'config'), '[core\n');
  await writeFile(join(root, 'plan.md'), 'x\n');
  await writeFile(join(root, 'plan.ts'), 'x\n');
  await assert.rejects(checkFiles(root, ['plan.md']), /bad config/);
  assert.deepEqual(await checkFiles(root, ['plan.ts']), []);
});

test('a checkout whose Git directory is unusable stops the checks', async () => {
  const root = await scratch('witch-review-checks-');
  await writeFile(join(root, '.git'), `gitdir: ${join(root, 'gone')}\n`);
  await writeFile(join(root, 'plan.md'), 'x\n');
  // Git names the broken gitfile differently across versions, so the exit code is the contract
  await assert.rejects(checkFiles(root, ['plan.md']), { code: 128 });
});

test('a target that is not markdown gets no checks', async () => {
  assert.deepEqual(
    await check({ 'plan.ts': '// a — PR, see [b](missing.md)\n' }, 'plan.ts'),
    [],
  );
});

test('extensions match in any case', async () => {
  assert.deepEqual(
    await check(
      {
        'P.MD': '[a](G.MD#nope)\n`S.MTS:1-2`\n',
        'G.MD': '# Yes\n',
        'S.MTS': 'f(\n  1,\n);\n',
      },
      'P.MD',
    ),
    [
      '1: no heading in G.MD has the anchor #nope',
      '2: range ends at line 2, but a block it opens closes at line 3',
    ],
  );
});

test("a relative link resolves from the target's directory", async () => {
  assert.deepEqual(
    await check(
      {
        'docs/plan.md': 'see [setup](../README.md#setup)\n',
        'README.md': '# Setup\n',
      },
      'docs/plan.md',
    ),
    [],
  );
});

test('a link title and an encoded space are handled', async () => {
  assert.deepEqual(
    await check({
      'plan.md': 'see [t](my%20file.md "x")\n',
      'my file.md': 'text\n',
    }),
    [],
  );
});

test('a link title may be single-quoted or parenthesized and escape its delimiter, in links and writing rules', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        "[a](gone.md 'the author\\'s guide') [b](lost.md (draft)) [c](<x.md> \"version (draft) — archive\")\n",
      'x.md': 'x\n',
    }),
    [
      '1: link target gone.md does not exist',
      '1: link target lost.md does not exist',
    ],
  );
});

test('link checks read escaped parentheses both alone and inside a balanced pair', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '[a](x.md "draft) CI notes") [b](docs/guide\\(draft\\).md) [c](docs/gone\\(x\\).md) [d](docs/draft\\).md) [e](docs/(a\\)b)/CI.md#missing) [f](docs/a\\ b.md)\n',
      'x.md': 'x\n',
      'docs/guide(draft).md': 'x\n',
      'docs/draft).md': 'x\n',
      'docs/(a)b)/CI.md': 'x\n',
    }),
    [
      '1: link target docs/gone(x).md does not exist',
      '1: no heading in docs/(a)b)/CI.md has the anchor #missing',
    ],
  );
});

test('bare link destinations keep literal backslashes and greater-than signs', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '[a](docs/a\\b.md#missing) [b](docs/v>CI.md)\n',
      'docs/a\\b.md': '# Guide\n',
      'docs/v>CI.md': '# Guide\n',
    }),
    ['1: no heading in docs/a\\b.md has the anchor #missing'],
  );
});

test('a heading slug omits link titles and nested destinations', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '# Read [this](docs/(one(two(three)))/CI.md "draft) CI notes") [![alt](x.png)](y.md)\n\n[heading](#read-this-alt)\n',
    }),
    ['docs/(one(two(three)))/CI.md', 'x.png', 'y.md'].map(
      (path) => `1: link target ${path} does not exist`,
    ),
  );
});

test('a leading slash resolves from the repository root', async () => {
  const root = await scratch('witch-review-checks-');
  await execute('git', ['-C', root, 'init', '-q']);
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'README.md'), '# Setup\n');

  await writeFile(
    join(root, 'docs/plan.md'),
    '[ok](/README.md#setup) [gone](/MISSING.md)\n',
  );

  assert.deepEqual(
    (await checkFiles(join(root, 'docs'), ['plan.md'])).map(
      ({ message }) => message,
    ),
    ['link target ../MISSING.md does not exist'],
  );
});

test('a reversed or zero-start range is not a line range', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/a.ts:3-1` and `src/a.ts:0`\n',
      'src/a.ts': a,
    }),
    [
      '1: src/a.ts:3-1 is not a line range',
      '1: src/a.ts:0 is not a line range',
    ],
  );
});

test('line anchor past the end fails, and so does a citation', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '[a](src/a.ts#L9) and `src/a.ts:99` and `src/empty.ts:1`\n',
      'src/a.ts': a,
      'src/empty.ts': '',
    }),
    [
      '1: src/a.ts:9 is past the end of src/a.ts (4 lines)',
      '1: src/a.ts:99 is past the end of src/a.ts (4 lines)',
      '1: src/empty.ts:1 is past the end of src/empty.ts (0 lines)',
    ],
  );
});

test('a citation of a hard-linked file is still checked', async () => {
  const root = await scratch('witch-review-checks-');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'plan.md'), '`src/a.ts:99`\n');
  await writeFile(join(root, 'src/a.ts'), a);
  await link(join(root, 'src/a.ts'), join(root, 'copy.ts'));

  assert.deepEqual(
    (await checkFiles(root, ['plan.md'])).map(({ message }) => message),
    ['src/a.ts:99 is past the end of src/a.ts (4 lines)'],
  );
});

/** a repository with `origin` at `remote` and one commit of `files`; returns its root and the commit. */
async function committed(
  remote: string,
  files: Record<string, string>,
): Promise<{ root: string; commit: string }> {
  const root = await scratch('witch-review-checks-');

  const git = (...args: string[]) =>
    execute('git', ['-C', root, ...identity, ...args]);

  await git('init', '-q');
  await git('remote', 'add', 'origin', remote);

  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }

  await git('add', '-A');
  await git('commit', '-q', '-m', 'files');

  return { root, commit: (await git('rev-parse', 'HEAD')).stdout.trim() };
}

test('a blob link Git cannot verify for a broken object store stops the checks', async () => {
  const { root, commit } = await committed('git@github.com:owner/repo.git', {
    'x.ts': 'one\n',
  });

  await writeFile(
    join(root, '.git', 'objects', 'info', 'alternates'),
    `${join(root, 'gone')}\n`,
  );

  await writeFile(
    join(root, 'plan.md'),
    `[a](https://github.com/owner/repo/blob/${commit}/gone.ts#L1)\n`,
  );

  await assert.rejects(checkFiles(root, ['plan.md']), /object directory/);
});

test('a blob revision that looks like an option reads nothing and writes nothing', async () => {
  const root = await scratch('witch-review-checks-');
  await execute('git', ['-C', root, 'init', '-q']);

  await execute('git', [
    '-C',
    root,
    'remote',
    'add',
    'origin',
    'https://github.com/owner/repo',
  ]);

  await writeFile(
    join(root, 'plan.md'),
    '[a](https://github.com/owner/repo/blob/--output=written/x.ts)\n',
  );

  const command = vi.mocked(runCommand);
  command.mockClear();
  assert.deepEqual(await checkFiles(root, ['plan.md']), []);

  for (const [, args] of command.mock.calls)
    assert.ok(!args.includes('cat-file') && !args.includes('ls-tree'));

  await assert.rejects(readFile(join(root, 'written:x.ts')), {
    code: 'ENOENT',
  });
});

test('blob link to this repository reads the cited revision', async () => {
  const { root, commit } = await committed(
    'https://github.com/Owner/Repo.git',
    {
      'src/x.ts': 'one\nclose();\n',
    },
  );

  await writeFile(join(root, 'src/x.ts'), 'changed\nonlyInWorktree();\n');

  await writeFile(
    join(root, 'plan.md'),
    `[\`close()\`](https://github.com/owner/repo/blob/${commit}/src/x.ts#L2)\n[\`onlyInWorktree()\`](https://github.com/owner/repo/blob/${commit}/src/x.ts#L2)\n`,
  );

  assert.deepEqual(await checkFiles(root, ['plan.md']), [
    {
      file: 'plan.md',
      line: 2,
      message: '`onlyInWorktree()` does not appear at src/x.ts:2',
    },
  ]);
});

test('range that stops inside its block fails', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/a.ts:1-3` and `src/a.ts:1-4`\n',
      'src/a.ts': a,
    }),
    ['1: range ends at line 3, but a block it opens closes at line 4'],
  );
});

test('a nested range names the outer close', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/n.ts:1-3`\n',
      'src/n.ts': 'function a() {\n  if (x) {\n    y;\n  }\n}\n',
    }),
    ['1: range ends at line 3, but a block it opens closes at line 5'],
  );
});

test("a wrapped signature closes at the function's end", async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/b.ts:1-6` `src/b.ts:1-3`\n',
      'src/b.ts': 'export function b({\n  x,\n}: B) {\n  y;\n  z;\n}\n',
    }),
    ['1: range ends at line 3, but a block it opens closes at line 6'],
  );
});

test('a range over two sibling functions passes', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/a.ts:1-8`\n',
      'src/a.ts': a + a,
    }),
    [],
  );
});

test('a range ending on an open else fails', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/e.ts:3-4`\n',
      'src/e.ts':
        'function e() {\n  if (x) {\n    y;\n  } else {\n    z;\n  }\n}\n',
    }),
    ['1: range ends at line 4, but a block it opens closes at line 6'],
  );
});

test('a range starting inside a JSDoc comment lexes from line 1', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/d.ts:2-5`\n',
      'src/d.ts': '/**\n * opens ( here\n */\nfunction d() {\n}\n',
    }),
    [],
  );
});

test("comments and escapes don't count", async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/c.ts:1-6`\n',
      'src/c.ts':
        "function c() { // (\n  const s = 'it\\'s {';\n  const t = `a\n  { b`;\n  return s;\n}\n",
    }),
    [],
  );
});

test("a template literal inside a template's interpolation keeps its braces out of the count", async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/c.js:1-3`\n',
      'src/c.js': 'function f() {\n  return `a${`{`}b${{ c: 1 }.c}`;\n}\n',
    }),
    [],
  );
});

test("a regex at the start of a template's interpolation keeps its brace out of the count", async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/c.js:2-3`\n',
      'src/c.js':
        'function f(value) {\n  return `${1}${/\\}/u.test(value) && (() => {\n    return 1;\n  })()}`;\n}\n',
    }),
    ['1: range ends at line 3, but a block it opens closes at line 4'],
  );
});

test('a string continued past an escaped line ending keeps its braces out of the count', async () => {
  for (const ending of ['\n', '\r\n'])
    assert.deepEqual(
      await check({
        'plan.md': '`src/c.js:1-2`\n',
        'src/c.js': `const a = "x\\${ending}{";${ending}const b = 1;${ending}`,
      }),
      [],
    );
});

test("a URL in a string doesn't hide a closer", async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/f.ts:1-2`\n',
      'src/f.ts': "fetch('http://x', {\n});\n",
    }),
    [],
  );
});

test('a JSX closing tag is not a regex', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/j.tsx:1-3`\n',
      'src/j.tsx':
        'const j = (\n  <Box>{x && <Text>y</Text>}{z.map((r) => <Row key={r} />)}</Box>\n);\n',
    }),
    [],
  );
});

test("JSX text and attribute strings keep their brackets out of the count, an element's expressions don't, and a TS type assertion or TSX type parameter list opens no element", async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '`src/j.jsx:1-5`\n`src/j.jsx:6-7`\n`src/a.ts:1-3`\n`src/b.tsx:1-3`\n`src/b.tsx:4-5`\n',
      'src/j.jsx':
        'const j = (\n  <a title=")" c={<b></b>}>\n    <b>(</b>{"("}\n  </a>\n);\nconst k = <a>{f(\n  1,\n)}</a>;\n',
      'src/a.ts': 'const a = <A>(\n  b\n);\n',
      'src/b.tsx':
        'const f = <T,>(x: T) => {\n  return x;\n};\nconst g = <T = unknown>(x: T) => {\n  return x;\n};\n',
    }),
    [
      '2: range ends at line 7, but a block it opens closes at line 8',
      '5: range ends at line 5, but a block it opens closes at line 6',
    ],
  );
});

test("a regex literal's quotes and brackets don't count", async () => {
  const source = (
    await readFile(
      new URL('../../../src/agents/tool-title.ts', import.meta.url),
      'utf8',
    )
  )
    .split('\n')
    .slice(67, 82)
    .join('\n');

  assert.deepEqual(
    await check({
      'plan.md': '`src/r.ts:1-15`\n',
      'src/r.ts': `${source}\n`,
    }),
    [],
  );
});

test('an arrow before a regex starts the regex', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`src/g.ts:1-3`\n',
      'src/g.ts': 'const g = [\n  (x) => /[\'"]/.test(x),\n];\n',
    }),
    [],
  );
});

test('a link range is checked like a citation', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '[t](src/a.ts#L1-L3)\n', 'src/a.ts': a }),
    ['1: range ends at line 3, but a block it opens closes at line 4'],
  );
});

test('a citation path that does not exist is skipped', async () => {
  assert.deepEqual(
    await check({ 'plan.md': 'at `localhost:3000` from `10:00-11:00`\n' }),
    [],
  );
});

test('a cited file that cannot be read stops the checks', async () => {
  const root = await scratch('witch-review-checks-');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'plan.md'), '`close()` at `src/x.ts:2`\n');
  await writeFile(join(root, 'src/x.ts'), 'one\nclosed();\n');
  await chmod(join(root, 'src/x.ts'), 0o000);
  await assert.rejects(checkFiles(root, ['plan.md']), { code: 'EACCES' });
});

test('identifier missing from its cited line fails', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`close()` at `src/x.ts:2`\n',
      'src/x.ts': 'one\nclosed();\n',
    }),
    ['1: `close()` does not appear at src/x.ts:2'],
  );
});

test('identifier on its cited line passes', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`Session.close()` in `src/x.ts:2`\n',
      'src/x.ts': 'one\nthis.close();\n',
    }),
    [],
  );
});

test('a parenthesized citation checks its identifier', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '`close` (`src/x.ts:2`)\n`close` (`src/y.ts:2`)\n',
      'src/x.ts': 'one\nclosed();\n',
      'src/y.ts': 'one\nclose();\n',
    }),
    ['1: `close` does not appear at src/x.ts:2'],
  );
});

test('a link to an identifier is checked', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '[`close()`](src/x.ts#L2)\n',
      'src/x.ts': 'one\ntwo\n',
    }),
    ['1: `close()` does not appear at src/x.ts:2'],
  );
});

test('plain link text is not an identifier', async () => {
  assert.deepEqual(
    await check({
      'plan.md': '[here](src/x.ts#L2)\n',
      'src/x.ts': 'one\ntwo\n',
    }),
    [],
  );
});

test('writing rules flag an em dash, uppercase PR, PRs, CI and AI, and a banned phrase', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        'one — two\nopen a PR\nthe PRs\nthe CI run\nan AI tell\nit’s worth noting that\n',
    }),
    [
      '1: em dash in prose',
      '2: uppercase PR in prose',
      '3: uppercase PRs in prose',
      '4: uppercase CI in prose',
      '5: uppercase AI in prose',
      `6: banned phrase "it's worth noting that"`,
    ],
  );
});

test('a nested list item is prose', async () => {
  assert.deepEqual(await check({ 'plan.md': '- a\n    - uses — here\n' }), [
    '2: em dash in prose',
  ]);
});

test('indented code skips link checks while indented list prose keeps them', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '    [code](missing.md)\n\n1. list\n\n   [prose](missing.md)\n\n       [code](missing.md)\n',
    }),
    ['5: link target missing.md does not exist'],
  );
});

test('an indented quote is code and a lazy continuation keeps its list column', async () => {
  assert.deepEqual(
    await check({
      'plan.md':
        '    > [code](missing.md)\n\n1.  item\nlazy continuation\n\n    [prose](missing.md)\n\n- item\n  > quote\n\n    [list](missing.md)\n',
    }),
    [
      '6: link target missing.md does not exist',
      '11: link target missing.md does not exist',
    ],
  );
});

test('banned phrases match whole words', async () => {
  assert.deepEqual(await check({ 'plan.md': 'unhappy today\n' }), []);
});

test('writing checks skip code, link targets, URLs and quotes', async () => {
  assert.deepEqual(
    await check({
      'plan.md': [
        '```',
        '— PR',
        '```',
        'inline `PR`',
        '[t](https://example.com/AI)',
        '[CI](\nCI.md\n"draft — AI"\n)',
        '<https://example.com/CI>',
        '> PR — ok',
        '<!-- — -->',
        '<!--',
        '— PR',
        '-->',
        '',
      ].join('\n'),
      'CI.md': 'text\n',
    }),
    ['6: uppercase CI in prose'],
  );
});

test('an indented fence under a list item is code', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '- a\n  ```\n  — here\n  ```\n' }),
    [],
  );
});

test('a leading rule with no closing one is not front matter', async () => {
  assert.deepEqual(
    await check({ 'plan.md': '---\n# Plan\n[a](missing.md)\n' }),
    ['3: link target missing.md does not exist'],
  );
});

test('front matter is not prose', async () => {
  for (const ending of ['\n', '\r\n'])
    assert.deepEqual(
      await check({
        'plan.md': [
          '---',
          'title: a — b',
          '---',
          '',
          'x',
          '',
          '---',
          '— here',
          '',
        ].join(ending),
      }),
      ['8: em dash in prose'],
    );
});
