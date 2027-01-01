import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { Run } from '../../src/core/repository/repository.js';
import { identify } from '../../src/persistence/directories.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { StateStore } from '../../src/persistence/store.js';
import {
  runSpawn,
  sessionsIn,
  spawnWorktrees,
  takePrompt,
} from '../../src/cli/spawn.js';
import { scratch } from '../fixtures/scratch.js';
import { git } from '../fixtures/git.js';
import { record } from '../fixtures/store.js';
import { unreadable } from '../fixtures/unreadable.js';
import { exists, within } from '../fixtures/within.js';
import { checkout, printed, recording } from '../fixtures/spawn.js';

const worktrees = async (main: string) =>
  (await git(main, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .flatMap((line) =>
      line.startsWith('worktree ') ? [line.slice('worktree '.length)] : [],
    );

test("spawn creates the missing worktrees detached at the main checkout's upstream and opens a tab for each", async () => {
  const { root, origin, main, slot } = await checkout();
  // the slots must sit on this commit, which the main checkout sees only after a fetch
  const other = join(root, 'other');
  await git(root, 'clone', origin, other);
  await git(other, 'commit', '--allow-empty', '-m', 'later');
  await git(other, 'push', 'origin', 'main');
  const later = await git(other, 'rev-parse', 'HEAD');
  const { run, calls, tabs } = recording();

  const { base, slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
  });

  assert.equal(base, 'origin/main');

  assert.deepEqual(slots, [
    { path: slot(1), slot: true, created: true, opened: true },
    { path: slot(2), slot: true, created: true, opened: true },
  ]);

  assert.deepEqual(await worktrees(main), [main, slot(1), slot(2)]);

  for (const path of [slot(1), slot(2)]) {
    assert.equal(await git(path, 'rev-parse', 'HEAD'), later);

    assert.equal(
      await git(path, 'rev-parse', '--symbolic-full-name', 'HEAD'),
      'HEAD',
    );
  }

  assert.deepEqual(
    calls
      .filter(({ command }) => command === 'pnpm')
      .map(({ args, cwd }) => [cwd, ...args]),
    [
      [slot(1), 'install', '--frozen-lockfile'],
      [slot(2), 'install', '--frozen-lockfile'],
    ],
  );

  assert.deepEqual(tabs(), [[slot(1)], [slot(2)]]);
});

test("spawn starts worktrees at the main checkout's own upstream, not origin's main", async () => {
  const { root, main, slot } = await checkout();
  const fork = join(root, 'fork.git');
  await git(root, 'init', '--bare', '-b', 'stable', fork);
  await git(main, 'remote', 'add', 'fork', fork);
  await git(main, 'commit', '--allow-empty', '-m', 'stable only');
  await git(main, 'push', 'fork', 'HEAD:stable');
  await git(main, 'branch', '--set-upstream-to', 'fork/stable');
  // the main checkout sees this commit only once spawn fetches its upstream's remote
  const other = join(root, 'other');
  await git(root, 'clone', '-b', 'stable', fork, other);
  await git(other, 'commit', '--allow-empty', '-m', 'later');
  await git(other, 'push');
  const stable = await git(other, 'rev-parse', 'HEAD');

  const { base } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live: async () => false,
  });

  assert.equal(base, 'fork/stable');
  assert.equal(await git(slot(1), 'rev-parse', 'HEAD'), stable);
});

test('spawn reuses existing worktrees, installs and opens tabs only where no session runs, and reports a registered slot missing from disk', async () => {
  const { main, slot } = await checkout();

  await spawnWorktrees(main, 3, {
    run: recording().run,
    live: async () => false,
  });

  await rm(slot(2), { recursive: true });
  const { run, installs, tabs } = recording();

  const { slots } = await spawnWorktrees(main, 4, {
    run,
    live: async (path) => path === slot(1),
  });

  assert.deepEqual(slots, [
    { path: slot(1), slot: true, created: false, opened: false },
    {
      path: slot(2),
      slot: false,
      created: false,
      opened: false,
      error: 'registered but missing; start Witch where it moved',
    },
    { path: slot(3), slot: true, created: false, opened: true },
    { path: slot(4), slot: true, created: true, opened: true },
  ]);

  assert.deepEqual(installs(), [slot(3), slot(4)]);
  assert.deepEqual(tabs(), [[slot(3)], [slot(4)]]);
});

test("spawn leaves a non-empty directory that isn't a worktree alone", async () => {
  const { main, slot } = await checkout();
  await mkdir(slot(1));
  await writeFile(join(slot(1), 'notes.txt'), 'mine\n');
  const { run, installs, tabs } = recording();

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
  });

  const [blocked, created] = slots;
  assert.equal(blocked!.slot, false);
  assert.equal(blocked!.created, false);
  assert.equal(blocked!.opened, false);
  assert.match(blocked!.error!, /already exists/);

  assert.deepEqual(created, {
    path: slot(2),
    slot: true,
    created: true,
    opened: true,
  });

  assert.deepEqual(await worktrees(main), [main, slot(2)]);
  assert.equal(await exists(join(slot(1), 'notes.txt')), true);
  assert.deepEqual(installs(), [slot(2)]);
  assert.deepEqual(tabs(), [[slot(2)]]);
});

