import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Box, Text, flushSync, useInput } from 'ink';
import { z } from 'zod';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { fullFormats } from 'ajv-formats/dist/formats.js';
import type { Question, UserRequest, UserResponse } from '../agents/types.js';
import { errorMessage } from '../errors.js';
import { Preview } from './Preview.js';
import type { PreviewHandle } from './Preview.js';
import type { PreviewPane } from './usePreview.js';
import { previewLayout } from './preview-layout.js';
import { Input } from './input/Input.js';
import { useKeysReady } from './input/useKeysReady.js';
import { linkify, plain } from './links.js';
import { useLiveState } from './useLiveState.js';
import { piped } from './theme.js';
import {
  canExpandDiff,
  diffExpansionHint,
  prepareDiff,
} from './transcript/diff.js';
import { wrapLines, wrapSourceLines } from './wrap.js';
import { textEnd } from './selection.js';
import { useFrame } from './terminal/mouse.js';
import { ScrollPage } from './ScrollPage.js';
import {
  pageAnchorAt,
  pageRowOf,
  pageStart,
  pageTop,
} from './scroll-page-layout.js';
import type { PagePosition } from './scroll-page-layout.js';

interface Props {
  request: UserRequest;
  recovering?: boolean;
  preview?: PreviewPane;
  previewHandle?: RefObject<PreviewHandle | null>;
  active?: boolean;
  width: number;
  height: number;
  cwd: string;
  copy?(text: string): void;

  current?(): boolean;

  respond(response: UserResponse, failed: () => void): void;
}

const approvals = [
  { label: 'Allow once', decision: 'accept' },
  { label: 'Decline', decision: 'decline' },
  { label: 'Cancel turn', decision: 'cancel' },
] as const;

/** `first` is the first choice offered: 1 leaves Allow once out. */
function approvalChoices(
  choices: readonly (typeof approvals)[number][],
  width: number,
  selection: number,
  first: number,
) {
  const labels = choices
    .flatMap(({ label }, index) =>
      index < first ? [] : [`${index === selection ? '› ' : '  '}${label}`],
    )
    .join('   ');

  if (wrapLines(labels, width).length === 1) return labels;

  const selected = choices[selection]!.label;

  return width < 4 ? wrapLines(selected, width)[0] : `› ${selected}`;
}

function questionHint({ multiple, options }: Question) {
  if (multiple)
    return options.length
      ? 'Type answers or option numbers separated by commas.'
      : 'Type answers separated by commas.';

  return options.length
    ? 'Type an answer or option number.'
    : 'Type an answer.';
}

