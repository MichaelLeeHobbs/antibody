import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, ROOT, call, cli, events, hook, tempHome } from './helpers.mjs';
import { format, measure } from '../lib/friction.mjs';
import { loadRules, verdictOf } from '../lib/rules.mjs';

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

test('friction judges each learned.md line by its issue\'s failures per 100 sessions in the 7 days around its fix', () => {
  const issueAt = (id, daysAgo, command) => ({ id, title: id, when: { tool: 'Bash', command }, fixedAt: new Date(NOW - daysAgo * DAY).toISOString() });
  const issues = [issueAt('AB-0001', 10, '^alpha'), issueAt('AB-0002', 10, '^beta'), issueAt('AB-0003', 3, '^gamma')];
  // Each line carries the day it landed; the issues' own fix dates are elsewhere and don't count.
  issues.push({ id: 'AB-0004', title: 'slow', when: { tool: 'Bash', command: '^delta', kind: 'slow' }, fixedAt: new Date(NOW).toISOString() });
  issues.push(issueAt('AB-0005', 10, '^eps'));
  issues.push(issueAt('AB-0006', 10, '^zeta'));
  issues.push(issueAt('AB-0007', 10, '^eta'));
  issues.push({ id: 'AB-0008', title: 'bookkeeping', when: { tool: 'Bash', command: '^theta', kind: ['slow', 'background'] }, fixedAt: new Date(NOW).toISOString() });
  const learned = '- Use alpha right. (AB-0001, 2026-11-26)\n- Use beta right. (AB-0002, 2026-11-26)\n- Use gamma right. (AB-0003, 2026-12-03)\n- Delta is slow. (AB-0004, 2026-11-26)\n- Eps is quiet. (AB-0005, 2026-11-26)\n- Zeta has no date. (AB-0006)\n- Eta is rare. (AB-0007, 2026-11-26)\n- Theta is slow. (AB-0008, 2026-11-26)\n';
  // Ten sessions a day on both sides, so the rates are per session; and session logging long before.
  const log = [ev('session', 30, { session_id: 'p' })];
  for (let d = 1; d <= 16; d++) for (let s = 0; s < 10; s++) log.push(ev('session', d + 0.5, { session_id: `d${d}s${s}` }));
  // alpha: 6 failures before its fix, 1 after (fell). beta: 2 before, 4 after (didn't).
  for (let k = 0; k < 6; k++) log.push(ev('failure', 13, { tool: 'Bash', command: 'alpha x', session_id: `d13s${k}` }));
  log.push(ev('failure', 5, { tool: 'Bash', command: 'alpha y', session_id: 'd5s1' }));
  for (let k = 0; k < 2; k++) log.push(ev('failure', 12, { tool: 'Bash', command: 'beta x', session_id: `d12s${k}` }));
  for (let k = 0; k < 4; k++) log.push(ev('failure', 6, { tool: 'Bash', command: 'beta y', session_id: `d6s${k}` }));
  for (let k = 0; k < 3; k++) log.push(ev('slow', 12, { tool: 'Bash', command: 'delta x', session_id: `d12s${k + 3}` }));
  log.push(ev('slow', 6, { tool: 'Bash', command: 'delta y', session_id: 'd6s5' }));
  // theta: one slow call before, and background events, which are antibody's own bookkeeping.
  log.push(ev('slow', 12, { tool: 'Bash', command: 'theta x', session_id: 'd12s8' }));
  for (const d of [12, 6]) for (let k = 0; k < 3; k++) log.push(ev('background', d, { tool: 'Bash', command: 'theta y', session_id: `d${d}s${k}` }));
  // eta: one failure before and one after: too few to say the line failed, so it stays.
  log.push(ev('failure', 12, { tool: 'Bash', command: 'eta x', session_id: 'd12s7' }), ev('failure', 6, { tool: 'Bash', command: 'eta y', session_id: 'd6s7' }));
  log.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const m = measure(log, { issues, days: 14, now: NOW, learned });
  const row = (id) => m.learned.issues.find((i) => i.id === id);
  assert.equal(row('AB-0001').falling, true);
  assert.equal(row('AB-0002').falling, false);
  assert.deepEqual([row('AB-0002').before.n, row('AB-0002').after.n], [2, 4]);
  assert.equal(row('AB-0003').pending, true);
  const out = format(m);
  assert.match(out, /AB-0002: [\s\S]*?\n {4}NOT FALLING per 100 sessions, 7 days before and after the line landed on 2026-11-26: /);
  assert.match(out, /AB-0003: [\s\S]*?\n {4}line landed 2026-12-03: less than 7 days ago, not judged yet/);
  // An issue about a slow command counts its slow calls; one with none before has nothing to fall from.
  assert.deepEqual([row('AB-0004').before.n, row('AB-0004').after.n, row('AB-0004').falling], [3, 1, true]);
  assert.equal(row('AB-0005').falling, null);
  assert.match(out, /AB-0005: [\s\S]*?none before, so nothing to fall from/);
  assert.match(out, /AB-0006: [\s\S]*?its line has no landing date/);
  assert.equal(row('AB-0007').falling, null);
  assert.deepEqual([row('AB-0008').before.n, row('AB-0008').after.n], [1, 0]);
  assert.match(out, /AB-0007: [\s\S]*?too few to compare/);
  assert.equal((out.match(/NOT FALLING/g) || []).length, 1);
});

