import { quote } from '../../src/shell.js';
import assert from 'node:assert/strict';
import stripAnsi from 'strip-ansi';
import { execFile, spawn } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import { onChange, unlessAborted, within } from '../fixtures/within.js';
import { StateStore } from '../../src/persistence/store.js';
import { Screen } from '../../src/ui/terminal/screen.js';
import { escapeRegExp } from '../../src/regexp.js';
import { turnFrame } from '../fixtures/codex-adapter.js';
import { writeMarker } from '../fixtures/codex-markers.js';
import { png } from '../fixtures/png.js';

interface DesktopEvent {
  diagnostic?: string;
  file?: string;
  args?: string[];
  text?: string;
  failed?: boolean;
  configured?: string;
  requested?: string;
}

/** the CLI records only Ink's output. Kitty image transmissions bypass its Screen. */
function screenWriter(screen: Screen) {
  let pending = '';

  return (chunk: string) => {
    const text = pending + chunk;
    const open = text.lastIndexOf('\u001b_G');
    let end = text.length;

    if (open >= 0 && !text.includes('\u001b\\', open)) end = open;
    else if (text.endsWith('\u001b_')) end -= 2;
    else if (text.endsWith('\u001b')) end--;

    pending = text.slice(end);
    // eslint-disable-next-line no-control-regex
    screen.write(text.slice(0, end).replace(/\u001b_G[^\u001b]*\u001b\\/g, ''));
  };
}

test('splitting a Kitty transmission across writes keeps the next link in its column', () => {
  const image = '\u001b_Gm=0;abcd\u001b\\';
  const url = 'https://example.com/';
  const link = `\u001b]8;;${url}\u0007X\u001b]8;;\u0007`;

  for (let split = 1; split < image.length; split++) {
    const screen = new Screen({ columns: 80, rows: 2 });
    const write = screenWriter(screen);
    write(image.slice(0, split));
    write(image.slice(split) + link);
    assert.equal(screen.linkAt(0, 0), url, `split at ${split}`);
  }
});

