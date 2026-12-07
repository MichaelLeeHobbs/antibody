import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, ROOT, addRule, call, cli, events, hook, pre, tempHome } from './helpers.mjs';
import { format, judge, rose } from '../lib/hints.mjs';
import { formatIssue } from '../lib/issues.mjs';
import { compile, evaluate, makeContext, verdictOf } from '../lib/rules.mjs';

const DAY = 864e5;
const MSG = 'twg takes keys positionally: twg jira workitem get MED-1, with no --id.';
const hintRule = (extra = {}) => ({ id: 'twg.keys', tools: ['Bash'], action: 'hint', match: { name: 'twg' }, message: MSG, cases: { fire: ['twg jira workitem get MED-1'], pass: ['ls -la'] }, ...extra });
const denyForce = { id: 'twg.force', match: { name: 'twg', hasFlag: '--force' }, message: 'Never force a push.', cases: { fire: ['twg push --force'], pass: ['twg push'] } };
const askProd = { id: 'twg.prod', action: 'ask', match: { name: 'twg', hasFlag: '--prod' }, message: 'This deploys to production.', cases: { fire: ['twg deploy --prod'], pass: ['twg deploy'] } };
const warnAll = { id: 'twg.all', action: 'warn', match: { name: 'twg', hasFlag: '--all' }, message: 'This lists every project.', cases: { fire: ['twg list --all'], pass: ['twg list'] } };
const WARNED = '[twg.all] This lists every project.';
const SUB = { agent_id: 'a1', agent_type: 'Explore' };

const twg = (h, rest = 'jira workitem get MED-1', extra) => pre(h, 'Bash', { command: `twg ${rest}` }, extra);
const hintsDir = (h) => join(h.env.ANTIBODY_HOME, 'state', 'hints');
// The marker files of one agent, or null when it has no folder.
const markers = (h, who) => (existsSync(join(hintsDir(h), who)) ? readdirSync(join(hintsDir(h), who)).sort() : null);
const said = (h) => events(h.env, { all: true }).filter((e) => e.kind === 'said').map((e) => [e.what, e.chars, e.agent_id, e.rules]);
const home = (...rules) => {
  const h = tempHome();
  cli(h.env, 'init');
  for (const r of rules) addRule(h, r);
  return h;
};

test('a hint on a shell command name comes with the first such call in a session and under each new agent id, and never again there', () => {
  const h = home(hintRule());
  assert.equal(pre(h, 'Bash', { command: 'ls -la' }), null, 'another command is not its trigger');
  assert.deepEqual(twg(h, undefined, { tool_use_id: 'c1' }), { hookEventName: 'PreToolUse', additionalContext: MSG }, 'the message alone, with no decision: the call runs');
  assert.equal(twg(h, 'jira workitem get MED-2'), null, 'not on the second call');
  assert.equal(twg(h, undefined, { ...SUB, tool_use_id: 'c2' }).additionalContext, MSG, 'again under a new agent id');
  assert.equal(twg(h, undefined, SUB), null, 'not on that agent\'s second call');
  assert.equal(twg(h, undefined, { agent_id: 'a2', tool_use_id: 'c3' }).additionalContext, MSG);
  assert.equal(twg(h), null, 'and the main session is still told once');

  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.agent_id, e.agent_type, e.call, e.message]), [
    ['hint', 'twg.keys', undefined, undefined, 'c1', MSG],
    ['hint', 'twg.keys', 'a1', 'Explore', 'c2', MSG],
    ['hint', 'twg.keys', 'a2', undefined, 'c3', MSG],
  ]);
  assert.deepEqual(readdirSync(hintsDir(h)).sort(), ['test-session', 'test-session-a1', 'test-session-a2'], 'one marker folder per agent');
  assert.deepEqual(markers(h, 'test-session-a1'), ['twg.keys'], 'one marker per rule');
  h.done();
});

test('a hint with an empty match on another tool comes with the first call of that tool', () => {
  const tip = 'Grep takes a regex: escape a literal brace.';
  const h = home({ id: 'grep.tip', tools: ['Grep'], action: 'hint', match: {}, message: tip, cases: { fire: [{ input: { pattern: 'x' } }], pass: [{ tool: 'Glob', input: { pattern: '*' } }] } });
  assert.equal(pre(h, 'Glob', { pattern: '*' }), null);
  assert.equal(pre(h, 'Grep', { pattern: 'a' }).additionalContext, tip);
  assert.equal(pre(h, 'Grep', { pattern: 'b' }), null);
  assert.equal(pre(h, 'Grep', { pattern: 'a' }, SUB).additionalContext, tip);
  h.done();
});

