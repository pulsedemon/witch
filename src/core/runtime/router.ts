import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../../errors.js';
import { DeadlineExpired } from '../../persistence/coordination.js';
import type { DelegationStore } from '../../persistence/delegation.js';
import type { ControlOutcome } from '../../persistence/control.js';
import type { RouteAction } from '../coordination/coordination-state.js';
import type { Coordinator } from '../coordinator.js';
import { agentLabel } from '../snapshot.js';
import {
  familiarOnlyIds,
  familiarOnlyInstalled,
  launchReason,
  launchUnchecked,
  routingView,
} from './familiar-only.js';
import type { Connections, LaunchCheck } from './familiar-only.js';
import { localFamilies } from '../../agents/local/models.js';
import { modelName } from './models.js';
import { route, type ReviewRetry } from './routing.js';
import type { Demand } from './demand.js';

/** bounded reads keep a route responsive when a usage probe, session inspection or connection check stalls. */
export const refreshWait = 3000;

/**
 * cancellation suppresses late notices that would land in another conversation. `launchDirectory` is where the route's
 * familiars start when that isn't the conversation's directory.
 */
export function router(
  coordinator: Pick<Coordinator, 'snapshot' | 'accountUsage' | 'notice'>,
  policy: Pick<DelegationStore, 'read'> & {
    local?: Pick<DelegationStore['local'], 'read'>;
  },
  readDemand: (deadline: number) => Promise<Demand>,
  checkConnection: (lookup: boolean) => Promise<Connections>,
  wait: () => Promise<unknown> = () =>
    delay(refreshWait, undefined, { ref: false }),
  checkLaunch?: LaunchCheck,
) {
  return async (
    action: RouteAction & { retry?: ReviewRetry },
    signal?: AbortSignal,
    launchDirectory?: string,
    denied?: readonly string[],
  ): Promise<ControlOutcome> => {
    const { snapshot } = coordinator;
    const cwd = snapshot.conversation?.cwd;
    const caller = snapshot.native?.agent ?? snapshot.conversation?.agent;

    if (!cwd || !caller)
      return { kind: 'error', message: 'Witch has no conversation open.' };

    const cancelled: ControlOutcome = {
      kind: 'error',
      message: 'Route cancelled.',
    };

    const active = () =>
      !signal?.aborted &&
      coordinator.snapshot.conversation?.id === snapshot.conversation?.id;

    const refuse = (reason: string): ControlOutcome => {
      if (!active()) return cancelled;

      coordinator.notice(`Route refused: ${reason}`);

      return { kind: 'error', message: reason };
    };

    const current = await policy.read().catch(errorMessage);

    if (typeof current === 'string') return refuse(current);

    if (!active()) return cancelled;

    // the automatic cheap investigation is the only route that reads the cold launch check or the local policy file
    const lookup = action.work === 'investigation' && action.tier === 'cheap';

    // the local wrapper fails on an unreadable local.json, so the Coder lookup must stay on its hosted route
    const unreadable = lookup
      ? await policy.local?.read().then(() => undefined, errorMessage)
      : undefined;

    if (!active()) return cancelled;

    const installed = snapshot.agents
      .filter((agent) => agent.installed)
      .map(({ id }) => id);

    let demand: Demand | undefined;
    let connected: Connections = {};
    let readingDemand = true;
    let timedOut = false;
    const launch = familiarOnlyInstalled() ? checkLaunch : undefined;
    let refusal = launch ? launchUnchecked : undefined;
    // stops the Git lookup of a check the read wait gave up on
    const checking = new AbortController();

    // a read that expires near the timer would otherwise report the timeout twice
    const timeOut = () => {
      if (timedOut) return;

      timedOut = true;

      coordinator.notice(
        `Routing workload unavailable: the read timed out after ${refreshWait} ms.`,
        { warning: true },
      );
    };

    await Promise.race([
      Promise.all([
        ...installed.map((id) => coordinator.accountUsage.refresh(id, cwd)),
        ...familiarOnlyIds.map((id) => {
          const mark = snapshot.accounts[id]?.exhausted?.[0];

          // the mark's own read spent the attempt, so a top-up since then would otherwise wait out the throttle
          return coordinator.accountUsage.refresh(
            id,
            cwd,
            mark && { force: true, after: mark.at },
          );
        }),
        checkConnection(lookup).then((value) => {
          connected = value;
        }),
        launch &&
          launchReason(
            launch,
            launchDirectory ?? cwd,
            checking.signal,
            denied,
          ).then((value) => {
            refusal = value;
          }),
        readDemand(Date.now() + refreshWait)
          .then(
            (value) => {
              demand = value;
            },
            (error: unknown) => {
              if (!active()) return;

              if (error instanceof DeadlineExpired) timeOut();
              else
                coordinator.notice(
                  `Routing workload unavailable: ${errorMessage(error)}`,
                  { warning: true },
                );
            },
          )
          .finally(() => {
            readingDemand = false;
          }),
      ]),
      wait(),
    ]);

    checking.abort();

    if (!active()) return cancelled;

    if (readingDemand) timeOut();

    if (unreadable !== undefined)
      connected = {
        ...connected,
        localRefused: {
          ...connected.localRefused,
          [localFamilies.coder!]: unreadable,
        },
      };

    const view = routingView(
      coordinator.snapshot,
      connected,
      undefined,
      refusal,
    );

    const decision = route({
      ...action,
      caller,
      policy: current,
      installed: view.installed,
      catalog: view.catalog,
      accounts: coordinator.snapshot.accounts,
      demand,
      now: Date.now(),
    });

    if ('refused' in decision) return refuse(decision.refused);

    const work = action.tier
      ? `${action.work} at the ${action.tier} tier`
      : action.work;

    for (const { runtime, model, reason, from, effort } of decision.routes) {
      const text = `Routed ${work} to ${agentLabel(view.agents, runtime)} · ${modelName(view.catalog, runtime, model)}${effort ? ` at ${effort} effort` : ''}`;

      if (from)
        coordinator.notice(
          `${text}, passing over ${agentLabel(view.agents, from)} for capacity: ${reason}`,
          { warning: true },
        );
      else coordinator.notice(`${text}: ${reason}`);
    }

    for (const { runtime, model, reason, from } of decision.folded ?? [])
      coordinator.notice(
        `Passed over ${agentLabel(view.agents, from!)} for ${work} for capacity; ${agentLabel(view.agents, runtime)} · ${modelName(view.catalog, runtime, model)} already has it: ${reason}`,
        { warning: true },
      );

    for (const { runtime, reason } of decision.dropped ?? [])
      coordinator.notice(
        `Left ${agentLabel(view.agents, runtime)} out of ${work}: ${reason}`,
        { warning: true },
      );

    for (const { runtime, reason } of decision.sittingOut ?? [])
      coordinator.notice(
        `Left ${agentLabel(view.agents, runtime)} out of ${work}: ${reason}`,
      );

    return { kind: 'route', ...decision };
  };
}
