import assert from 'node:assert/strict';
import { createElement } from 'react';
import { test } from 'vitest';
import type { SessionInfo } from '../../src/agents/types.js';
import { App } from '../../src/ui/App.js';
import { parseCommands } from '../../src/ui/commands/commands.js';
import { permissionsPage } from '../../src/ui/commands/permissions.js';
import { fake, openCommand, show } from '../fixtures/ui.js';

const agents = [
  { id: 'codex', label: 'Codex', installed: true },
  { id: 'claude', label: 'Claude Code', installed: true },
];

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
  permissionsPage({ native: info, agents }).split('\n');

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
    'Codex does not run with the settings Witch asks for automatic review.',
    'Edits and commands ask unless a rule allows them.',
    'You review requests.',
    'Approval mode: default',
    'Notes:',
    '  Claude rejected auto mode (not available).',
  ]);
});

test("a session that differs from what Witch asked and still has the runtime's reviewer is not called unreviewed", () => {
  const lines = page(
    native(
      {
        inForce: false,
        access: [],
        reviewer: 'Codex reviews requests.',
        restrictions: ['Codex reported a different permission profile.'],
      },
      { permissionProfile: 'mine' },
    ),
  );

  assert.deepEqual(lines.slice(0, 5), [
    'Codex does not run with the settings Witch asks for automatic review.',
    'Codex reviews requests.',
    'Approval mode: on-request / auto_review, profile mine',
    'Notes:',
    '  Codex reported a different permission profile.',
  ]);

  assert.doesNotMatch(lines.join('\n'), /without automatic review/);
});

test("a control character or line break in a native value shows as its escape, on the value's own row", () => {
  const lines = page(
    native({
      inForce: true,
      access: [],
      // a line break, and a name that already holds the text of that line break's escape
      roots: ['/work/a\nb', '/work/a\\u000ab', '/work/\u001b[31mred'],
      restrictions: ['Claude rejected auto mode (bell\u0007).'],
    }),
  );

  assert.deepEqual(lines.slice(0, 8), [
    'Codex runs under automatic review.',
    'Approval mode: on-request / auto_review, profile :workspace',
    'Writable without review:',
    '  /work/a\\u000ab',
    '  /work/a\\\\u000ab',
    '  /work/\\u001b[31mred',
    'Notes:',
    '  Claude rejected auto mode (bell\\u0007).',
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

test("the page names the session's own runtime, which a handoff changes before the conversation's", () => {
  const lines = page(
    native(
      { inForce: true, access: [], restrictions: [] },
      { agent: 'claude', permissionMode: 'auto', permissionProfile: undefined },
    ),
  );

  assert.equal(lines[0], 'Claude Code runs under automatic review.');
});

test('/permissions opens the page from the live session and takes no argument', async () => {
  const { app } = fake({
    agents,
    conversation,
    native: native({
      inForce: true,
      access: [],
      reviewer: 'Codex reviews requests.',
      roots: ['/work/a*b*c_d_e'],
      restrictions: [],
    }),
  });

  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await openCommand(ui, '/permissions', 'Codex runs under automatic review.');
    assert.match(ui.text(), /Permissions/);
    // a path is shown as it is, never read as Markdown emphasis
    assert.ok(ui.text().includes('/work/a*b*c_d_e'), ui.text());
  } finally {
    ui.unmount();
  }

  // text after the command is not an argument, so a policy name changes nothing
  assert.deepEqual(parseCommands('/permissions native', []), [
    { name: 'permissions', argument: '' },
  ]);
});

test('the open page follows a later report from the runtime and keeps its scroll position', async () => {
  const roots = (prefix: string) =>
    Array.from({ length: 30 }, (_, index) => `/${prefix}${index + 1}`);

  const reported = (prefix: string) =>
    native({
      inForce: true,
      access: [],
      reviewer: 'Codex reviews requests.',
      roots: roots(prefix),
      restrictions: [],
    });

  const { app, coordinator } = fake({
    agents,
    conversation,
    native: reported('first'),
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    100,
    16,
  );

  try {
    await openCommand(ui, '/permissions', 'Codex runs under automatic review.');
    ui.stdin.write('\u001b[6~');

    await ui.rendered(
      'the scrolled page',
      () => !ui.text().includes('Codex runs under automatic review.'),
    );

    assert.match(ui.text(), /\/first\d+/);
    coordinator.publish({ native: reported('second') });
    await ui.rendered('the later report', () => /\/second\d+/.test(ui.text()));
    assert.doesNotMatch(ui.text(), /\/first\d+/);
    assert.ok(!ui.text().includes('Codex runs under automatic review.'));

    // a report that arrives while a request covers the page is the one shown when the request is answered
    coordinator.publish({
      phase: 'running',
      requests: [
        { id: 'r1', kind: 'approval', title: 'covering', detail: '{}' },
      ],
    });

    await ui.rendered('the request', () => ui.text().includes('covering'));
    coordinator.publish({ native: reported('third') });
    coordinator.publish({ requests: [] });
    await ui.rendered('the third report', () => /\/third\d+/.test(ui.text()));
    assert.doesNotMatch(ui.text(), /\/second\d+/);
  } finally {
    ui.unmount();
  }
});