// Parallel tool calls from one agent start one hook process each, at the same moment.
function together(env, inputs, { args = [], ms = 60000 } = {}) {
  const procs = [];
  const runs = inputs.map((input) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [...args, HOOK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    procs.push(p);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(JSON.stringify(input));
  }));
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`the hook processes did not finish in ${ms} ms`)), ms); });
  return Promise.race([Promise.all(runs), late]).finally(() => { clearTimeout(timer); for (const p of procs) p.kill(); });
}

const until = (cond, ms, what) => new Promise((resolve, reject) => {
  const end = Date.now() + ms;
  const look = () => (cond() ? resolve() : Date.now() > end ? reject(new Error(`timed out waiting for ${what}`)) : setTimeout(look, 20));
  look();
});

// Started together, ten processes still reach the marker a few milliseconds apart, which is long
// enough for a check-then-create marker to pass by luck. So each process is held just before it
// writes anything under state/hints, and all ten are let go at once: whatever each one checked, it
// checked before any marker existed. A hook that stops writing its marker with openSync or
// writeFileSync never reaches the gate, and this test then fails waiting for it.
function gate(h, n) {
  const dir = join(h.dir, 'gate');
  mkdirSync(dir);
  const preload = join(h.dir, 'gate.cjs');
  writeFileSync(preload, `
    const fs = require('fs');
    const { join } = require('path');
    const dir = ${JSON.stringify(dir)};
    const real = { openSync: fs.openSync, writeFileSync: fs.writeFileSync };
    const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    function hold(p) {
      if (!/[\\\\/]state[\\\\/]hints[\\\\/]/.test(String(p))) return;
      real.writeFileSync(join(dir, 'ready-' + process.pid), '');
      for (let i = 0; i < 4000 && !fs.existsSync(join(dir, 'go')); i++) nap(5);
    }
    for (const k of Object.keys(real)) fs[k] = (p, ...rest) => { hold(p); return real[k](p, ...rest); };
    require('module').syncBuiltinESMExports();
  `);
  return {
    args: ['-r', preload],
    // Every process is at the gate; open it. It opens on a timeout too, so no process is left waiting.
    async open() {
      try { await until(() => readdirSync(dir).length === n, 30000, `${n} hook processes to reach the hint marker`); } finally { writeFileSync(join(dir, 'go'), ''); }
    },
  };
}

test('ten hook processes started together for one agent and one hint deliver it exactly once', async () => {
  const h = home(hintRule());
  const g = gate(h, 10);
  const running = together(h.env, Array.from({ length: 10 }, () => ({ hook_event_name: 'PreToolUse', ...call('Bash', { command: 'twg jira workitem get MED-1' }, SUB) })), { args: g.args });
  await g.open();
  const runs = await running;
  assert.deepEqual(runs.map((r) => [r.code, r.err]), runs.map(() => [0, '']));
  const spoke = runs.filter((r) => r.out);
  assert.equal(spoke.length, 1, `${spoke.length} of 10 processes delivered the hint`);
  assert.equal(JSON.parse(spoke[0].out).hookSpecificOutput.additionalContext, MSG);
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.agent_id]), [['hint', 'twg.keys', 'a1']]);
  assert.deepEqual(said(h), [['hint', MSG.length, 'a1', ['twg.keys']]]);
  assert.deepEqual(markers(h, 'test-session-a1'), ['twg.keys']);
  h.done();
});

