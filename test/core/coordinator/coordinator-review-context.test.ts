import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import * as checks from '../../../src/core/review/review-checks.js';
import { reviewInput } from '../../../src/core/review/review-continuation.js';
import * as files from '../../../src/persistence/open-file.js';
import * as submission from '../../../src/persistence/submission.js';
import { callControl } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  close,
  fixture as codexFixture,
} from '../../fixtures/codex-adapter.js';
import { git, unitCoordinationFixture } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import {
  claudeRoute,
  followUps,
  harness,
  reported,
  requesting,
  requestAndContinue,
  resolved,
  settled,
  target,
} from '../../fixtures/review-harness.js';

const outsideGit: typeof unitCoordinationFixture = async (...args) => {
  const fixture = await unitCoordinationFixture(...args);
  await rename(join(fixture.root, 'A/.git'), join(fixture.root, 'metadata'));

  return fixture;
};

async function commitFile(cwd: string, file: string) {
  await git('-C', cwd, 'add', file);

  await git(
    '-C',
    cwd,
    '-c',
    'user.name=f',
    '-c',
    'user.email=f@example.invalid',
    'commit',
    '-qm',
    `add ${file}`,
  );
}

test.for([
  'listed file',
  'ignored link',
  'ignored citation',
  'outside Git',
] as const)(
  'a queued change stops mechanical correction before it edits the target (%s)',
  async (kind, t) => {
    const plan =
      kind === 'ignored citation'
        ? 'See `guide.md:5`.\n'
        : 'Open [the guide](guide.md).\n';

    const h = await harness(
      t,
      { plan },
      kind === 'outside Git' ? outsideGit : undefined,
    );

    const guide = join(h.cwd, 'guide.md');

    if (kind === 'ignored link' || kind === 'ignored citation')
      await writeFile(join(h.cwd, '.gitignore'), 'guide.md\n');

    await writeFile(guide, 'a\nb\nc\nd\ne\n');
    h.corrections.push(() => h.setLines({ 1: 'removed reference' }));

    await requestAndContinue(h, undefined, () =>
      kind === 'ignored citation' ? writeFile(guide, 'short\n') : unlink(guide),
    );

    assert.match(reported(h), /working tree changed.*fresh review/);
    assert.equal(h.correctionInputs().length, 0);
    assert.equal(h.rounds.length, 0);
    assert.equal(await readFile(join(h.cwd, 'plan.md'), 'utf8'), plan);
  },
);

test('a replacement with identical text cannot receive a mechanical correction for the old file', async (t) => {
  const plan = 'Read [guide](missing.md).\n';
  const h = await harness(t, { plan });
  const check = checks.checkTargets;
  const replacement = join(h.cwd, 'replacement');

  vi.spyOn(checks, 'checkTargets').mockImplementationOnce(async (...args) => {
    const failures = await check(...args);
    assert.equal(failures.length, 1);
    await writeFile(replacement, plan);
    await rename(replacement, join(h.cwd, 'plan.md'));

    return failures;
  });

  await requestAndContinue(h);
  assert.equal(h.correctionInputs().length, 0);
  assert.equal(h.rounds.length, 0);
  assert.match(reported(h), /working tree changed.*fresh review/);
});

test('staging rechecks context after a mechanical correction', async (t) => {
  const h = await harness(t, { plan: 'Read [guide](missing.md).\n' });
  const helper = join(h.cwd, 'helper');
  await writeFile(helper, 'original');
  h.corrections.push(() => h.setLines({ 1: 'corrected' }));
  const route = h.coordination.router!;

  h.coordination.router = async (...args) => {
    await writeFile(helper, 'changed during routing');

    return route(...args);
  };

  await requestAndContinue(h);
  assert.equal(h.correctionInputs().length, 1);
  assert.equal(h.rounds.length, 0);
  assert.match(reported(h), /working tree changed.*fresh review/);
});

