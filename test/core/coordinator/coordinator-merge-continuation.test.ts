import assert from 'node:assert/strict';
import { test, type TestContext } from 'vitest';
import { watchConflicts } from '../../../src/core/repository/pr-repair.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import { callControl } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import { onChange, until, within } from '../../fixtures/within.js';
import { signalControlWrites } from '../../fixtures/coordination.js';
import { repositoryRead } from '../../fixtures/repository.js';
import { head, setup } from '../../fixtures/pr-repair.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { selectionTurn } from '../../fixtures/task-selection.js';

const prefix = 'Witch started this turn because your claimed pull request';
const closed = 'https://github.com/o/r/issues/8';
const other = 'https://github.com/o/r/issues/9';

/** a session claiming pull request #7 with `aliases`, whose closing-issue reads answer `closes` and are counted. */
async function merging(
  t: TestContext,
  aliases: string[],
  closes: () => Promise<string[]> = async () => [closed],
) {
  const s = await setup(t);
  const reads: string[] = [];

  s.c.merges.setRead((url) => {
    reads.push(url);

    return closes();
  });

  const claim = async (references: string[]) => {
    const result = await callControl(await s.x.binding(), {
      kind: 'claim',
      input: {
        reference: s.pullRequest().url,
        summary: 'merge task',
        aliases: references,
      },
    });

    assert.equal(result.kind, 'claimed', JSON.stringify(result));
  };

  if (aliases.length) await claim(aliases);

  const { project } = await s.c.memory.scopePaths(s.cwd);

  /** the checkout's read once its pull request merged, which publishes the merge to this session. */
  const merged = (url = s.pullRequest().url): Repository =>
    repositoryRead({
      commit: head(1),
      pullRequest: {
        ...s.pullRequest({
          url,
          state: 'MERGED',
          mergedAt: '2026-12-03T00:00:00Z',
        }),
        mergeable: undefined,
        checks: undefined,
      },
      pullRequestProject: project,
    });

  const deliver = async (url?: string) => {
    s.x.coordination.updateRepository(merged(url));
    const mergedUrl = url ?? s.pullRequest().url;

    await onChange(
      s.x.coordination.subscribe,
      () =>
        s.x.coordination.events
          .mergeEvents(s.c.snapshot.conversation!.id)
          .some(({ pullRequest }) => pullRequest.url === mergedUrl),
      t.signal,
    );
  };

  const turns = () =>
    s.x.a.inputs.filter(({ prompt }) => prompt.startsWith(prefix));

  /** releases what a release prompt lists, once it names `claimId` and exactly `expected`. */
  const releaseListed = async (
    prompt: string,
    claimId: string,
    expected: string[],
  ) => {
    const [, instruction] = prompt.split(
      `selectively release these exact references from claim ${claimId}: `,
    );

    assert.ok(instruction);
    const [serialized] = instruction.split('. Preserve all other references.');
    assert.ok(serialized);
    const references: unknown = JSON.parse(serialized);
    assert.deepEqual(references, expected);

    const outcome = await callControl(await s.x.binding(), {
      kind: 'release-references',
      claim: claimId,
      references: expected,
    });

    assert.equal(outcome.kind, 'references-released');
  };

  return { ...s, reads, claim, deliver, turns, releaseListed };
}

const backstop = [
  /when its base is the repository's default branch and --ownership reports its repository as owned or member/,
  /--json title,body,mergeCommit,mergedAt/,
  /that is still open and that hasn't been reopened since this pull request merged/,
  /all its commit messages with gh api graphql --paginate over the pull request's commits connection, and the merge commit's message with gh api repos\/<owner>\/<repo>\/commits\/<mergeCommit oid>/,
  /read the change this pull request landed on the default branch: the merge commit's change, or for a rebase merge every commit it landed, ending at the merge commit\. Close the issue only when that change resolves it and the default branch's current tip still resolves it/,
  /skip the comment only when one already cites that merge commit and the change that resolves the issue; otherwise comment citing both\. Either way, confirm the issue closed; if it is still open, recheck immediately before closing it that it hasn't been reopened since this pull request merged, and skip the close if it has/,
  /When its base is another branch, read its title, description and commit messages the same way and name the still-open issues its change resolves; when you still claim and may maintain its parent pull request, and that parent is open with a published head that still resolves them, carry them into the parent's description first, even in a turn that otherwise only releases\. Otherwise report them as pending references that parent's description must carry/,
  /Leave every other mentioned issue unchanged/,
];