test('with the marker path blocked the hint is skipped, and a deny, an ask, a rewrite and a warn on the same call still go out', () => {
  const rewriteId = { id: 'twg.id', action: 'rewrite', match: { name: 'twg', hasFlag: '--id' }, rewrite: { renameFlag: { from: '--id', to: '--key' } }, message: '--id is now --key.', cases: { fire: [{ command: 'twg get --id 1', to: 'twg get --key 1' }], pass: ['twg get --key 1'] } };
  const h = home(hintRule(), denyForce, askProd, rewriteId, warnAll);
  // A file where the marker folders go: nothing under it can be created, on any OS.
  mkdirSync(join(h.env.ANTIBODY_HOME, 'state'), { recursive: true });
  writeFileSync(hintsDir(h), 'not a folder');

  const deny = twg(h, 'push --force');
  assert.equal(deny.permissionDecision, 'deny');
  assert.match(deny.permissionDecisionReason, /^antibody \[twg\.force\] Never force a push\./);
  const ask = twg(h, 'deploy --prod', { permission_mode: 'default' });
  assert.equal(ask.permissionDecision, 'ask');
  assert.match(ask.permissionDecisionReason, /^antibody \[twg\.prod\] This deploys to production\./);
  assert.equal(ask.additionalContext, undefined);
  const rw = twg(h, 'get --id 1');
  assert.equal(rw.updatedInput.command, 'twg get --key 1');
  assert.equal(rw.additionalContext, 'antibody rewrote the command to: twg get --key 1\n--id is now --key.');
  assert.equal(twg(h, 'list --all').additionalContext, WARNED);
  assert.equal(twg(h), null, 'a hint that cannot be marked is not delivered: it could not be once');

  assert.deepEqual(events(h.env).map((e) => e.kind), ['block', 'ask', 'rewrite', 'warn']);
  assert.ok(statSync(hintsDir(h)).isFile(), 'the hook left the blocked path alone');
  // The hint was live all along: with the path free it comes with the next call.
  rmSync(hintsDir(h));
  assert.equal(twg(h, 'list --all').additionalContext, `${WARNED}\n${MSG}`);
  h.done();
});

test('a hint is held back on a refused call, unmarked, and comes with the next matching call that is allowed', () => {
  const h = home(hintRule(), denyForce, askProd);
  const denied = twg(h, 'push --force');
  assert.equal(denied.permissionDecision, 'deny');
  assert.equal(denied.additionalContext, undefined);
  // An ask that no person can answer is refused, so it holds the hint back too.
  const refused = twg(h, 'deploy --prod', { permission_mode: 'dontAsk' });
  assert.equal(refused.permissionDecision, 'deny');
  assert.equal(refused.additionalContext, undefined);
  assert.equal(existsSync(hintsDir(h)), false, 'nothing is marked');
  assert.deepEqual(events(h.env).map((e) => e.kind), ['block', 'block']);
  assert.equal(twg(h, 'push').additionalContext, MSG, 'the next allowed call delivers it');
  assert.equal(twg(h, 'push'), null);

  // An ask that stays an ask is not a refusal: the hint goes with it.
  assert.equal(twg(h, 'push --force', SUB).additionalContext, undefined);
  const asked = twg(h, 'deploy --prod', { ...SUB, permission_mode: 'default' });
  assert.equal(asked.permissionDecision, 'ask');
  assert.equal(asked.additionalContext, MSG);
  // In auto mode the ask steps aside into a warning, and the hint follows it.
  const auto = twg(h, 'deploy --prod', { agent_id: 'a2', permission_mode: 'auto' });
  assert.equal(auto.permissionDecision, undefined);
  assert.match(auto.additionalContext, /^antibody \[twg\.prod\] /);
  assert.ok(auto.additionalContext.endsWith(`\n${MSG}`), auto.additionalContext);
  assert.deepEqual(events(h.env).filter((e) => e.kind === 'hint').map((e) => e.agent_id), [undefined, 'a1', 'a2']);
  h.done();
});

test('a delivery logs one hint event and its own said event; a warn on the same call logs its own', () => {
  const h = home(hintRule(), warnAll);
  const out = twg(h, 'list --all', { tool_use_id: 'both' });
  assert.equal(out.additionalContext, `${WARNED}\n${MSG}`, 'the hint comes after the warn, as its message alone');
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.call]), [['warn', 'twg.all', 'both'], ['hint', 'twg.keys', 'both']]);
  assert.deepEqual(said(h), [['warn', WARNED.length, undefined, ['twg.all']], ['hint', MSG.length, undefined, ['twg.keys']]]);
  twg(h, 'list --all');
  assert.deepEqual(said(h).map((s) => s[0]), ['warn', 'hint', 'warn'], 'the second call says only the warn');

  const t4 = cli(h.env, 'friction').out.split('\n').find((l) => l.startsWith('- T4 '));
  assert.ok(t4.includes(`hint 1x ${MSG.length}`), t4);
  assert.ok(t4.includes(`warn 2x ${2 * WARNED.length}`), t4);
  h.done();
});

