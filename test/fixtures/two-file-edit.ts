/** an expanded edit of `a.ts` and `b.ts`, 30 added rows each, drawn as `a01` to `a30` and `b01` to `b30`. */
export const twoFileEdit = {
  id: 'edit',
  kind: 'tool' as const,
  title: 'Edit',
  text: '',
  cwd: '/work',
  done: true,
  diff: ['a', 'b'].map((name) => ({
    path: `/work/${name}.ts`,
    kind: 'update' as const,
    hunks: [
      {
        oldStart: 1,
        newStart: 1,
        lines: Array.from(
          { length: 30 },
          (_, index) => `+${name}${String(index + 1).padStart(2, '0')}`,
        ),
      },
    ],
  })),
};

/** the diff rows a frame shows, by their code. */
export const codes = (text: string): string[] =>
  text.match(/\b[ab]\d\d\b/g) ?? [];
