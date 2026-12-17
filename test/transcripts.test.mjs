import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addRule, cli, tempHome } from './helpers.mjs';
import { completions, holdsBack, replayRule, shellCalls } from '../lib/transcripts.mjs';
import { compile } from '../lib/rules.mjs';

// One transcript line per tool call and one per its result, as Claude Code writes them.
const use = (id, command, tool = 'Bash') => JSON.stringify({ type: 'assistant', cwd: '/repo', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input: { command } }] } });
const result = (id, text, isError = false) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] } });
const chat = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } });

function seed(h, { main = [], sub = [] }) {
  const proj = join(h.env.CLAUDE_CONFIG_DIR, 'projects', 'C--repo');
  mkdirSync(join(proj, 's1', 'subagents'), { recursive: true });
  writeFileSync(join(proj, 's1.jsonl'), [chat, ...main].join('\n') + '\n');
  writeFileSync(join(proj, 's1', 'subagents', 'agent-a1.jsonl'), sub.join('\n') + '\n');
}

const twgForce = { id: 'twg.force', match: { name: 'twg', hasFlag: '--force' }, message: 'Never force.', cases: { fire: ['twg push --force'], pass: ['twg push'] } };

test('the transcripts give every shell call with how it ended, from main sessions and subagents', () => {
  const h = tempHome();
  seed(h, {
    main: [use('t1', 'twg push --force'), result('t1', 'pushed'), use('t2', 'twg push --force x'), result('t2', 'Exit code 1\nerror: rejected', true), use('r1', 'x', 'Read'), result('r1', 'file')],
    sub: [use('t3', 'twg push --force y'), result('t3', 'PreToolUse:Bash hook error: antibody [twg.force] Never force.', true), use('t4', 'ls'), result('t4', 'a.txt')],
  });
  const c = shellCalls({ dir: join(h.env.CLAUDE_CONFIG_DIR, 'projects') });
  assert.equal(c.files, 2);
  assert.deepEqual(c.calls.map((x) => [x.command, x.outcome]).sort(), [['ls', 'ok'], ['twg push --force', 'ok'], ['twg push --force x', 'failed'], ['twg push --force y', 'unjudged']].sort());
  const hits = replayRule(compile(twgForce), c.calls);
  assert.deepEqual([hits.ok.length, hits.failed.length, hits.unjudged.length], [1, 1, 1]);
  assert.equal(holdsBack(hits, { minHits: 3, maxRanFine: 0.34 }), null, 'two judged hits are too few to say');
  assert.equal(holdsBack(hits, { minHits: 2, maxRanFine: 0.34 }), true, 'one of two ran fine');
  assert.equal(shellCalls({ dir: join(h.dir, 'nowhere') }).files, 0);
  h.done();
});

test('the report holds back a shadow rule whose transcript hits mostly ran fine, and passes one whose hits failed', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const ok = (n) => [use(`o${n}`, `twg push --force ${n}`), result(`o${n}`, 'pushed')];
  const bad = (n) => [use(`b${n}`, `twg get --id ${n}`), result(`b${n}`, 'Exit code 2\nerror: unknown option --id', true)];
  seed(h, { main: [...ok(1), ...ok(2), ...ok(3), ...bad(1), ...bad(2)], sub: [...bad(3)] });
  addRule(h, twgForce, { promote: false });
  addRule(h, { id: 'twg.id', match: { name: 'twg', hasFlag: '--id' }, message: 'Ids are positional.', cases: { fire: ['twg get --id 1'], pass: ['twg get 1'] } }, { promote: false });
  // Shadow hits in the log, enough for the counts.
  for (const [rule, cmd] of [['twg.force', 'twg push --force'], ['twg.id', 'twg get --id 9']]) {
    for (const s of ['s1', 's2', 's3']) {
      writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: `e${rule}${s}`, ts: new Date().toISOString(), kind: 'shadow', rule, tool: 'Bash', command: cmd, session_id: s }) + '\n', { flag: 'a' });
    }
  }
  const rr = cli(h.env, 'report', '--days', '7');
  assert.equal(rr.code, 0, rr.err);
  const rep = rr.out;
  const block = (id) => rep.split('\n').slice(rep.split('\n').findIndex((l) => l.startsWith(`- ${id} `))).slice(0, 7).join('\n');
  assert.match(block('twg.force'), /held back: most of its calls in the transcripts ran fine/);
  assert.match(block('twg.force'), /3 of 6 shell calls hit: 3 ran fine, 0 failed, 0 refused or broke/);
  assert.match(block('twg.force'), /ran fine: "twg push --force 3"/);
  assert.match(block('twg.id'), /ready to promote/);
  assert.match(block('twg.id'), /3 of 6 shell calls hit: 0 ran fine, 3 failed/);

  const rp = cli(h.env, 'replay', '--transcripts', '--rule', 'twg.force').out;
  assert.match(rp, /transcripts, last 30 days: 2 files, 6 shell calls/);
  assert.match(rp, /- twg\.force \[shadow deny\] 3 hits: 3 ran fine, 0 failed, 0 not judged  MOSTLY RAN FINE/);
  h.done();
});

