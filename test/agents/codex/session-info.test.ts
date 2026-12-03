import assert from 'node:assert/strict';
import { test } from 'vitest';
import { reviewPermissionSettings } from '../../../src/agents/codex/session-info.js';

test('each review gets its own read-only profile that denies the control directory literally', () => {
  const control = '/state[1]/scratch/7/control';
  const first = reviewPermissionSettings(control);
  const second = reviewPermissionSettings(control);
  // a fixed id would merge with a configured profile of the same name
  assert.match(first.permissions, /^witch-read-only-review-[\da-f-]{36}$/);
  assert.notEqual(first.permissions, second.permissions);

  // an unscoped key with brackets would compile as a glob that misses the path
  assert.deepEqual(first.config.permissions, {
    [first.permissions]: {
      extends: ':read-only',
      filesystem: { [control]: { '.': 'deny' } },
      network: { enabled: false },
    },
  });
});