test('G1: each shape of logged stdin-hang refusal is still refused, or rewritten to a form that reads no stdin', async () => {
  const { rules } = await loadRules({ packs: ['core', 'git-bash-windows'], rulesDir: null, guardsDir: null, root: ROOT, ruleState: {} });
  const shapes = ['cat > /dev/null; grep -n foo a.ts', 'cd src && cat > /dev/null; sed -n 1,5p a.ts', 'grep -n foo', 'cat > /dev/null', 'cat > out.txt; ls', 'cat > /dev/null; grep -n foo'];
  const log = shapes.map((command) => ev('block', 1, { tool: 'Bash', command, session_id: 's1', rule: 'core.stdin-hang' }));
  const m = measure(log, { rules, days: 7, now: NOW });
  assert.deepEqual(m.g1, { refused: shapes.length, of: shapes.length });
  // The ritual alone, or before a command that would hang anyway, is still refused.
  assert.deepEqual(log.map((e) => verdictOf(e, rules)), ['rewrite:core.stdin-ritual', 'rewrite:core.stdin-ritual', 'deny:core.stdin-hang', 'deny:core.stdin-hang', 'deny:core.stdin-hang', 'deny:core.stdin-hang']);
  assert.match(format(m), /G1 logged stdin-hang refusals still refused, or rewritten to a form that reads no stdin: 6 of 6/);
  // With core.stdin-hang in shadow nothing checks the rewritten command, so a rewrite doesn't count.
  const { rules: shadowed } = await loadRules({ packs: ['core', 'git-bash-windows'], rulesDir: null, guardsDir: null, root: ROOT, ruleState: { 'core.stdin-hang': 'shadow' } });
  assert.deepEqual(measure(log, { rules: shadowed, days: 7, now: NOW }).g1, { refused: 0, of: shapes.length });
});

