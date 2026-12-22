import assert from 'node:assert/strict';
import { createElement } from 'react';
import { test } from 'vitest';
import type { SessionInfo } from '../../src/agents/types.js';
import { App } from '../../src/ui/App.js';
import { parseCommands } from '../../src/ui/commands/commands.js';
import { permissionsPage } from '../../src/ui/commands/permissions.js';
import { fake, openCommand, show } from '../fixtures/ui.js';

const agents = [{ id: 'codex', label: 'Codex', installed: true }];

const conversation = {
  id: 'c',
  title: 't',
  cwd: '/work',
  agent: 'codex',
  sessions: {},
  createdAt: '',
};

const native = (
  permissions: SessionInfo['permissions'],
  fields: Partial<SessionInfo> = {},
): SessionInfo => ({
  id: 'thread',
  agent: 'codex',
  model: 'model-a',
  permissionMode: 'on-request / auto_review',
  permissionProfile: ':workspace',
  hasHistory: true,
  permissions,
  ...fields,
});

const page = (info?: SessionInfo) =>
  permissionsPage({ native: info, agents, conversation }).split('\n');

test('the page for a session under automatic review lists what runs, who reviews and where it can write', () => {
  const lines = page(
    native({
      inForce: true,
      access: [
        'Edits in the writable directories run without asking.',
        'Commands within the sandbox run without asking.',
      ],
      reviewer: 'Codex reviews requests.',
      roots: ['/work', '/tmp'],
      restrictions: [],
    }),
  );

  assert.deepEqual(lines.slice(0, 8), [
    'Codex runs under automatic review.',
    'Edits in the writable directories run without asking.',
    'Commands within the sandbox run without asking.',
    'Codex reviews requests.',
    'Approval mode: on-request / auto_review, profile :workspace',
    'Writable without review:',
    '  /work',
    '  /tmp',
  ]);

  assert.ok(!lines.includes('Notes:'));
});

test('the page for a session that kept its native settings gives each reason', () => {
  const lines = page(
    native(
      {
        inForce: false,
        access: ['Edits and commands ask unless a rule allows them.'],
        reviewer: 'You review requests.',
        restrictions: ['Claude rejected auto mode (not available).'],
      },
      { permissionMode: 'default', permissionProfile: undefined },
    ),
  );

  assert.deepEqual(lines.slice(0, 6), [
    'Codex runs without automatic review and keeps its native settings.',
    'Edits and commands ask unless a rule allows them.',
    'You review requests.',
    'Approval mode: default',
    'Notes:',
    '  Claude rejected auto mode (not available).',
  ]);
});

test('the page without a session, or with one that reports no permission state, says so', () => {
  assert.equal(
    page()[0],
    'No session is connected. Witch asks for automatic review when one connects.',
  );

  assert.equal(
    page(native(undefined))[0],
    'Codex is connected without automatic review.',
  );
});

test('/permissions opens the page from the live session and takes no argument', async () => {
  const { app } = fake({
    agents,
    conversation,
    native: native({
      inForce: true,
      access: [],
      reviewer: 'Codex reviews requests.',
      restrictions: [],
    }),
  });

  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await openCommand(ui, '/permissions', 'Codex runs under automatic review.');
    assert.match(ui.text(), /Permissions/);
  } finally {
    ui.unmount();
  }

  // text after the command is not an argument, so a policy name changes nothing
  assert.deepEqual(parseCommands('/permissions native', []), [
    { name: 'permissions', argument: '' },
  ]);
});