test('each call counts once; a hang is a failure; workflow agents, subagent scope and the window are honoured', () => {
  const h = tempHome();
  const proj = join(h.env.CLAUDE_CONFIG_DIR, 'projects', 'C--repo');
  const wf = join(proj, 's1', 'subagents', 'workflows', 'wf_1');
  mkdirSync(wf, { recursive: true });
  const old = JSON.stringify({ type: 'assistant', timestamp: '2020-01-01T00:00:00Z', cwd: '/repo', message: { content: [{ type: 'tool_use', id: 'old', name: 'Bash', input: { command: 'twg push --force old' } }] } });
  const hang = JSON.stringify({ type: 'user', toolUseResult: { stdout: '', backgroundTaskId: 'b1', timedOutAfterMs: 600000 }, message: { content: [{ type: 'tool_result', tool_use_id: 'h1', is_error: false, content: 'moved to the background' }] } });
  const sub = (id, command) => JSON.stringify({ type: 'assistant', agentId: 'a7', cwd: '/repo', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  // The same call twice in one file, as a resumed session writes it.
  writeFileSync(join(proj, 's1.jsonl'), [use('t1', 'twg push --force'), result('t1', 'ok'), use('t1', 'twg push --force'), result('t1', 'ok'), old, result('old', 'ok'), use('h1', 'twg push --force h'), hang].join('\n') + '\n');
  writeFileSync(join(wf, 'agent-x.jsonl'), [sub('w1', 'twg push --force w'), result('w1', 'ok')].join('\n') + '\n');
  const c = shellCalls({ dir: join(h.env.CLAUDE_CONFIG_DIR, 'projects') });
  assert.deepEqual(c.calls.map((x) => [x.command, x.outcome, x.agentId]).sort(), [['twg push --force', 'ok', ''], ['twg push --force h', 'failed', ''], ['twg push --force w', 'ok', 'a7']].sort());
  const mainOnly = compile({ ...twgForce, scope: { agent: 'main' } });
  assert.equal(replayRule(mainOnly, c.calls).ok.length, 1, 'the subagent call is not the main session\'s');
  h.done();
});

test('only the queued notice of a finished task says when it ended', () => {
  const h = tempHome();
  const file = join(h.dir, 's.jsonl');
  const notice = (id, status, summary = 'x') => `<task-notification>\n<task-id>${id}</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>${summary}</summary>\n</task-notification>`;
  const queue = (content, { operation = 'enqueue', timestamp = '2026-12-01T00:00:05Z' } = {}) => JSON.stringify({ type: 'queue-operation', operation, timestamp, content });
  writeFileSync(file, [
    queue(notice('done1', 'completed')),
    queue(notice('done1', 'completed'), { operation: 'remove', timestamp: '2026-12-01T00:09:00Z' }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:09:00Z', message: { content: notice('done1', 'completed') } }),
    queue(notice('failed1', 'failed')),
    queue(notice('killed1', 'killed')),
    queue(notice('progress1', null, 'printed <status>completed</status>')),
    chat,
    queue(`why did I get ${notice('quoted1', 'completed')}`),
    queue(notice('undated1', 'completed'), { timestamp: 'soon' }),
    '{"type":"queue-operation","operation":"enqueue","content":"<task-notification>',
  ].join('\n'));
  const at = Date.parse('2026-12-01T00:00:05Z');
  assert.deepEqual([...completions(file)], [['done1', at], ['failed1', at], ['killed1', at]]);
  assert.equal(completions(join(h.dir, 'nowhere.jsonl')).size, 0);
  assert.equal(completions(undefined).size, 0);
  h.done();
});

test('the report redacts a command it prints from the transcripts', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const tok = 'ghp_' + 'a'.repeat(36);
  seed(h, { main: [1, 2, 3].flatMap((n) => [use(`o${n}`, `twg push --force --token ${tok}`), result(`o${n}`, 'pushed')]) });
  addRule(h, twgForce, { promote: false });
  for (const s of ['s1', 's2', 's3']) writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: `e${s}`, ts: new Date().toISOString(), kind: 'shadow', rule: 'twg.force', tool: 'Bash', command: 'twg push --force', session_id: s }) + '\n', { flag: 'a' });
  const rr = cli(h.env, 'report', '--days', '7');
  assert.equal(rr.code, 0, rr.err);
  const rep = rr.out;
  assert.match(rep, /ran fine: .*\[REDACTED\]/);
  assert.doesNotMatch(rep, new RegExp(tok));
  h.done();
});

test('with no transcripts the report says so and judges on hit counts alone', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, twgForce, { promote: false });
  for (const s of ['s1', 's2', 's3']) writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: `e${s}`, ts: new Date().toISOString(), kind: 'shadow', rule: 'twg.force', tool: 'Bash', command: 'twg push --force', session_id: s }) + '\n', { flag: 'a' });
  const rr = cli(h.env, 'report', '--days', '7');
  assert.equal(rr.code, 0, rr.err);
  const rep = rr.out;
  assert.match(rep, /transcripts: none readable, so it is judged on its hit counts alone/);
  h.done();
});