test('friction: every number comes out of the event log as the hill-climb defines it', () => {
  const m = measure(sample(), { rules: [denyBad], issues: [issue], days: 7, now: NOW });
  assert.equal(m.sessions, 4, 'sessions that only started count too');
  assert.equal(m.started, 4);
  assert.equal(m.covPartial, false, 'bookkeeping began before the window');
  assert.deepEqual(m.t1, { toSubagents: 1, of: 3 });
  assert.deepEqual(m.t2, { soft: 1, notes: 3, per100: 25, auto: 0 });
  assert.deepEqual(m.t3, { wrong: 2, of: 4, passNow: 1, disputed: 1 }, 'b1 passes today, b2 was disputed, b3 and b4 stand');
  assert.equal(m.t4.chars, 200 * 3 + 100 + 300 + 500 + 150);
  assert.equal(m.t4.perSession, 1650 / 4);
  assert.deepEqual(m.t4.what['stale-plan'], { n: 3, chars: 600 });
  assert.deepEqual(m.t5, { refusals: 100, stopBlocks: 25, notes: 75, stopYield: { fixed: 0, of: 1 } }, 'the one Stop block listed f5, which got no fix note');
  const fixedLog = [...sample(), ev('note', 1, { type: 'fix', after: 'f5', text: 'use curl y' })];
  assert.deepEqual(measure(fixedLog, { rules: [denyBad], issues: [issue], days: 7, now: NOW }).t5.stopYield, { fixed: 1, of: 1 });
  assert.match(format(m), /Stop blocks that got a fix note for a call they listed: 0 of 1/);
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
  assert.doesNotMatch(text, /^- [TG]\d .*not in this log yet/m);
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

test('friction: a hint in every session does not make a fix read better in G3', () => {
  // 100 sessions on each side of the fix. 20 of them hit a failure, and 10 of those failures are the issue's.
  const side = (ago, tag) => Array.from({ length: 100 }, (_, k) => {
    const session_id = `${tag}${k}`;
    const failed = k < 10 ? 'tool --id 1' : k < 20 ? 'curl x' : null;
    return [ev('session', ago, { session_id }), ...(failed ? [ev('failure', ago, { tool: 'Bash', command: failed, session_id })] : [])];
  }).flat();
  const log = [...side(6, 'b'), ...side(2, 'a')];
  const g3 = (events) => {
    const rows = measure([...events].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)), { issues: [issue], days: 7, now: NOW }).g3;
    return [rows[0].before, rows[0].after];
  };
  const fifty = { n: 10, sessions: 20, per100: 50 };
  assert.deepEqual(g3(log), [fifty, fifty]);

  // One hint in every session after the fix: delivered in half of them, a shadow hint's one match in the rest.
  const hints = Array.from({ length: 100 }, (_, k) => ev(k % 2 ? 'hint' : 'shadow', 2, { tool: 'Bash', command: 'tool 1', rule: 'tool.keys', action: 'hint', session_id: `a${k}` }));
  assert.deepEqual(g3([...log, ...hints]), [fifty, fifty], 'a session that only got a hint did not hit an event');
  // Another rule's shadow hit still makes its session one that hit an event, as it always did.
  const denied = ev('shadow', 2, { tool: 'Bash', command: 'tool 1', rule: 't.bad', action: 'deny', session_id: 'a99' });
  assert.deepEqual(g3([...log, ...hints, denied])[1], { n: 10, sessions: 21, per100: 1000 / 21 });
});

test('the hook logs what it says, who it said it to, and every session start', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows');
  // Field reports answered, so the session start has nothing to say.
  cli(h.env, 'share', '--off');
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
      ['failure', failed.additionalContext.length, undefined, failure.id],
      ['stop', stop.reason.length, undefined, [failure.id]],
    ],
    'one said event per message, none for the calls that got no message (a quiet rewrite is one)',
  );
  assert.equal(rw.additionalContext, undefined);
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

// What learned.md loads and where the issues it names fail.
const grepIssue = { id: 'AB-0002', title: 'grep needs a path that exists', when: { tool: 'Grep', error: 'no such path' } };
const blindIssue = { id: 'AB-0003', title: 'a habit no matcher can see', when: {} };
// The intro names an issue too, but it is prose, not a line.
const LEARNED = [
  '# Learned rules',
  '',
  'Short rules learned from repeat failures such as AB-0007.',
  '',
  '- Give tool its keys positionally (AB-0001).',
  '- Search only a folder you have listed (AB-0002; the same trap as AB-0001).',
  '- A habit with no issue behind it.',
  '* Another line that names none.',
  '- Two that cannot be counted: AB-0003 and AB-0009.',
  '',
].join('\n');

