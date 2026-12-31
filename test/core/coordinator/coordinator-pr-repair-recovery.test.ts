import assert from 'node:assert/strict';
import { mkdir, rename, rmdir, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { completeConflictRepair } from '../../../src/core/repository/pr-repair.js';
import { callControl } from '../../../src/persistence/control.js';
import { DeadlineExpired } from '../../../src/persistence/coordination.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { git } from '../../fixtures/coordination.js';
import { identity } from '../../fixtures/git.js';
import { setup } from '../../fixtures/pr-repair.js';
import { repositoryRead } from '../../fixtures/repository.js';

for (const mode of [
  'recover',
  'pending recovery at reopen',
  'written recovery at reopen',
  'published head moves at input',
  'detached at input',
  'mergeability unknown at input',
  'runtime refuses after write',
  'released',
  'reserved',
  'unrelated',
  'saved corrections',
  'moved since saved',
  'saved foreign merge',
  'saved merge off the base',
  'saved off the published head',
  'saved commit before the merge',
  'saved second base merge',
  'saved octopus merge',
  'saved elsewhere',
  'replacement tree',
  'untracked',
  'merging',
  'bisecting',
  'clean submodule',
  'dirty submodule',
  'reverting submodule',
  'reverting',
  'hidden edits',
  'interrupted admission',
  'refused before input',
  'dirty before input',
  'rollback timed out',
  'rollback still pending at restart',
  'claim lock close failed',
  'revoked before input',
  'late merge',
  'other opening branch',
  'nested launch',
] as const)
  test(`reopening a saved conflict repair with ${mode}`, async (t) => {
    const s = await setup(t);
    const g = (...args: string[]) => git('-C', s.cwd, ...args);
    const head = async () => (await g('rev-parse', 'HEAD')).stdout.trim();

    const commit = (message: string) =>
      g(...identity, 'commit', '--allow-empty', '-m', message);

    const hasSubmodule = mode.endsWith('submodule');
    await writeFile(join(s.cwd, 'tracked.txt'), 'original');
    await g('add', 'tracked.txt');
    await commit('common');
    await g('branch', 'repair-base');
    await commit('published work');
    const published = await head();
    await g('switch', 'repair-base');
    let child: string | undefined;

    if (hasSubmodule) {
      const name = mode === 'dirty submodule' ? '\ufeffmodule' : 'module ';
      child = join(s.cwd, name);
      await mkdir(child);
      await git('-C', child, 'init');
      await writeFile(join(child, 'original.txt'), 'original');
      await git('-C', child, 'add', 'original.txt');
      await git('-C', child, ...identity, 'commit', '-m', 'submodule');

      const childHead = (
        await git('-C', child, 'rev-parse', 'HEAD')
      ).stdout.trim();

      await g(
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${childHead},${name}`,
      );
    }

    await commit('base work');
    const base = await head();

    const later =
      mode === 'saved second base merge' || mode === 'saved octopus merge';

    if (later) await commit('later base work');

    const bases = [base, ...(later ? [await head()] : [])];
    await g('switch', 'feat/x');

    if (mode === 'saved off the published head')
      await g('reset', '--hard', 'repair-base~1');

    if (mode === 'saved commit before the merge') await commit('earlier work');

    if (mode === 'saved merge off the base') {
      await g('switch', '-c', 'foreign', 'repair-base~1');
      await commit('foreign work');
      await g('switch', 'feat/x');
      await g(...identity, 'merge', '--no-ff', 'foreign');
    }

    await g(...identity, 'merge', '--no-ff', base);
    const merged = await head();

    if (
      mode === 'unrelated' ||
      mode === 'saved corrections' ||
      mode === 'moved since saved' ||
      mode === 'saved second base merge'
    )
      await commit('later work');

    if (mode === 'saved foreign merge' || mode === 'saved octopus merge') {
      // built on the merged base in one mode, so only GitHub's answer for it refuses the checkout
      await g(
        'switch',
        '-c',
        'foreign',
        mode === 'saved foreign merge' ? base : 'repair-base~1',
      );

      await commit('foreign work');
      await g('switch', 'feat/x');
    }

    if (mode === 'saved foreign merge')
      await g(...identity, 'merge', '--no-ff', 'foreign');

    if (mode === 'saved second base merge')
      await g(...identity, 'merge', '--no-ff', bases[1]!);

    // its second parent is on the base, so only its third parent sets it apart
    if (mode === 'saved octopus merge')
      await g(...identity, 'merge', '--no-ff', bases[1]!, 'foreign');

    const prepared = await head();

    const left =
      mode === 'saved elsewhere'
        ? base
        : mode.startsWith('saved ')
          ? prepared
          : mode === 'moved since saved'
            ? merged
            : undefined;

    if (mode === 'replacement tree') {
      await writeFile(join(s.cwd, 'tracked.txt'), 'replacement');
      await g('add', 'tracked.txt');
      const tree = (await g('write-tree')).stdout.trim();

      const replacement = (
        await g(
          ...identity,
          'commit-tree',
          tree,
          '-p',
          published,
          '-p',
          base,
          '-m',
          'replacement',
        )
      ).stdout.trim();

      await g('replace', prepared, replacement);
      assert.equal((await g('status', '--porcelain')).stdout, '');
    }

    if (mode === 'untracked') {
      await g('config', 'status.showUntrackedFiles', 'no');
      await writeFile(join(s.cwd, 'untracked.txt'), 'keep this file');
    }

    if (mode === 'dirty submodule')
      await writeFile(join(child!, 'original.txt'), 'modified');

    if (mode === 'reverting submodule')
      await writeFile(join(child!, '.git', 'REVERT_HEAD'), base + '\n');

    if (mode === 'hidden edits' || mode === 'nested launch') {
      await g('update-index', '--assume-unchanged', 'tracked.txt');
      await writeFile(join(s.cwd, 'tracked.txt'), 'modified');
    }

    if (mode === 'bisecting') await g('bisect', 'start');

    if (mode === 'merging' || mode === 'reverting') {
      const path = (
        await g(
          'rev-parse',
          '--path-format=absolute',
          '--git-path',
          mode === 'merging' ? 'MERGE_HEAD' : 'REVERT_HEAD',
        )
      ).stdout.trim();

      await writeFile(path, base + '\n');
    }

    const read = {
      ...s.read({ commit: published }, undefined, base),
      commit: prepared,
    };

    const pr = read.pullRequest!;
    const savedUrl = pr.url.replace('/o/r/', '/O/R/');

    const claimed = await callControl(await s.x.binding(), {
      kind: 'claim',
      openedPr: true,
      input: {
        reference: savedUrl,
        summary: 'opened repair',
      },
    });

    assert.equal(claimed.kind, 'claimed');
    const id = s.c.snapshot.conversation!.id;
    const saved = await s.record();
    await s.c.close();
    const cwd = mode === 'nested launch' ? join(s.cwd, 'nested') : s.cwd;

    if (cwd !== s.cwd) await mkdir(cwd);

    const directory = join(s.f.store.root, 'conversations', id);

    const previousAttempt = {
      url: savedUrl,
      commit: published,
      base: pr.base,
      ...(left ? { left } : {}),
    };

    const pendingResume = mode.endsWith('recovery at reopen')
      ? 'attempt'
      : undefined;

    if (mode === 'written recovery at reopen')
      await writeFile(
        join(directory, 'submission.json'),
        JSON.stringify({
          id: pendingResume,
          repairAttempt: pendingResume,
          kind: 'input',
          context: false,
        }),
      );

    await writeFile(
      join(directory, 'state.json'),
      JSON.stringify({
        ...saved,
        cwd,
        conflictRepairs: pendingResume
          ? [previousAttempt, { ...previousAttempt, pendingResume }]
          : [previousAttempt],
      }),
    );

    const open = async () => {
      const client = await s.f.start('A', { conversation: id });

      client.coordinator.repair.setLive({
        onBase: async (request: PullRequest, second: string) =>
          request.url === pr.url && second === bases.at(-1),
        readPullRequestByUrl: async () => pr,
        refreshPullRequest: () => {},
      });

      client.coordinator.repair.setRefresh(async () => {});

      return client;
    };

    if (mode === 'late merge')
      await g('update-ref', 'refs/heads/feat/x', published, prepared);

    if (mode === 'other opening branch') await g('switch', '-c', 'other');

    const reopened = await open();
    const registry = reopened.coordination['registry'];
    assert.equal(reopened.coordinator.snapshot.conversation!.cwd, cwd);
    assert.equal((await reopened.query()).ownClaim, undefined);

    if (mode === 'released') {
      await g('switch', 'repair-base');
      const state = join(s.f.store.root, 'conversations', id, 'state.json');
      await rename(state, state + '.backup');
      await mkdir(state);

      try {
        await assert.rejects(reopened.coordinator.releaseTask(), {
          code: 'EISDIR',
        });
      } finally {
        await rmdir(state);
        await rename(state + '.backup', state);
      }

      await reopened.coordinator.releaseTask();

      assert.deepEqual((await s.record(reopened)).releasedPullRequests, [
        'github:o/r#7',
      ]);

      await g('switch', 'feat/x');
    }

    if (mode === 'reserved') {
      const peer = await s.f.start('B');
      assert.equal((await peer.claim(pr.url)).kind, 'claimed');
    }

    if (mode === 'interrupted admission')
      vi.spyOn(reopened.coordination.reviews, 'owns').mockImplementationOnce(
        async () => {
          await writeFile(join(s.cwd, 'untracked.txt'), 'local work');

          return true;
        },
      );

    if (
      mode === 'refused before input' ||
      mode === 'dirty before input' ||
      mode.startsWith('rollback ')
    ) {
      const owns = reopened.coordination.reviews.owns.bind(
        reopened.coordination.reviews,
      );

      vi.spyOn(reopened.coordination.reviews, 'owns')
        .mockImplementationOnce(owns)
        .mockImplementationOnce(async (...args) => {
          if (mode === 'dirty before input') {
            await writeFile(join(s.cwd, 'untracked.txt'), 'local work');

            return owns(...args);
          }

          return false;
        });
    }

    if (mode === 'rollback timed out')
      vi.spyOn(registry, 'release').mockRejectedValueOnce(
        new DeadlineExpired(),
      );

    if (mode === 'rollback still pending at restart')
      vi.spyOn(registry, 'release').mockRejectedValue(new DeadlineExpired());

    if (mode === 'claim lock close failed') {
      const claim = registry.claim.bind(registry);

      const ledger = registry as unknown as {
        lock(deadline: number): Promise<FileHandle>;
      };

      const lock = ledger.lock.bind(ledger);

      vi.spyOn(registry, 'claim').mockImplementationOnce(async (...args) => {
        vi.spyOn(ledger, 'lock').mockImplementationOnce(async (deadline) => {
          const handle = await lock(deadline);
          const close = handle.close.bind(handle);

          vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
            await close();

            throw new Error('Claim lock close failed');
          });

          return handle;
        });

        return claim(...args);
      });
    }

    if (mode === 'revoked before input') {
      const owns = reopened.coordination.reviews.owns.bind(
        reopened.coordination.reviews,
      );

      vi.spyOn(reopened.coordination.reviews, 'owns')
        .mockImplementationOnce(owns)
        .mockImplementationOnce(async () => {
          s.observe({ ...read, branch: 'repair-base' }, reopened);

          return false;
        });
    }

    if (mode === 'late merge')
      await g('update-ref', 'refs/heads/feat/x', prepared, published);

    if (mode === 'other opening branch') await g('switch', 'feat/x');

    if (
      mode === 'published head moves at input' ||
      mode === 'detached at input' ||
      mode === 'mergeability unknown at input' ||
      mode === 'runtime refuses after write'
    ) {
      const session = reopened.coordinator['link'].session;
      assert.ok(session);
      const send = session.send.bind(session);

      vi.spyOn(session, 'send').mockImplementationOnce(
        async (prompt, options) => {
          assert.ok(options?.beforeInput);

          if (mode === 'runtime refuses after write') {
            const result = await send(prompt, options);
            assert.equal(result.status, 'completed');

            return { status: 'failed', text: '', inputUnsent: true };
          }

          const check = options.beforeInput;

          return send(prompt, {
            ...options,
            beforeInput: async () => {
              const allowed = await check();

              // coordination takes each snapshot as the watch publishes it, and the repair only on the next immediate
              if (mode === 'detached at input')
                reopened.coordination.updateRepository(
                  repositoryRead({
                    branch: 'HEAD',
                    commit: prepared,
                    pullRequestAbsent: true,
                    followed: [pr],
                    followedProject: read.pullRequestProject,
                  }),
                );
              else if (mode === 'mergeability unknown at input')
                s.observe(
                  {
                    ...s.read(
                      { commit: published, mergeable: 'UNKNOWN' },
                      pr,
                      base,
                    ),
                    commit: prepared,
                  },
                  reopened,
                );
              else {
                const moved = s.read({ commit: base }, undefined, base);
                s.observe({ ...moved, commit: prepared }, reopened);
              }

              return allowed;
            },
          });
        },
      );
    }

    if (mode === 'recover') {
      const peer = await s.f.start('B');
      const saving = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const work = reopened.coordination.work;
      const claimed = work.claimed.bind(work);

      vi.spyOn(work, 'claimed').mockImplementationOnce(async (...args) => {
        saving.resolve();
        await release.promise;
        await claimed(...args);
      });

      s.observe(read, reopened);
      await saving.promise;

      try {
        assert.equal((await peer.claim('task:other-work')).kind, 'claimed');
      } finally {
        release.resolve();
      }
    } else s.observe(read, reopened);

    if (mode === 'mergeability unknown at input') {
      await s.quiet(reopened.coordinator);
      assert.equal(s.repairs(reopened.a).length, 0);

      assert.deepEqual((await s.record(reopened)).conflictRepairs, [
        previousAttempt,
      ]);

      assert.ok(
        !s
          .notices(reopened.coordinator)
          .some((text) => text.startsWith("Witch didn't repair")),
      );

      s.observe(read, reopened);
    }

    if (mode === 'runtime refuses after write') {
      await s.quiet(reopened.coordinator);
      assert.equal(s.repairs(reopened.a).length, 1);

      assert.deepEqual((await reopened.query()).ownClaim?.references, [
        'github:o/r#7',
      ]);

      const entries = (await s.record(reopened)).conflictRepairs;
      assert.equal(entries?.length, 2);
      assert.equal(entries[1]?.resumed, true);
      assert.equal(entries[1]?.pendingResume, undefined);
    } else if (
      mode === 'recover' ||
      mode === 'pending recovery at reopen' ||
      mode === 'mergeability unknown at input' ||
      mode === 'clean submodule' ||
      mode === 'saved corrections' ||
      mode === 'saved second base merge' ||
      mode === 'saved elsewhere'
    ) {
      await s.afterAutomatic(
        () => s.repairs(reopened.a).length > 0,
        reopened.coordinator,
      );

      assert.match(s.repairs(reopened.a)[0]!.prompt, new RegExp(prepared));
      const claim = (await reopened.query()).ownClaim;
      assert.deepEqual(claim?.references, ['github:o/r#7']);
      assert.equal(claim?.assigned, undefined);
      const record = await s.record(reopened);

      const expected = [
        {
          url: pr.url,
          commit: published,
          base: pr.base,
          resumed: true,
          left: prepared,
        },
      ];

      assert.deepEqual(record.conflictRepairs, expected);

      completeConflictRepair(record, {
        owner: id,
        claim: claim!.id,
        pullRequest: pr,
      });

      assert.deepEqual(record.conflictRepairs, expected);
      await reopened.coordinator.close();
      const again = await open();
      s.observe(read, again);
      await s.quiet(again.coordinator);
      assert.equal(s.repairs(again.a).length, 0);
      assert.equal((await again.query()).ownClaim, undefined);
    } else {
      await s.quiet(reopened.coordinator);

      if (mode === 'rollback still pending at restart') {
        await reopened.coordinator.close({ restart: true });
        assert.equal(reopened.coordination.pendingRepairRollback, true);
        assert.equal(s.repairs(reopened.a).length, 0);

        assert.deepEqual((await s.record(reopened)).conflictRepairs, [
          { url: savedUrl, commit: published, base: pr.base },
        ]);

        return;
      }

      if (mode === 'rollback timed out') {
        reopened.coordination['tick']();
        await reopened.coordination['maintaining'];
        assert.equal(vi.mocked(registry.release).mock.calls.length, 2);
      }

      if (mode === 'dirty before input')
        assert.equal(
          vi.mocked(reopened.coordination.reviews.owns).mock.calls.length,
          2,
        );

      if (mode === 'claim lock close failed')
        assert.equal(vi.mocked(registry.claim).mock.calls.length, 1);

      if (mode === 'bisecting')
        assert.ok(
          s
            .notices(reopened.coordinator)
            .includes(
              `Witch didn't repair the conflict on #7: A Git bisect is active in ${s.cwd}.`,
            ),
        );

      if (mode === 'detached at input')
        assert.ok(
          s
            .notices(reopened.coordinator)
            .includes(
              "Witch didn't repair the conflict on #7: the repository status shows another branch than its pull request's",
            ),
        );

      assert.equal(s.repairs(reopened.a).length, 0);
      assert.equal((await reopened.query()).ownClaim, undefined);

      assert.equal(
        Object.values((await s.record(reopened)).taskWork!.items)[0]?.opened,
        savedUrl,
      );

      assert.deepEqual((await s.record(reopened)).conflictRepairs, [
        previousAttempt,
        ...(mode === 'written recovery at reopen'
          ? [{ ...previousAttempt, resumed: true }]
          : []),
      ]);
    }

    assert.equal(await head(), prepared);
  });
