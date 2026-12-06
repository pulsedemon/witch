import assert from 'node:assert/strict';
import { test } from 'vitest';
import { background } from '../../fixtures/claude-background.js';

const live = (...tasks: object[]) => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: tasks.map((task) => ({ description: 'Live task', ...task })),
});

const notified = (task_id: string, run_id?: string) => ({
  type: 'system',
  subtype: 'task_notification',
  task_id,
  ...(run_id && { run_id }),
  status: 'completed',
  output_file: '',
  summary: 'Done',
});

for (const task_type of ['local_workflow', 'local_agent'])
  for (const notice of [true, false])
    test(`a ${task_type} listed without task_started holds until it ${notice ? 'reports' : 'leaves the live set'}`, async () => {
      const f = await background();
      let settles = 0;

      try {
        f.session.onBackgroundSettled!(() => {
          settles++;
        });

        await f.emit(live({ task_id: 'task', task_type }));
        assert.equal(f.session.backgroundActive, true);
        assert.equal(settles, 0);
        await f.emit(...(notice ? [notified('task')] : []), live());
        assert.equal(f.session.backgroundActive, false);
        assert.equal(settles, 1);
      } finally {
        await f.session.close();
      }
    });

test('an ambient live task never holds', async () => {
  const f = await background();

  try {
    await f.emit(
      live(
        { task_id: 'workflow', task_type: 'local_workflow', ambient: true },
        { task_id: 'agent', task_type: 'local_agent', ambient: true },
      ),
    );

    assert.equal(f.session.backgroundActive, false);
  } finally {
    await f.session.close();
  }
});

test('a stale live set cannot hold an ended run again, but a resumed run holds', async () => {
  const f = await background();

  const task = (run_id: string) => ({
    task_id: 'workflow',
    task_type: 'local_workflow',
    run_id,
  });

  try {
    await f.emit(live(task('run-1')));
    assert.equal(f.session.backgroundActive, true);
    await f.emit(notified('workflow', 'run-1'), live(task('run-1')));
    assert.equal(f.session.backgroundActive, false, 'the ended run');
    await f.emit(live(task('run-2')));
    assert.equal(f.session.backgroundActive, true, 'the resumed run');
  } finally {
    await f.session.close();
  }
});