function loadSample() {
  const tool = (session_id, agent_id, kind = 'failure') => ev(kind, 1, { tool: 'Bash', command: 'tool --id 1', session_id, agent_id });
  const grep = (session_id, agent_id) => ev('failure', 1, { tool: 'Grep', error: 'no such path: lib', session_id, agent_id });
  const agent = (ago, session_id, agent_id, agent_type) => ev('agent', ago, { session_id, agent_id, agent_type });
  return [
    // Before the window: where bookkeeping and subagent starts begin, and p1's first failure of AB-0001.
    ev('session', 10, { session_id: 'p0' }),
    agent(9, 'p0', 'a0', 'Explore'),
    ev('failure', 9, { tool: 'Bash', command: 'tool --id 1', session_id: 'p1' }),
    // The window. One start is from before the size was logged.
    ev('session', 3, { session_id: 's3' }),
    ev('session', 2, { session_id: 's1', learned: 3000 }),
    ev('session', 2, { session_id: 's2', learned: 3200 }),
    agent(2, 's1', 'a1', 'general-purpose'),
    agent(2, 's1', 'a2', 'Explore'),
    agent(2, 's1', 'a3', 'general-purpose'),
    agent(2, 's2', 'a4'),
    // AB-0001. The rule's own block is not a failure and does not make the next failure a repeat.
    tool('s1', undefined, 'block'),
    tool('s1'),
    tool('s1', 'a1'),
    tool('s1', 'a1'),
    tool('s1', 'a2'),
    tool('p1'),
    tool('s2', undefined, 'timeout'),
    // AB-0002. a2 has failed before, but not on this issue.
    grep('s1', 'a2'),
    grep('s2', 'a4'),
    grep('s2', 'a4'),
    ev('failure', 1, { tool: 'Bash', command: 'pnpm lint', session_id: 's1', agent_id: 'a1' }),
  ].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

test('friction: what learned.md loads, and where the issues it names fail', () => {
  const m = measure(loadSample(), { issues: [issue, grepIssue, blindIssue], days: 7, now: NOW, learned: LEARNED });
  assert.deepEqual(m.learned, {
    starts: 2,
    of: 3,
    perStart: 3100,
    last: 3200,
    agents: { since: null, n: 4, types: { 'general-purpose': 2, Explore: 1, '(no type)': 1 } },
    lines: 5,
    unnamed: 2,
    counted: true,
    issues: [
      { id: 'AB-0001', title: issue.title, main: 3, sub: 3, first: 4, repeat: 2 },
      { id: 'AB-0002', title: grepIssue.title, main: 0, sub: 3, first: 2, repeat: 1 },
      { id: 'AB-0003', title: blindIssue.title, cant: 'its issue has no "when" matcher' },
      { id: 'AB-0009', cant: 'no such issue' },
    ],
  });

  const text = format(m);
  assert.ok(text.includes('- learned.md at a session start: 3,100 characters on average over 2 starts, 3,200 at the latest (1 more start didn\'t log it)'), text);
  assert.ok(text.includes('- Subagent starts: 4 (general-purpose 2, Explore 1, (no type) 1). Which agent types load learned.md is Claude Code\'s choice and isn\'t in the log, so no total is worked out.'), text);
  assert.ok(text.includes('  AB-0001: 6 failures: 3 main session, 3 subagent; 4 first, 2 repeat  tool takes keys positionally'), text);
  assert.ok(text.includes('  AB-0002: 3 failures: 0 main session, 3 subagent; 2 first, 1 repeat  grep needs a path that exists'), text);
  assert.ok(text.includes('  AB-0003: can\'t be counted: its issue has no "when" matcher'), text);
  assert.ok(text.includes('  AB-0009: can\'t be counted: no such issue'), text);
  assert.ok(text.includes('  no issue named: 2 of 5 lines'), text);
  assert.doesNotMatch(text, /AB-0007/, 'an id in the intro is not a line');
  assert.doesNotMatch(text, /not in this log yet|not counted in this log/);
});

test('friction: subagent starts logged for only part of the window say since when', () => {
  const part = loadSample().filter((e) => !(e.kind === 'agent' && e.session_id === 'p0'));
  const m = measure(part, { issues: [issue], days: 7, now: NOW, learned: LEARNED });
  assert.equal(m.learned.agents.n, 4);
  assert.match(format(m), /- Subagent starts \(logged since 2026-12-04 12:00\): 4 \(/);
});

test('friction: an agent type is counted as text, whatever a person named it', () => {
  const odd = ['constructor', 'constructor', '__proto__'].map((agent_type, k) => ev('agent', 1, { session_id: 's1', agent_id: `o${k}`, agent_type }));
  const m = measure([ev('session', 2, { session_id: 's1', learned: 10 }), ...odd], { days: 7, now: NOW });
  assert.deepEqual(Object.entries(m.learned.agents.types), [['constructor', 2], ['__proto__', 1]]);
  assert.match(format(m), /^- Subagent starts[^\n]*: 3 \(constructor 2, __proto__ 1\)\./m);
});

test('friction: a log with none of the new events says what it cannot measure about learned.md', () => {
  // Session starts without the size and no subagent starts: the release that added `antibody friction`.
  const m = measure(sample(), { rules: [denyBad], issues: [issue], days: 7, now: NOW, learned: LEARNED });
  assert.deepEqual([m.learned.starts, m.learned.perStart, m.learned.last, m.learned.agents], [0, null, null, null]);
  const text = format(m);
  assert.match(text, /- learned\.md at a session start: not in this log yet \(/);
  assert.match(text, /- Subagent starts: not in this log yet \(/);
  // Subagent ids are in that log, so the split is made: f3 and f4 are the first in their sessions.
  assert.ok(text.includes('  AB-0001: 2 failures: 2 main session, 0 subagent; 2 first, 0 repeat'), text);

  // Before any bookkeeping the split isn't made either, and no line of learned.md is not an error.
  const old = sample().filter((e) => !['session', 'said', 'plan-update'].includes(e.kind));
  const before = measure(old, { rules: [denyBad], issues: [issue], days: 7, now: NOW, learned: LEARNED });
  assert.equal(before.learned.counted, false);
  assert.match(format(before), /- Failures of the issues its lines name: not counted in this log \(/);
  assert.ok(format(before).includes('  no issue named: 2 of 5 lines'));
  assert.match(format(measure(old, { days: 7, now: NOW })), /- Failures of the issues its lines name: learned\.md has no lines/);
});

const raw = (env, input, ...argv) => spawnSync(process.execPath, [HOOK, ...argv], { input: JSON.stringify(input), env, encoding: 'utf8' });

test('a rule hit, a failure and a recovery name the agent type and the call they came from', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const sub = { agent_id: 'agent-7', agent_type: 'Explore' };
  hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'grep -n TODO' }, { ...sub, tool_use_id: 'toolu_block' }) });
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'curl x' }, { ...sub, tool_use_id: 'toolu_fail' }), error: 'Exit code 7\nerror: no route' });
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'curl x --retry 3' }, { ...sub, tool_use_id: 'toolu_ok' }), tool_response: 'ok' });
  // The main session, in a hook input with no tool_use_id.
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'wget x' }, { tool_use_id: undefined }), error: 'Exit code 4\nerror: no route' });

  const all = events(h.env, { all: true });
  const from = (kind) => all.filter((e) => e.kind === kind).map((e) => [e.agent_id, e.agent_type, e.call]);
  assert.deepEqual(from('block'), [['agent-7', 'Explore', 'toolu_block']]);
  assert.deepEqual(from('failure'), [['agent-7', 'Explore', 'toolu_fail'], [undefined, undefined, undefined]]);
  assert.deepEqual(from('recovery'), [['agent-7', 'Explore', 'toolu_ok']]);
  assert.deepEqual(
    all.filter((e) => e.kind === 'said').map((e) => [e.what, e.call]),
    [['deny', 'toolu_block'], ['failure', 'toolu_fail'], ['recovery', 'toolu_ok'], ['failure', undefined]],
    'what antibody said joins to the call it was about',
  );
  const bare = all.filter((e) => e.kind === 'failure')[1];
  assert.ok(!('call' in bare) && !('agent_type' in bare), 'a field the input lacks is left out, not made up');
  h.done();
});