test.for(['requested', 'typed', 'deferred'] as const)(
  'a helper changed after staging stops the findings correction (%s)',
  async (kind, t) => {
    const h = await harness(t);
    const helper = join(h.cwd, 'helper');
    const pass = kind === 'deferred' ? 2 : 1;
    await writeFile(helper, 'before');

    h.state.during = async () => {
      if (h.rounds.length !== pass) return;

      const staged = join(h.rounds.at(-1)!.cwd, 'helper');
      assert.equal(await readFile(staged, 'utf8'), 'before');
      await writeFile(helper, 'after');
    };

    h.state.outcome = (round, { runtime }) => {
      if (round === 2) return resolved('corrected');

      if (runtime !== 'claude') return {};

      const findings = [{ line: 5, blocking: false }];

      if (kind === 'deferred') findings.push({ line: 3, blocking: true });

      return { findings };
    };

    if (kind === 'deferred')
      h.corrections.push(() => h.setLines({ 3: 'fixed' }));

    h.corrections.push(() => h.setLines({ 5: 'stale edit' }));
    const changed = /working tree changed.*fresh review/;

    if (kind === 'typed') {
      assert.equal(await h.coordinator.review('plan.md'), false);
      assert.match(h.notice('Review stopped:')!, changed);
    } else {
      await requestAndContinue(h);
      assert.match(reported(h), changed);
    }

    assert.equal(h.rounds.length, pass);
    assert.equal(h.correctionInputs().length, pass - 1);
    assert.equal((await h.lines())[4], target[4]);
  },
);

function changeDuringSave(helper: string) {
  const prepare = submission.prepareSubmission;

  vi.spyOn(submission, 'prepareSubmission').mockImplementationOnce(
    async (...args) => {
      const publish = await prepare(...args);
      await writeFile(helper, 'changed during placement');

      return publish;
    },
  );
}

test.for(['mechanical', 'findings'] as const)(
  'a helper changed during native setup stops the %s correction before dispatch',
  async (kind, t) => {
    const plan =
      kind === 'mechanical' ? '[missing](missing.md)\n' : target.join('\n');

    const h = await harness(t, { plan });
    const helper = join(h.cwd, 'helper');
    await writeFile(helper, 'original');

    if (kind === 'mechanical') {
      const session = h.claude.sessions.at(-1)!.session;
      const send = session.send.bind(session);

      session.send = async (prompt, options) => {
        if (options?.purpose === 'review-correction')
          await writeFile(helper, 'changed during setup');

        return send(prompt, options);
      };
    } else {
      h.state.during = async () => {
        h.coordinator.snapshot.conversation!.sessions.claude!.nextTurnChoice =
          'correction';

        changeDuringSave(helper);
      };

      h.state.outcome = () => ({ findings: [{ line: 5, blocking: false }] });
    }

    await requestAndContinue(h);
    assert.match(reported(h), /working tree changed.*fresh review/);
    assert.equal(h.correctionInputs().length, 0);
    assert.equal(await readFile(join(h.cwd, 'plan.md'), 'utf8'), plan);
  },
);

test.for(['identical replacement', 'newly resolved link'] as const)(
  'a patch review withholds a mechanical correction after a change during native setup (%s)',
  async (change, t) => {
    const plan = 'Read [guide](missing.md).\n';
    const h = await harness(t, { plan });
    await commitFile(h.cwd, 'plan.md');
    const patch = await git('-C', h.cwd, 'show', '--format=', 'HEAD');
    const file = join(h.cwd, 'plan.md');
    const session = h.claude.sessions.at(-1)!.session;
    const send = session.send.bind(session);
    let changed = false;

    session.send = async (prompt, options) => {
      if (options?.purpose === 'review-correction') {
        if (change === 'identical replacement') {
          const replacement = join(h.cwd, 'replacement');
          await writeFile(replacement, plan);
          await rename(replacement, file);
        } else await writeFile(join(h.cwd, 'missing.md'), 'Guide.\n');

        changed = true;
      }

      return send(prompt, options);
    };

    h.corrections.push(() => h.setLines({ 1: 'Removed the broken link.' }));
    await requestAndContinue(h, patch.stdout);
    assert.ok(changed);
    assert.equal(h.correctionInputs().length, 0);
    assert.equal(h.rounds.length, 0);
    assert.equal(await readFile(file, 'utf8'), plan);
    assert.match(reported(h), /working tree changed.*fresh review/);
  },
);

