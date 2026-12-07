import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { readGitHubOwnership } from '../../../src/core/coordination/github-ownership.js';
import * as command from '../../../src/core/repository/command.js';

const memberships = 'user/memberships/orgs?state=active';

/** stands in for `gh api`, answering by endpoint with what its `--jq` would print. */
function gh(replies: Record<string, string | Error>) {
  const calls: string[][] = [];

  vi.spyOn(command, 'runCommand').mockImplementation(async (name, args) => {
    assert.equal(name, 'gh');
    calls.push(args);
    const reply = replies[args[3]!];

    if (reply === undefined) throw new Error(`unexpected ${args[3]}`);

    if (reply instanceof Error) throw reply;

    return { stdout: reply };
  });

  return calls;
}

const read = (repository: string, deadline = Date.now() + 5000) =>
  readGitHubOwnership(repository, process.cwd(), deadline);

const repository = (owner: string, fork = false, hidden = false) =>
  JSON.stringify({ fork, owner, private: hidden });

test('an owner equal to the login in another case is owned, and the memberships are never read', async () => {
  const calls = gh({
    'repos/acme/widget': repository('Acme'),
    user: 'acme\n',
  });

  assert.deepEqual(await read('acme/widget'), {
    standing: 'owned',
    private: false,
  });

  assert.deepEqual(
    calls.map((args) => args[3]),
    ['repos/acme/widget', 'user'],
  );
});

test('an organization in the active memberships is a member whatever the role, and the read asks for no role', async () => {
  const calls = gh({
    'repos/acme-org/widget': repository('acme-org', false, true),
    user: 'task-user\n',
    [memberships]: 'other\nAcme-Org\n',
  });

  assert.deepEqual(await read('acme-org/widget'), {
    standing: 'member',
    private: true,
  });

  assert.deepEqual(calls.at(-1), [
    'api',
    '--hostname',
    'github.com',
    memberships,
    '--paginate',
    '--jq',
    '.[].organization.login',
  ]);
});

test('another user and an organization outside the memberships are outside', async () => {
  gh({
    'repos/someone/widget': repository('someone'),
    'repos/nodejs/node': repository('nodejs'),
    user: 'task-user\n',
    [memberships]: 'acme-org\n',
  });

  assert.deepEqual(await read('someone/widget'), { standing: 'outside' });
  assert.deepEqual(await read('nodejs/node'), { standing: 'outside' });
});

test("a fork of the user's repository is outside", async () => {
  const calls = gh({
    'repos/task-user/widget': repository('task-user', true),
  });

  assert.deepEqual(await read('task-user/widget'), { standing: 'outside' });
  assert.equal(calls.length, 1);
});

test('an expired deadline starts no command and is unconfirmed without naming assignment', async () => {
  const calls = gh({});
  const result = await read('acme/widget', Date.now() - 1);
  assert.equal(result.standing, 'unconfirmed');
  assert.ok(result.reason);
  assert.doesNotMatch(result.reason, /assign/i);
  assert.deepEqual(calls, []);
});

test('a repository response missing a field is unconfirmed with a readable reason', async () => {
  gh({ 'repos/acme/widget': JSON.stringify({ fork: false, owner: 'acme' }) });

  assert.deepEqual(await read('acme/widget'), {
    standing: 'unconfirmed',
    reason: 'private: Invalid input: expected boolean, received undefined',
  });
});

test('a failed membership read is unconfirmed with its reason, not outside or owned', async () => {
  gh({
    'repos/acme-org/widget': repository('acme-org'),
    user: 'task-user\n',
    [memberships]: new Error('Resource not accessible: read:org is required'),
  });

  assert.deepEqual(await read('acme-org/widget'), {
    standing: 'unconfirmed',
    reason: 'Resource not accessible: read:org is required',
  });
});