test('a shadow hint logs one shadow event per agent however many calls match, and delivers nothing', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, hintRule(), { promote: false });
  for (const who of [undefined, undefined, undefined, SUB, SUB]) assert.equal(twg(h, undefined, who), null);
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.action, e.agent_id]), [['shadow', 'twg.keys', 'hint', undefined], ['shadow', 'twg.keys', 'hint', 'a1']]);
  assert.deepEqual(said(h), []);
  // A shadow marker is its own: once promoted, the hint still comes with the next call.
  cli(h.env, 'rule', 'promote', 'twg.keys');
  assert.equal(twg(h).additionalContext, MSG);
  assert.equal(twg(h, undefined, SUB).additionalContext, MSG);
  assert.equal(events(h.env).filter((e) => e.kind === 'shadow').length, 2);
  h.done();
});

test('a shadow hint is not logged on a refused call', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, hintRule(), { promote: false });
  addRule(h, denyForce);
  assert.equal(twg(h, 'push --force').permissionDecision, 'deny');
  assert.deepEqual(events(h.env).map((e) => e.kind), ['block'], 'an enforced hint would not have reached this agent yet');
  twg(h, 'push');
  assert.deepEqual(events(h.env).map((e) => e.kind), ['block', 'shadow']);
  h.done();
});

test('the SessionStart matcher covers a start, a compaction and a clear', () => {
  const { matcher } = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.SessionStart[0];
  const re = new RegExp(`^(?:${matcher})$`);
  for (const s of ['startup', 'compact', 'clear']) assert.ok(re.test(s), s);
  assert.ok(!re.test('resume'), 'a resumed session keeps its context, and its markers');
});

test('a SessionStart after a compaction or a clear removes the session\'s own markers and does nothing else; the hint comes again', () => {
  const h = home(hintRule());
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  const start = (source) => hook(env, { hook_event_name: 'SessionStart', session_id: 'test-session', cwd: '/repo', source });
  const sessions = () => events(env, { all: true }).filter((e) => e.kind === 'session').map((e) => e.source);
  // A review two days overdue: any session start that speaks at all says so.
  mkdirSync(join(env.ANTIBODY_HOME, 'state'), { recursive: true });
  writeFileSync(join(env.ANTIBODY_HOME, 'state', 'review.json'), JSON.stringify({ firstSeen: new Date(Date.now() - 3 * DAY).toISOString() }));

  for (const source of ['compact', 'clear']) {
    assert.equal(twg(h).additionalContext, MSG);
    assert.equal(twg(h, undefined, SUB)?.additionalContext, source === 'compact' ? MSG : undefined, 'a subagent is told once, whatever happens to its parent');
    assert.equal(twg(h), null);
    assert.equal(start(source), null, `a ${source} start prints nothing`);
    assert.deepEqual(sessions(), [], `a ${source} start logs no session event`);
    assert.deepEqual(readdirSync(hintsDir(h)), ['test-session-a1'], 'the subagent\'s context was not the one that changed');
  }
  assert.equal(twg(h).additionalContext, MSG, 'the hint is delivered again');
  assert.equal(twg(h, undefined, SUB), null);

  // The same start with source "startup" does speak and is logged, and leaves the markers alone.
  assert.match(start('startup').additionalContext, /review last ran never/);
  assert.deepEqual(sessions(), ['startup']);
  assert.equal(twg(h), null);
  h.done();
});

