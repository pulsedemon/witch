import { useState } from 'react';
import { Text } from 'ink';
import { elapsed } from './elapsed.js';
import { accent, colors, piped } from '../theme.js';
import { turnRate, useTick } from '../useTick.js';

const verbs = [
  'CONJURING',
  'SCRYING',
  'BREWING',
  'DIVINING',
  'INCANTING',
  'SUMMONING',
  'HEXING',
  'TRANSMUTING',
];

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const spinRate = turnRate / 2;

/** the row above the composer while the agent works, since a model can think for many seconds before it shows anything. */
export function Activity({
  startedAt,
  quietSince,
  reasonedAt,
  doing,
  compacting,
  own,
}: {
  startedAt: number;
  quietSince?: number;
  reasonedAt?: number;
  doing?: string;
  compacting?: boolean;
  /** the native agent started the run itself, so Escape can't stop it */
  own?: boolean;
}) {
  // the labels read the wall clock while rendering, which the React Compiler would cache
  'use no memo';

  const [verb] = useState(
    () => verbs[Math.floor(Math.random() * verbs.length)]!,
  );

  const step = useTick(spinRate);
  const [start] = useState(step);
  const now = Date.now();
  // a wall clock set back behind the first step would otherwise index before the first frame
  const frame = frames[Math.max(0, step - start) % frames.length];

  return (
    <Text wrap="truncate-end">
      {piped([
        colors.hex(accent)(`${frame} ${compacting ? 'COMPACTING' : verb}`),
        colors.dim(elapsed(Math.max(0, now - startedAt))),
        colors.dim(own ? 'ON ITS OWN' : 'ESC TO INTERRUPT'),
        ...(quietSince === undefined
          ? []
          : [colors.dim(`QUIET ${elapsed(Math.max(0, now - quietSince))}`)]),
        ...(reasonedAt === undefined
          ? []
          : [
              colors.dim(
                `THOUGHT ${elapsed(Math.max(0, now - reasonedAt))} AGO`,
              ),
            ]),
        ...(doing ? [colors.dim(doing)] : []),
      ])}
    </Text>
  );
}
