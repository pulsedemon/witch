import type { UserRequest } from '../../agents/types.js';

export interface Choice {
  id: string;
  label: string;
  search?: string;
  exact?: string;
  cwd?: string;
}

export type Picker = (
  title: string,
  choices: readonly Choice[],
  choose: (id: string) => void | boolean | Promise<void | boolean>,
  /** `current` names the choice in effect, which the picker starts on and marks. `coversChoice` keeps a covered request hidden until the chosen command opens its view or uncovers it. */
  options?: {
    custom?: boolean;
    current?: string;
    coversRequest?: boolean;
    coversChoice?: boolean;
  },
) => Promise<boolean>;

export type View =
  | { kind: 'chat'; coversRequest?: true }
  | { kind: 'coordination'; mode: 'peers' | 'task' }
  | {
      kind: 'picker';
      title: string;
      choices: Choice[];
      choose(id: string): void;
      coversRequest?: boolean;
      custom?: boolean;
      current?: string;
    }
  | {
      kind: 'page';
      /** the request this page keeps hidden while it stays first in line. */
      coveredRequest?: UserRequest;
      title: string;
      text: string;
      /** the absolute file the title links to, when there is one. */
      link?: string;
      /** a memory note's relative path, for edit and history. */
      note?: string;
      /** Witch's own text, already styled, shown as written rather than as Markdown, which drops styling. */
      styled?: true;
    };