export function Request({
  request,
  recovering = false,
  preview,
  previewHandle,
  width,
  height,
  cwd,
  respond: onRespond,
  copy,
  current,
  active = true,
}: Props) {
  // a request the runtime marks decline-first opens on its refusal and takes no single key that approves it
  const declineFirst = request.kind === 'approval' && !!request.declineFirst;

  const offers = (decision: (typeof approvals)[number]['decision']) =>
    !request.decisions || request.decisions.includes(decision);

  const choices = approvals.filter(({ decision }) => offers(decision));
  // `first` and the warning check withhold Allow once only from the head of the choices
  const allowOffered = offers('accept');
  const refusal = offers('decline') ? 'decline' : 'cancel';
  const refusalHint = refusal === 'decline' ? 'DECLINE' : 'CANCEL TURN';

  const [selection, selectionRef, setSelection] = useLiveState(
    declineFirst && allowOffered ? 1 : 0,
  );

  const [questionIndex, questionIndexRef, setQuestionIndex] = useLiveState(0);
  // never rendered, so a ref alone carries answers between keys
  const answers = useRef<Record<string, string[]>>({});
  const answered = useRef(false);
  const [scroll, scrollRef, setScroll] = useLiveState<PagePosition>(pageStart);
  const pagedToBlank = useRef<PagePosition | undefined>(undefined);
  const followedSelection = useRef({ question: -1, option: -1 });
  const [error, setError] = useState('');
  const [full, setFull] = useState(false);
  const ready = useKeysReady(active);
  const approval = request.kind === 'approval';
  // no Witch turn owns the request, so Ctrl+C answers it instead
  const independent = recovering || !!request.replayed;
  const form = !request.url || !!request.schema;
  const questions = approval ? undefined : request.questions;
  const question = questions?.[questionIndex];
  const options = question?.options ?? [];
  const expandable = !!request.diff && canExpandDiff(request.diff);

  const inputHeight = approval
    ? 0
    : Math.min(3, Math.max(1, Math.floor(height / 4)));

  // a warning takes its rows with the choices, ahead of the heading, the hints and the body
  const warningLines =
    approval && request.warning ? wrapLines(request.warning, width) : [];

  const warningRows = Math.min(warningLines.length, Math.max(0, height - 1));
  const controlRows = approval ? 1 + warningRows : inputHeight;
  const headingRows = Number(height >= controlRows + 2);
  const errorLines = error ? wrapLines(error, width) : [];

  const errorRows = Math.min(
    errorLines.length,
    Math.max(0, height - controlRows - headingRows),
  );

  const canAllowWithY = (first: number) =>
    allowOffered && !declineFirst && first === 0;

  const stopHint = !independent
    ? 'CTRL+C STOP TURN'
    : offers('cancel')
      ? 'CTRL+C CANCEL REQUEST'
      : 'CTRL+C DECLINE REQUEST';

  const requestHints = (first: number) =>
    [
      ...(expandable ? [diffExpansionHint(full)] : []),
      approval
        ? piped([
            '↑/↓ CHOOSE',
            'ENTER CONFIRM',
            ...(canAllowWithY(first) ? ['y ALLOW'] : []),
            `n ${refusalHint}`,
            `ESC ${refusalHint}`,
            stopHint,
          ])
        : question
          ? questionHint(question)
          : form
            ? 'Enter a JSON object with the requested fields.'
            : 'Click the URL, then press Enter when finished.',
      ...(!approval ? [piped(['ESC DECLINE', stopHint])] : []),
    ].flatMap((line) => wrapLines(line, width));

  // reserve the shortcut’s space so paging cannot resize the page itself
  const fullHints = requestHints(0);

  const hintRows = Math.min(
    fullHints.length,
    Math.max(0, height - controlRows - headingRows - errorRows - 2),
  );

  const detailBudget = Math.min(
    height - controlRows - headingRows - errorRows - hintRows,
    Math.max(2, height - 7 - Number(expandable)),
  );

  const fields = `${request.detail}${request.schema ? `\n\nRequested fields:\n${JSON.stringify(request.schema, null, 2)}` : ''}`;
  const command = request.commandTitle ? request.title : undefined;

  const detail = question
    ? `${question.title}\n\n${options.map((option, index) => `${index === selection ? '›' : ' '} ${index + 1}. ${option}`).join('\n')}`
    : `${command === undefined ? `${request.title}\n` : ''}\n${request.url ?? ''}\n${fields}`;

  const differences = request.diff;

  const renderDiff = useMemo(
    () =>
      differences?.length ? prepareDiff(differences, cwd, full) : undefined,
    [differences, cwd, full],
  );

  const { lines, commandRows } = useMemo(() => {
    const wrap = (text: string) => wrapSourceLines(linkify(text, cwd), width);

    if (command !== undefined) {
      // the title is printable ASCII, so each slice occupies exactly its length in columns
      const columns = Math.max(1, width);
      const title = [];

      for (let offset = 0; offset < command.length; offset += columns)
        title.push({ text: command.slice(offset, offset + columns), offset });

      return { lines: [title, ...wrap(detail)], commandRows: title.length };
    }

    return {
      lines:
        question || !renderDiff
          ? wrap(detail)
          : [
              ...wrap(`${request.title}\n\n${request.url ?? ''}`),
              ...renderDiff(width),
              [{ text: '', offset: 0 }],
              ...wrap(fields),
            ],
      commandRows: undefined,
    };
  }, [command, request, detail, fields, question, width, cwd, renderDiff]);

  const rows = useMemo(() => lines.flat(), [lines]);
  const allocation = previewLayout(detailBudget, rows.length, width, preview);
  const bodyHeight = allocation.body;

  const firstChoiceAt = (position: PagePosition) => {
    if (!allowOffered || !warningLines.length) return 0;

    if (warningRows < warningLines.length) return 1;

    const top = pageTop(lines, position, rows.length, bodyHeight);

    return rows
      .slice(top, Math.min(top + bodyHeight, commandRows ?? rows.length))
      .some(({ text }) => textEnd(text) !== undefined)
      ? 0
      : 1;
  };

  const firstChoice = firstChoiceAt(scroll);
  const hints = firstChoice ? requestHints(firstChoice) : fullHints;
  const chosen = Math.max(firstChoice, selection);
  const drawnFirstChoice = useRef(warningLines.length && allowOffered ? 1 : 0);

  useFrame(() => {
    drawnFirstChoice.current = firstChoice;

    if (pagedToBlank.current === scroll) pagedToBlank.current = undefined;
  });

  const selectedRow =
    question && options[selection] !== undefined
      ? wrapSourceLines(question.title, width).flat().length +
        1 +
        options
          .slice(0, selection)
          .reduce(
            (rows, option, index) =>
              rows +
              wrapSourceLines(`  ${index + 1}. ${option}`, width).flat().length,
            0,
          )
      : undefined;

  useEffect(() => {
    if (
      selectedRow === undefined ||
      bodyHeight <= 0 ||
      (followedSelection.current.question === questionIndex &&
        followedSelection.current.option === selection)
    )
      return;

    followedSelection.current = { question: questionIndex, option: selection };

    setScroll((current) => {
      const row = pageRowOf(lines, current);

      const next = Math.max(
        0,
        Math.min(selectedRow, Math.max(row, selectedRow - bodyHeight + 1)),
      );

      return next === row ? current : pageAnchorAt(lines, next);
    });
  }, [selectedRow, bodyHeight, questionIndex, selection, lines]);

  // the request can stay mounted through more keys in the same read.
  const respond = (response: UserResponse) => {
    if (answered.current) return;

    answered.current = true;

    onRespond(response, () => {
      if (current?.() ?? true) answered.current = false;
    });
  };

  useInput((input, key) => {
    if (!active || key.eventType === 'release') return;

    if (key.ctrl && input === 'c') return;

    if (key.ctrl && input === 'o' && expandable) {
      flushSync(() => {
        setFull((previous) => !previous);
        setScroll(pageStart);
      });

      return;
    }

    if (!ready) return;

    if (key.escape) {
      respond({ decision: refusal });

      return;
    }

    const count = approval
      ? choices.length
      : questions?.[questionIndexRef.current]?.options.length;

    if (!count) return;

    // step from the drawn choice and any arrow keys since the last draw
    const at = Math.max(drawnFirstChoice.current, selectionRef.current);

    const first = Math.max(
      drawnFirstChoice.current,
      firstChoiceAt(scrollRef.current),
    );

    if (key.upArrow || key.downArrow) {
      const next = at + (key.upArrow ? -1 : 1);

      if (next >= first && next < count) setSelection(next);
    }

    if (approval) {
      const unmodified = !key.ctrl && !key.meta && !key.super;

      if (unmodified && input === 'y' && canAllowWithY(first))
        respond({ decision: 'accept' });

      if (unmodified && input === 'n') respond({ decision: refusal });

      if (key.return) {
        // only explicit paging can select the refusal before the replacement frame is drawn
        if (at < first && pagedToBlank.current !== scrollRef.current) return;

        respond({ decision: choices[Math.max(first, at)]!.decision });
      }
    }
  });

  const submit = (text: string): boolean => {
    const index = questionIndexRef.current;
    const question = questions?.[index];

    if (question) {
      const options = question.options;
      const selected = options[selectionRef.current];

      const values = text.trim()
        ? (question.multiple ? text.split(',') : [text]).map((value) => {
            const number = Number(value.trim());

            return Number.isInteger(number) &&
              number > 0 &&
              number <= options.length
              ? options[number - 1]!
              : value.trim();
          })
        : selected !== undefined
          ? [selected]
          : [];

      if (!values.length) return false;

      const next = { ...answers.current, [question.id]: values };

      if (index + 1 === questions?.length)
        respond({ decision: 'accept', answers: next });
      else {
        answers.current = next;
        setQuestionIndex(index + 1);
        setSelection(0);
        setScroll(pageStart);
      }

      return true;
    }

    const json = text.trim() || '{}';
    let content: UserResponse['content'];

    if (form)
      try {
        content = z.record(z.string(), z.unknown()).parse(JSON.parse(json));
      } catch {
        setError('Enter a JSON object matching the requested fields.');

        return false;
      }

    if (request.schema) {
      // MCP allows any $schema, and Ajv2020 throws on a meta-schema it lacks
      const validator = new Ajv2020({
        strict: false,
        validateSchema: false,
        formats: fullFormats,
      });

      let valid: boolean;

      try {
        valid = validator.validate(request.schema, content);
      } catch (error) {
        // Ajv compiles the schema here, and one it can't compile is the agent's fault, not the answer's
        setError(
          plain(`The request's schema can't be used: ${errorMessage(error)}`),
        );

        return false;
      }

      if (!valid) {
        // Ajv quotes the agent's property names, escapes included
        setError(plain(validator.errorsText()));

        return false;
      }
    }

    respond({ decision: 'accept', content });

    return true;
  };

  return (
    <Box flexDirection="column" height={height} overflow="hidden">
      <Box height={headingRows} flexShrink={0} overflow="hidden">
        <Text bold color="yellow" wrap="truncate-end">
          {question
            ? `Question ${questionIndex + 1}/${questions?.length}`
            : approval
              ? 'Approval required'
              : 'Input requested'}
        </Text>
      </Box>
      <Preview
        pane={preview}
        width={width}
        layout={allocation}
        request={request.id}
        ref={previewHandle}
      />
      <ScrollPage
        width={width}
        identity={question ?? request.instance ?? request}
        copy={copy}
        current={() =>
          (current?.() ?? true) && questionIndexRef.current === questionIndex
        }
        lines={lines}
        active={active}
        height={bodyHeight}
        scroll={scroll}
        setScroll={setScroll}
        setKeyboardScroll={(position) => {
          const current = scrollRef.current;

          const paging =
            pagedToBlank.current === current || !firstChoiceAt(current);

          pagedToBlank.current =
            paging && firstChoiceAt(position) ? position : undefined;

          setScroll(position);
        }}
        previewHandle={previewHandle}
      />
      <Box height={hintRows} flexShrink={0} overflow="hidden">
        <Text dimColor>{hints.slice(0, hintRows).join('\n')}</Text>
      </Box>
      {approval ? (
        <>
          <Box height={warningRows} flexShrink={0} overflow="hidden">
            <Text bold color="yellow">
              {warningLines.slice(0, warningRows).join('\n')}
            </Text>
          </Box>
          <Box height={1} flexShrink={0}>
            <Text wrap="truncate-end">
              {approvalChoices(choices, width, chosen, firstChoice)}
            </Text>
          </Box>
        </>
      ) : (
        <Input
          key={questionIndex}
          width={width}
          height={inputHeight}
          active={active && ready}
          secret={question?.secret}
          multiline={!question}
          placeholder={question ? 'Your answer' : '{}'}
          onSubmit={submit}
        />
      )}
      <Box height={errorRows} flexShrink={0} overflow="hidden">
        <Text color="red">
          {errorLines.slice(errorLines.length - errorRows).join('\n')}
        </Text>
      </Box>
    </Box>
  );
}