test('a failed osascript marks every slot awaiting a tab with its stderr, not its script', async () => {
  const { root, main, slot } = await checkout();

  const { run } = recording((command) =>
    command === 'osascript'
      ? { stderr: '18:67: execution error: Not authorized. (-1743)\n' }
      : undefined,
  );

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
  });

  assert.deepEqual(slots, [
    {
      path: slot(1),
      slot: true,
      created: true,
      opened: false,
      error:
        'osascript failed: 18:67: execution error: Not authorized. (-1743)',
    },
    {
      path: slot(2),
      slot: true,
      created: true,
      opened: false,
      error:
        'osascript failed: 18:67: execution error: Not authorized. (-1743)',
    },
  ]);

  assert.deepEqual(
    await printed(() => runSpawn(main, 2, join(root, 'state'), run)),
    {
      code: 1,
      output: [
        'Worktrees start at origin/main.',
        `${slot(1)}: exists, osascript failed: 18:67: execution error: Not authorized. (-1743)`,
        `${slot(2)}: exists, osascript failed: 18:67: execution error: Not authorized. (-1743)`,
        '',
      ].join('\n'),
    },
  );
});

test('slots whose install fails report what pnpm printed and still get their tabs', async () => {
  const { root, main, slot } = await checkout();

  const { run, tabs } = recording((command, cwd) => {
    if (command !== 'pnpm') return undefined;

    if (cwd === slot(1))
      return { stdout: ' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install\n\n' };

    if (cwd === slot(2)) return new Error('spawn pnpm ENOENT');

    return Object.assign(
      new Error('Timed out after 300000 ms: Command failed'),
      {
        killed: true,
        stdout: 'Progress: resolved 1\n',
        stderr: '',
      },
    );
  });

  assert.deepEqual(
    await printed(() => runSpawn(main, 3, join(root, 'state'), run)),
    {
      code: 1,
      output: [
        'Worktrees start at origin/main.',
        `${slot(1)}: created, pnpm install failed: ERR_PNPM_OUTDATED_LOCKFILE Cannot install, opened`,
        `${slot(2)}: created, spawn pnpm ENOENT, opened`,
        `${slot(3)}: created, pnpm install timed out: Progress: resolved 1, opened`,
        '',
      ].join('\n'),
    },
  );

  assert.deepEqual(tabs(), [[slot(1)], [slot(2)], [slot(3)]]);
});

test('spawn names slots from the main worktree when run inside one', async () => {
  const { main, slot } = await checkout();

  await spawnWorktrees(main, 1, {
    run: recording().run,
    live: async () => false,
  });

  const { slots } = await spawnWorktrees(slot(1), 2, {
    run: recording().run,
    live: async () => false,
  });

  assert.deepEqual(
    slots.map(({ path, created }) => ({ path, created })),
    [
      { path: slot(1), created: false },
      { path: slot(2), created: true },
    ],
  );

  assert.equal(await exists(`${slot(1)}-1`), false);
});

test('spawn passes paths with spaces and quotes to osascript as arguments', async () => {
  const { main, slot } = await checkout("it's a repo");
  const { run, osascriptArgs } = recording();
  await spawnWorktrees(main, 1, { run, live: async () => false });
  const [, script, , ...paths] = osascriptArgs()[0]!;
  assert.deepEqual(paths, [slot(1)]);
  assert.equal(script!.includes(main), false);
  assert.equal(script!.includes("it's"), false);
});

const tokenOf = (line: string) =>
  line.slice('env WITCH_SPAWNED='.length, -' witch'.length);

const idle = async () => false;

/** the prompts spawns left for slot 1, by file name. */
async function leftPrompts(main: string) {
  const directory = join(main, '.git/worktrees', `${basename(main)}-1`);

  return Object.fromEntries(
    await Promise.all(
      (await readdir(directory))
        .filter((name) => /^witch-spawn-prompt\.[0-9a-f-]{36}$/.test(name))
        .map(async (name) => [
          name,
          JSON.parse(await readFile(join(directory, name), 'utf8')) as unknown,
        ]),
    ),
  );
}

test('spawn without a prompt types witch alone and leaves no prompt', async () => {
  const { main } = await checkout();
  const { run, osascriptArgs } = recording();
  await spawnWorktrees(main, 1, { run, live: async () => false });
  assert.equal(osascriptArgs()[0]![2], 'witch');
  assert.deepEqual(await leftPrompts(main), {});
});

