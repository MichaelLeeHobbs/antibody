// A Read or shell result that puts a lot of text in the context is logged, and the cheaper form is
// named once per agent (#113). It never refuses a call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, ROOT, call, cli, events, hook, tempHome } from './helpers.mjs';
import { printedBy } from '../lib/events.mjs';

const LIMIT = 20000;
const text = (n) => 'x'.repeat(n);
const post = (h, tool, input, tool_response, extra) => hook(h.env, { hook_event_name: 'PostToolUse', ...call(tool, input, extra), tool_response });
const read = (h, n, input = {}, extra) => post(h, 'Read', { file_path: '/repo/big.ts', ...input }, { type: 'text', file: { filePath: '/repo/big.ts', content: text(n), numLines: 1, startLine: 1, totalLines: 1 } }, extra);
const bash = (h, n, response = {}, extra, command = 'cat big.ts') => post(h, 'Bash', { command }, { stdout: text(n), stderr: '', interrupted: false, isImage: false, ...response }, extra);
const large = (h) => events(h.env, { all: true }).filter((e) => e.kind === 'large-output');
const setup = (config) => {
  const h = tempHome();
  cli(h.env, 'init');
  if (config) writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify(config));
  return h;
};

test('a large Read or shell result names the cheaper form once per agent and tool, and every one is logged', () => {
  const h = setup();
  const first = read(h, LIMIT);
  assert.match(first.additionalContext, /20,000 characters .*offset and limit/);
  assert.equal(read(h, LIMIT + 1), null, 'told once');
  const shell = bash(h, LIMIT);
  assert.match(shell.additionalContext, /Grep tool with head_limit.*Explore subagent/, 'a shell result has its own hint');
  assert.equal(bash(h, LIMIT, {}, {}, 'git diff'), null);

  const sub = { agent_id: 'a1', agent_type: 'builder' };
  assert.ok(read(h, LIMIT, {}, sub), 'a subagent has its own context, so it is told too');
  assert.doesNotMatch(bash(h, LIMIT, {}, sub).additionalContext, /Explore/, 'a subagent is not sent to start another');

  assert.deepEqual(large(h).map((e) => [e.tool, e.chars, e.hint, e.agent_id]), [
    ['Read', LIMIT, 'given', undefined], ['Read', LIMIT + 1, 'had', undefined], ['Bash', LIMIT, 'given', undefined], ['Bash', LIMIT, 'had', undefined],
    ['Read', LIMIT, 'given', 'a1'], ['Bash', LIMIT, 'given', 'a1'],
  ]);
  assert.equal(large(h)[0].input.file_path, '/repo/big.ts');
  assert.equal(large(h)[3].command, 'git diff');
  const said = events(h.env, { all: true }).filter((e) => e.kind === 'said');
  assert.deepEqual(said.map((e) => [e.what, e.about]), large(h).filter((e) => e.hint === 'given').map((e) => ['large-output', e.id]), 'what it costs is counted');

  hook(h.env, { hook_event_name: 'SessionStart', session_id: 'test-session', cwd: '/repo', source: 'compact' });
  assert.ok(read(h, LIMIT), 'a compaction drops what was said, so it is said again');
  h.done();
});

test('it only informs: the hook gives no decision, exits 0 and leaves the result as it is', () => {
  const h = setup();
  for (const [tool, input, tool_response] of [['Read', { file_path: '/repo/a' }, { type: 'text', file: { content: text(90000) } }], ['Bash', { command: 'cat a' }, { stdout: text(29000), stderr: '' }]]) {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PostToolUse', ...call(tool, input), tool_response }), env: h.env, encoding: 'utf8' });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
  }
  h.done();
});

test('only text the model was given counts', () => {
  const h = setup();
  assert.equal(read(h, LIMIT - 1), null);
  assert.equal(bash(h, LIMIT - 1), null);
  assert.equal(bash(h, 30000, { persistedOutputPath: '/tmp/out.txt', persistedOutputSize: 75000 }), null, 'Claude Code gave the model a short preview');
  assert.equal(bash(h, 30000, { isImage: true }), null);
  assert.equal(post(h, 'Read', { file_path: '/repo/a.png' }, { type: 'image', file: { base64: text(90000) } }), null);
  assert.equal(post(h, 'Read', { file_path: '/repo/a.ts' }, { type: 'file_unchanged', file: { filePath: '/repo/a.ts' } }), null);
  for (const r of [undefined, null, text(90000)]) for (const tool of ['Read', 'Bash']) assert.equal(post(h, tool, { command: 'x' }, r), null);
  assert.deepEqual(large(h), []);
  assert.ok(bash(h, LIMIT - 10, { stderr: text(10) }), 'stderr reaches the model too');
  assert.ok(!events(h.env, { all: true }).some((e) => e.kind === 'error'));
  h.done();
});