test('a session start logs the size of learned.md in characters, 0 when there is none, and friction reads the file', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  const f = join(env.ANTIBODY_HOME, 'learned.md');
  const text = `# Learned rules\n\n- Caf${String.fromCharCode(233)} paths need quotes (AB-0001).\n- A habit with no issue behind it.\n`;
  assert.notEqual(text.length, Buffer.byteLength(text), 'the fixture tells characters from bytes');
  const start = (session_id) => hook(env, { hook_event_name: 'SessionStart', session_id, cwd: '/repo', source: 'startup' });
  writeFileSync(f, text);
  start('with-file');
  rmSync(f);
  start('without');
  assert.deepEqual(events(env, { all: true }).filter((e) => e.kind === 'session').map((e) => [e.session_id, e.learned]), [['with-file', text.length], ['without', 0]]);

  writeFileSync(f, text);
  const out = cli(env, 'friction').out;
  assert.ok(out.includes(`- learned.md at a session start: ${Math.round(text.length / 2)} characters on average over 2 starts, 0 at the latest`), out);
  assert.ok(out.includes('  AB-0001: can\'t be counted: no such issue'), out);
  assert.ok(out.includes('  no issue named: 1 of 2 lines'), out);
  h.done();
});

test('a subagent start is logged with its type and says nothing; before setup it logs nothing', () => {
  const who = { session_id: 'test-session', agent_id: 'agent-7', agent_type: 'Explore' };
  const start = { ...who, cwd: '/repo' };
  const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.deepEqual(hooks.SubagentStart, JSON.parse(JSON.stringify(hooks.SubagentStop).replace('SubagentStop', 'SubagentStart')), 'registered like SubagentStop, with no matcher');

  const h = tempHome();
  cli(h.env, 'init');
  // As hooks.json runs it: the event name is the argument.
  const r = raw(h.env, start, 'SubagentStart');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', 'no hints at spawn');
  assert.deepEqual(events(h.env, { all: true }).map(({ id, ts, ...e }) => e), [{ kind: 'agent', ...who }]);
  assert.deepEqual(events(h.env), [], 'bookkeeping: the default view leaves it out');
  h.done();

  const fresh = tempHome();
  assert.equal(raw(fresh.env, { hook_event_name: 'SubagentStart', ...start }).stdout, '');
  assert.equal(existsSync(fresh.env.ANTIBODY_HOME), false, 'an install that was never set up logs nothing');
  fresh.done();
});