test('a prompt reaches only a Witch started in its slot with its token, once', async () => {
  const { root, main, slot } = await checkout();
  const { run, osascriptArgs } = recording();
  const prompt = '-it\'s "next" $HOME `x` !1 \\\nsecond line\\';
  await spawnWorktrees(main, 1, { run, live: async () => false, prompt });
  const [, , line, path] = osascriptArgs()[0]!;
  // on the command alone, so the tab's shell keeps no token
  assert.match(line!, /^env WITCH_SPAWNED=[0-9a-f-]{36} witch$/);
  const token = tokenOf(line!);
  const name = `witch-spawn-prompt.${token}`;
  const file = join(main, '.git/worktrees', basename(slot(1)), name);
  const left = { directory: await identify(slot(1)), prompt };
  assert.equal(path, slot(1));
  assert.deepEqual(await leftPrompts(main), { [name]: left });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // a tab Ghostty opened elsewhere, since the slot's directory was gone
  assert.equal(await takePrompt(root, token, idle), undefined);
  assert.equal(await takePrompt(main, token, idle), undefined);
  // a tab of another spawn
  assert.equal(await takePrompt(slot(1), randomUUID(), idle), undefined);
  assert.equal(await takePrompt(slot(1), `../${name}`, idle), undefined);

  // a copy that replaced the slot while its tab opened
  await writeFile(
    file,
    JSON.stringify({ ...left, directory: await identify(main) }),
  );

  assert.equal(await takePrompt(slot(1), token, idle), undefined);
  await writeFile(file, JSON.stringify(left));

  // a session that opened in the slot after the spawn looked
  await assert.rejects(
    takePrompt(slot(1), token, async (path) => path === slot(1)),
    /already open/,
  );

  // the refused take holds the slot with neither its prompt nor a record of itself
  assert.deepEqual(await leftPrompts(main), {});
  assert.deepEqual(JSON.parse(await readFile(`${file}.refused`, 'utf8')), left);

  assert.equal(
    await readFile(join(dirname(file), 'witch-spawn-taker'), 'utf8'),
    '',
  );

  await rename(`${file}.refused`, file);
  const kept = join(dirname(file), 'witch-spawn-taken');
  // kept for a Witch whose startup fails before it saves the prompt
  assert.deepEqual(await takePrompt(slot(1), token, idle), { prompt, kept });
  assert.deepEqual(JSON.parse(await readFile(kept, 'utf8')), left);
  assert.equal(await takePrompt(slot(1), token, idle), undefined);
  assert.deepEqual(await leftPrompts(main), {});
});

test('a slot whose prompt still awaits its tab gets no install or tab from a later spawn', async () => {
  const { main, slot } = await checkout();
  const { run, osascriptArgs, installs } = recording();
  const options = { run, live: idle, prompt: 'first' };
  await spawnWorktrees(main, 1, options);
  const [name] = Object.keys(await leftPrompts(main));
  const file = join(main, '.git/worktrees', basename(slot(1)), name!);

  assert.deepEqual((await spawnWorktrees(main, 1, options)).slots, [
    {
      path: slot(1),
      slot: true,
      created: false,
      opened: false,
      error: `the prompt in ${file} awaits its tab`,
    },
  ]);

  assert.equal(osascriptArgs().length, 1);
  assert.deepEqual(installs(), [slot(1)]);
  assert.deepEqual(Object.keys(await leftPrompts(main)), [name]);
  // a tab that never started its Witch
  const earlier = new Date(Date.now() - 61_000);
  await utimes(file, earlier, earlier);

  assert.equal(
    (await spawnWorktrees(main, 1, { ...options, prompt: '' })).slots[0]!
      .opened,
    true,
  );
});

test('a slot whose Witch took a prompt gets no install, tab or second prompt while it runs', async () => {
  const { main, slot } = await checkout();
  const { run, osascriptArgs, installs } = recording();
  const options = { run, live: async () => false, prompt: 'first' };
  await spawnWorktrees(main, 1, options);
  const token = tokenOf(osascriptArgs()[0]![2]!);
  assert.equal((await takePrompt(slot(1), token, idle))?.prompt, 'first');

  for (const prompt of ['second', '']) {
    const { slots } = await spawnWorktrees(main, 1, { ...options, prompt });

    assert.deepEqual(slots, [
      { path: slot(1), slot: true, created: false, opened: false },
    ]);
  }

  assert.equal(osascriptArgs().length, 1);
  assert.deepEqual(installs(), [slot(1)]);
  assert.deepEqual(await leftPrompts(main), {});
  // a tab an overlapping spawn opened before this Witch took the slot
  const other = randomUUID();
  const name = `witch-spawn-prompt.${other}`;
  const left = { directory: await identify(slot(1)), prompt: 'other' };

  await writeFile(
    join(main, '.git/worktrees', basename(slot(1)), name),
    JSON.stringify(left),
  );

  await assert.rejects(takePrompt(slot(1), other, idle), /still runs/);
  assert.deepEqual(await leftPrompts(main), {});

  assert.deepEqual(
    JSON.parse(
      await readFile(
        join(main, '.git/worktrees', basename(slot(1)), `${name}.refused`),
        'utf8',
      ),
    ),
    left,
  );
});

test('a slot stays taken across a restart, which keeps the process and drops its lock', async () => {
  const { main, slot } = await checkout();
  const { run, osascriptArgs } = recording();
  const options = { run, live: idle };
  await spawnWorktrees(main, 1, { ...options, prompt: 'first' });
  const directory = join(main, '.git/worktrees', basename(slot(1)));
  const taker = join(directory, 'witch-spawn-taker');
  const running = await identifyProcess(process.pid);
  await writeFile(taker, JSON.stringify(running));
  const token = tokenOf(osascriptArgs()[0]![2]!);
  // the refused prompt no longer holds the slot, so the restarted Witch's record alone does
  await assert.rejects(takePrompt(slot(1), token, idle), /still runs/);

  assert.equal(
    (await spawnWorktrees(main, 1, options)).slots[0]!.opened,
    false,
  );

  // the same pid in a later process, and a file its writer never finished
  await writeFile(taker, JSON.stringify({ ...running, started: 'earlier' }));
  assert.equal((await spawnWorktrees(main, 1, options)).slots[0]!.opened, true);
  await writeFile(taker, '{"pid":');
  assert.equal((await spawnWorktrees(main, 1, options)).slots[0]!.opened, true);
});

