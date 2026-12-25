import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi, type TestContext } from 'vitest';
import type { AgentSession } from '../../src/agents/types.js';
import type { Repository } from '../../src/core/repository/repository.js';
import { callControl } from '../../src/persistence/control.js';
import { close, fixture as codexFixture } from './codex-adapter.js';
import { coordinationFixture, git } from './coordination.js';
import { models, reading } from './coordinator-exhaustion.js';
import { reviewSource } from './github-reviews.js';
import { repositoryRead } from './repository.js';
import { follow, harness } from './review-harness.js';

export async function setup(t: TestContext, memory = false) {
  const h = await harness(t, {}, memory ? coordinationFixture : undefined);
  const { coordinator, claude, codex } = h;
  const model = 'claude-fable-5-2';
  claude.catalog.push(...models([model, 'claude-opus-5-5']));
  claude.latest = async () => ({ opus: 'claude-opus-5-5' });
  codex.catalog.push(...models(['gpt-6.1-astra']));
  codex.accountRead = reading(40);
  await coordinator.refreshModels();
  await coordinator.selectModel({ agent: 'claude', id: model });
  claude.exhaust = (prompt) => prompt.startsWith(follow);
  claude.exhaustLimit = { window: '7D', model: 'Fable' };
  const request = () => h.coordination.requestReview!('plan.md');

  claude.onSend = async (prompt) => {
    if (prompt === 'Work') await request();
  };

  return { ...h, request };
}

async function claimedPullRequest(t: TestContext, memory = false) {
  const h = await setup(t, memory);
  const { coordination, cwd } = h;
  const source = reviewSource();
  const pr = source.pullRequest;

  const at = async (...args: string[]) =>
    (
      await git(
        '-C',
        cwd,
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      )
    ).stdout.trim();

  const commit = async (message: string) => {
    await at('add', '-A');
    await at('commit', '-qm', message);

    return at('rev-parse', 'HEAD');
  };

  await at('symbolic-ref', 'HEAD', 'refs/heads/' + pr.branch);
  pr.commit = await commit('published');

  const repository = repositoryRead({
    branch: pr.branch,
    pullRequest: pr,
    pullRequestProject: (await h.f.memory.scopePaths(cwd)).project,
  });

  coordination.updateRepository(repository);

  const claim = await callControl(await h.binding(), {
    kind: 'claim',
    input: { reference: pr.url, summary: 'Handle feedback' },
  });

  assert.equal(claim.kind, 'claimed');

  return { ...h, source, at, commit, claim: claim.claim, repository };
}

export function feedbackBatch() {
  return {
    id: randomUUID(),
    claim: randomUUID(),
    owner: 'conversation',
    pullRequest: reviewSource().pullRequest,
    items: [],
    packet: '/project/packet.json',
    result: '/project/result.json',
  };
}

export async function setupFeedback(t: TestContext, memory = false) {
  const h = await claimedPullRequest(t, memory);
  h.coordinator.feedback.updateRepository(h.repository);

  return h;
}

export async function setupRepair(t: TestContext, memory = false) {
  const h = await claimedPullRequest(t, memory);
  const { coordinator, coordination, repository, source } = h;

  const observe = () => {
    const pr = source.pullRequest;

    const failing: Repository = {
      ...repository,
      commit: pr.commit,
      pullRequest: {
        ...pr,
        mergeable: 'MERGEABLE',
        checks: 'failing',
        failed: [{ name: 'verify', url: pr.url + '/checks' }],
      },
    };

    coordination.updateRepository(failing);
    coordinator.repair.observe(failing);
  };

  return { ...h, observe };
}

/** observe the two native writes separately, including a stop after context but before the prompt. */
export async function codexWrites(t: TestContext, onContext?: () => void) {
  const writes: string[] = [];

  const { session, cwd } = await codexFixture(
    (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
    {
      onClient({ method }) {
        if (method === 'thread/inject_items' || method === 'turn/start')
          writes.push(method);

        if (method === 'thread/inject_items') onContext?.();
      },
    },
  );

  t.onTestFinished(() => close(session, cwd));
  await writeFile(join(cwd, 'release'), 'yes');

  return { session, cwd, writes };
}

export function firstDestinationSend(
  h: Awaited<ReturnType<typeof setup>>,
  wrap: (send: AgentSession['send']) => AgentSession['send'],
) {
  const connect = h.codex.connect.bind(h.codex);

  vi.spyOn(h.codex, 'connect').mockImplementationOnce(async (options) => {
    const session = await connect(options);
    const send = session.send.bind(session);
    vi.spyOn(session, 'send').mockImplementationOnce(wrap(send));

    return session;
  });
}

export const correction = 'Witch review:';
export const usageStop = 'the correction turn ran out of usage';
export const prepared = 'Correction report prepared for the refused turn';

/** Claude requests a review whose reviewers report one finding, then is refused for usage in the correction turn. */
export async function refused(
  t: Parameters<typeof setup>[0],
  { blocking = true, memory = false } = {},
) {
  const h = await setup(t, memory);
  h.claude.exhaust = (prompt) => prompt.startsWith(correction);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking }] }
      : {};

  return h;
}

export const reports = (input: { familiarReports?: readonly string[] }) =>
  (input.familiarReports ?? []).join('\n');

export function holdSwitchForMemory(h: Awaited<ReturnType<typeof setup>>) {
  const { session, options } = h.claude.sessions.at(-1)!;
  const close = session.close.bind(session);

  vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
    await writeFile(
      join(options.memoryDirectories[1]!, 'late.md'),
      'late note',
    );

    await close(stop);
  });
}
