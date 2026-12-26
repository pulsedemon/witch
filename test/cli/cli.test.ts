import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'vitest';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import { checkout } from '../fixtures/spawn.js';
import { Preview } from '../../src/core/preview.js';
import { ControlHost } from '../../src/persistence/control.js';
import { CoordinationStore } from '../../src/persistence/coordination.js';
import { ClaimConflict } from '../../src/persistence/claim-ledger.js';
import { StateStore } from '../../src/persistence/store.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { controlPrefix, readReviewText } from '../../src/cli/cli-control.js';
import { reviewDeclinesBytes } from '../../src/core/coordination/coordination-state.js';
import { quote } from '../../src/shell.js';

const identity = (await identifyProcess(process.pid))!;
const repository = fileURLToPath(new URL('../../', import.meta.url));
const sourceCli = join(repository, 'src/cli.ts');

/** uses a scratch HOME so writes to the default state directory show in `files`. */
async function run(
  args: readonly string[] | string,
  entry?: string,
  { cwd, path }: { cwd?: string; path?: string } = {},
) {
  const home = await scratch('witch-cli-');

  const child = spawn(
    typeof args === 'string' ? '/bin/zsh' : process.execPath,
    typeof args === 'string'
      ? ['-c', args]
      : [
          ...(entry === sourceCli
            ? ['--import', import.meta.resolve('../../scripts/register.mjs')]
            : []),
          entry ?? (await compiledCli()),
          ...args,
        ],
    {
      cwd: cwd ?? home,
      env: { ...process.env, HOME: home, PATH: path ?? process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';

  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const [code] = await once(child, 'close');

  for (const output of [stdout, stderr])
    for (const marker of ['\u001b]2;', '\u001b]777;', '\u0007'])
      assert.equal(output.includes(marker), false);

  return { code, stdout, stderr, files: await readdir(home) };
}

const spawnOptionsError = /--spawn cannot include other options\./;

for (const [args, expected] of [
  [['--state-dir'], /--state-dir/],
  [['--state-dir', ''], /--state-dir/],
  [['--state-dir', '--continue'], /--state-dir/],
  [['-v'], /^witch: Unknown option '-v'/],
  [['--apply'], /--apply requires --recover-directory/],
  [['--recover-directory', ''], /needs a saved directory/],
  [['--recover-directory', '/old', '--continue'], /cannot include/],
  [['--recover-directory', '/old', 'prompt'], /cannot include/],
  [['--recover-directory', '/old'], /ENOENT/],
  [['hi'], /^witch: Witch needs an interactive terminal\.\n$/],
  [['--', '--json'], /^witch: Witch needs an interactive terminal\.\n$/],
  [['--spawn', '0'], /--spawn needs a positive number/],
  [['--spawn', 'x'], /--spawn needs a positive number/],
  [['--spawn', '9007199254740993'], /--spawn needs a positive number/],
  [['--spawn', '2', '--state-dir', '/s'], spawnOptionsError],
  [['--spawn', '2', '--peers'], spawnOptionsError],
] as const) {
  test(`witch ${JSON.stringify(args)} exits 1 with a one-line error before opening the store`, async () => {
    const { code, stderr, files } = await run(args);
    assert.equal(code, 1);
    assert.match(stderr, /^witch: /);
    assert.match(stderr, expected);
    assert.doesNotMatch(stderr, /\n\s+at /);
    assert.deepEqual(files, []);
  });
}

test('witch --help with stdout piped prints the usage and exits 0 before opening the store', async () => {
  for (const entry of [sourceCli, await compiledCli()]) {
    const { code, stdout, files } = await run(['--help'], entry);
    assert.equal(code, 0);
    assert.match(stdout, /^Usage: witch /);
    assert.match(stdout, /^ {2}--lean +.*Claude or Codex/m);
    assert.deepEqual(files, []);
  }
});

for (const [description, prompt] of [
  ['outside a repository', []],
  ['with a prompt outside a repository', ['plan', 'the', 'next', 'task']],
] as const) {
  test(`witch --spawn ${description} exits 1 with git's error, without a terminal`, async () => {
    const { code, stdout, stderr, files } = await run([
      '--spawn',
      '2',
      ...prompt,
    ]);

    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /^witch: [^\n]*not a git repository[^\n]*\n$/);
    assert.deepEqual(files, []);
  });
}

test('witch --spawn leaves the joined prompt for the tab it opens', async () => {
  const { root, main } = await checkout('repo', false);
  const shim = join(root, 'osascript');

  await writeFile(shim, `#!/bin/sh\nprintf '%s\\n' "$3" > "$0.line"\n`, {
    mode: 0o755,
  });

  const { code, stderr } = await run(
    ['--spawn', '1', 'plan', 'the next', 'task'],
    undefined,
    { cwd: main, path: `${root}${delimiter}${process.env.PATH}` },
  );

  assert.equal(code, 0, stderr);
  const line = (await readFile(`${shim}.line`, 'utf8')).trimEnd();
  assert.match(line, /^env WITCH_SPAWNED=[0-9a-f-]{36} witch$/);
  const token = line.slice('env WITCH_SPAWNED='.length, -' witch'.length);

  const left = z
    .object({ prompt: z.string() })
    .parse(
      JSON.parse(
        await readFile(
          join(main, `.git/worktrees/repo-1/witch-spawn-prompt.${token}`),
          'utf8',
        ),
      ),
    );

  assert.equal(left.prompt, 'plan the next task');
});

test('witch --recover-directory previews, applies and reports a blocked record without loading the app or launching an agent', async () => {
  const root = await scratch('witch-cli-recover-');
  const state = join(root, 'state');
  const destination = join(root, 'destination');
  const bin = join(root, 'bin');
  const launched = join(root, 'launched');
  const headless = join(root, 'headless.mjs');
  await mkdir(destination);
  await mkdir(bin);

  await writeFile(
    headless,
    String.raw`import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/(?:^|\/)Witch\.js$/.test(specifier) || /^(?:ink|react)(?:\/|$)/.test(specifier))
      throw new Error('Recovery loaded the interactive app: ' + specifier);
    return nextResolve(specifier, context);
  },
});
`,
  );

  for (const agent of ['claude', 'codex'])
    await writeFile(join(bin, agent), `#!/bin/sh\ntouch ${quote(launched)}\n`, {
      mode: 0o755,
    });

  const store = await StateStore.open(state);
  const source = join(root, 'gone');

  await (
    await store.create({
      id: 'moved',
      title: 'Moved',
      cwd: source,
      agent: 'claude',
      sessions: {},
      createdAt: new Date().toISOString(),
    })
  ).close();

  const recover = (apply: boolean) =>
    run(
      `cd ${quote(destination)} && WITCH_CLAUDE_EXECUTABLE=${quote(join(bin, 'claude'))} WITCH_CODEX_EXECUTABLE=${quote(join(bin, 'codex'))} ${command} --state-dir ${quote(state)} --recover-directory ${quote(source)}${apply ? ' --apply' : ''}`,
    );

  const command = `${quote(process.execPath)} --import ${quote(headless)} ${quote(await compiledCli())}`;

  const record = async () =>
    (
      JSON.parse(
        await readFile(join(state, 'conversations/moved/state.json'), 'utf8'),
      ) as { cwd: string }
    ).cwd;

  const preview = await recover(false);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Would repair/);
  assert.match(preview.stdout, /--apply/);
  assert.equal(await record(), source);
  const applied = await recover(true);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(await record(), destination);

  // held open, as another Witch would
  const open = await store.create({
    id: 'open',
    title: 'Open',
    cwd: join(root, 'also gone'),
    agent: 'claude',
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  try {
    const blocked = await run(
      `cd ${quote(destination)} && ${command} --state-dir ${quote(state)} --recover-directory ${quote(join(root, 'also gone'))} --apply`,
    );

    assert.equal(blocked.code, 1);
    assert.match(blocked.stdout, /open in another Witch/);
  } finally {
    await open.close();
  }

  await assert.rejects(readFile(launched), { code: 'ENOENT' });
});

test('headless controls preserve quoted paths, JSON, errors and conflicts without normal startup', async () => {
  const root = await scratch('witch-cli-control-');
  const directory = join(root, "owner's control files");
  const binding = { directory, conversation: 'a', activation: randomUUID() };
  const store = await CoordinationStore.open(await StateStore.open(root));

  const occupied = await store.claim(
    { conversation: 'b', project: 'project-p' },
    { reference: 'task:occupied', summary: 'Other work' },
    identity,
    Date.now() + 5000,
    async () => {},
  );

  const failures: unknown[] = [];

  const selection = {
    ticket: {
      owner: { conversation: 'a', project: 'project-p' },
      activation: binding.activation,
      turn: randomUUID(),
      id: randomUUID(),
    },
    position: 1,
  };

  const host = await ControlHost.open(
    directory,
    async ({ action, conversation, deadline }) => {
      if (action.kind === 'peers')
        return {
          kind: 'peers',
          snapshot: {
            peers: [],
            reservations: [{ claim: occupied, status: 'unattended' }],
            unregistered: [],
            ownSelection: selection,
          },
        };

      if (action.kind === 'release') {
        await store.release(
          { conversation, project: 'project-p' },
          action.claim,
          deadline,
          async () => {},
        );

        return { kind: 'released' };
      }

      if (action.kind === 'release-references') {
        assert.deepEqual(action.references, [
          'https://github.com/acme/widget/issues/42',
          'task:related',
        ]);

        return {
          kind: 'references-released',
          ...(await store.releaseReferences(
            { conversation, project: 'project-p' },
            action.claim,
            action.references,
            deadline,
            async () => {},
          )),
        };
      }

      if (action.kind !== 'claim') throw new Error('Unexpected test action');

      try {
        return {
          kind: 'claimed',
          claim: await store.claim(
            { conversation, project: 'project-p' },
            action.input,
            identity,
            deadline,
            async () => {},
          ),
        };
      } catch (error) {
        if (!(error instanceof ClaimConflict)) throw error;

        return { kind: 'conflict', claim: error.claim, message: error.message };
      }
    },
    (error) => failures.push(error),
  );

  const prefix = controlPrefix(binding, sourceCli);

  try {
    const query = await run(`${prefix} --peers --json`);
    assert.equal(query.code, 0);
    assert.equal(query.stderr, '');

    assert.deepEqual(JSON.parse(query.stdout).snapshot.reservations, [
      { claim: occupied, status: 'unattended' },
    ]);

    assert.deepEqual(query.files, []);

    for (const [position, status] of [
      [1, 'choosing'],
      [3, 'queued #3'],
    ] as const) {
      selection.position = position;
      const text = await run(`${prefix} --peers`);
      assert.equal(text.code, 0);
      assert.equal(text.stderr, '');

      assert.equal(
        text.stdout.split('\n')[0],
        `Selection ${selection.ticket.id}: ${status}`,
      );
    }

    const conflict = await run(
      `${prefix} --claim task:occupied --summary 'Duplicate' --json`,
    );

    assert.equal(conflict.code, 2);
    assert.equal(conflict.stderr, '');
    assert.equal(JSON.parse(conflict.stdout).claim.id, occupied.id);
    assert.deepEqual(conflict.files, []);

    const own = await run(
      `${prefix} --claim task:ours --summary 'Current work' --alias https://github.com/acme/widget/issues/42 --alias task:related --json`,
    );

    assert.equal(own.code, 0);
    const claim = JSON.parse(own.stdout).claim;
    assert.equal(claim.owner.conversation, 'a');

    assert.deepEqual(claim.references, [
      'task:project-p:ours',
      'github:acme/widget#42',
      'task:project-p:related',
    ]);

    assert.deepEqual(await store.claims(), [occupied, claim]);
    assert.deepEqual(own.files, []);

    const message =
      'Use a full GitHub issue or pr URL, github:owner/repo#n, or task:<name>.';

    for (const [args, json] of [
      ['--claim 155', true],
      ["--claim 'github:acme/queue#017'", true],
      ["--claim 'github:acme/extra/queue#17'", true],
      ["--claim 'https://github.com/acme/queue/issues/%'", false],
      ["--claim task:ours --alias 'issue 155'", true],
    ] as const) {
      const result = await run(
        `${prefix} ${args} --summary 'Rejected update'${json ? ' --json' : ''}`,
      );

      assert.equal(result.code, 1);

      if (json) {
        const error = JSON.parse(result.stdout);
        assert.equal(error.kind, 'error');
        assert.equal(error.message, message);
        assert.equal(result.stderr, '');
      } else {
        assert.equal(result.stdout, '');
        assert.equal(result.stderr, `${message}\n`);
      }

      assert.deepEqual(await store.claims(), [occupied, claim]);
      assert.deepEqual(result.files, []);
    }

    const partial = await run(
      `${prefix} --release ${claim.id} --reference https://github.com/acme/widget/issues/42 --reference task:related`,
    );

    assert.equal(partial.code, 0);
    assert.equal(partial.stderr, '');

    assert.equal(
      partial.stdout,
      `Released references: github:acme/widget#42, task:project-p:related\nRemaining references: task:project-p:ours\nClaim id: ${claim.id}\n`,
    );

    assert.deepEqual(await store.claims(), [
      occupied,
      { ...claim, references: ['task:project-p:ours'] },
    ]);

    assert.deepEqual(partial.files, []);
    const released = await run(`${prefix} --release ${claim.id} --json`);
    assert.equal(released.code, 0);
    assert.equal(released.stderr, '');
    assert.equal(JSON.parse(released.stdout).kind, 'released');
    assert.deepEqual(await store.claims(), [occupied]);
    assert.deepEqual(released.files, []);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('the bound launch command sends its task in a v2 request and prints the run ID', async () => {
  const root = await scratch('witch-cli-launch-');

  const binding = {
    directory: join(root, "owner's control files"),
    conversation: 'launch-fixture',
    activation: randomUUID(),
  };

  const turn = randomUUID();
  const id = randomUUID();
  const message = "Read the fixture's note.\nReturn its summary.";
  const received: unknown[] = [];

  const host = await ControlHost.open(
    binding.directory,
    async ({ action, version, conversation, activation }) => {
      received.push({ action, version, conversation, activation });

      return { kind: 'familiar-launched', run: id };
    },
    (error) => {
      throw error;
    },
    undefined,
    { arbitrated: true },
  );

  try {
    const command = `${controlPrefix(binding, sourceCli, true)} --launch-familiar ${turn}`;
    const malformed = await run(command);
    assert.equal(malformed.code, 1);
    assert.match(malformed.stderr, /--launch-familiar requires --message/);
    assert.deepEqual(received, []);
    const launched = await run(`${command} --message ${quote(message)}`);
    assert.equal(launched.code, 0, launched.stderr);
    assert.ok(launched.stdout.includes(id));

    assert.deepEqual(received, [
      {
        action: { kind: 'launch-familiar', turn, message },
        version: 2,
        conversation: binding.conversation,
        activation: binding.activation,
      },
    ]);
  } finally {
    await host.close();
  }
});

test('claim warnings survive the control transport in JSON and plain output without failing local ownership', async () => {
  const root = await scratch('witch-cli-assignment-');

  const binding = {
    directory: join(root, 'control'),
    conversation: 'a',
    activation: randomUUID(),
  };

  const registry = await CoordinationStore.open(await StateStore.open(root));
  const failures: unknown[] = [];
  const warning = 'GitHub assignment failed: permission denied';

  const host = await ControlHost.open(
    binding.directory,
    async ({ action, deadline }) => {
      if (action.kind !== 'claim') throw new Error('Unexpected test action');

      return {
        kind: 'claimed',
        claim: await registry.claim(
          { conversation: 'a', project: 'project-p' },
          action.input,
          identity,
          deadline,
          async () => {},
        ),
        warning,
      };
    },
    (error) => failures.push(error),
  );

  try {
    const command = `${controlPrefix(binding, await compiledCli())} --claim https://github.com/acme/widget/issues/42 --summary 'Current work'`;
    const json = await run(`${command} --json`);
    assert.equal(json.code, 0);
    assert.equal(json.stderr, '');
    assert.equal(JSON.parse(json.stdout).warning, warning);
    assert.deepEqual(await registry.claims(), [JSON.parse(json.stdout).claim]);
    const plain = await run(command);
    assert.equal(plain.code, 0);
    assert.equal(plain.stderr, '');
    assert.match(plain.stdout, /Claimed: Current work/);
    assert.ok(plain.stdout.includes(`Warning: ${warning}`));
    assert.equal((await registry.claims()).length, 1);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('an unavailable control host reports JSON failure without opening state', async () => {
  const root = await scratch('witch-cli-unavailable-');

  const result = await run([
    '--control-dir',
    join(root, 'missing'),
    '--control-conversation',
    'a',
    '--control-activation',
    randomUUID(),
    '--peers',
    '--json',
  ]);

  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).kind, 'error');
  assert.match(JSON.parse(result.stdout).message, /unavailable/);
  assert.deepEqual(result.files, []);
});

// agents run control commands constantly, and loading the app triples their startup
test('a control command starts without loading the app', async () => {
  const root = await scratch('witch-cli-loads-');
  const hook = join(root, 'record-loads.mjs');
  const loaded = join(root, 'loaded');

  await writeFile(
    hook,
    `import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, next) {
    appendFileSync(${JSON.stringify(loaded)}, url + '\\n');
    return next(url, context);
  },
});
`,
  );

  const child = spawn(
    process.execPath,
    [
      '--import',
      hook,
      await compiledCli(),
      '--control-dir',
      join(root, 'missing'),
      '--control-conversation',
      'a',
      '--control-activation',
      randomUUID(),
      '--peers',
      '--json',
    ],
    { stdio: 'ignore' },
  );

  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  const urls = (await readFile(loaded, 'utf8')).split('\n');
  assert.ok(urls.some((url) => url.endsWith('/dist/cli/cli-control.js')));

  assert.deepEqual(
    urls.filter(
      (url) =>
        url.endsWith('/dist/Witch.js') || url.includes('/node_modules/ink/'),
    ),
    [],
  );
});

for (const extra of [
  ['--claim', 'task:extra', '--summary', 'Extra'],
  ['prompt'],
  ['--state-dir', '/unused'],
  ['--continue'],
  ['--summary', 'Extra'],
  ['--reference', 'task:side'],
]) {
  test(`headless controls reject ${JSON.stringify(extra)} before startup`, async () => {
    const result = await run([
      '--control-dir',
      '/unused',
      '--control-conversation',
      'a',
      '--control-activation',
      randomUUID(),
      '--peers',
      '--json',
      ...extra,
    ]);

    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).kind, 'error');
    assert.deepEqual(result.files, []);
  });
}

test('witch sessions remains a positional prompt', async () => {
  const result = await run(['sessions']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /interactive terminal/);
  assert.deepEqual(result.files, []);
});

test('--reference alone refuses before normal startup', async () => {
  const result = await run(['--reference', 'task:side']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--reference requires --release/);
  assert.deepEqual(result.files, []);
});

test('preview CLI reads a quoted file locally and sends validated frame data through its bound mailbox', async () => {
  const directory = await scratch('witch-preview-cli-');

  const binding = {
    directory: join(directory, 'control'),
    conversation: 'preview',
    activation: randomUUID(),
  };

  const owner = new Preview();
  const seen: unknown[] = [];

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      assert.equal(request.conversation, binding.conversation);
      assert.equal(request.activation, binding.activation);
      seen.push(request.action);

      if (request.action.kind === 'preview')
        return {
          kind: 'preview',
          preview: owner.show(request.action.document),
        };

      if (request.action.kind === 'preview-close')
        return {
          kind: 'preview',
          closed: owner.close(request.action.preview),
          preview: owner.snapshot?.status,
        };

      return { kind: 'preview', preview: owner.snapshot?.status };
    },
    (error) => {
      throw error;
    },
  );

  const file = join(directory, "frame ' with spaces.json");

  const document = {
    title: 'Preview',
    frames: [['(・∀・)', ' (^_^) ', '(・ω・)'], ['new frame']],
  };

  const prefix = controlPrefix(binding, await compiledCli());

  try {
    const atLimit = Buffer.alloc(2 * 1024 * 1024, ' ');
    atLimit.write(JSON.stringify(document));
    await writeFile(file, atLimit);
    const shown = await run(`${prefix} --preview ${quote(file)} --json`);
    assert.equal(shown.code, 0, shown.stderr);
    const id = JSON.parse(shown.stdout).preview.id;
    assert.deepEqual(seen, [{ kind: 'preview', document }]);
    owner.placed(id, { columns: 70, rows: 2, request: 'native' });
    const status = await run(`${prefix} --preview-status --json`);

    assert.deepEqual(JSON.parse(status.stdout).preview.placement, {
      columns: 70,
      rows: 2,
      request: 'native',
    });

    await writeFile(
      file,
      JSON.stringify({ title: 'Bad', frames: [['\u001b[2J']] }),
    );

    const invalid = await run(`${prefix} --preview ${quote(file)} --json`);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stdout, /restricted SGR/);
    assert.equal(seen.length, 2);
    assert.equal(owner.snapshot?.status.id, id);
    await writeFile(file, Buffer.concat([atLimit, Buffer.from(' ')]));
    const oversized = await run(`${prefix} --preview ${quote(file)} --json`);
    assert.equal(oversized.code, 1);
    assert.match(oversized.stdout, /2 MiB/);
    assert.equal(seen.length, 2);
    assert.equal(owner.snapshot?.status.id, id);
    const malformed = Buffer.from(JSON.stringify(document));
    malformed[malformed.indexOf('Preview')] = 255;
    await writeFile(file, malformed);
    const encoding = await run(`${prefix} --preview ${quote(file)} --json`);
    assert.equal(encoding.code, 1);
    assert.match(encoding.stdout, /UTF-8/);
    assert.equal(seen.length, 2);
    assert.equal(owner.snapshot?.status.id, id);

    const duplicate = await run(
      `${prefix} --preview ${quote(file)} --preview-status --json`,
    );

    assert.equal(duplicate.code, 1);
    assert.match(duplicate.stdout, /exactly one/);
    owner.placed(id);
    const unplaced = await run(`${prefix} --preview-status`);
    assert.match(unplaced.stdout, /not placed/);
    owner.placed(id, { columns: 70, rows: 0 });
    const hidden = await run(`${prefix} --preview-status`);
    assert.match(hidden.stdout, /0 of 3 rows placed/);
    const stale = await run(`${prefix} --preview-close ${randomUUID()}`);
    assert.match(stale.stdout, /close refused: the ID is not current/);
    assert.equal(owner.snapshot?.status.id, id);
    const closed = await run(`${prefix} --preview-close ${id} --json`);
    assert.equal(JSON.parse(closed.stdout).closed, true);
    assert.equal(owner.snapshot, undefined);
  } finally {
    await host.close();
  }
});

test('--review sends its file argument through the bound mailbox and prints the admission', async () => {
  const directory = await scratch('witch-review-cli-');

  const binding = {
    directory: join(directory, 'control'),
    conversation: 'review',
    activation: randomUUID(),
  };

  const seen: unknown[] = [];
  // older hosts reject unknown action kinds at the request envelope
  let older: [string, ...string[]] | undefined;
  // a current host's refusal, which quotes the pending request's file argument
  let waiting: string | undefined;

  const legacyRequest = (kinds: [string, ...string[]]) =>
    z.object({
      action: z.union([
        z.discriminatedUnion('kind', [
          z.object({ kind: z.enum(kinds) }),
          z.object({ kind: z.literal('peers') }),
        ]),
        z.object({ kind: z.literal('report'), report: z.string() }),
      ]),
    });

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      if (older) legacyRequest(older).parse(request);

      if (waiting) throw new Error(waiting);

      seen.push(request.action);

      return { kind: 'review', admitted: true };
    },
    (error) => {
      throw error;
    },
  );

  const prefix = controlPrefix(binding, await compiledCli());

  try {
    const json = await run(`${prefix} --review ${quote('a b.md c.md')} --json`);
    assert.equal(json.code, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).admitted, true);
    const text = await run(`${prefix} --review c.md`);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Review admitted/);
    const declines = join(directory, 'declines.md');
    const declinedText = 'c.md:3: stale link. Declined: tracked in #12.\n';
    await writeFile(declines, declinedText);
    const declined = `${prefix} --review c.md --declined`;
    const patch = join(directory, 'outgoing change.diff');
    const outgoingPatch = '@@ -1 +1 @@\r\n-before\r\n+café \t';
    await writeFile(patch, outgoingPatch);
    const outgoing = `${prefix} --review c.md --outgoing`;
    const repairHead = 'a4'.repeat(20);
    const repair = `${prefix} --review c.md --repair-head ${repairHead}`;
    const expandedBase = 'b7'.repeat(20);
    const expanded = `${prefix} --review '' --expanded-base ${expandedBase}`;
    const missing = join(directory, 'missing.md');
    const context = join(directory, 'repair.diff');

    const repairContext =
      'merged-base before after\n@@ -1 +1 @@\n-drop\n+keep\n';

    await writeFile(context, repairContext);

    for (const command of [
      `${outgoing} ${quote(patch)}`,
      `${declined} ${quote(declines)}`,
      `${declined} ${quote(declines)} --outgoing ${quote(patch)}`,
      repair,
      `${repair} --repair-context ${quote(context)} --outgoing ${quote(patch)} --declined ${quote(declines)}`,
      `${expanded} --declined ${quote(declines)} --outgoing ${quote(missing)}`,
    ]) {
      const carried = await run(`${command} --json`);
      assert.equal(carried.code, 0, carried.stderr);
      assert.equal(JSON.parse(carried.stdout).admitted, true);
    }

    assert.deepEqual(seen, [
      { kind: 'review', files: 'a b.md c.md' },
      { kind: 'review', files: 'c.md' },
      { kind: 'review', files: 'c.md', outgoingPatch },
      { kind: 'review-declined', files: 'c.md', declined: declinedText },
      {
        kind: 'review-declined',
        files: 'c.md',
        declined: declinedText,
        outgoingPatch,
      },
      { kind: 'review-repair', files: 'c.md', repairHead },
      {
        kind: 'review-repair',
        files: 'c.md',
        repairHead,
        repairContext,
        outgoingPatch,
        declined: declinedText,
      },
      {
        kind: 'review-expanded',
        files: '',
        expandedBase,
        declined: declinedText,
      },
    ]);

    const admitted = seen.length;
    const blank = join(directory, 'blank.md');
    await writeFile(blank, ' \n');
    const binary = join(directory, 'binary.md');
    await writeFile(binary, Buffer.from([0xff]));
    const large = join(directory, 'large.md');
    await writeFile(large, 'a'.repeat(64 * 1024 + 1));
    const largePatch = join(directory, 'large.diff');
    await writeFile(largePatch, 'é'.repeat(256 * 1024 + 1));
    const nul = join(directory, 'nul.diff');
    await writeFile(nul, 'contains\0a NUL byte');
    // nothing writes to it, so a blocking open would never return
    const fifo = join(directory, 'fifo');
    await once(spawn('mkfifo', [fifo]), 'exit');

    for (const [command, reason] of [
      [`${prefix} --outgoing ${quote(patch)}`, /--outgoing requires --review/],
      [`${outgoing} ${quote(blank)}`, /--outgoing file is blank/],
      [`${outgoing} ${quote(binary)}`, /--outgoing file must use UTF-8/],
      [`${outgoing} ${quote(nul)}`, /--outgoing file contains a NUL byte/],
      [`${outgoing} ${quote(largePatch)}`, /--outgoing file .*512 KiB/],
      [`${outgoing} ${quote(directory)}`, /--outgoing file .*regular file/],
      [`${outgoing} ${quote(fifo)}`, /--outgoing file .*regular file/],
      [`${outgoing} ${quote(missing)}`, /ENOENT/],
      [
        `${prefix} --repair-head ${repairHead}`,
        /--repair-head requires --review/,
      ],
      [`${prefix} --review c.md --repair-head f00`, /full commit ID/],
      [`${prefix} --expanded-base ${expandedBase}`, /requires --review/],
      [`${prefix} --review c.md --expanded-base 123`, /full GitHub commit ID/],
      [`${expanded}${'a'.repeat(24)}`, /full GitHub commit ID/],
      [
        `${repair} --expanded-base ${expandedBase}`,
        /cannot accompany --repair-head/,
      ],
      [
        `${prefix} --review c.md --repair-context ${quote(context)}`,
        /requires --repair-head/,
      ],
      [
        `${repair} --repair-context ${quote(directory)}`,
        /--repair-context file .*regular file/,
      ],
      [
        `${repair} --repair-context ${quote(binary)}`,
        /--repair-context file must use UTF-8/,
      ],
      [
        `${repair} --repair-context ${quote(largePatch)}`,
        /--repair-context file .*512 KiB/,
      ],
      [
        `${repair} --repair-context ${quote(nul)}`,
        /--repair-context file contains a NUL byte/,
      ],
      [`${declined} ${quote(blank)}`, /is blank/],
      [`${declined} ${quote(binary)}`, /UTF-8/],
      [`${declined} ${quote(large)}`, /64 KiB/],
      [`${declined} ${quote(directory)}`, /regular file/],
      [`${declined} ${quote(fifo)}`, /regular file/],
      [`${declined} ${quote(missing)}`, /ENOENT/],
      [`${prefix} --peers --declined ${quote(declines)}`, /requires --review/],
    ] as const) {
      const refused = await run(command);
      assert.equal(refused.code, 1, command);
      assert.match(refused.stdout + refused.stderr, reason);
    }

    assert.equal(seen.length, admitted);

    // the second host predates `--review` too
    for (const kinds of [['review'], ['preview-status']] as const) {
      older = [...kinds];
      const stale = await run(`${declined} ${quote(declines)}`);
      assert.equal(stale.code, 1);

      assert.match(
        stale.stdout + stale.stderr,
        /predates --declined.*\/restart/,
      );
    }

    older = ['review', 'review-declined'];
    const refusedRepair = await run(repair);
    assert.equal(refusedRepair.code, 1);

    assert.match(
      refusedRepair.stdout + refusedRepair.stderr,
      /predates --repair-head.*\/restart/,
    );

    older.push('review-repair');
    const refusedExpansion = await run(expanded);
    assert.equal(refusedExpansion.code, 1);

    assert.match(
      refusedExpansion.stdout + refusedExpansion.stderr,
      /predates --expanded-base.*\/restart.*fresh expansion/,
    );

    older = undefined;

    waiting =
      'A /review of "Invalid discriminator value" is already waiting to run. That request stands.';

    const pending = await run(`${declined} ${quote(declines)}`);
    assert.equal(pending.code, 1);
    assert.match(pending.stdout + pending.stderr, /That request stands/);
    assert.doesNotMatch(pending.stdout + pending.stderr, /restart/);
    assert.equal(seen.length, admitted);
  } finally {
    await host.close();
  }
});

test('a --declined file read that outlasts its deadline is refused', async () => {
  const directory = await scratch('witch-cli-declined-');
  const declines = join(directory, 'declines.md');
  await writeFile(declines, 'a.md:1: declined\n');

  assert.equal(
    await readReviewText(declines, reviewDeclinesBytes, '--declined'),
    'a.md:1: declined\n',
  );

  const deadline = new AbortController();
  const started = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  let settled = false;

  const read = readReviewText(
    declines,
    reviewDeclinesBytes,
    '--declined',
    deadline.signal,
    async (...args) => {
      started.resolve();
      await stalled.promise;
      settled = true;

      return open(...args);
    },
  );

  await started.promise;
  deadline.abort();
  await assert.rejects(read, /could not be read within 30 seconds/);
  assert.equal(settled, false);
  stalled.resolve();
});