test('hint marker folders older than the sweep\'s limit are removed with the old call markers', () => {
  const h = home(hintRule());
  assert.equal(twg(h).additionalContext, MSG);
  assert.equal(twg(h, undefined, SUB).additionalContext, MSG);
  const old = new Date(Date.now() - 3 * DAY);
  utimesSync(join(hintsDir(h), 'test-session-a1'), old, old);
  // The sweep runs on one shell call in twenty. This makes the next call that one.
  const dice = join(h.dir, 'dice.cjs');
  writeFileSync(dice, 'Math.random = () => 0;\n');
  const r = spawnSync(process.execPath, ['-r', dice, HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls -la' }) }), env: h.env, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.deepEqual(readdirSync(hintsDir(h)), ['test-session'], 'the three-day-old folder is gone, today\'s stays');
  assert.equal(twg(h), null);
  h.done();
});

test('rule add takes a hint, rules and the report count its deliveries as hits, and replay never reads it as a refusal', () => {
  const h = home(hintRule());
  for (const who of [undefined, SUB, { agent_id: 'a2' }, undefined]) twg(h, undefined, who);
  assert.match(cli(h.env, 'rules').out, /^enforce\s+hint\s+3 hits\s+twg\.keys\s/m);
  assert.match(cli(h.env, 'report').out, /^- twg\.keys \[enforce hint\] 3 hits in 1 sessions$/m);
  const replay = cli(h.env, 'replay');
  assert.equal(replay.code, 0, replay.err);
  assert.match(replay.out, /^replay: \d+ distinct calls/);
  assert.doesNotMatch(replay.out, /twg\.keys/);

  const logged = events(h.env).find((e) => e.kind === 'hint');
  const as = (action) => verdictOf(logged, [compile({ ...hintRule(), action })]);
  assert.equal(as('deny'), 'deny:twg.keys', 'the rule does match the logged call');
  assert.equal(as('hint'), 'allow');
  const res = evaluate(makeContext({ tool: 'Bash', input: { command: 'twg push' } }), [compile(hintRule())]);
  assert.deepEqual([res.decision, res.reason, res.command, res.notes], [null, null, null, []], 'a hint decides nothing and adds no note');
  assert.deepEqual(res.hits.map((x) => [x.rule.id, x.action, x.message]), [['twg.keys', 'hint', MSG]]);
  h.done();
});

// A log around `cut`, the start of the day a hint for AB-0001 was promoted. Times are in days from it.
function hintLog(cut) {
  let seq = 0;
  const ev = (kind, at, extra) => ({ id: `x${++seq}`, ts: new Date(cut + at * DAY + ++seq).toISOString(), kind, ...extra });
  const bad = (session_id, extra = {}) => ({ tool: 'Bash', command: 'twg jira workitem get --id MED-1', session_id, ...extra });
  const hit = (session_id, c, extra = {}) => ({ tool: 'Bash', command: 'twg jira workitem get MED-1', rule: 'twg.keys', session_id, call: c, ...extra });
  return [
    // More than seven days before the promotion.
    ev('session', -9, { session_id: 'b0' }),
    ev('failure', -9, bad('b0')),
    // The seven days before it, the hint in shadow: four sessions, three failures.
    ev('failure', -6, bad('b3')),
    ...['b1', 'b2', 'b3', 'b4'].map((s) => ev('session', -2, { session_id: s })),
    ev('shadow', -2, hit('b1', 'cb1')),
    ev('failure', -2, bad('b1', { call: 'cb1' })), // the first matching call itself
    ev('failure', -2, bad('b2')), // no match in that agent
    // After it: four sessions, six failures.
    ...['s1', 's2', 's3', 's4'].map((s) => ev('session', 1, { session_id: s })),
    ev('hint', 1, hit('s1', 'c1')),
    ev('failure', 1, bad('s1', { call: 'c1' })), // the first matching call itself
    ev('failure', 1, bad('s1', { call: 'c2' })), // after the first match
    ev('hint', 1, hit('s1', 'c3', { agent_id: 'a1' })),
    ev('failure', 1, bad('s1', { call: 'c4', agent_id: 'a1' })), // after
    ev('timeout', 1, bad('s1', { call: 'c5', agent_id: 'a1' })), // after
    ev('failure', 1, bad('s2', { call: 'c6' })), // before that agent's first match
    ev('hint', 1, hit('s2', 'c7')),
    ev('failure', 1, bad('s3', { call: 'c8', agent_id: 'a9' })), // no match in that agent
    ev('hint', 1, { ...hit('s3', 'c9', { agent_id: 'a9' }), rule: 'other.hint' }),
    ev('hint', 1, hit('s4', 'c10')),
    // Not failures of the issue: its own deny rule working, and another command failing.
    ev('block', 1, bad('s4', { rule: 'twg.deny' })),
    ev('failure', 1, { tool: 'Bash', command: 'curl x', session_id: 's4' }),
    // A shadow hint for another issue, matched in two agents.
    ev('shadow', 1, { tool: 'Grep', command: null, rule: 'grep.tip', session_id: 's1', call: 'g1' }),
    ev('shadow', 1, { tool: 'Grep', command: null, rule: 'grep.tip', session_id: 's2', agent_id: 'a3', call: 'g2' }),
    ev('failure', 1, { tool: 'Grep', error: 'regex parse error', session_id: 's1', call: 'g3' }),
  ];
}
const ISSUES = [
  { id: 'AB-0001', title: 'twg takes keys positionally', when: { tool: 'Bash', command: '^twg\\b.*--id\\b' } },
  { id: 'AB-0002', title: 'Grep patterns are regex', when: { tool: 'Grep', error: 'regex parse' } },
  { id: 'AB-0003', title: 'archived by hand', when: {} },
];
const hintOf = (id, state, extra = {}) => ({ id, action: 'hint', state, ...extra });

test('judge: agents reached, the three failure groups, and the rates before and after promotion, from a synthetic log', () => {
  const cut = Date.parse('2026-12-03');
  const now = cut + 3.5 * DAY;
  const rules = [
    hintOf('twg.keys', 'enforce', { issue: 'AB-0001', stateChanged: '2026-12-03' }),
    hintOf('grep.tip', 'shadow', { issue: 'AB-0002', stateChanged: '2026-12-01' }),
    hintOf('loose.hint', 'enforce'),
    hintOf('lost.hint', 'shadow', { issue: 'AB-0404' }),
    hintOf('blind.hint', 'enforce', { issue: 'AB-0003' }),
    hintOf('old.hint', 'retired', { issue: 'AB-0001' }),
    { id: 'twg.deny', action: 'deny', state: 'enforce', issue: 'AB-0001' },
  ];
  const rows = judge(hintLog(cut), { rules, issues: ISSUES, days: 7, now });
  assert.deepEqual(rows, [
    {
      id: 'twg.keys', state: 'enforce', issue: 'AB-0001', reached: 4, failures: 8, after: 3, first: 2, never: 3,
      change: { at: '2026-12-03', before: { n: 3, sessions: 4, per100: 75 }, after: { n: 6, sessions: 4, per100: 150 }, days: 3.5, rose: true },
    },
    { id: 'grep.tip', state: 'shadow', issue: 'AB-0002', reached: 2, failures: 1, after: 1, first: 0, never: 0, change: null },
    { id: 'loose.hint', state: 'enforce', issue: null, cant: 'it names no issue' },
    { id: 'lost.hint', state: 'shadow', issue: 'AB-0404', cant: 'no such issue' },
    { id: 'blind.hint', state: 'enforce', issue: 'AB-0003', cant: 'its issue has no "when" matcher' },
  ]);
  assert.equal(rows[0].after + rows[0].first + rows[0].never, rows[0].failures, 'every failure in the window is in one group');

  assert.deepEqual(format(rows).split('\n'), [
    '- twg.keys [enforce] for AB-0001: reached 4 agents',
    '  8 failures of AB-0001: 3 in an agent after the hint\'s first match there (a hint could have helped), 2 on the first matching call itself (only a deny can stop these), 3 where the trigger had not matched in that agent (the trigger is too narrow)',
    '  ROSE per 100 sessions, 7 days before and after 2026-12-03: 75 -> 150 (3 failures in 4 sessions, then 6 in 4; 3.5 of the 7 days after so far)',
    '- grep.tip [shadow] for AB-0002: would have reached 2 agents',
    '  1 failure of AB-0002: 1 in an agent after the hint\'s first match there (a hint could have helped), 0 on the first matching call itself (only a deny can stop these), 0 where the trigger had not matched in that agent (the trigger is too narrow)',
    '- loose.hint [enforce]: can\'t be judged: it names no issue',
    '- lost.hint [shadow] for AB-0404: can\'t be judged: no such issue',
    '- blind.hint [enforce] for AB-0003: can\'t be judged: its issue has no "when" matcher',
  ]);

  // One failure fewer after the promotion: 2 more is under the 3 a rise needs, though the rate is up by two thirds.
  const log = hintLog(cut);
  const calmer = judge(log.filter((e) => e.call !== 'c5'), { rules, issues: ISSUES, days: 7, now })[0];
  assert.deepEqual([calmer.change.before.per100, calmer.change.after.per100, calmer.change.rose], [75, 125, false]);
  assert.doesNotMatch(format([calmer]), /ROSE/);
  assert.match(format([calmer]), /^ {2}per 100 sessions, 7 days before and after 2026-12-03: 75 -> 125 /m);
  // A week on, the seven days after are whole.
  assert.equal(judge(log, { rules, issues: ISSUES, days: 30, now: cut + 9 * DAY })[0].change.days, 7);
});

test('a rise is at least 3 more failures and more than half again per 100 sessions', () => {
  const r = (n, per100) => ({ n, sessions: 4, per100 });
  assert.equal(rose(r(6, 150), r(9, 225)), false, 'exactly half again is not more than half');
  assert.equal(rose(r(6, 150), r(9, 226)), true);
  assert.equal(rose(r(6, 150), r(8, 400)), false, '2 more failures is noise at any rate');
  assert.equal(rose(r(0, 0), r(3, 30)), true, 'from none to 3');
  assert.equal(rose(r(9, 225), r(6, 150)), false);
  assert.equal(rose({ n: 0, sessions: 0, per100: null }, r(5, 100)), false, 'no sessions before, so nothing to compare with');
});

test('report prints each hint\'s failure groups and its rates before and after promotion, and flags a rise', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const data = h.env.ANTIBODY_HOME;
  // Promoted eight days ago, so the seven days after are whole and every number below is fixed.
  const day = new Date(Date.now() - 8 * DAY).toISOString().slice(0, 10);
  mkdirSync(join(data, 'rules'), { recursive: true });
  writeFileSync(join(data, 'rules', 'hints.json'), JSON.stringify([
    hintRule({ state: 'enforce', issue: 'AB-0001', stateChanged: day }),
    { id: 'grep.tip', tools: ['Grep'], action: 'hint', state: 'shadow', issue: 'AB-0002', match: {}, message: 'Grep takes a regex.', cases: { fire: [{ input: { pattern: 'x' } }], pass: [{ tool: 'Glob', input: { pattern: '*' } }] } },
  ]));
  mkdirSync(join(data, 'issues'), { recursive: true });
  for (const i of ISSUES.slice(0, 2)) writeFileSync(join(data, 'issues', `${i.id}.md`), formatIssue({ ...i, body: i.title }));
  writeFileSync(join(data, 'events.jsonl'), hintLog(Date.parse(day)).map((e) => JSON.stringify(e)).join('\n') + '\n');

  const out = cli(h.env, 'report', '--days', '30');
  assert.equal(out.code, 0, out.err);
  const at = out.out.indexOf('\n## Hints\n');
  assert.ok(at > 0, out.out);
  const lines = out.out.slice(at).split('\n').filter((l) => /^(- | {2}\S)/.test(l));
  assert.deepEqual(lines.slice(0, 5), [
    '- twg.keys [enforce] for AB-0001: reached 4 agents',
    // With 30 days in the window the two older failures count too, in agents the trigger never matched in.
    '  10 failures of AB-0001: 3 in an agent after the hint\'s first match there (a hint could have helped), 2 on the first matching call itself (only a deny can stop these), 5 where the trigger had not matched in that agent (the trigger is too narrow)',
    `  ROSE per 100 sessions, 7 days before and after ${day}: 75 -> 150 (3 failures in 4 sessions, then 6 in 4)`,
    '- grep.tip [shadow] for AB-0002: would have reached 2 agents',
    '  1 failure of AB-0002: 1 in an agent after the hint\'s first match there (a hint could have helped), 0 on the first matching call itself (only a deny can stop these), 0 where the trigger had not matched in that agent (the trigger is too narrow)',
  ]);
  // The rule list counts its four deliveries as hits, with the one match it logged while in shadow.
  assert.match(out.out, /^- twg\.keys \[enforce hint\] 5 hits in 4 sessions$/m);
  h.done();
});

test('report has no Hints section when no rule is a hint', () => {
  const h = home(denyForce);
  twg(h, 'push --force');
  assert.doesNotMatch(cli(h.env, 'report').out, /## Hints/);
  h.done();
});