test('a merge of a claimed pull request starts one turn while the claim holds other work', async (t) => {
  const s = await merging(t, [closed, other]);
  await s.deliver();
  await until('merge turn', () => s.turns().length === 1);
  await s.idle();
  const [turn] = s.turns();
  assert.equal(turn!.author, 'witch');

  assert.match(
    turn!.prompt,
    /pull request https:\/\/github\.com\/o\/r\/pull\/7 merged feat\/x into main, its branch head at /,
  );

  assert.match(turn!.prompt, /Don't merge pull requests/);

  for (const clause of backstop) assert.match(turn!.prompt, clause);

  assert.ok(
    turn!.prompt.search(/--json title,body,mergeCommit,mergedAt/) <
      turn!.prompt.search(/Continue only work the user already authorized/),
  );

  assert.match(
    turn!.prompt,
    /When that work continues with an open pull request, read its mergeStateStatus with gh pr view <its URL> --json mergeStateStatus and, when it belongs to the repository of this checkout, put this checkout on its branch when safe; for a pull request in another repository, use its own checkout when authorized/,
  );

  assert.match(
    turn!.prompt,
    /Before reporting any pull request as ready, read its mergeStateStatus\. Report it ready only when the read succeeds and shows CLEAN or HAS_HOOKS\. Treat every other state, including BLOCKED, BEHIND, DIRTY and UNKNOWN, and a failed read as unready/,
  );

  assert.doesNotMatch(
    turn!.prompt,
    /\b(?:git merge|git push|merge the base|push the base|merge main)\b/i,
  );

  assert.match(
    turn!.context!,
    /they don't limit work the user already authorized/,
  );

  assert.doesNotMatch(turn!.context!, /authorization to change your task/);

  assert.ok(
    s.c.snapshot.items.some(
      ({ text }) => text === 'Continuing after #7 merged.',
    ),
  );

  const [event] = s.x.coordination.events.mergeEvents(
    s.c.snapshot.conversation!.id,
  );

  assert.deepEqual((await s.record()).mergeTurns, [event!.id]);
  await s.deliver();
  await s.c.send('more work');
  await s.idle();
  assert.equal(s.turns().length, 1, 'a repeated delivery');
  assert.deepEqual(s.reads, [s.pullRequest().url]);
});

test('a merge leaving only the issues it closes starts no turn and is read once, until the claim gains other work', async (t) => {
  const s = await merging(t, [closed]);
  await s.deliver();
  await until('closing-issue read', () => s.reads.length === 1);
  await s.c.send('work');
  await s.idle();
  assert.equal(s.turns().length, 0);
  assert.equal(s.reads.length, 1);
  await s.claim([other]);
  await until('merge turn', () => s.turns().length === 1);
  assert.equal(s.reads.length, 1);
});

for (const held of ['brew', 'unlisted command', 'exited session command'])
  test(`a sole opened PR waits for its ${held} and gets one release turn after merge`, async (t) => {
    const s = await merging(t, []);
    const url = s.pullRequest().url;

    const opened = await callControl(await s.x.binding(), {
      kind: 'claim',
      openedPr: true,
      input: { reference: url, summary: 'opened PR' },
    });

    if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

    const emit = s.x.a.sessions.at(-1)!.options.onEvent;

    const brew = (status: 'running' | 'completed') =>
      emit({
        type: 'command',
        command: {
          id: 'brew',
          description: 'verify PR',
          status,
          startedAt: 0,
        },
      });

    const unlisted = (...commands: { description: string }[]) =>
      emit({ type: 'unlisted-commands', commands });

    if (held === 'brew') brew('running');
    else unlisted({ description: 'verify PR' });

    s.x.a.onSend = async (prompt) => {
      if (!prompt.startsWith(prefix)) return;

      assert.match(
        prompt,
        /Beyond those steps, this turn only releases finished work/,
      );

      assert.doesNotMatch(prompt, /This turn only releases/);

      for (const clause of backstop) assert.match(prompt, clause);

      assert.ok(
        prompt.search(/--json title,body,mergeCommit,mergedAt/) <
          prompt.search(/Beyond those steps/),
      );

      assert.doesNotMatch(
        prompt,
        /mergeStateStatus|BLOCKED|UNKNOWN|CLEAN|put this checkout on its branch/,
      );

      await s.releaseListed(prompt, opened.claim.id, [url]);
    };

    await s.deliver();
    await s.quiet();
    assert.equal(s.turns().length, 0);
    assert.equal((await s.x.query()).ownClaim?.id, opened.claim.id);

    if (held === 'brew') brew('completed');
    else if (held === 'unlisted command') unlisted();
    else {
      await s.x.a.sessions.at(-1)!.session.close();
      emit({ type: 'closed' });
    }

    await until('the release turn', () => s.turns().length > 0);
    await s.quiet();
    assert.equal(s.turns().length, 1);
    assert.equal((await s.x.query()).ownClaim, undefined);
    // an exited session releases over a new connection
    assert.equal(s.x.a.sessions.length, held.startsWith('exited') ? 2 : 1);
    assert.deepEqual(s.reads, []);
  });

test('a side PR closed outside the watcher releases only its exclusive references after clear', async (t) => {
  const s = await merging(t, [closed]);
  const parent = s.pullRequest().url;
  const url = 'https://github.com/Other/Side/pull/20';
  const dedicated = 'task:side';
  const inherited = 'https://github.com/o/r/issues/10';
  const existing = (await s.x.query()).ownClaim!;

  await s.f.registry.claim(
    existing.owner,
    { reference: parent, aliases: [inherited], summary: existing.summary },
    existing.process!,
    Date.now() + 5000,
    async () => {},
  );

  const side = await callControl(await s.x.binding(), {
    kind: 'claim',
    withClaim: parent,
    input: {
      reference: dedicated,
      aliases: [closed, inherited],
      summary: 'side work',
    },
  });

  assert.equal(side.kind, 'claimed');

  const register = async () =>
    callControl(await s.x.binding(), {
      kind: 'claim',
      openedPr: true,
      prWork: dedicated,
      input: { reference: url, summary: 'opened side PR' },
    });

  const opened = await register();

  if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

  const again = await register();

  if (again.kind !== 'claimed') assert.fail(JSON.stringify(again));

  assert.deepEqual(again.claim, opened.claim);
  await s.x.claim(dedicated, 'updated side summary');
  await s.c.clear();
  await s.c.send('Publication handoff');

  assert.match(
    s.x.a.inputs.at(-1)!.context!,
    /Opened PRs held by this conversation: \["https:\/\/github.com\/Other\/Side\/pull\/20"\]/,
  );

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(prefix)) return;

    assert.match(prompt, /This turn only releases finished work/);
    assert.doesNotMatch(prompt, /mergeCommit|Close the issue/);
    await s.releaseListed(prompt, opened.claim.id, [url, dedicated]);
  };

  s.c.merges.setStatus(async (read) => {
    assert.equal(read, url);

    return s.pullRequest({ url: url.toLowerCase(), state: 'CLOSED' });
  });

  s.c.merges.observe();

  await until(
    'the side references were released',
    async () => (await s.x.query()).ownClaim?.references.length === 3,
  );

  await s.idle();

  assert.deepEqual((await s.x.query()).ownClaim?.references, [
    'github:o/r#7',
    'github:o/r#8',
    'github:o/r#10',
  ]);

  assert.equal(s.turns().length, 1);
});