test('the CLI opens the pressed link or image, copies selected text and runs queued prompts after desktop failures', async ({
  signal,
  annotate,
  onTestFinished,
}) => {
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const root = await scratch('witch-cli-desktop-');
  const cli = await compiledCli();
  const project = join(root, 'test project');
  const bin = join(root, 'bin');
  await mkdir(project, { recursive: true });
  await mkdir(bin, { recursive: true });

  const git = (
    await promisify(execFile)('/usr/bin/which', ['git'])
  ).stdout.trim();

  await symlink(git, join(bin, 'git'));

  await writeFile(
    join(bin, 'codex'),
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(repository, 'test/fixtures/codex.mjs'))} brews "$@"\n`,
    { mode: 0o755 },
  );

  const store = await StateStore.open(join(root, 'state'));

  const files = await store.create({
    id: 'desktop',
    title: 'Desktop fixture',
    cwd: project,
    agent: 'codex',
    sessions: {},
    createdAt: new Date().toISOString(),
  });

  // a screenshot name's spaces and U+202F, and a tool's image that has no file until it is clicked
  const shot = join(project, 'Screenshot 2026-10-30 at 3.35.40\u202fPM.png');
  await writeFile(shot, png(16, 16));
  const toolImage = png(24, 24);

  await files.append({
    id: 'shot',
    kind: 'user',
    cwd: project,
    text: 'see [Image #1]',
    images: [shot],
  });

  await files.append({
    id: 'read',
    kind: 'tool',
    title: 'Read',
    text: 'Image',
    cwd: project,
    done: true,
    images: [`data:image/png;base64,${toolImage.toString('base64')}`],
  });

  const badLink = `vscode://file${pathToFileURL(project).pathname}/bad%.md`;

  await files.append({
    id: 'text',
    kind: 'assistant',
    cwd: project,
    text: Array.from(
      { length: 80 },
      (_, i) =>
        `[label${String(i + 1).padStart(3, '0')}](https://example.com/${i + 1}) [bad](<${badLink}>) [memory](missing-note.md)`,
    ).join('\n'),
  });

  await files.close();
  signal.throwIfAborted();
  const records = watch(project, { persistent: false });
  onTestFinished(() => records.close());
  const spawned = performance.now();

  const child = spawn(
    process.execPath,
    [
      '--import',
      join(repository, 'test/fixtures/cli-desktop.mjs'),
      cli,
      '--state-dir',
      store.root,
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        // Claude isn't faked here and must not resolve to the pinned binary
        WITCH_CLAUDE_EXECUTABLE: join(bin, 'claude'),
        WITCH_CODEX_EXECUTABLE: join(bin, 'codex'),
        HOME: root,
        TMPDIR: root,
        WITCH_CONVERSATION: 'desktop',
        WITCH_SCRATCH: undefined,
        WITCH_JOBS_RESUME: undefined,
        WITCH_JOBS: undefined,
        NODE_TEST_CONTEXT: undefined,
        NO_COLOR: undefined,
        FORCE_COLOR: '3',
        TERM: 'xterm-256color',
        CI: undefined,
        CONTINUOUS_INTEGRATION: undefined,
        INK_SCREEN_READER: undefined,
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  );

  const failed = new AbortController();
  child.on('error', (error) => failed.abort(error));
  const waitSignal = AbortSignal.any([signal, failed.signal]);

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', resolve),
  );

  // Vitest awaits these hooks in reverse order, even after a timeout or a failed release.
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGTERM');

    try {
      await within(closed, 5000, 'CLI cleanup');
    } catch (error) {
      if (child.exitCode !== null || child.signalCode !== null) throw error;

      child.kill('SIGKILL');
      await within(closed, 5000, 'CLI kill');
    }
  });

  onTestFinished(() => writeMarker(project, 'release'));
  const messages: DesktopEvent[] = [];
  const screen = new Screen({ columns: 80, rows: 30 });
  const writeScreen = screenWriter(screen);
  let output = '';
  let stderr = '';

  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    writeScreen(chunk);
  });

  child.stderr!.on('data', (chunk) => (stderr += chunk.toString()));
  const diagnostics: string[] = [];

  child.on('message', (message: DesktopEvent) => {
    if (message.diagnostic !== undefined) {
      diagnostics.push(message.diagnostic);

      if (diagnostics.length > 64) diagnostics.shift();
    } else messages.push(message);
  });

  const subscribe = (notify: () => void) => {
    child.stdout!.on('data', notify);
    child.on('message', notify);
    child.on('exit', notify);
    records.on('change', notify);

    return () => {
      child.stdout!.off('data', notify);
      child.off('message', notify);
      child.off('exit', notify);
      records.off('change', notify);
    };
  };

  const wait = async (name: string, check: () => unknown) => {
    const started = performance.now();

    try {
      await onChange(
        subscribe,
        async () => {
          assert.equal(child.exitCode ?? child.signalCode, null, name);

          return Boolean(await check());
        },
        waitSignal,
      );
    } catch (error) {
      const report = `${name}: ${stripAnsi(output)}\n${stderr}\n${JSON.stringify(
        {
          pid: child.pid,
          exitCode: child.exitCode,
          signalCode: child.signalCode,
          sinceSpawn: performance.now() - spawned,
          waiting: performance.now() - started,
          diagnostics,
        },
      )}`;

      // the timeout's failure reports only itself, so a wait cut off by it goes on the test as an annotation
      if (signal.aborted) void annotate(report);

      throw new Error(report, { cause: error });
    }
  };

  const mouse = (
    kind: 'press' | 'drag' | 'release',
    column: number,
    row: number,
  ) =>
    `\u001b[<${kind === 'drag' ? 32 : 0};${column + 1};${row + 1}${kind === 'release' ? 'm' : 'M'}`;

  const write = (data: string) => child.stdin!.write(data);

  const submit = async (text: string) => {
    const start = output.length;
    write(text);

    // Enter written before the app reads the text arrives in the same chunk and is inserted as a newline.
    // the transcript rewrites earlier prompts when it moves, so only the composer row, ending in its border, shows this one was read
    await wait('composer text', () =>
      new RegExp(`${escapeRegExp(text)} *┃`).test(
        stripAnsi(output.slice(start)),
      ),
    );

    write('\r');
  };

  const request = async (name: string) => {
    const text = await readFile(join(project, `${name}.json`), 'utf8').catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return undefined;

        throw error;
      },
    );

    return text === undefined ? undefined : JSON.parse(text);
  };

  const configure = async (failure: string) => {
    const start = messages.length;
    child.send({ failure });

    await wait('failure configured', () =>
      messages.slice(start).some((message) => message.configured === failure),
    );
  };

  const finish = (turn: number) =>
    writeMarker(project, `events-${turn}.json`, [turnFrame(`turn-${turn}`)]);

  const linkCell = (matches: (url: string) => boolean) => {
    for (let row = 0; row < 30; row++)
      for (let column = 0; column < 80; column++) {
        const url = screen.linkAt(column, row);

        if (url && matches(url)) return { column, row };
      }

    return undefined;
  };

  await wait(
    'idle transcript',
    () =>
      output.includes('IDLE') &&
      screen.linkAt(1, 4)?.startsWith('https://example.com/'),
  );

  const first = screen.linkAt(1, 4)!;
  const start = output.length;
  write(mouse('press', 1, 4));

  // the pointer handler writes the hand and records the pressed link in one call
  await wait('the pressed link', () =>
    output.slice(start).includes('\u001b]22;pointer\u0007'),
  );

  write('\u001b[5~');

  await wait(
    'changed link',
    () =>
      screen.linkAt(1, 4)?.startsWith('https://example.com/') &&
      screen.linkAt(1, 4) !== first,
  );

  const changed = screen.linkAt(1, 4)!;
  write(mouse('release', 1, 4));

  await wait('opened captured link', () =>
    messages.some((m) => m.file === '/usr/bin/open'),
  );

  assert.deepEqual(messages.find((m) => m.file === '/usr/bin/open')!.args, [
    first,
  ]);

  // the rows are labeled links, so the copy carries the address the pointer found
  const expected = `label${changed.split('/').at(-1)!.padStart(3, '0')} (${changed})`;

  write(
    mouse('press', 1, 4) +
      mouse('drag', 8, 4) +
      mouse('release', 8, 4) +
      '\u001b[99;9u',
  );

  await wait('copied payload', () =>
    messages.some((m) => m.file === '/usr/bin/pbcopy'),
  );

  assert.equal(
    messages.find((m) => m.file === '/usr/bin/pbcopy')!.text,
    expected,
  );

  // the phase row is the frame's top row, which Ink rewrites right after moving up the frame's 29 lower rows,
  // from the first column that changed to a line feed, keeping the cells left of that column
  // eslint-disable-next-line no-control-regex
  const phaseRow = /\u001b\[29A\u001b\[(\d+)G\u001b\[K([^\n]*)\n/g;

  const phaseRows = (text: string) =>
    [...text.matchAll(phaseRow)].map(([, column, row]) => ({
      column: Number(column),
      text: stripAnsi(row!),
    }));

  const drawnSign = () =>
    phaseRows(output).findLast(({ text }) => text.includes('COPIED'));

  await wait('the copy sign', drawnSign);
  const drawn = drawnSign()!;
  const sign = drawn.column + drawn.text.indexOf('COPIED');
  const expiring = output.length;
  child.send('expire-copy');

  // a rewrite starting right of the sign would leave it on screen; one at or left of it erases it, even when empty
  await wait('the copy sign lapsed', () =>
    phaseRows(output.slice(expiring)).some(
      ({ column, text }) => column <= sign && !text.includes('COPIED'),
    ),
  );

  const opens = () => messages.filter((m) => m.file === '/usr/bin/open').length;
  assert.equal(opens(), 1);

  const openRequests = (url?: string) =>
    messages.filter(
      (m) =>
        m.requested === '/usr/bin/open' &&
        (url === undefined || m.args?.[0] === url),
    ).length;

  const next = screen.linkAt(1, 5);
  assert.ok(next);
  const click = mouse('press', 1, 4) + mouse('release', 1, 4);
  // the next row's link is requested after anything the double click opened
  write(click + click + mouse('press', 1, 5) + mouse('release', 1, 5));
  await wait('the next link requested', () => openRequests(next) > 0);
  assert.equal(openRequests(changed), 1);
  await wait('both links opened', () => opens() === 3);
  let turn = 0;

  for (const [kind, failure, errorText] of [
    ['copy', '/usr/bin/pbcopy', 'fixture /usr/bin/pbcopy failed'],
    ['open', '/usr/bin/open', 'fixture /usr/bin/open failed'],
    ['malformed', 'none', 'URI malformed'],
    ['memory', 'memoryDirectories', 'fixture memory lookup failed'],
  ] as const) {
    const held = ++turn;
    await submit(`hold for ${kind}`);
    await wait('held native turn', () => request(`turn-${held}`));
    const queuedAt = output.length;
    await submit('refused');

    await wait('refused steer stays queued', async () => {
      const steer = await request('steer');

      return (
        steer?.params.expectedTurnId === `turn-${held}` &&
        steer.params.input[0].text === 'refused' &&
        stripAnsi(output.slice(queuedAt)).includes('edit queued messages')
      );
    });

    await configure(failure);

    const matches = (url: string) =>
      kind === 'malformed'
        ? url.includes('bad%.md')
        : kind === 'memory'
          ? url.endsWith('/missing-note.md')
          : url.startsWith('https://example.com/');

    // a drag in the same read as Page Up would target the previous page.
    if (!linkCell(matches)) write('\u001b[5~');

    await wait('clickable target', () => linkCell(matches));
    const cell = linkCell(matches)!;
    const failedAt = output.length;
    const requested = openRequests();

    if (kind === 'copy')
      write(
        mouse('press', cell.column, cell.row) +
          mouse('drag', cell.column + 7, cell.row) +
          mouse('release', cell.column + 7, cell.row) +
          '\u001b[99;9u',
      );
    else
      write(
        mouse('press', cell.column, cell.row) +
          mouse('release', cell.column, cell.row),
      );

    write('\u001b[6~\u001b[6~');

    await wait(`${kind} failure reported`, () =>
      stripAnsi(output.slice(failedAt)).includes(errorText),
    );

    if (kind === 'copy') {
      await wait('failed copy returned', () =>
        messages.some((m) => m.file === '/usr/bin/pbcopy' && m.failed),
      );

      assert.equal(
        messages.filter((m) => m.file === '/usr/bin/pbcopy').length,
        2,
      );
    }

    await configure('none');

    if (kind === 'malformed' || kind === 'memory')
      assert.equal(openRequests(), requested);

    if (kind === 'copy')
      assert.ok(!stripAnsi(output.slice(failedAt)).includes('COPIED'));

    await finish(held);
    const next = ++turn;

    await wait(`${kind} failure allows the followup`, () =>
      request(`turn-${next}`),
    );

    assert.equal(
      (await request(`turn-${next}`)).params.input[0].text,
      'refused',
    );

    const idleAt = output.length;
    await finish(next);

    await wait('followup completed', () =>
      output.slice(idleAt).includes('IDLE'),
    );
  }

  const shotLink = pathToFileURL(shot).href;

  const open = async (name: string, matches: (url: string) => boolean) => {
    const bottom = () => {
      let found: { column: number; row: number; url: string } | undefined;

      for (let row = 0; row < 30; row++)
        for (let column = 0; column < 80; column++) {
          const url = screen.linkAt(column, row);

          if (url && matches(url)) found = { column, row, url };
        }

      return found;
    };

    await wait(name, bottom);
    const cell = bottom()!;

    assert.equal(
      existsSync(fileURLToPath(cell.url)),
      cell.url === shotLink,
      cell.url,
    );

    write(
      mouse('press', cell.column, cell.row) +
        mouse('release', cell.column, cell.row),
    );

    await wait(`${name} opened`, () =>
      messages.some(
        (m) => m.file === '/usr/bin/open' && m.args?.[0] === cell.url,
      ),
    );

    return cell.url;
  };

  write('\u001b[5~'.repeat(10));
  await open('screenshot image', (url) => url === shotLink);
  const focused = output.length;
  write('\t');

  await wait('tool focus', () =>
    stripAnsi(output.slice(focused)).includes('TOOLS'),
  );

  write('\r');

  const saved = await open('tool image', (url) =>
    url.includes('witch-images-'),
  );

  assert.deepEqual(await readFile(fileURLToPath(saved)), toolImage);

  assert.ok(
    fileURLToPath(saved).startsWith(
      join(store.root, 'staging', String(child.pid), 'witch-images-'),
    ),
    saved,
  );

  // an idle Ctrl+C asks for a second press before exiting
  write('\u0003\u0003');
  const code = await unlessAborted(closed, waitSignal);
  assert.equal(code, 0, `${stderr} ${child.signalCode}`);
  assert.equal(existsSync(fileURLToPath(saved)), false);
});