test('a slot replaced after spawn selected it gets its tab without the prompt', async () => {
  const { main, slot } = await checkout('repo', false);
  const { run, osascriptArgs } = recording();
  let asked = 0;

  const { slots } = await spawnWorktrees(main, 1, {
    run,
    prompt: 'commit the changes',
    live: async () => {
      if (++asked === 2) {
        await rename(slot(1), `${slot(1)}.moved`);
        await cp(`${slot(1)}.moved`, slot(1), { recursive: true });
      }

      return false;
    },
  });

  assert.equal(slots[0]!.error, 'prompt withheld: the slot was replaced');

  assert.deepEqual(
    osascriptArgs().map((args) => args.slice(2)),
    [['witch', slot(1)]],
  );

  assert.deepEqual(await leftPrompts(main), {});
});

test('a slot with an error gets its tab without the prompt', async () => {
  const { main, slot } = await checkout();

  const { run, osascriptArgs } = recording((command) =>
    command === 'pnpm' ? { stdout: 'Cannot install\n' } : undefined,
  );

  const { slots } = await spawnWorktrees(main, 1, {
    run,
    live: async () => false,
    prompt: 'commit the changes',
  });

  assert.equal(
    slots[0]!.error,
    'pnpm install failed: Cannot install, prompt withheld',
  );

  assert.deepEqual(
    osascriptArgs().map((args) => args.slice(2)),
    [['witch', slot(1)]],
  );

  assert.deepEqual(await leftPrompts(main), {});
});

test('a tab that fails to open takes back only its own prompt', async () => {
  const { main, slot } = await checkout();
  let tabs = 0;

  const { run, osascriptArgs } = recording((command) =>
    command === 'osascript' && ++tabs === 2
      ? { stderr: 'Not authorized.\n' }
      : undefined,
  );

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
    prompt: 'x',
  });

  assert.deepEqual(
    slots.map(({ opened, error }) => ({ opened, error })),
    [
      { opened: true, error: undefined },
      { opened: false, error: 'osascript failed: Not authorized.' },
    ],
  );

  assert.equal(Object.keys(await leftPrompts(main)).length, 1);
  const lines = osascriptArgs().map((args) => args[2]);
  assert.notEqual(lines[0], lines[1]);

  assert.deepEqual(
    (await readdir(join(main, '.git/worktrees', basename(slot(2))))).filter(
      (name) => name.startsWith('witch-spawn-prompt.'),
    ),
    [],
  );
});

test('runSpawn leaves its prompt for the slot it opens', async () => {
  const { root, main, slot } = await checkout();
  const { run } = recording();

  const { code, output } = await printed(() =>
    runSpawn(main, 1, join(root, 'state'), run, 'review the branch'),
  );

  assert.equal(code, 0, output);

  assert.deepEqual(Object.values(await leftPrompts(main)), [
    { directory: await identify(slot(1)), prompt: 'review the branch' },
  ]);
});

test('spawn fails before creating anything when the main checkout is detached', async () => {
  const { main } = await checkout();
  await git(main, 'switch', '--detach');
  const { run, calls } = recording();

  await assert.rejects(
    spawnWorktrees(main, 2, { run, live: async () => false }),
    {
      message: `${main} is detached; switch it to the branch worktrees should start from.`,
    },
  );

  assert.deepEqual(await worktrees(main), [main]);
  assert.deepEqual(calls, []);
});

test('an ignored file that fails to copy is reported along with a failed install, and the rest are copied', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), '*.local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await writeFile(join(main, 'a.local'), 'a');
  await chmod(join(main, 'a.local'), 0o000);
  await writeFile(join(main, 'b.local'), 'b');

  const { run, tabs } = recording((command) =>
    command === 'pnpm' ? { stdout: 'ERR_PNPM_OUTDATED_LOCKFILE\n' } : undefined,
  );

  const [spawned] = (
    await spawnWorktrees(main, 1, { run, live: async () => false })
  ).slots;

  assert.match(
    spawned!.error!,
    /^copy failed: cp: .*a\.local.*Permission denied, pnpm install failed: ERR_PNPM_OUTDATED_LOCKFILE$/,
  );

  assert.equal(spawned!.opened, true);
  assert.deepEqual(tabs(), [[slot(1)]]);
  assert.equal(await exists(join(slot(1), 'a.local')), false);
  assert.equal(await readFile(join(slot(1), 'b.local'), 'utf8'), 'b');
});

test("copies the new worktree's own rules don't ignore are removed and reported", async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'keys/*\n!keys/visible.env\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');

  // ignored only by the launcher's uncommitted .gitignore, so the worktree at the upstream would show them untracked
  await writeFile(
    join(main, '.gitignore'),
    'keys/\nsecret\nsecret.env\nexports/\nvendor/\n',
  );

  // a nested clone, which git lists as its directory
  await mkdir(join(main, 'vendor', 'lib'), { recursive: true });
  await git(join(main, 'vendor', 'lib'), 'init', '-q');
  await writeFile(join(main, 'vendor', 'lib', 'lib.js'), '');
  await writeFile(join(main, 'secret'), 'token');
  await writeFile(join(main, 'secret.env'), 'token');
  await mkdir(join(main, 'exports'));
  await writeFile(join(main, 'exports', 'build.bin'), '');
  // git lists keys/ whole, but the upstream's rules keep visible.env out of the ignore
  await mkdir(join(main, 'keys'));
  await writeFile(join(main, 'keys', 'visible.env'), 'token');
  await writeFile(join(main, 'keys', 'a.key'), 'key');

  const [spawned] = (
    await spawnWorktrees(main, 1, {
      run: recording().run,
      live: async () => false,
    })
  ).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: exports/build.bin, keys/visible.env, secret, secret.env, vendor/lib/",
  );

  assert.equal(await readFile(join(slot(1), 'keys', 'a.key'), 'utf8'), 'key');
  assert.equal(await exists(join(slot(1), 'vendor', 'lib')), false);
  assert.equal(await git(slot(1), 'status', '--porcelain'), '');
});