const issueA = 'https://github.com/o/r/issues/11';
const issueB = 'https://github.com/o/r/issues/12';

/** `merging` holding a suggestion of issue A with `alias`, as `--recommend A --alias <alias>` leaves it, in place of its claim. */
async function suggested(t: TestContext, alias = issueB) {
  const s = await merging(t, []);
  signalControlWrites(s.x.coordination);
  const binding = await s.x.binding();

  const released = await callControl(binding, {
    kind: 'release',
    claim: (await s.x.query()).ownClaim!.id,
  });

  assert.equal(released.kind, 'released');
  const selecting = await selectionTurn(orderedCleanup(t.onTestFinished), s.x);
  const { ticket } = await selecting.select();

  const suggestion = await callControl(binding, {
    kind: 'recommend',
    selection: ticket.id,
    input: { reference: issueA, aliases: [alias], summary: 'issue A' },
  });

  assert.equal(suggestion.kind, 'claimed');
  await selecting.finish();

  /** registers pull request `url` for `prWork`, merges it, and resolves with the references its release turn listed and released. */
  const release = async (prWork: string, url = s.pullRequest().url) => {
    const turns = s.turns().length;

    const opened = await callControl(binding, {
      kind: 'claim',
      openedPr: true,
      prWork,
      input: { reference: url, summary: 'opened PR' },
    });

    if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

    let listed: string[] | undefined;

    s.x.a.onSend = async (prompt) => {
      if (!prompt.startsWith(prefix)) return;

      const [, instruction] = prompt.split(
        `selectively release these exact references from claim ${opened.claim.id}: `,
      );

      const [serialized] = instruction!.split(
        '. Preserve all other references.',
      );

      listed = JSON.parse(serialized!) as string[];

      const outcome = await callControl(binding, {
        kind: 'release-references',
        claim: opened.claim.id,
        references: listed,
      });

      assert.equal(outcome.kind, 'references-released');
    };

    await s.deliver(url);

    await onChange(
      s.c.subscribe,
      () =>
        s.c.snapshot.phase === 'idle' &&
        !s.c.snapshot.automatic &&
        s.turns().length === turns + 1,
      t.signal,
    );

    assert.ok(listed);

    return { url, listed: listed.toSorted() };
  };

  return { ...s, release };
}