test('a Read of a range is logged but told nothing, and does not spend the hint', () => {
  const h = setup();
  assert.equal(read(h, LIMIT, { offset: 100 }), null);
  assert.equal(read(h, LIMIT, { limit: 900 }), null);
  assert.deepEqual(large(h).map((e) => [e.input.offset, e.input.limit, e.hint]), [[100, undefined, undefined], [undefined, 900, undefined]]);
  assert.ok(read(h, LIMIT));
  h.done();
});

test('largeOutputChars moves the threshold, and 0 turns it off', () => {
  const low = setup({ largeOutputChars: 5000 });
  assert.ok(read(low, 5000));
  assert.equal(read(low, 4999, {}, { session_id: 's2' }), null);
  low.done();
  const off = setup({ largeOutputChars: 0 });
  assert.equal(read(off, 90000), null);
  assert.equal(bash(off, 29000), null);
  assert.deepEqual(large(off), []);
  off.done();
});

test('the after-call matcher covers Read by its exact name, and not Grep', () => {
  const [{ matcher }] = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.PostToolUse;
  const re = new RegExp(matcher);
  for (const tool of ['Read', 'Bash', 'PowerShell', 'TaskStop', 'mcp__x__update_plan']) assert.ok(re.test(tool), tool);
  for (const tool of ['ReadMcpResourceTool', 'mcp__files__Read', 'Grep', 'Glob']) assert.ok(!re.test(tool), tool);
});

test('a large output is put down to a command only when no other in the call could have printed it', () => {
  const by = (command, tool = 'Bash') => printedBy(tool, command);
  for (const [command, name] of [
    ['cd /r && cat src/big.ts', 'cat'],
    ['echo A; cat a.ts; echo B; cat b.ts', 'cat'],
    ['grep -rn foo src | sort | head -900', 'grep'],
    ['npm run build > out.txt 2>&1; cat out.txt', 'cat'],
    ['npm run build 2>&1', 'npm run'],
    ['for f in a b; do cat "$f"; done', 'cat'],
    ['cd /r && git log -p', 'git log'],
    ['git status && cat src/big.ts', null],
    ['cat src/big.ts; git status', null],
    ['cd /r && grep -rn foo src && npm run build', null],
    ['FOO=1', null],
    ['', null],
    [undefined, null],
  ]) assert.equal(by(command), name, String(command));
  assert.equal(by('Set-Location C:\\r; Get-Content a.txt', 'PowerShell'), 'get-content');
  assert.equal(by('Get-Content a.txt | Select-Object -First 900', 'PowerShell'), 'get-content');
});

test('the report lists the costliest shapes, and nothing else counts a large output as trouble', () => {
  const h = setup();
  bash(h, 21000, {}, {}, 'git diff origin/main...HEAD');
  const report = cli(h.env, 'report').out;
  assert.match(report, /^Events: none; 0 sessions\.$/m);
  assert.match(report, /^## Not covered by any issue \(0 events\)/m);
  read(h, 50000);
  read(h, 30000);
  read(h, 22000, { offset: 1 });
  bash(h, 25000, {}, {}, 'git diff main');
  bash(h, 24000, {}, { session_id: 's2' }, 'cd src && cat a.ts');
  bash(h, 21500, {}, { session_id: 's2' }, 'cat a.ts; git status');
  const section = cli(h.env, 'report').out.split('## Large outputs\n')[1].split('\n\n')[0].split('\n');
  assert.equal(section[0], '7 Read and shell results at or over the threshold (largeOutputChars, now 20,000) put 193,500 characters in the context of 2 sessions. 3 came with the hint; 3 came later in an agent that had it.');
  assert.deepEqual(section.slice(1), [
    '- Read, the whole file: 2x, 80,000 characters', '  largest (50,000): "/repo/big.ts"',
    '- Bash git diff: 2x, 46,000 characters', '  largest (25,000): "git diff main"',
    '- Bash cat: 1x, 24,000 characters', '  largest (24,000): "cd src && cat a.ts"',
    '- Read, a range: 1x, 22,000 characters', '  largest (22,000): "/repo/big.ts"',
    '- Bash (which command printed it is not known): 1x, 21,500 characters', '  largest (21,500): "cat a.ts; git status"',
  ]);
  assert.match(cli(h.env, 'friction').out, /T4 characters said to the model: .*large-output 3x/);
  h.done();
  const none = setup();
  assert.doesNotMatch(cli(none.env, 'report').out, /Large outputs/);
  none.done();
});
