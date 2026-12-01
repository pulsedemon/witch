import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'vitest';
import type { AgentEvent } from '../../../src/agents/types.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import {
  controlledFixture,
  close,
  commandFrame,
  turnFrame,
} from '../../fixtures/codex-adapter.js';
import {
  childRead,
  reroute,
  settings,
  spawned,
} from '../../fixtures/codex-native.js';
import { appears, settled, within } from '../../fixtures/within.js';

test('child model observations survive delayed reads and restarts', async () => {
  const f = await controlledFixture('identity');

  const current = () =>
    f.events
      .flatMap((event) =>
        event.type === 'subagent' && event.subagent.id === 'child'
          ? [event.subagent]
          : [],
      )
      .at(-1)!;

  const start = (id: string) => turnFrame(id, 'inProgress', 'child');

  const settings = (model: string): RpcMessage => ({
    method: 'thread/settings/updated',
    params: { threadId: 'child', threadSettings: { model } },
  });

  const reroute = (turnId: string, toModel: string): RpcMessage => ({
    method: 'model/rerouted',
    params: { threadId: 'child', turnId, toModel },
  });

  const metadata = (model: string | null) => ({
    result: {
      thread: {
        parentThreadId: 'native-thread',
        agentRole: 'explorer',
        model,
        source: {
          subAgent: { thread_spawn: { agent_path: '/root/inspect_source' } },
        },
      },
    },
  });

  try {
    await f.emit(start('one'));
    assert.equal(current().runtime, 'codex');
    assert.equal(current().model, undefined);

    await f.emit(
      commandFrame('read-a', 'one', 'child'),
      commandFrame('read-b', 'one', 'child'),
      reroute('one', 'child-rerouted'),
      {
        method: 'item/completed',
        params: {
          threadId: 'child',
          turnId: 'one',
          item: { type: 'agentMessage', id: 'report', text: 'Child complete.' },
        },
      },
      turnFrame('one', 'completed', 'child'),
    );

    await f.reply(1, metadata('child-configured'), 'read');

    assert.deepEqual(current(), {
      id: 'child',
      name: 'inspect source',
      parent: undefined,
      kind: 'explorer',
      runtime: 'codex',
      model: 'child-rerouted',
      status: 'completed',
      run: 'one',
      activity: 'provisional read-b',
      tools: 2,
      report: 'Child complete.',
    });

    assert.equal(f.session.info.model, 'model-a');
    await f.emit(start('two'), settings('child-next'), reroute('one', 'stale'));
    await f.reply(2, metadata('stale-read'), 'read');
    assert.equal(current().model, 'child-next');
    assert.equal(current().tools, undefined);
    assert.equal(current().report, undefined);
    await f.emit(reroute('two', 'second-reroute'), settings('third-model'));
    assert.equal(current().model, 'second-reroute');
    await f.emit(start('three'));
    assert.equal(current().model, 'third-model');

    const refreshed = f.events.filter(
      (event) => event.type === 'subagent',
    ).length;

    await f.reply(3, metadata('third-model'), 'read');

    assert.equal(
      f.events.filter((event) => event.type === 'subagent').length,
      refreshed,
    );

    await f.emit(start('four'), start('five'));
    await f.reply(5, metadata('fifth-model'), 'read');
    await f.reply(4, metadata('old-run'), 'read');
    assert.equal(current().model, 'fifth-model');
    await f.emit(start('six'));
    await f.reply(6, metadata(null), 'read');
    assert.equal(current().name, 'inspect source');
    assert.equal(current().model, 'fifth-model');
    await f.emit(start('seven'));
    await f.reply(7, metadata(''), 'read');
    await f.emit(start('eight'));
    assert.equal(current().model, 'fifth-model');
    const count = f.events.filter((event) => event.type === 'subagent').length;
    await f.session.close();

    assert.equal(
      f.events.filter((event) => event.type === 'subagent').length,
      count,
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

test("a native child's reported effort follows its settings and thread read", async () => {
  const f = await controlledFixture('identity');

  const current = () =>
    f.events
      .flatMap((event) =>
        event.type === 'subagent' && event.subagent.id === 'child'
          ? [event.subagent]
          : [],
      )
      .at(-1)!;

  const settings = (effort?: string | null): RpcMessage => ({
    method: 'thread/settings/updated',
    params: {
      threadId: 'child',
      threadSettings: {
        model: 'child-model',
        ...(effort !== undefined && { effort }),
      },
    },
  });

  const metadata = (
    reasoningEffort: string | null,
    agentPath: string | null = '/root/inspect_source',
  ) => ({
    result: {
      thread: {
        parentThreadId: 'native-thread',
        agentRole: 'explorer',
        model: 'child-model',
        reasoningEffort,
        source: {
          subAgent: { thread_spawn: { agent_path: agentPath } },
        },
      },
    },
  });

  try {
    await f.emit(turnFrame('one', 'inProgress', 'child'));
    assert.equal('effort' in current(), false);
    await f.reply(1, metadata('low'), 'read');
    assert.equal(current().effort, 'low');
    await f.emit(settings('high'));
    assert.equal(current().effort, 'high');
    await f.emit(turnFrame('two', 'inProgress', 'child'));
    assert.equal(current().effort, 'high');
    await f.emit(settings(null));
    assert.equal('effort' in current(), false);
    // settings received during the read supersede its snapshot
    await f.reply(2, metadata('xhigh'), 'read');
    assert.equal('effort' in current(), false);
    await f.emit(turnFrame('three', 'inProgress', 'child'));
    assert.equal('effort' in current(), false);
    await f.reply(3, metadata('xhigh'), 'read');
    assert.equal(current().effort, 'xhigh');

    // a reroute during the read supersedes only its model
    await f.emit(turnFrame('four', 'inProgress', 'child'), {
      method: 'model/rerouted',
      params: { threadId: 'child', turnId: 'four', toModel: 'child-rerouted' },
    });

    await f.reply(4, metadata(null), 'read');
    assert.equal(current().model, 'child-rerouted');
    assert.equal('effort' in current(), false);
    await f.emit(turnFrame('five', 'inProgress', 'child'));
    assert.equal('effort' in current(), false);
    // a settings notification that repeats the cached values still supersedes the read
    await f.emit(settings(null));
    await f.reply(5, metadata('low'), 'read');
    assert.equal('effort' in current(), false);
    // a thread read without an agent path still reports its effort and keeps the row's name
    await f.emit(turnFrame('six', 'inProgress', 'child'));
    await f.reply(6, metadata('medium', null), 'read');
    assert.equal(current().effort, 'medium');
    assert.equal(current().name, 'inspect source');
  } finally {
    await close(f.session, f.cwd);
  }
});

test("a native child's thread read seeds its next run through a reroute and without spawn metadata", async () => {
  const f = await controlledFixture('identity');

  const current = () =>
    f.events
      .flatMap((event) =>
        event.type === 'subagent' && event.subagent.id === 'child'
          ? [event.subagent]
          : [],
      )
      .at(-1)!;

  const metadata = (reasoningEffort: string, source: unknown) => ({
    result: {
      thread: {
        parentThreadId: 'native-thread',
        agentRole: 'explorer',
        model: 'child-model',
        reasoningEffort,
        source,
      },
    },
  });

  try {
    await f.emit(turnFrame('one', 'inProgress', 'child'), {
      method: 'model/rerouted',
      params: { threadId: 'child', turnId: 'one', toModel: 'child-rerouted' },
    });

    await f.reply(
      1,
      metadata('xhigh', {
        subAgent: { thread_spawn: { agent_path: '/root/inspect_source' } },
      }),
      'read',
    );

    assert.equal(current().model, 'child-rerouted');
    await f.emit(turnFrame('two', 'inProgress', 'child'));
    assert.equal(current().model, 'child-model');
    assert.equal(current().effort, 'xhigh');
    await f.reply(2, metadata('medium', { subAgent: 'review' }), 'read');
    assert.equal(current().effort, 'medium');
    assert.equal(current().name, 'inspect source');
    await f.emit(turnFrame('three', 'inProgress', 'child'));
    assert.equal(current().effort, 'medium');

    // a failed read leaves the inherited effort unconfirmed for this run
    await f.reply(
      3,
      { error: { code: -32603, message: 'thread not loaded' } },
      'read',
    );

    assert.equal('effort' in current(), false);
    await f.emit(turnFrame('four', 'inProgress', 'child'));
    assert.equal('effort' in current(), false);

    // settings received during a failing read are kept
    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'child',
        threadSettings: { model: 'child-model', effort: 'high' },
      },
    });

    await f.reply(
      4,
      { error: { code: -32603, message: 'thread not loaded' } },
      'read',
    );

    assert.equal(current().effort, 'high');

    // a failed read of an earlier run leaves the next run's effort to its own read
    await f.emit(
      turnFrame('five', 'inProgress', 'child'),
      turnFrame('six', 'inProgress', 'child'),
    );

    await f.reply(
      5,
      { error: { code: -32603, message: 'thread not loaded' } },
      'read',
    );

    assert.equal(current().effort, 'high');
    await f.reply(6, metadata('low', { subAgent: 'review' }), 'read');
    assert.equal(current().effort, 'low');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('child settings cannot settle parent settings', async () => {
  const f = await controlledFixture('identity');

  try {
    await f.emit(turnFrame('child-run', 'inProgress', 'child'));
    const selection = f.session.selectModel('parent-next');
    const done = settled(selection);
    await appears(join(f.cwd, 'settings.json'));

    await f.emit(
      {
        method: 'thread/settings/updated',
        params: { threadId: 'child', threadSettings: { model: null } },
      },
      {
        method: 'thread/settings/updated',
        params: { threadId: 'child', threadSettings: { model: 'child-next' } },
      },
    );

    assert.equal(done(), false);
    assert.equal(f.session.info.model, 'model-a');

    assert.ok(
      f.events.some(
        (event) =>
          event.type === 'notice' &&
          event.text.startsWith(
            "Witch could not read Codex's thread/settings/updated",
          ),
      ),
    );

    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: { model: 'parent-next' },
      },
    });

    await within(selection, 2000, 'parent model change');
    assert.equal(f.session.info.model, 'parent-next');
  } finally {
    await close(f.session, f.cwd);
  }
});

const childRows = (events: AgentEvent[]) => () =>
  events
    .flatMap((event) =>
      event.type === 'subagent' && event.subagent.id === 'child'
        ? [event.subagent]
        : [],
    )
    .at(-1)!;

test("a native child's effort shows only beside the model it was reported for, from its first run on", async () => {
  const f = await controlledFixture('identity');
  const current = childRows(f.events);

  try {
    await f.emit(spawned('child', 'spawn-model', 'xhigh'));
    await f.emit(turnFrame('one', 'inProgress', 'child'));
    assert.equal(current().model, undefined);
    assert.equal('effort' in current(), false);
    await f.emit(settings('child', 'child-model', 'high'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-model', 'high'],
    );

    await f.reply(1, childRead('child-model', 'high'), 'read');
    assert.equal(current().effort, 'high');
    await f.emit(reroute('child', 'one', 'child-model', 'child-rerouted'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-rerouted', undefined],
    );

    // a settings update that leaves the models different keeps it hidden
    await f.emit(settings('child', 'child-model', 'medium'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-rerouted', undefined],
    );

    // one that confirms the destination as the configured model shows its effort
    await f.emit(settings('child', 'child-rerouted', 'low'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-rerouted', 'low'],
    );

    await f.emit(reroute('child', 'one', 'child-rerouted', 'child-other'));
    assert.equal(current().effort, undefined);
    // a reroute back to the configured model restores the cached effort before any settings or read
    await f.emit(reroute('child', 'one', 'child-other', 'child-rerouted'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-rerouted', 'low'],
    );

    await f.emit(reroute('child', 'one', 'child-rerouted', 'child-other'));
    await f.emit(turnFrame('two', 'inProgress', 'child'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-rerouted', 'low'],
    );

    await f.reply(2, childRead('child-rerouted', 'max'), 'read');
    assert.equal(current().effort, 'max');
    // a read pending through a reroute shows its effort only when it reports the displayed model
    await f.emit(turnFrame('three', 'inProgress', 'child'));
    await f.emit(reroute('child', 'three', 'child-rerouted', 'child-other'));
    await f.reply(3, childRead('child-other', 'medium'), 'read');

    assert.deepEqual(
      [current().model, current().effort],
      ['child-other', 'medium'],
    );

    await f.emit(turnFrame('four', 'inProgress', 'child'));
    await f.emit(reroute('child', 'four', 'child-other', 'child-last'));
    await f.reply(4, childRead('child-other', 'high'), 'read');

    assert.deepEqual(
      [current().model, current().effort],
      ['child-last', undefined],
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

test("a native child's read that reports no model, or fails, leaves no effort paired with a model it wasn't reported for", async () => {
  const f = await controlledFixture('identity');
  const current = childRows(f.events);

  try {
    await f.emit(turnFrame('one', 'inProgress', 'child'));
    await f.reply(1, childRead('child-model', 'high'), 'read');
    assert.equal(current().effort, 'high');
    await f.emit(turnFrame('two', 'inProgress', 'child'));
    await f.reply(2, childRead(null, 'max'), 'read');

    assert.deepEqual(
      [current().model, current().effort],
      ['child-model', undefined],
    );

    await f.emit(turnFrame('three', 'inProgress', 'child'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-model', undefined],
    );

    await f.reply(3, childRead('child-model', 'high'), 'read');
    assert.equal(current().effort, 'high');
    // the failed read clears the inherited effort even while a reroute hides it
    await f.emit(turnFrame('four', 'inProgress', 'child'));
    await f.emit(reroute('child', 'four', 'child-model', 'child-rerouted'));
    assert.equal(current().effort, undefined);

    await f.reply(
      4,
      { error: { code: -32000, message: 'read failed' } },
      'read',
    );

    await f.emit(turnFrame('five', 'inProgress', 'child'));

    assert.deepEqual(
      [current().model, current().effort],
      ['child-model', undefined],
    );

    await f.reply(5, childRead('child-model', null), 'read');
  } finally {
    await close(f.session, f.cwd);
  }
});

test("a native child's settings with an empty model show no effort through its next run", async () => {
  const f = await controlledFixture('identity');
  const current = childRows(f.events);

  try {
    await f.emit(turnFrame('one', 'inProgress', 'child'));
    await f.reply(1, childRead('child-model', 'low'), 'read');
    await f.emit(settings('child', '', 'high'));
    assert.equal(current().effort, undefined);
    await f.emit(turnFrame('two', 'inProgress', 'child'));
    assert.equal(current().model, undefined);
    assert.equal('effort' in current(), false);
    await f.reply(2, childRead('child-model', 'low'), 'read');
  } finally {
    await close(f.session, f.cwd);
  }
});