test.for(['before context', 'after context'] as const)(
  'a correction that goes stale %s stops before the next Codex write',
  async (whenStale) => {
    let fresh = true;
    const writes: string[] = [];

    const { session, cwd } = await codexFixture(undefined, {
      mode: 'context-start-error',
      onClient({ method }) {
        if (method === 'thread/inject_items') {
          writes.push(method);
          fresh = false;
        }

        if (method === 'turn/start') writes.push(method);
      },
    });

    try {
      const input = reviewInput(
        { text: 'findings', check: async () => fresh },
        async () => true,
      );

      const result = await session.send('Correct', {
        ...input,
        purpose: 'review-correction',
        context: 'moved conversation',
        canStart: () => {
          fresh = whenStale !== 'before context';

          return true;
        },
      });

      assert.equal(result.inputUnsent, true);
      assert.equal(result.familiarReportDelivery, 'unread');

      assert.deepEqual(
        writes,
        whenStale === 'before context' ? [] : ['thread/inject_items'],
      );
    } finally {
      await close(session, cwd);
    }
  },
);

test.for(['unchanged', 'helper changed', 'target mode changed'] as const)(
  'a held report checks the staged files on its destination turn (%s)',
  async (state, t) => {
    const h = await harness(t);
    const helper = join(h.cwd, 'helper');
    const plan = join(h.cwd, 'plan.md');
    await chmod(plan, 0o755);
    await writeFile(helper, 'original');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.state.routes = () => [claudeRoute];
    h.state.during = async () => entered.resolve();
    h.state.hold = release.promise;
    const reviewing = h.coordinator.review('plan.md');

    try {
      await entered.promise;
      await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
      assert.equal(await reviewing, false);
      const { name, reportFile } = h.rounds[0]!.reviewers[0]!;
      await h.coordinator.interrupt();
      release.resolve();

      await when(h.coordinator, () =>
        h.notices().includes(`File review received from ${name}`),
      );

      h.coordinator.snapshot.conversation!.sessions.codex!.nextTurnChoice =
        'next';

      if (state === 'helper changed') changeDuringSave(helper);

      if (state === 'target mode changed') await chmod(plan, 0o644);

      await h.coordinator.send('Next');
      await settled(h);
      const input = h.codex.inputs.find(({ prompt }) => prompt === 'Next');
      assert.ok(input);

      if (state === 'unchanged') {
        assert.ok(input.familiarReports?.[0]?.includes(name));

        return;
      }

      assert.equal(input.familiarReports, undefined);
      const historical = `Review stopped: ${name} has a report from before the working tree changed · report ${reportFile}`;
      assert.ok(h.notices().includes(historical));
    } finally {
      release.resolve();
      await reviewing;
    }
  },
);

test.for(['listed', 'ignored'] as const)(
  'a mode-only change to a %s target stops settlement without findings',
  async (kind, t) => {
    const h = await harness(t);
    const plan = join(h.cwd, 'plan.md');

    if (kind === 'ignored')
      await writeFile(join(h.cwd, '.gitignore'), 'plan.md\n');

    await chmod(plan, 0o755);

    h.state.during = async () => {
      const copy = join(h.rounds[0]!.cwd, 'plan.md');

      if (kind === 'listed')
        assert.equal((await stat(copy)).mode & 0o100, 0o100);
      else assert.equal(existsSync(copy), false);

      await chmod(plan, 0o644);
    };

    await requestAndContinue(h);
    assert.equal(h.rounds.length, 1);
    assert.match(reported(h), /working tree changed.*fresh review/);
    assert.doesNotMatch(followUps(h)[0]!.prompt, /SHA-256/);
  },
);