test("an ignored directory the upstream tracks a file in gets the main checkout's other files one by one", async () => {
  const { main, slot } = await checkout();
  await mkdir(join(main, '.claude'));
  await writeFile(join(main, '.claude', 'settings.json'), '{}');
  await writeFile(join(main, '.gitignore'), '.claude/settings.local.json\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'claude settings');
  await git(main, 'push');
  // a launcher commit not pushed yet ignores the whole directory, so git lists it as one entry
  await git(main, 'rm', '-q', '.claude/settings.json');
  await writeFile(join(main, '.gitignore'), '.claude/\n');
  await git(main, 'commit', '-qam', 'ignore claude');
  await mkdir(join(main, '.claude'), { recursive: true });
  await writeFile(join(main, '.claude', 'settings.local.json'), '{"main":1}');

  const [spawned] = (
    await spawnWorktrees(main, 1, {
      run: recording().run,
      live: async () => false,
    })
  ).slots;

  assert.equal(spawned!.error, undefined);

  assert.equal(
    await readFile(join(slot(1), '.claude', 'settings.local.json'), 'utf8'),
    '{"main":1}',
  );

  assert.equal(
    await readFile(join(slot(1), '.claude', 'settings.json'), 'utf8'),
    '{}',
  );
});

test("removing a copied .gitignore removes what it was ignoring, when the worktree's rules don't ignore that either", async () => {
  const { main, slot } = await checkout();
  // ignored only by the launcher's uncommitted .gitignore
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', '.gitignore'), '*.bin\n');
  await writeFile(join(main, 'out', 'a.bin'), 'secret');

  const [spawned] = (
    await spawnWorktrees(main, 1, {
      run: recording().run,
      live: async () => false,
    })
  ).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: out/.gitignore, out/a.bin",
  );

  assert.equal(await exists(join(slot(1), 'out', 'a.bin')), false);
  assert.equal(await git(slot(1), 'status', '--porcelain'), '');
});

test('a copy that a symlink the upstream tracks would carry outside the worktree is reported, not written', async () => {
  const { root, origin, main, slot } = await checkout();
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked.txt'), '');
  await writeFile(join(main, '.gitignore'), '*.env\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await writeFile(join(main, 'config', 'secret.env'), 'token');
  // the upstream turns config into a symlink to a directory outside any checkout
  const outside = join(root, 'outside');
  await mkdir(outside);
  const other = join(root, 'other');
  await git(root, 'clone', origin, other);
  await git(other, 'rm', '-rq', 'config');
  await symlink(outside, join(other, 'config'));
  await git(other, 'add', 'config');
  await git(other, 'commit', '-m', 'link config');
  await git(other, 'push');

  const [spawned] = (
    await spawnWorktrees(main, 1, {
      run: recording().run,
      live: async () => false,
    })
  ).slots;

  assert.match(
    spawned!.error!,
    /^config\/secret\.env would land outside the worktree, at /,
  );

  assert.deepEqual(await readdir(outside), []);
  assert.equal(await exists(join(slot(1), 'config')), true);
});

test('a slot spawn cannot look at reports why and does not stop the next one', async (t) => {
  const { main, slot } = await checkout();

  await spawnWorktrees(main, 2, {
    run: recording().run,
    live: async () => false,
  });

  unreadable(t, slot(1));
  const { run, installs, tabs } = recording();

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
  });

  assert.deepEqual(slots, [
    {
      path: slot(1),
      slot: false,
      created: false,
      opened: false,
      error: `EACCES: permission denied, stat '${slot(1)}'`,
    },
    { path: slot(2), slot: true, created: false, opened: true },
  ]);

  assert.deepEqual(installs(), [slot(2)]);
  assert.deepEqual(tabs(), [[slot(2)]]);
});

test('a new slot that cannot be looked at, or is gone, keeps the error it already had', async (t) => {
  const { main, slot } = await checkout();
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    if (!args.includes('ls-files') || options.cwd === main)
      return recorded(command, args, options);

    if (options.cwd === slot(2)) await rm(slot(2), { recursive: true });

    throw Object.assign(new Error('Command failed'), {
      code: 128,
      stdout: '',
      stderr: 'fatal: bad index\n',
    });
  };

  unreadable(t, slot(1));

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
  });

  const copies =
    "copies the worktree doesn't ignore may remain: ls-files failed: fatal: bad index";

  assert.deepEqual(
    slots.map(({ error }) => error),
    [
      `${copies}, EACCES: permission denied, stat '${slot(1)}'`,
      `${copies}, registered but missing; start Witch where it moved`,
    ],
  );
});