test('a merge releases the aliases of the suggestion its pull request finishes', async (t) => {
  const s = await suggested(t);
  const { url, listed } = await s.release(issueA);
  assert.deepEqual(listed, [issueA, issueB, url].toSorted());
  assert.equal((await s.x.query()).ownClaim, undefined);
});

test('a merge releases a task alias of the suggestion in the form a release accepts', async (t) => {
  const s = await suggested(t, 'task:Notes');
  const { url, listed } = await s.release(issueA);
  assert.deepEqual(listed, [issueA, 'task:notes', url].toSorted());
  assert.equal((await s.x.query()).ownClaim, undefined);
});

test('a suggestion promoted through its alias still finishes with a pull request for its task', async (t) => {
  const s = await suggested(t);
  assert.equal((await s.x.claim(issueB, 'issue A')).kind, 'claimed');
  const { url, listed } = await s.release(issueA);
  assert.deepEqual(listed, [issueA, issueB, url].toSorted());
  assert.equal((await s.x.query()).ownClaim, undefined);
});

test("separate work claimed beside a suggestion releases none of the suggestion's references, which finish with the suggestion's own pull request", async (t) => {
  const s = await suggested(t);

  const side = await callControl(await s.x.binding(), {
    kind: 'claim',
    withClaim: issueA,
    input: { reference: 'task:side', summary: 'side work' },
  });

  assert.equal(side.kind, 'claimed');
  const { url, listed } = await s.release('task:side');
  assert.deepEqual(listed, ['task:side', url].toSorted());

  assert.deepEqual((await s.x.query()).ownClaim?.references, [
    'github:o/r#11',
    'github:o/r#12',
  ]);

  const own = await s.release(issueA, 'https://github.com/o/r/pull/30');
  assert.deepEqual(own.listed, [issueA, issueB, own.url].toSorted());
  assert.equal((await s.x.query()).ownClaim, undefined);
});

test('a merge of an unclaimed pull request starts no turn', async (t) => {
  const s = await merging(t, []);

  const released = await callControl(await s.x.binding(), {
    kind: 'release',
    claim: s.x.coordination.snapshot.ownClaim!.id,
  });

  assert.equal(released.kind, 'released');
  await s.x.claim(other, 'other work');
  await s.deliver();
  await s.c.send('work');
  await s.idle();
  assert.equal(s.turns().length, 0);
  assert.deepEqual(s.reads, []);
});

test('a merge on another GitHub host starts no turn for the claimed pull request of the same number', async (t) => {
  const s = await merging(t, [other]);
  await s.deliver('https://github.example/o/r/pull/7');
  await s.c.send('work');
  await s.quiet();
  assert.equal(s.turns().length, 0);
  assert.deepEqual(s.reads, []);
});

test('a repair ignores a failed pull request on another GitHub host', async (t) => {
  const s = await merging(t, []);
  const url = 'https://github.example/o/r/pull/7';

  s.observe(
    s.read({
      url,
      mergeable: 'MERGEABLE',
      checks: 'failing',
      failed: [{ name: 'verify' }],
    }),
  );

  assert.equal(s.c.repair.ready(), false);
  await s.c.send('work');
  await s.idle();
  assert.equal(s.repairs().length, 0);
});

test('a merge turn waits for the running and queued user turns', async (t) => {
  const s = await merging(t, [other]);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  const first = s.c.send('long user turn');
  await within(gate.entered, 5000, 'user turn');
  // a refused steer leaves the prompt queued for a turn of its own
  s.x.a.refuseSteer = true;
  await s.c.send('queued user turn');
  await s.deliver();
  gate.open();
  s.x.a.gate = undefined;
  await first;
  s.x.a.refuseSteer = false;
  await until('merge turn', () => s.turns().length === 1);

  assert.deepEqual(
    s.x.a.inputs.map(({ prompt }) =>
      prompt.startsWith(prefix) ? 'merge' : prompt,
    ),
    ['long user turn', 'queued user turn', 'merge'],
  );
});

