import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  receiptFile,
  reviewDirectory,
} from '../../src/core/review/review-files.js';
import { fixture } from './codex-adapter.js';
import { writeMarker } from './codex-markers.js';

/** a scripted Codex session whose command carries a familiar marker the test registers. */
export async function reportedFixture(root?: string) {
  const binding = {
    directory: root ? join(root, 'control', 'familiars') : '/control/familiars',
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const f = await fixture(undefined, {
    mode: 'brews',
    familiarBinding: binding,
  });

  const { cwd, session, events } = f;
  const review = root ? await reviewDirectory(cwd) : undefined;
  const run = randomUUID();
  const marker = `WITCH_FAMILIAR ${JSON.stringify({ version: 1, conversation: binding.conversation, activation: binding.activation, run })}\r\n`;
  const params = { threadId: 'native-thread', turnId: 'reported-turn' };

  const item = {
    id: 'review-command',
    type: 'commandExecution',
    processId: '42',
    command: 'review',
    cwd,
    source: 'unifiedExecStartup',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
  };

  const output = (delta: string, threadId = params.threadId) => ({
    method: 'item/commandExecution/outputDelta',
    params: { ...params, threadId, itemId: item.id, delta },
  });

  const register = (
    runtime: 'claude' | 'codex' = 'claude',
    planReview = false,
  ) =>
    session.familiar!.report(
      {
        kind: 'familiar-register',
        run,
        name: 'plan review',
        runtime,
        ...(planReview && { planReview: true }),
      },
      Date.now() + 5000,
      planReview && root && review
        ? { cwd: review.path, identity: review.identity, scratch: root }
        : undefined,
    );

  /** answers the fixture's deferred background list read with `index`. */
  const list = (
    index: number,
    ...data: { itemId: string; processId: string; command: string }[]
  ) =>
    writeMarker(cwd, `list-reply-${index}.json`, {
      result: { data, nextCursor: null },
    });

  const own = { itemId: item.id, processId: '42', command: 'review' };

  const familiarEvents = () =>
    events.flatMap((event) =>
      event.type === 'subagent' && event.subagent.id.includes('-familiar/')
        ? [event.subagent]
        : [],
    );

  return {
    ...f,
    binding,
    run,
    marker,
    params,
    item,
    started: { method: 'item/started', params: { ...params, item } },
    output,
    register,
    list,
    own,
    familiarEvents,
  };
}

/** stages a completed review receipt and reports it as the familiar's terminal progress. */
export async function stageReviewReceipt(
  f: Awaited<ReturnType<typeof reportedFixture>>,
  root: string,
) {
  const report = JSON.stringify({
    status: 'completed',
    runtime: 'claude',
    model: 'observed',
    planSha256: 'b'.repeat(64),
    findings: [],
  });

  const path = join(root, 'receipt.json');
  const file = await open(path, 'wx');

  try {
    await file.writeFile(report);
    const receipt = await receiptFile(path, file);

    await f.session.familiar!.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 0,
        progress: {
          status: 'completed',
          model: 'observed',
          report,
          receiptFile: receipt,
        },
      },
      Date.now() + 5000,
    );

    return { report, prototype: Object.getPrototypeOf(file) as FileHandle };
  } finally {
    await file.close();
  }
}
