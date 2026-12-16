import { createElement } from 'react';
import type { ComponentProps } from 'react';
import { vi } from 'vitest';
import { App } from '../../src/ui/App.js';
import { show } from './ui.js';

type Props = ComponentProps<typeof App>;

export function composer(
  coordinator: Props['coordinator'],
  options: Pick<Props, 'initialPrompt' | 'store'> = {},
  rows?: number,
) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  const ui = show(
    createElement(App, { coordinator, onExit: () => {}, ...options }),
    100,
    rows,
  );

  let scheduled: NodeJS.Immediate | undefined;

  const unsubscribe = coordinator.subscribe(() => {
    // the real batch fires after the promise callbacks that admit a prompt and start its turn.
    scheduled ??= setImmediate(() => {
      scheduled = undefined;
      vi.advanceTimersByTime(40);
    });
  });

  return {
    ...ui,
    unmount() {
      unsubscribe();
      clearImmediate(scheduled);
      ui.unmount();
    },
  };
}
