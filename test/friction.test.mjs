import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, call, cli, events, hook, tempHome } from './helpers.mjs';
import { format, measure } from '../lib/friction.mjs';

const DAY = 864e5;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
let seq = 0;
// One synthetic event, `ago` days before NOW. Later calls with the same `ago` sort after earlier ones.
const ev = (kind, ago, extra = {}) => ({ id: extra.id || `x${++seq}`, ts: new Date(NOW - ago * DAY + ++seq).toISOString(), kind, ...extra });
// A rule that refuses any command with "bad" in it.
const denyBad = { id: 't.bad', tools: ['Bash'], scope: {}, state: 'enforce', action: 'deny', check: (ctx) => (ctx.command?.includes('bad') ? { action: 'deny', message: 'no' } : null) };
const issue = { id: 'AB-0001', title: 'tool takes keys positionally', when: { tool: 'Bash', command: '^tool\\b' }, fixedAt: new Date(NOW - 5 * DAY).toISOString() };

function sample() {
  const bash = (command, session_id, extra = {}) => ({ tool: 'Bash', command, session_id, ...extra });
  return [
    // Before the window: where bookkeeping starts, two old stdin-hang refusals, and the issue's sightings before its fix.
    ev('session', 10, { session_id: 'p0' }),
    ev('block', 20, { ...bash('bad stdin', 'p0'), rule: 'core.stdin-hang' }),
    ev('block', 20, { ...bash('fine now', 'p0'), rule: 'core.stdin-hang' }),
    ...Array.from({ length: 8 }, (_, k) => ev('failure', 9, bash('tool --id 1', k % 2 ? 'p1' : 'p2'))),
    // The window: four sessions started, two of them did anything.
    ...['s1', 's2', 's3', 's4'].map((s) => ev('session', 1, { session_id: s })),
    ev('stale-plan', 1, { id: 'n1', ...bash('git push', 's1') }),
    ev('said', 1, { what: 'stale-plan', chars: 200, session_id: 's1' }),
    ev('plan-update', 1, { session_id: 's1', after: 'n1', afterMs: 60000 }),
    ev('stale-plan', 1, { id: 'n2', ...bash('git push', 's1') }),
    ev('said', 1, { what: 'stale-plan', chars: 200, session_id: 's1' }),
    ev('plan-update', 1, { session_id: 's1', after: 'n2', afterMs: 20 * 60000 }),
    ev('said', 1, { what: 'stale-plan', chars: 200, session_id: 's1', agent_id: 'a1' }),
    ev('block', 1, { id: 'b1', ...bash('fine now', 's1'), rule: 't.bad' }),
    ev('block', 1, { id: 'b2', ...bash('bad but right', 's1'), rule: 't.bad' }),
    ev('block', 1, { id: 'b3', ...bash('bad', 's2'), rule: 't.bad' }),
    ev('said', 1, { what: 'deny', chars: 100, session_id: 's1' }),
    ev('said', 1, { what: 'stop', chars: 300, session_id: 's2', events: ['f5'] }),
    ev('said', 1, { what: 'rewrite', chars: 500, session_id: 's2' }),
    ev('rewrite', 1, bash('tail -5 a b', 's2')),
    ev('rewrite', 1, bash('tail -5 c d', 's2')),
    // Recovered failures: one answered with a fix, one as a test run, one not at all.
    ev('failure', 1, { id: 'f1', ...bash('pnpm lint', 's1') }),
    ev('recovery', 1, { ...bash('pnpm lint --fix', 's1'), after: 'f1' }),
    ev('failure', 1, { id: 'f2', ...bash('pnpm test', 's1') }),
    ev('recovery', 1, { ...bash('pnpm test x', 's1'), after: 'f2' }),
    ev('failure', 1, { id: 'f5', ...bash('curl x', 's2') }),
    ev('recovery', 1, { ...bash('curl y', 's2'), after: 'f5' }),
    // The fixed issue came back twice; one got its fix handed back. Its rule's own block is not a sighting.
    ev('failure', 1, { id: 'f3', ...bash('tool --id 2', 's1') }),
    ev('said', 1, { what: 'recall', chars: 150, session_id: 's1', about: 'f3' }),
    ev('recovery', 1, { ...bash('tool 2', 's1'), after: 'f3' }),
    ev('failure', 1, { id: 'f4', ...bash('tool --id 3', 's2') }),
    ev('block', 1, { id: 'b4', ...bash('tool --id 4 # bad', 's2'), rule: 't.bad' }),
    ev('note', 1, { type: 'fix', after: 'f1', text: 'use --fix' }),
    ev('note', 1, { type: 'test', after: 'f2', text: 'red test' }),
    ev('note', 1, { type: 'fix', after: 'b2', text: 'the rule is wrong here' }),
  ].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

test('friction: every number comes out of the event log as the hill-climb defines it', () => {
  const m = measure(sample(), { rules: [denyBad], issues: [issue], days: 7, now: NOW });
  assert.equal(m.sessions, 4, 'sessions that only started count too');
  assert.equal(m.started, 4);
  assert.equal(m.covPartial, false, 'bookkeeping began before the window');
  assert.deepEqual(m.t1, { toSubagents: 1, of: 3 });
  assert.deepEqual(m.t2, { soft: 1, notes: 3, per100: 25 });
  assert.deepEqual(m.t3, { wrong: 2, of: 4, passNow: 1, disputed: 1 }, 'b1 passes today, b2 was disputed, b3 and b4 stand');
  assert.equal(m.t4.chars, 200 * 3 + 100 + 300 + 500 + 150);
  assert.equal(m.t4.perSession, 1650 / 4);
  assert.deepEqual(m.t4.what['stale-plan'], { n: 3, chars: 600 });
  assert.deepEqual(m.t5, { refusals: 100, stopBlocks: 25, notes: 75 });
  assert.deepEqual(m.t6, { messages: 25, rewrites: 50 });
  assert.deepEqual(m.g1, { refused: 1, of: 2 }, 'G1 reads the whole log, not just the window');
  assert.deepEqual(m.g2, { recalled: 1, of: 2 });
  assert.equal(m.g3.length, 1);
  assert.deepEqual([m.g3[0].before, m.g3[0].after], [{ n: 8, sessions: 2, per100: 400 }, { n: 2, sessions: 2, per100: 100 }], 'the block after the fix is not a sighting');
  assert.deepEqual(m.g4, { noted: 2, fix: 1, of: 3 }, 'failures that matched a known issue are left out');
  assert.deepEqual(m.g5, { followed: 1, of: 2 }, 'a list update 20 minutes later does not count');

  const text = format(m);
  assert.match(text, /T1 task-list reminders sent to subagents: 1 of 3 \(33\.3%\)/);
  assert.match(text, /G5 .*: 1 of 2 \(50%\)/);
  assert.doesNotMatch(text, /WORSE/);
  assert.doesNotMatch(text, /not in this log yet/);
});

test('friction: a log from before the bookkeeping says what it cannot measure, and flags a fix that made things worse', () => {
  const old = sample().filter((e) => !['session', 'said', 'plan-update'].includes(e.kind));
  const worse = [...old, ...Array.from({ length: 20 }, () => ev('failure', 1, { tool: 'Bash', command: 'tool --id 9', session_id: 's1' }))].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const m = measure(worse, { rules: [denyBad], issues: [issue], days: 7, now: NOW });
  assert.equal(m.covFrom, null);
  assert.equal(m.sessions, 2, 'only sessions that hit an event are visible');
  assert.equal(m.t4.perSession, null);
  assert.equal(m.t5.stopBlocks, null);
  const text = format(m);
  assert.match(text, /No session starts are logged in this window/);
  assert.match(text, /T1 .*not in this log yet/);
  assert.match(text, /WORSE AB-0001 \(fixed 2026-12-01\): 400 -> 1,100/);
});

test('the hook logs what it says, who it said it to, and every session start', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows');
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  hook(env, { hook_event_name: 'SessionStart', session_id: 'test-session', cwd: '/repo', source: 'startup' });
  const deny = hook(env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'grep -n TODO' }, { agent_id: 'agent-7' }) });
  const rw = hook(env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'tail -5 a.log b.log' }) });
  assert.equal(hook(env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls' }) }), null);
  const failed = hook(env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'curl x' }), error: 'Exit code 7\nerror: no route' });
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'test-session', cwd: '/repo' }), env, encoding: 'utf8' });
  const stop = JSON.parse(r.stdout);

  const all = events(env, { all: true });
  assert.deepEqual(all.filter((e) => e.kind === 'session').map((e) => [e.session_id, e.source]), [['test-session', 'startup']]);
  const failure = all.find((e) => e.kind === 'failure');
  assert.deepEqual(
    all.filter((e) => e.kind === 'said').map((e) => [e.what, e.chars, e.agent_id, e.rules ?? e.about ?? e.events]),
    [
      ['deny', deny.permissionDecisionReason.length, 'agent-7', ['core.stdin-hang']],
      ['rewrite', rw.additionalContext.length, undefined, ['gbw.tail-short-multi']],
      ['failure', failed.additionalContext.length, undefined, failure.id],
      ['stop', stop.reason.length, undefined, [failure.id]],
    ],
    'one said event per message, none for the call that got no message',
  );
  assert.equal(all.find((e) => e.kind === 'block').agent_id, 'agent-7', 'a rule hit names the subagent it stopped');
  assert.deepEqual(events(env).map((e) => e.kind), ['block', 'rewrite', 'failure'], 'the default view leaves bookkeeping out');

  const out = cli(env, 'friction');
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /Sessions: 1, 1 with a logged start/);
  assert.match(out.out, /T5 forced extra turns: refusals 100, Stop blocks 100, notes 0/);
  const report = cli(env, 'report').out;
  assert.match(report, /Events: [^\n]*failure 1/);
  assert.doesNotMatch(report, /Events: [^\n]*\b(said|session|plan-update) \d/, 'the review\'s report does not count bookkeeping');
  h.done();
});