test.for(['listed', 'ignored'] as const)(
  'settlement rechecks a removed %s link destination after a round without findings',
  async (kind, t) => {
    const h = await harness(t, {
      plan: 'Open [the guide](guide.md).\n',
    });

    if (kind === 'ignored')
      await writeFile(join(h.cwd, '.gitignore'), 'guide.md\n');

    const guide = join(h.cwd, 'guide.md');
    await writeFile(guide, 'A guide.\n');
    h.state.during = () => unlink(guide);
    await requestAndContinue(h);
    assert.equal(h.rounds.length, 1);
    assert.equal(h.correctionReports().length, 0);

    if (kind === 'ignored')
      assert.match(reported(h), /1 mechanical failure remains/);
    else assert.match(reported(h), /working tree changed.*fresh review/);
  },
);

test('a change outside the targets during the final correction blocks settlement', async (t) => {
  const h = await harness(t);
  const helper = join(h.cwd, 'caller.ts');
  await writeFile(helper, 'original');

  h.state.outcome = (_, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 5, blocking: false }] } : {};

  h.corrections.push(async () => {
    await h.setLines({ 5: 'corrected' });
    await writeFile(helper, 'changed');
  });

  await requestAndContinue(h);
  assert.equal(h.correctionInputs().length, 1);
  assert.match(reported(h), /working tree changed.*fresh review/);
  assert.doesNotMatch(followUps(h)[0]!.prompt, /SHA-256/);
});

