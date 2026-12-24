import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'vitest';
import { shellWords } from '../../src/agents/tool-title.js';
import { controlPrefix, parseCommand } from '../../src/cli/cli-control.js';

const binding = {
  directory: '/task/control',
  conversation: 'conversation-one',
  activation: '11111111-1111-4111-8111-111111111111',
};

const bound = [
  '--control-dir',
  binding.directory,
  '--control-conversation',
  binding.conversation,
  '--control-activation',
  binding.activation,
];

const model = 'z-ai/glm-5.3-flash';
const localModel = 'qwen/qwen4-35b-a3b';
const protocol = "'WITCH_CONTROL_PROTOCOL=2'";

test('only the arbitrated prefix sets the control protocol through one leading env', () => {
  const plain = controlPrefix(binding, '/witch/dist/cli.js');
  const task = controlPrefix(binding, '/witch/dist/cli.js', true);
  assert.ok(!plain.includes('WITCH_CONTROL_PROTOCOL'));
  assert.ok(!plain.startsWith("'env'"));
  assert.ok(task.startsWith(`'env' ${protocol} `));
  assert.equal(task.split("'env'").length, 2);
});

test('a source launch keeps one env for its loader path and the control protocol', () => {
  const source = controlPrefix(binding, '/witch/src/cli.ts', true);
  assert.match(source, new RegExp(`^'env' ${protocol} 'TSX_TSCONFIG_PATH=`));
  assert.equal(source.split("'env'").length, 2);

  assert.ok(
    !controlPrefix(binding, '/witch/src/cli.ts').includes(
      'WITCH_CONTROL_PROTOCOL',
    ),
  );
});

test("the familiar prefix's opencode homes directory reaches the familiar command, spaces and quotes included", () => {
  const homes = '/state/it\'s "here"/opencode/41';
  const prefix = controlPrefix(binding, '/witch/dist/cli.js', false, homes);
  const words = shellWords(prefix)!.words;

  for (const runtime of ['claude', 'codex', 'opencode'] as const) {
    const { familiar } = parseCommand([
      // past node and the CLI entry
      ...words.slice(2),
      `--familiar-${runtime}`,
      'task',
      '--report-file',
      '/task/report',
      '--',
      ...(runtime === 'codex'
        ? ['-c', 'model="gpt-6-astra"']
        : runtime === 'opencode'
          ? ['--model', model]
          : ['--model', 'sonnet']),
    ]);

    assert.equal(familiar!.opencodeHomes, homes);
  }

  // a relative directory would name one place for the wrapper and another for the server it starts elsewhere
  assert.equal(
    parseCommand([
      ...words.slice(2, -2),
      '--opencode-homes',
      'homes',
      '--familiar-opencode',
      'task',
      '--report-file',
      '/task/report',
      '--',
      '--model',
      model,
    ]).familiar!.opencodeHomes,
    resolve('homes'),
  );

  assert.ok(
    !controlPrefix(binding, '/witch/dist/cli.js').includes('opencode-homes'),
  );
});

test('the opencode homes option is refused outside a familiar command', () => {
  assert.throws(() => parseCommand(['--opencode-homes', '/state/opencode/41']));

  // an empty value would resolve to the caller's directory, which a launch then clears of abandoned homes
  assert.throws(
    () =>
      parseCommand([
        ...bound,
        '--opencode-homes',
        '',
        '--familiar-opencode',
        'task',
        '--report-file',
        '/task/report',
        '--',
        '--model',
        model,
      ]),
    /--opencode-homes/,
  );

  assert.throws(() =>
    parseCommand([
      ...bound,
      '--opencode-homes',
      '/state/opencode/41',
      '--peers',
    ]),
  );

  assert.ok(parseCommand([...bound, '--peers']).control);
});

function familiar(runtime: 'opencode' | 'local', ...args: string[]) {
  return parseCommand([
    ...bound,
    `--familiar-${runtime}`,
    'review',
    '--report-file',
    'report.txt',
    '--',
    ...args,
  ]).familiar;
}

test('opencode familiar mode takes only an allowlisted model and one of its variants', () => {
  assert.deepEqual(
    familiar('opencode', '--model', model, '--effort=max')?.args,
    ['--model', model, '--effort=max'],
  );

  for (const [native, refusal] of [
    [
      ['--model', 'qwen/qwen3.8-flash'],
      /runs only z-ai\/glm-5\.3-flash, deepseek\/deepseek-v4\.1-flash, z-ai\/glm-5\.3 and moonshotai\/kimi-k3\.1-pro,/,
    ],
    [['--effort', 'high'], /requires --model/],
    [['--effort', '--model', model], /option --effort requires a value/],
    [['--model', model, '--effort', 'medium'], /lists no medium effort/],
    [['--model', model, '--agent', 'build'], /cannot include --agent/],
  ] as const)
    assert.throws(() => familiar('opencode', ...native), { message: refusal });
});

test('local familiar mode takes only a listed model and no effort', () => {
  assert.equal(familiar('local', '--model', localModel)?.runtime, 'local');

  for (const [native, refusal] of [
    [
      ['--model', model],
      /local runs only .*the models Witch lists for LM Studio/,
    ],
    [['--model', localModel, '--effort', 'high'], /takes no effort setting/],
    [['--model', localModel, '--agent', 'build'], /cannot include --agent/],
  ] as const)
    assert.throws(() => familiar('local', ...native), { message: refusal });
});