test('a subagent is never reminded about the task list, and its own list does not reset the session\'s', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const post = (tool, input, extra = {}) => hook(h.env, { hook_event_name: 'PostToolUse', ...call(tool, input, extra), tool_response: 'ok' });
  const f = join(h.env.ANTIBODY_HOME, 'state', 'plans', 'test-session.json');
  post('TodoWrite', { todos: [] });
  const hourAgo = Date.now() - 3600e3;
  writeFileSync(f, JSON.stringify({ ts: hourAgo }));

  assert.equal(post('Bash', { command: 'git commit -m x' }, { agent_id: 'agent-7' }), null, 'the subagent committed; the list is its parent\'s');
  post('TodoWrite', { todos: [] }, { agent_id: 'agent-7' });
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).ts, hourAgo, 'a subagent\'s list is not the one the person watches');
  assert.match(post('Bash', { command: 'git commit -m x' }).additionalContext, /task list hasn't changed/, 'the session itself still hears about it');
  assert.equal(events(h.env).filter((e) => e.kind === 'stale-plan').length, 1);
  h.done();
});

test('each reminder the list does not answer doubles the wait; a list update starts over and is logged', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const post = (tool, input) => hook(h.env, { hook_event_name: 'PostToolUse', ...call(tool, input), tool_response: 'ok' });
  const f = join(h.env.ANTIBODY_HOME, 'state', 'plans', 'test-session.json');
  const push = { command: 'git push' };
  const min = 60e3;
  const stale = Date.now() - 600 * min;
  post('TodoWrite', { todos: [] });
  const ago = (told, mins) => writeFileSync(f, JSON.stringify({ ts: stale, toldAt: Date.now() - mins * min, told, toldId: 'eprev' }));

  writeFileSync(f, JSON.stringify({ ts: stale }));
  assert.ok(post('Bash', push), 'first reminder');
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).told, 1);
  ago(1, 14);
  assert.equal(post('Bash', push), null, 'second waits 15 minutes');
  ago(1, 16);
  assert.ok(post('Bash', push), 'then comes');
  ago(2, 29);
  assert.equal(post('Bash', push), null, 'third waits 30 minutes');
  ago(2, 31);
  assert.ok(post('Bash', push));
  ago(4, 119);
  assert.equal(post('Bash', push), null, 'fifth waits 2 hours');
  // A plan file written before reminders were counted has toldAt and no count: it waits the base 15 minutes.
  writeFileSync(f, JSON.stringify({ ts: stale, toldAt: Date.now() - 16 * min }));
  assert.ok(post('Bash', push));

  const last = events(h.env).filter((e) => e.kind === 'stale-plan').at(-1);
  post('TodoWrite', { todos: [] });
  const upd = events(h.env, { all: true }).filter((e) => e.kind === 'plan-update');
  assert.deepEqual(upd.map((e) => e.after), [last.id], 'the update names the reminder it followed');
  assert.ok(upd[0].afterMs >= 0 && upd[0].afterMs < 60e3);
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).told, undefined, 'the count starts over');
  post('TodoWrite', { todos: [] });
  assert.equal(events(h.env, { all: true }).filter((e) => e.kind === 'plan-update').length, 1, 'an update with no reminder before it is not logged');
  h.done();
});