test('a removed file present only in history stays out of the copy and reviewer access', async (t) => {
  const h = await harness(t);
  const privateFile = join(h.cwd, 'removed.txt');
  await writeFile(privateFile, 'synthetic history marker');
  await commitFile(h.cwd, 'removed.txt');
  await writeFile(join(h.cwd, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(h.cwd, 'ignored.txt'), 'ignored');
  await unlink(privateFile);

  assert.match(
    (await git('-C', h.cwd, 'log', '-p')).stdout,
    /synthetic history marker/,
  );

  h.state.during = async () => {
    const { cwd, reviewers, brief } = h.rounds[0]!;
    assert.doesNotMatch(brief, /synthetic history marker/);
    assert.equal(existsSync(join(cwd, 'removed.txt')), false);
    assert.equal(existsSync(join(cwd, 'ignored.txt')), false);
    assert.equal(existsSync(join(cwd, '.git')), false);

    for (const { command } of reviewers) {
      assert.ok(command.includes(`--review-deny '${h.cwd}'`));
      assert.ok(command.includes(`--review-deny '${join(h.cwd, '.git')}'`));
    }
  };

  await requestAndContinue(h);
  assert.match(reported(h), /settled: round 1/);
});

test('a named file in Git metadata cannot enter the brief through a link or its real path', async (t) => {
  const h = await harness(t);
  await symlink('.git/HEAD', join(h.cwd, 'alias'));

  for (const name of ['alias', '.git/HEAD'])
    assert.equal(await h.coordinator.review(name), false);

  assert.equal(h.actions.length, 0);

  assert.equal(
    h.notices().filter((line) => line.includes('outside Git metadata')).length,
    2,
  );
});

test.for([
  ['read', 'in Git'],
  ['write', 'in Git'],
  ['read', 'outside Git'],
  ['write', 'outside Git'],
] as const)(
  'a queued shell %s to a context file runs before review %s',
  async ([action, location], t) => {
    const h = await harness(
      t,
      {},
      location === 'outside Git' ? outsideGit : undefined,
    );

    await mkdir(join(h.cwd, '.hidden'));
    const path = '.hidden/helper';
    const helper = join(h.cwd, path);
    await writeFile(helper, 'before');
    const session = h.claude.sessions.at(-1)!.session;
    const shell = session.shell.bind(session);

    const command =
      action === 'read' ? `cat ${path}` : `printf after > ${path}`;

    h.state.during = async () => {
      const { cwd, reviewers, brief } = h.rounds[0]!;
      assert.notEqual(cwd, h.cwd);
      assert.equal(await readFile(join(cwd, path), 'utf8'), 'before');

      assert.equal(
        brief.includes('non-ignored untracked'),
        location === 'in Git',
      );

      for (const { command } of reviewers)
        assert.ok(command.includes(`--review-deny '${h.cwd}'`));
    };

    session.shell = (cmd, onWrite, canDispatch) =>
      shell(
        cmd,
        () => {
          onWrite?.();
          const result = spawnSync('/bin/sh', ['-c', cmd], { cwd: h.cwd });
          assert.equal(result.status, 0);
        },
        canDispatch,
      );

    h.claude.refuseSteer = true;

    await requestAndContinue(h, undefined, () =>
      h.coordinator.send('!' + command),
    );

    assert.deepEqual(h.claude.shells, [command]);

    assert.equal(
      await readFile(helper, 'utf8'),
      action === 'read' ? 'before' : 'after',
    );

    if (action === 'read') {
      assert.equal(h.rounds.length, 1);
      assert.match(reported(h), /settled: round 1/);
    } else {
      assert.equal(h.rounds.length, 0);
      assert.match(reported(h), /working tree changed.*request a fresh review/);
      assert.doesNotMatch(followUps(h)[0]!.prompt, /spell review/);
    }
  },
);

test.for(['removed', 'invalid UTF-8'] as const)(
  'a target that is %s after admission requires fresh screening',
  async (kind, t) => {
    const { h, gate } = await requesting(t, 'plan.md');
    const file = join(h.cwd, 'plan.md');

    if (kind === 'removed') await unlink(file);
    else await writeFile(file, Buffer.from([0xff]));

    gate.open();
    await when(h.coordinator, () => followUps(h).length > 0);
    await settled(h);
    assert.equal(h.rounds.length, 0);
    assert.match(reported(h), /working tree changed.*request a fresh review/);
  },
);

test('the working-tree copy has the target snapshot even if routing overwrites the target', async (t) => {
  const h = await harness(t);
  const file = join(h.cwd, 'plan.md');
  const expected = await readFile(file, 'utf8');
  const route = h.coordination.router!;

  h.coordination.router = async (...args) => {
    await writeFile(file, 'changed during dispatch');

    return route(...args);
  };

  h.state.during = async () => {
    const { cwd, brief } = h.rounds[0]!;
    assert.equal(await readFile(join(cwd, 'plan.md'), 'utf8'), expected);
    assert.ok(brief.includes(expected));
  };

  await requestAndContinue(h);
  assert.match(reported(h), /targets changed while reviewers read them/);
});

function blockLineFive(h: Awaited<ReturnType<typeof harness>>) {
  h.state.outcome = (round, { runtime }) =>
    round === 2
      ? resolved('fixed')
      : runtime === 'claude'
        ? { findings: [{ line: 5, blocking: true }] }
        : {};
}

test.for(['mechanical', 'discovery'] as const)(
  'a %s correction that makes a target executable stops before the next round',
  async (stage, t) => {
    const mechanical = stage === 'mechanical';

    const h = await harness(
      t,
      mechanical ? { plan: 'Read [guide](missing.md).\n' } : {},
    );

    const plan = join(h.cwd, 'plan.md');
    await chmod(plan, 0o644);

    if (!mechanical) blockLineFive(h);

    h.corrections.push(async () => {
      await h.setLines({ [mechanical ? 1 : 5]: 'fixed' });
      await chmod(plan, 0o755);
    });

    await requestAndContinue(h);
    assert.equal(h.correctionInputs().length, 1);
    assert.equal(h.rounds.length, mechanical ? 0 : 1);
    const report = reported(h);
    assert.match(report, /changed a target’s file mode.*reports in /);
    assert.equal(/Discovery blockers/.test(report), !mechanical);
    assert.doesNotMatch(followUps(h)[0]!.prompt, /SHA-256/);
  },
);

test('a mechanical correction before verification that makes a target executable keeps the discovery blockers', async (t) => {
  const h = await harness(t);
  const plan = join(h.cwd, 'plan.md');
  await chmod(plan, 0o644);
  blockLineFive(h);

  h.corrections.push(
    () => h.setLines({ 5: '[guide](missing.md)' }),
    async () => {
      await h.setLines({ 5: 'fixed' });
      await chmod(plan, 0o755);
    },
  );

  await requestAndContinue(h);
  assert.equal(h.correctionInputs().length, 2);
  assert.equal(h.rounds.length, 1);
  const report = reported(h);
  assert.match(report, /changed a target’s file mode/);
  assert.equal(report.match(/Discovery blockers/g)?.length, 1);
});

test('a blocker correction that only changes a target mode stops as unapplied', async (t) => {
  const h = await harness(t);
  const plan = join(h.cwd, 'plan.md');
  await chmod(plan, 0o644);
  blockLineFive(h);
  h.corrections.push(() => chmod(plan, 0o755));
  await requestAndContinue(h);
  assert.match(reported(h), /the blockers were not applied/);
});

test('mechanical corrections and verification use the corrected file named through a link', async (t) => {
  const h = await harness(t, {
    plan: ['[missing](missing.md)', ...target.slice(1)].join('\n') + '\n',
  });

  const file = join(h.cwd, 'plan.md');
  await rename(file, join(h.cwd, 'actual.md'));
  await symlink('actual.md', file);

  h.corrections.push(
    () => h.setLines({ 1: 'corrected link' }),
    () => h.setLines({ 5: 'fixed' }),
  );

  blockLineFive(h);
  const seen: string[] = [];

  h.state.during = async () => {
    const { cwd, brief } = h.rounds.at(-1)!;
    const text = await readFile(join(cwd, 'actual.md'), 'utf8');
    assert.equal(existsSync(join(cwd, 'plan.md')), false);
    assert.ok(brief.includes(text));
    seen.push(text);
  };

  await requestAndContinue(h);
  assert.match(reported(h), /settled: round 2/);
  assert.match(seen[0]!, /^corrected link\n/);
  assert.match(seen[1]!, /^fixed$/m);
});

test('a user shell command sent during correction waits for verification', async (t) => {
  const { h, gate: work } = await requesting(t, 'plan.md');
  h.claude.refuseSteer = false;
  h.claude.replied = true;
  const gate = new TurnGate();
  h.claude.gate = gate;
  blockLineFive(h);
  h.corrections.push(() => h.setLines({ 5: 'fixed' }));
  h.state.during = async () => assert.deepEqual(h.claude.shells, []);
  work.open();
  await gate.entered;
  await h.coordinator.send('!pwd');
  assert.deepEqual(h.coordinator.snapshot.queue, ['!pwd']);
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.match(reported(h), /settled: round 2/);
  assert.deepEqual(h.claude.shells, ['pwd']);
});

test.for(['standalone', 'steered'] as const)(
  'admission refuses an active %s shell command',
  async (kind, t) => {
    const h = await harness(t);
    const binding = await h.binding();
    const gate = new TurnGate();
    h.claude.gate = gate;
    h.claude.replied = kind === 'steered';
    const work = h.coordinator.send(kind === 'standalone' ? '!pwd' : 'work');
    await gate.entered;
    const { session, options } = h.claude.sessions.at(-1)!;

    if (kind === 'standalone')
      options.onEvent({ type: 'running', running: true });
    else await h.coordinator.send('!pwd');

    assert.deepEqual(h.claude.shells, ['pwd']);
    Object.defineProperty(session, 'shellRunning', { value: true });

    const reply = await callControl(binding, {
      kind: 'review',
      files: 'plan.md',
    });

    if (kind === 'standalone')
      options.onEvent({ type: 'running', running: false, run: 'completed' });

    gate.open();
    await work;
    assert.equal(reply.kind, 'error');

    assert.match(
      reply.kind === 'error' ? reply.message : '',
      /Wait for the running ! command.*screen.*again/,
    );

    assert.equal(h.rounds.length, 0);
  },
);

test('a staging directory inside the checkout stops the pass before routing', async (t) => {
  const h = await harness(t);
  const staging = join(h.f.root, 'staging-0');
  const denied = join(h.cwd, 'stage');
  await mkdir(denied);
  await rename(staging, staging + '-unused');
  await symlink(denied, staging);
  await requestAndContinue(h);
  assert.equal(h.actions.length, 0);
  assert.match(reported(h), /staging directory is inside/);

  assert.match(
    followUps(h)[0]!.prompt,
    /could not stage the working-tree copy/,
  );
});

test.for(['deleted', 'replaced by a link', 'unchanged'] as const)(
  'an open failure requires fresh screening only when the context file changed (%s)',
  async (kind, t) => {
    const h = await harness(t);
    const helper = join(h.cwd, 'helper');
    await writeFile(helper, 'original');
    const open = files.openWithoutSymlinks;

    vi.spyOn(files, 'openWithoutSymlinks').mockImplementation(
      async (file, ...args) => {
        if (file === helper) {
          if (kind === 'unchanged') throw new Error('fixture open refused');

          await unlink(file);

          if (kind === 'replaced by a link') await symlink('plan.md', file);
        }

        return open(file, ...args);
      },
    );

    await requestAndContinue(h);
    assert.equal(h.rounds.length, 0);
    const { prompt } = followUps(h)[0]!;

    if (kind === 'unchanged') {
      assert.match(reported(h), /fixture open refused/);
      assert.match(prompt, /could not stage the working-tree copy/);
    } else {
      assert.match(reported(h), /working tree changed.*fresh review/);
      assert.doesNotMatch(prompt, /spell review/);
    }
  },
);

test.for(['large', 'plan.md'])(
  'an over-budget copy stops before routing and requires screening the spell inputs (%s)',
  async (name, t) => {
    const h = await harness(t);
    const file = join(h.cwd, name);
    await writeFile(file, '');
    await truncate(file, 256 * 1024 * 1024 + 1);
    const open = files.openWithoutSymlinks;

    vi.spyOn(files, 'openWithoutSymlinks').mockImplementation(
      async (path, ...args) => {
        const handle = await open(path, ...args);

        if (path === file) {
          const unexpected = async () =>
            assert.fail('oversized target read before refusal');

          vi.spyOn(handle, 'readFile').mockImplementation(unexpected);
          vi.spyOn(handle, 'read').mockImplementation(unexpected);
        }

        return handle;
      },
    );

    await requestAndContinue(h);
    assert.equal(h.actions.length, 0);
    assert.equal(h.rounds.length, 0);
    assert.match(reported(h), /256 MiB/);

    assert.match(
      followUps(h)[0]!.prompt,
      /could not stage the working-tree copy.*exact-change spell review.*only if the push review rule explicitly covers this staging failure.*Otherwise report the refusal and leave the push blocked.*Screen everything the spell would receive, including removed lines.*Leave the push blocked/,
    );
  },
);

test('a typed review outside Git still reads the conversation directory', async (t) => {
  const h = await harness(t, {}, outsideGit);
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(h.rounds[0]!.cwd, h.cwd);
});