// One session's hook calls, start to finish: a subagent that is refused, fails, recovers and stops.
function drive(env, { sub = {}, spawned = false } = {}) {
  const base = { session_id: 'test-session', cwd: '/repo' };
  const agent = { agent_id: 'agent-7', ...sub };
  const bash = (id, command, extra = {}) => ({ ...base, tool_name: 'Bash', tool_use_id: id, tool_input: { command }, ...extra });
  const outs = [raw(env, { hook_event_name: 'SessionStart', ...base, source: 'startup' }).stdout];
  if (spawned) {
    assert.equal(raw(env, { hook_event_name: 'SubagentStart', ...base, ...agent }).stdout, '');
    assert.equal(raw(env, { hook_event_name: 'SubagentStart', session_id: 'quiet-session', cwd: '/repo', ...agent }).stdout, '');
  }
  outs.push(
    raw(env, { hook_event_name: 'PreToolUse', ...bash('t1', 'grep -n TODO', agent) }).stdout,
    raw(env, { hook_event_name: 'PreToolUse', ...bash('t2', 'tail -5 a.log b.log') }).stdout,
    raw(env, { hook_event_name: 'PreToolUse', ...bash('t3', 'ls') }).stdout,
    raw(env, { hook_event_name: 'PostToolUseFailure', ...bash('t4', 'curl x', agent), error: 'Exit code 7\nerror: no route' }).stdout,
    raw(env, { hook_event_name: 'PostToolUse', ...bash('t5', 'curl x --retry 3', agent), tool_response: 'ok' }).stdout,
    raw(env, { hook_event_name: 'PostToolUse', ...base, tool_name: 'TaskStop', tool_use_id: 't6', tool_input: { task_id: 'bg1' }, tool_response: 'ok' }).stdout,
    raw(env, { hook_event_name: 'SubagentStop', ...base, ...agent }).stdout,
  );
  const all = events(env, { all: true });
  // Event ids differ from run to run; nothing else in a message may.
  const plain = (s) => all.reduce((t, e) => t.split(e.id).join('<id>'), s);
  return { outs: outs.map(plain), said: all.filter((e) => e.kind === 'said').map((e) => [e.what, e.chars, e.agent_id]), all };
}