test('a lockfile spawn cannot look at skips that install and nothing else', async (t) => {
  const { main, slot } = await checkout();

  await spawnWorktrees(main, 2, {
    run: recording().run,
    live: async () => false,
  });

  const lockfile = join(slot(1), 'pnpm-lock.yaml');
  unreadable(t, lockfile);
  const { run, installs, tabs } = recording();

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => false,
  });

  assert.deepEqual(slots, [
    {
      path: slot(1),
      slot: true,
      created: false,
      opened: true,
      error: `EACCES: permission denied, stat '${lockfile}'`,
    },
    { path: slot(2), slot: true, created: false, opened: true },
  ]);

  assert.deepEqual(installs(), [slot(2)]);
  assert.deepEqual(tabs(), [[slot(1)], [slot(2)]]);
});

test('an ignored symlink whose target spawn cannot reach is still copied as the link', async () => {
  const { root, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), '.env.local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  const locked = join(root, 'locked');
  await mkdir(locked);
  await writeFile(join(locked, 'env'), 'token');
  await symlink(join(locked, 'env'), join(main, '.env.local'));
  await chmod(locked, 0o000);

  try {
    const [spawned] = (
      await spawnWorktrees(main, 1, {
        run: recording().run,
        live: async () => false,
      })
    ).slots;

    assert.equal(spawned!.error, undefined);

    assert.equal(
      await readlink(join(slot(1), '.env.local')),
      join(locked, 'env'),
    );
  } finally {
    await chmod(locked, 0o755);
  }
});

test('in a directory the upstream tracks a file in, one entry that fails to copy is reported and the rest still arrive', async () => {
  const { main, slot } = await checkout();
  await mkdir(join(main, '.claude'));
  await writeFile(join(main, '.claude', 'settings.json'), '{}');
  await writeFile(join(main, '.gitignore'), '.claude/*.local*\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'claude settings');
  await git(main, 'push');
  await git(main, 'rm', '-q', '.claude/settings.json');
  await writeFile(join(main, '.gitignore'), '.claude/\n');
  await git(main, 'commit', '-qam', 'ignore claude');
  await mkdir(join(main, '.claude'), { recursive: true });
  await writeFile(join(main, '.claude', 'a.local'), 'a');
  await chmod(join(main, '.claude', 'a.local'), 0o000);
  await writeFile(join(main, '.claude', 'settings.local.json'), '{"main":1}');

  const [spawned] = (
    await spawnWorktrees(main, 1, {
      run: recording().run,
      live: async () => false,
    })
  ).slots;

  assert.match(
    spawned!.error!,
    /^copy failed: cp: .*a\.local.*Permission denied$/,
  );

  assert.equal(
    await readFile(join(slot(1), '.claude', 'settings.local.json'), 'utf8'),
    '{"main":1}',
  );
});

test('a left-out path that cannot be removed from a copy is reported, and the others are still removed', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'tools/\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await mkdir(join(main, 'tools', 'stuck', '.godot'), { recursive: true });
  await mkdir(join(main, 'tools', 'venv'), { recursive: true });
  await writeFile(join(main, 'tools', 'venv', 'pyvenv.cfg'), '');
  // a read-only parent, which the copy keeps, so its .godot can't be removed
  await chmod(join(main, 'tools', 'stuck'), 0o555);

  try {
    const [spawned] = (
      await spawnWorktrees(main, 1, {
        run: recording().run,
        live: async () => false,
      })
    ).slots;

    assert.match(spawned!.error!, /^left in the copy: .*stuck\/\.godot/);
    assert.equal(await exists(join(slot(1), 'tools', 'venv')), false);
  } finally {
    await chmod(join(main, 'tools', 'stuck'), 0o755);
    await chmod(join(slot(1), 'tools', 'stuck'), 0o755).catch(() => {});
  }
});

test('a failed check of the copies is reported and the slot still opens its tab', async () => {
  const { main, slot } = await checkout();
  const { run: recorded, tabs } = recording();

  const run: Run = (command, args, options) =>
    options.cwd === slot(1) && args.includes('ls-files')
      ? Promise.reject(
          Object.assign(new Error('Command failed'), {
            code: 128,
            stdout: '',
            stderr: 'fatal: bad index\n',
          }),
        )
      : recorded(command, args, options);

  const [spawned] = (
    await spawnWorktrees(main, 1, { run, live: async () => false })
  ).slots;

  assert.equal(
    spawned!.error,
    "copies the worktree doesn't ignore may remain: ls-files failed: fatal: bad index",
  );

  assert.deepEqual(tabs(), [[slot(1)]]);
});

test("a directory git can't read while listing ignored files is reported on the new worktrees, not reused ones", async () => {
  const { main } = await checkout();
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked.txt'), '');
  await writeFile(join(main, '.gitignore'), '*.local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await writeFile(join(main, 'config', 'secret.local'), 'token');
  const { run } = recording();
  await spawnWorktrees(main, 1, { run, live: async () => false });
  await chmod(join(main, 'config'), 0o000);

  try {
    const [reused, ...created] = (
      await spawnWorktrees(main, 3, { run, live: async () => false })
    ).slots;

    assert.equal(reused!.error, undefined);

    for (const spawned of created)
      assert.match(
        spawned.error!,
        /^ignored files may be missing: .*could not open directory 'config\/'/,
      );
  } finally {
    await chmod(join(main, 'config'), 0o755);
  }
});

test('a directory copy that fails partway still leaves out what its copy would act on', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'tools/\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await mkdir(join(main, 'tools', 'venv'), { recursive: true });
  await writeFile(join(main, 'tools', 'venv', 'pyvenv.cfg'), '');
  await writeFile(join(main, 'tools', 'locked'), '');
  await chmod(join(main, 'tools', 'locked'), 0o000);

  const [spawned] = (
    await spawnWorktrees(main, 1, {
      run: recording().run,
      live: async () => false,
    })
  ).slots;

  assert.match(
    spawned!.error!,
    /^copy failed: cp: .*locked.*Permission denied$/,
  );

  assert.equal(await exists(join(slot(1), 'tools', 'venv')), false);
});