test('a prompt sent during a merge turn steers into it', async (t) => {
  const s = await merging(t, [other]);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  await s.deliver();
  await within(gate.entered, 5000, 'merge turn');
  await s.c.send('sent during the merge turn');
  assert.deepEqual(s.c.snapshot.queue, []);
  assert.deepEqual(s.x.a.steers, ['sent during the merge turn']);
  gate.open();
  s.x.a.gate = undefined;
  await s.idle();

  assert.ok(
    !s.x.a.inputs.some(({ prompt }) => prompt === 'sent during the merge turn'),
  );

  assert.equal(s.turns().length, 1);
});

test('a stop holds a ready merge turn until the next prompt', async (t) => {
  const s = await merging(t, [other]);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  const running = s.c.send('stopped user turn');
  await within(gate.entered, 5000, 'user turn');
  await s.deliver();
  await until('closing-issue read', () => s.reads.length === 1);
  await s.c.interrupt();
  gate.open();
  s.x.a.gate = undefined;
  await running;
  await s.idle();
  assert.equal(s.c.merges.ready(), true);
  assert.equal(s.turns().length, 0);
  await s.c.send('next prompt');
  await until('merge turn', () => s.turns().length === 1);
});

test('a failed closing-issue read declines the merge with a notice until the next prompt', async (t) => {
  let fail = true;

  const s = await merging(t, [other], async () => {
    if (fail) throw new Error('gh is unavailable');

    return [];
  });

  await s.deliver();

  await until('decline notice', () =>
    s
      .notices()
      .includes(
        "Witch didn't continue the work after #7 merged, since it couldn't read the issues #7 closes: gh is unavailable",
      ),
  );

  await s.idle();
  assert.equal(s.reads.length, 1);
  assert.equal(s.turns().length, 0);
  fail = false;
  await s.c.send('retry');
  await until('merge turn', () => s.turns().length === 1);
  assert.equal(s.reads.length, 2);
});

test('a merge that became ready behind a question runs once the question is declined', async (t) => {
  const s = await merging(t, [other]);
  await s.c.send('open the session');
  await s.idle();

  s.x.a.sessions.at(-1)!.options.onEvent({
    type: 'request',
    request: {
      id: 'question',
      kind: 'question',
      title: 'Choose target',
      detail: '',
      questions: [{ id: 'target', title: 'Which target?', options: ['A'] }],
      replyAsPrompt: true,
    },
  });

  const listeners = new Set<() => void>();

  const stop = watchConflicts(
    {
      snapshot: undefined,
      subscribe: (listener) => {
        listeners.add(listener);

        return () => listeners.delete(listener);
      },
      refreshPullRequest: () => {},
      pullRequestReadAt: 0,
      readPullRequest: async () => {},
    },
    s.c,
  );

  t.onTestFinished(stop);
  await s.deliver();
  await until('merge ready', () => s.c.merges.ready());
  assert.equal(s.turns().length, 0);
  await s.c.respond('question', { decision: 'decline' });
  await until('merge turn', () => s.turns().length === 1);
});

test('a stop on the automatic flag keeps a merge turn from starting until the next prompt', async (t) => {
  const s = await merging(t, [other]);
  let stopped = false;

  s.c.subscribe(() => {
    if (s.c.snapshot.automatic && !stopped) {
      stopped = true;
      void s.c.interrupt();
    }
  });

  await s.deliver();
  await until('the stop', () => stopped);
  await s.idle();
  assert.equal(s.turns().length, 0);
  assert.deepEqual((await s.record()).mergeTurns ?? [], []);
  await s.c.send('next prompt');
  await until('merge turn', () => s.turns().length === 1);
});

test("a closing-issue read that fails after a conversation switch leaves the new conversation's transcript alone", async (t) => {
  const pending = Promise.withResolvers<string[]>();
  const s = await merging(t, [other], () => pending.promise);
  await s.deliver();
  await until('closing-issue read', () => s.reads.length === 1);
  await s.c.newConversation('a');
  pending.reject(new Error('gh is unavailable'));
  await pending.promise.catch(() => {});
  await s.c.send('work');
  await s.idle();

  assert.ok(
    !s.notices().some((text) => text.startsWith("Witch didn't continue")),
  );
});