test('the agent type, a subagent start and a learned.md that CLAUDE.md imports change nothing a session is told', () => {
  const home = () => {
    const h = tempHome();
    cli(h.env, 'init', '--packs', 'git-bash-windows');
    cli(h.env, 'share', '--off');
    return { ...h, env: { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' } };
  };
  const before = home();
  rmSync(join(before.env.ANTIBODY_HOME, 'learned.md'));
  const a = drive(before.env);
  const after = home();
  writeFileSync(join(after.env.ANTIBODY_HOME, 'learned.md'), LEARNED);
  assert.equal(cli(after.env, 'permissions', '--apply').code, 0);
  const b = drive(after.env, { sub: { agent_type: 'Explore' }, spawned: true });

  // No Stop block: the run's one failure recovered, and its recovery prompt already asked.
  assert.deepEqual(a.said.map((s) => s[0]), ['deny', 'failure', 'recovery', 'stall'], 'the run says something at every step that can (its rewrite is a quiet one)');
  assert.deepEqual(b.said, a.said);
  assert.deepEqual(b.outs, a.outs);
  assert.equal(b.all.filter((e) => e.kind === 'agent').length, 2, 'the second run did log its subagent starts');
  before.done();
  after.done();
});

test('the report reads the same with and without the new events and fields', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows');
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  writeFileSync(join(env.ANTIBODY_HOME, 'learned.md'), LEARNED);
  drive(env, { sub: { agent_type: 'Explore' }, spawned: true });
  const withNew = cli(env, 'report').out;
  assert.match(withNew, /Events: [^\n]*failure 1[^\n]*; 1 sessions\./, 'a session that only started a subagent is not one the report counts');

  const f = join(env.ANTIBODY_HOME, 'events.jsonl');
  const logged = events(env, { all: true });
  assert.ok(logged.some((e) => e.kind === 'agent') && logged.some((e) => e.agent_type) && logged.some((e) => e.call) && logged.some((e) => e.learned > 0), 'the log holds every new event and field');
  writeFileSync(f, logged.filter((e) => e.kind !== 'agent').map(({ agent_type, call: _call, learned, ...e }) => JSON.stringify(e)).join('\n') + '\n');
  assert.equal(cli(env, 'report').out, withNew);
  h.done();
});