test('an ignored file that leaves the main checkout while its worktree is created is skipped, and the rest are copied', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), '*.local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await writeFile(join(main, 'a.local'), 'a');
  await writeFile(join(main, 'b.local'), 'b');
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (args[0] === 'worktree' && args[1] === 'add')
      await rm(join(main, 'a.local'));

    return result;
  };

  assert.deepEqual(
    (await spawnWorktrees(main, 1, { run, live: async () => false })).slots,
    [{ path: slot(1), slot: true, created: true, opened: true }],
  );

  assert.equal(await exists(join(slot(1), 'a.local')), false);
  assert.equal(await readFile(join(slot(1), 'b.local'), 'utf8'), 'b');
});

test("spawn fails before creating anything when the main checkout's branch has no upstream", async () => {
  const { main } = await checkout();
  await git(main, 'branch', '--unset-upstream');
  const { run, calls } = recording();

  await assert.rejects(
    spawnWorktrees(main, 2, { run, live: async () => false }),
    { message: `${main} has no upstream branch to start worktrees from.` },
  );

  assert.deepEqual(await worktrees(main), [main]);
  assert.deepEqual(calls, []);
});

test('a session counts as open in a slot only while its conversation is locked and its cwd is in that slot', async () => {
  const root = await scratch('witch-spawn-sessions-');
  const main = join(root, 'repo');

  for (const path of [`${main}-1`, join(`${main}-2`, 'src'), `${main}-10`])
    await mkdir(path, { recursive: true });

  const link = join(root, 'link');
  await symlink(`${main}-2`, link);
  const state = join(root, 'state');
  const store = await StateStore.open(state);

  const conversation = (id: string, cwd: string) => ({
    id,
    title: id,
    cwd,
    agent: 'codex',
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  await (await store.create(conversation('closed', `${main}-1`))).close();

  const held = [
    await store.create(conversation('nested', join(`${main}-2`, 'src'))),
    await store.create(conversation('sibling', `${main}-10`)),
  ];

  try {
    const live = sessionsIn(state);
    assert.equal(await live(`${main}-1`), false);
    assert.equal(await live(`${main}-2`), true);
    assert.equal(await live(`${main}-10`), true);
    assert.equal(await live(link), true);
    held.push(await store.create(conversation('later', `${main}-1`)));
    assert.equal(await live(`${main}-1`), true);
  } finally {
    for (const files of held) await files.close();
  }
});

test('a locked conversation that has not saved its record yet leaves ownership unknown', async () => {
  const root = await scratch('witch-spawn-sessions-');
  const state = join(root, 'state');

  const held = await (
    await StateStore.open(state)
  ).create({
    id: 'new',
    title: 'new',
    cwd: '/elsewhere',
    agent: 'codex',
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  try {
    await rm(join(state, 'conversations', 'new', 'state.json'));

    await assert.rejects(sessionsIn(state)(root), {
      message:
        'cannot determine session ownership: a conversation is still saving its first record',
    });
  } finally {
    await held.close();
  }
});

test('an unreadable open conversation record blocks tabs and names its file', async () => {
  const { root, main, slot } = await checkout();
  const state = join(root, 'state');
  const store = await StateStore.open(state);

  const held = await store.create({
    id: 'damaged',
    title: 'damaged',
    cwd: '/elsewhere',
    agent: 'codex',
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  const file = join(state, 'conversations', 'damaged', 'state.json');
  await writeFile(file, '{broken');
  const { run, calls } = recording();

  try {
    assert.deepEqual(await printed(() => runSpawn(main, 1, state, run)), {
      code: 1,
      output: [
        'Worktrees start at origin/main.',
        `${slot(1)}: created, cannot determine session ownership: ${file}`,
        '',
      ].join('\n'),
    });
  } finally {
    await held.close();
  }

  assert.deepEqual(calls, []);
});

test('a closed conversation another Witch is recovering leaves its slot free for a tab and its prompt', async (t) => {
  const { root, main, slot } = await checkout();
  const state = join(root, 'state');
  const store = await StateStore.open(state);
  const live = sessionsIn(state);
  await spawnWorktrees(main, 1, { run: recording().run, live });
  const session = await store.create(record('closed', slot(1)));
  assert.equal(await live(slot(1)), true);
  await session.close();

  const recovering = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(new URL('../fixtures/lock.ts', import.meta.url)),
      state,
      'closed',
      'recovery',
    ],
    { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] },
  );

  const ended = once(recovering, 'close');

  t.onTestFinished(async () => {
    recovering.kill('SIGKILL');
    await ended;
  });

  await within(once(recovering.stdout, 'data'), 5000, 'recovery claim held');
  assert.equal(await store.isOpen('closed'), true);
  const { run, osascriptArgs, installs } = recording();

  assert.deepEqual(
    (await spawnWorktrees(main, 1, { run, live, prompt: 'next' })).slots,
    [{ path: slot(1), slot: true, created: false, opened: true }],
  );

  assert.deepEqual(installs(), [slot(1)]);

  assert.equal(
    (await takePrompt(slot(1), tokenOf(osascriptArgs()[0]![2]!), live))?.prompt,
    'next',
  );
});

test("a new worktree gets the main checkout's ignored files and directories, except what its copy would act on and the plans, and a reused one keeps its own", async () => {
  const { main, slot } = await checkout();

  await writeFile(
    join(main, '.gitignore'),
    [
      '.env.local',
      '.claude/settings.local.json',
      '.claude/worktrees/',
      'node_modules/',
      'app/.godot/*',
      '!app/.godot/.gitkeep',
      'app/.plugged/',
      'game/.godot/',
      'tools/',
      '.superpowers/',
      'docs/superpowers/plans/*.md',
      'docs/plans/',
      '',
    ].join('\n'),
  );

  // one cache partly tracked, so git lists its contents on their own, and one wholly ignored
  await mkdir(join(main, 'app', '.godot'), { recursive: true });
  await writeFile(join(main, 'app', '.godot', '.gitkeep'), '');
  await mkdir(join(main, 'game'));
  await writeFile(join(main, 'game', 'project.godot'), '');
  await mkdir(join(main, 'docs', 'superpowers', 'plans'), { recursive: true });
  await writeFile(join(main, 'docs', 'superpowers', 'plans', '.gitkeep'), '');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');

  const local = async (path: string, text = '') => {
    await mkdir(dirname(join(main, path)), { recursive: true });
    await writeFile(join(main, path), text);
  };

  await local('.env.local', 'main\n');
  // alone in an untracked directory, which git lists along with the file, as in netshooter
  await local('.claude/settings.local.json', '{"main":1}');
  await local('node_modules/x/index.js');
  await local('app/.godot/instances/1');
  await local('game/.godot/instances/1');
  await local('.claude/worktrees/agent/.git', 'gitdir: elsewhere');
  await local('app/.plugged/addon/.git/HEAD', 'ref: refs/heads/main');
  await local('tools/venv/pyvenv.cfg');
  await local('tools/notes.txt');
  await local('.superpowers/sdd/ledger');
  await local('.superpowers/brainstorm.md');
  await local('docs/superpowers/plans/task.md');
  await local('docs/plans/task.md');
  // ignored only by its own .gitignore, like husky's hooks or a pytest cache, which the worktree lacks until it's copied
  await local('.cache/.gitignore', '*\n');
  await local('.cache/data');
  const { run } = recording();

  assert.deepEqual(
    (await spawnWorktrees(main, 1, { run, live: async () => false })).slots,
    [{ path: slot(1), slot: true, created: true, opened: true }],
  );

  const copied = async (path: string) => exists(join(slot(1), path));
  assert.equal(await readFile(join(slot(1), '.env.local'), 'utf8'), 'main\n');

  assert.equal(
    await readFile(join(slot(1), '.claude', 'settings.local.json'), 'utf8'),
    '{"main":1}',
  );

  for (const path of [
    'node_modules/x/index.js',
    '.cache/data',
    'app/.plugged/addon/.git/HEAD',
    'tools/notes.txt',
    '.superpowers/brainstorm.md',
  ])
    assert.equal(await copied(path), true, path);

  for (const path of [
    'app/.godot/instances',
    'game/.godot',
    '.claude/worktrees/agent',
    'tools/venv',
    '.superpowers/sdd',
    'docs/superpowers/plans/task.md',
    'docs/plans',
  ])
    assert.equal(await copied(path), false, path);

  assert.equal(await git(slot(1), 'status', '--porcelain'), '');
  await writeFile(join(slot(1), '.env.local'), 'slot\n');
  await writeFile(join(main, '.env.local'), 'changed\n');
  await spawnWorktrees(main, 1, { run, live: async () => false });
  assert.equal(await readFile(join(slot(1), '.env.local'), 'utf8'), 'slot\n');
});

test('a repository without pnpm-lock.yaml gets its worktrees and tabs without pnpm', async () => {
  const { main, slot } = await checkout('repo', false);
  const { run, installs, tabs } = recording();
  await spawnWorktrees(main, 2, { run, live: async () => false });
  assert.deepEqual(await worktrees(main), [main, slot(1), slot(2)]);
  assert.deepEqual(installs(), []);
  assert.deepEqual(tabs(), [[slot(1)], [slot(2)]]);
});

test('a slot whose session opens while a later slot installs gets no tab', async () => {
  const { main, slot } = await checkout();
  const { run, installs, tabs } = recording();

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async (path) => path === slot(1) && installs().includes(slot(2)),
  });

  assert.deepEqual(installs(), [slot(1), slot(2)]);
  assert.deepEqual(tabs(), [[slot(2)]]);

  assert.deepEqual(slots, [
    { path: slot(1), slot: true, created: true, opened: false },
    { path: slot(2), slot: true, created: true, opened: true },
  ]);
});

test('spawn runs no osascript when every slot has an open session', async () => {
  const { main, slot } = await checkout();
  const { run, calls } = recording();

  const { slots } = await spawnWorktrees(main, 2, {
    run,
    live: async () => true,
    prompt: 'plan the next task',
  });

  assert.deepEqual(slots, [
    { path: slot(1), slot: true, created: true, opened: false },
    { path: slot(2), slot: true, created: true, opened: false },
  ]);

  assert.deepEqual(calls, []);
  assert.deepEqual(await leftPrompts(main), {});
});
