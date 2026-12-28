import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, ROOT, addRule, call, cli, events, hook, pre, tempHome } from './helpers.mjs';
import { format, judge, rose } from '../lib/hints.mjs';
import { formatIssue } from '../lib/issues.mjs';
import { compile, evaluate, makeContext, verdictOf, vet } from '../lib/rules.mjs';

const DAY = 864e5;
const MSG = 'twg takes keys positionally: twg jira workitem get MED-1, with no --id.';
// What a session is shown: the hook puts its lead-in and the rule's id before the message.
const told = (id, message) => `antibody hint [${id}]: ${message}`;
const SAID = told('twg.keys', MSG);
const hintRule = (extra = {}) => ({ id: 'twg.keys', tools: ['Bash'], action: 'hint', match: { name: 'twg' }, message: MSG, cases: { fire: ['twg jira workitem get MED-1'], pass: ['ls -la'] }, ...extra });
const denyForce = { id: 'twg.force', match: { name: 'twg', hasFlag: '--force' }, message: 'Never force a push.', cases: { fire: ['twg push --force'], pass: ['twg push'] } };
const askProd = { id: 'twg.prod', action: 'ask', match: { name: 'twg', hasFlag: '--prod' }, message: 'This deploys to production.', cases: { fire: ['twg deploy --prod'], pass: ['twg deploy'] } };
const warnAll = { id: 'twg.all', action: 'warn', match: { name: 'twg', hasFlag: '--all' }, message: 'This lists every project.', cases: { fire: ['twg list --all'], pass: ['twg list'] } };
const WARNED = '[twg.all] This lists every project.';
const SUB = { agent_id: 'a1', agent_type: 'Explore' };

const twg = (h, rest = 'jira workitem get MED-1', extra) => pre(h, 'Bash', { command: `twg ${rest}` }, extra);
const hintsDir = (h) => join(h.env.ANTIBODY_HOME, 'state', 'hints');
// A hint marker folder as the hook names it: the readable ids and a hash of them.
const F = (session, agent) => `${session.replace(/^\.+$/, (d) => '_'.repeat(d.length))}${agent ? `-${agent}` : ''}-${createHash('sha1').update(JSON.stringify([session, agent ?? ''])).digest('hex').slice(0, 8)}`;
// The marker files of one agent, or null when it has no folder.
const markers = (h, who) => (existsSync(join(hintsDir(h), who)) ? readdirSync(join(hintsDir(h), who)).sort() : null);
// A marker's name: the rule's id made safe for a file name, then a hash of the id as it is written.
const ONE_MARKER = /^twg\.keys-[0-9a-f]{8}$/;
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
  assert.deepEqual(twg(h, undefined, { tool_use_id: 'c1' }), { hookEventName: 'PreToolUse', additionalContext: SAID }, 'one line, the lead-in and the rule id before the message, with no decision: the call runs');
  assert.equal(twg(h, 'jira workitem get MED-2'), null, 'not on the second call');
  assert.equal(twg(h, undefined, { ...SUB, tool_use_id: 'c2' }).additionalContext, SAID, 'again under a new agent id');
  assert.equal(twg(h, undefined, SUB), null, 'not on that agent\'s second call');
  assert.equal(twg(h, undefined, { agent_id: 'a2', tool_use_id: 'c3' }).additionalContext, SAID);
  assert.equal(twg(h), null, 'and the main session is still told once');

  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.agent_id, e.agent_type, e.call, e.message]), [
    ['hint', 'twg.keys', undefined, undefined, 'c1', MSG],
    ['hint', 'twg.keys', 'a1', 'Explore', 'c2', MSG],
    ['hint', 'twg.keys', 'a2', undefined, 'c3', MSG],
  ]);
  assert.deepEqual(readdirSync(hintsDir(h)).sort(), [F('test-session'), F('test-session', 'a1'), F('test-session', 'a2')].sort(), 'one marker folder per agent');
  assert.match(markers(h, F('test-session', 'a1')).join(' '), ONE_MARKER, 'one marker per rule');
  h.done();
});

test('every hint has a marker of its own: ids that differ by case, past 80 characters, or are only dots', () => {
  const long = 'x'.repeat(80);
  const ids = ['Tip.A', 'tip.a', `${long}1`, `${long}2`, '.', '..'];
  const h = tempHome();
  cli(h.env, 'init');
  // One file for all six: on a file system that ignores case, rule files named after the ids would collide too.
  const f = join(h.dir, 'six.json');
  writeFileSync(f, JSON.stringify(ids.map((id, k) => hintRule({ id, message: `hint ${k}` }))));
  assert.equal(cli(h.env, 'rule', 'add', f, '--into', 'six').code, 0);
  for (const id of ids) assert.match(cli(h.env, 'rule', 'promote', id).out, /shadow -> enforce/);

  assert.equal(twg(h).additionalContext, ids.map((id, k) => told(id, `hint ${k}`)).join('\n'), 'all six are delivered with the first call');
  assert.equal(markers(h, F('test-session')).length, 6);
  assert.equal(twg(h), null, 'and none again');
  h.done();
});

test('rule add refuses a hint with no message, which would spend its marker and say nothing', () => {
  for (const message of [undefined, '', '   ', 7]) {
    assert.deepEqual(vet(hintRule({ message })), ['action "hint" delivers the rule\'s "message", so it needs one: a string that is not empty'], `message ${JSON.stringify(message)}`);
  }
  assert.deepEqual(vet(hintRule()), []);
  assert.deepEqual(vet({ ...denyForce, message: undefined }), [], 'only a hint is nothing without its message');
  const h = tempHome();
  cli(h.env, 'init');
  const f = join(h.dir, 'mute.json');
  writeFileSync(f, JSON.stringify(hintRule({ message: '' })));
  const add = cli(h.env, 'rule', 'add', f);
  assert.equal(add.code, 1);
  assert.match(add.err, /^twg\.keys: action "hint" delivers the rule's "message"/);
  assert.doesNotMatch(cli(h.env, 'rules').out, /twg\.keys/);
  h.done();
});

test('a hint with no message in a rule file written by hand spends no marker and logs no delivery', () => {
  const h = tempHome();
  cli(h.env, 'init');
  // `rule add` refuses this file; one written straight into the data folder is loaded as it is.
  mkdirSync(join(h.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'rules', 'by-hand.json'), JSON.stringify([
    hintRule({ id: 'twg.mute', state: 'enforce', message: undefined }),
    hintRule({ id: 'twg.blank', state: 'enforce', message: '  ' }),
    hintRule({ id: 'twg.quiet', state: 'shadow', message: '' }),
    hintRule({ state: 'enforce' }),
  ]));
  assert.deepEqual(twg(h), { hookEventName: 'PreToolUse', additionalContext: SAID }, 'only the hint that has words is delivered');
  assert.match(markers(h, F('test-session')).join(' '), ONE_MARKER, 'and only it has a marker');
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule]), [['hint', 'twg.keys']]);
  assert.deepEqual(said(h).map(([what, , , rules]) => [what, rules]), [['hint', ['twg.keys']]]);
  h.done();
});

test('a call with no session id, and a dry run, get no hint and spend no marker', () => {
  const h = home(hintRule());
  assert.equal(twg(h, undefined, { session_id: undefined }), null, 'no session id: a test or a person running the hook by hand');
  assert.equal(hook({ ...h.env, ANTIBODY_DRY_RUN: '1' }, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'twg jira workitem get MED-1' }) }), null, 'a dry run');
  assert.equal(existsSync(hintsDir(h)), false, 'no marker was written');
  assert.deepEqual(events(h.env, { all: true }), []);
  assert.equal(twg(h).additionalContext, SAID, 'so the session\'s first real call still gets it');
  h.done();
});

test('with the call marker path blocked, a deny on a shell call is still returned', () => {
  const h = home(denyForce);
  mkdirSync(join(h.env.ANTIBODY_HOME, 'state'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'state', 'calls'), 'not a folder');
  const deny = twg(h, 'push --force');
  assert.equal(deny?.permissionDecision, 'deny');
  assert.match(deny.permissionDecisionReason, /^antibody \[twg\.force\] Never force a push\./);
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule]), [['block', 'twg.force']]);
  h.done();
});

test('a hint with an empty match on another tool comes with the first call of that tool', () => {
  const tip = 'Grep takes a regex: escape a literal brace.';
  const h = home({ id: 'grep.tip', tools: ['Grep'], action: 'hint', match: {}, message: tip, cases: { fire: [{ input: { pattern: 'x' } }], pass: [{ tool: 'Glob', input: { pattern: '*' } }] } });
  assert.equal(pre(h, 'Glob', { pattern: '*' }), null);
  assert.equal(pre(h, 'Grep', { pattern: 'a' }).additionalContext, told('grep.tip', tip));
  assert.equal(pre(h, 'Grep', { pattern: 'b' }), null);
  assert.equal(pre(h, 'Grep', { pattern: 'a' }, SUB).additionalContext, told('grep.tip', tip));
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
  assert.equal(JSON.parse(spoke[0].out).hookSpecificOutput.additionalContext, SAID);
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.agent_id]), [['hint', 'twg.keys', 'a1']]);
  assert.deepEqual(said(h), [['hint', SAID.length, 'a1', ['twg.keys']]]);
  assert.match(markers(h, F('test-session', 'a1')).join(' '), ONE_MARKER);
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
  assert.equal(rw.additionalContext, 'antibody rewrote this command [twg.id]: --id is now --key.', 'one line, without the command');
  assert.equal(twg(h, 'list --all').additionalContext, WARNED);
  assert.equal(twg(h), null, 'a hint that cannot be marked is not delivered: it could not be once');

  assert.deepEqual(events(h.env).map((e) => e.kind), ['block', 'ask', 'rewrite', 'warn']);
  assert.ok(statSync(hintsDir(h)).isFile(), 'the hook left the blocked path alone');
  // The hint was live all along: with the path free it comes with the next call.
  rmSync(hintsDir(h));
  assert.equal(twg(h, 'list --all').additionalContext, `${WARNED}\n${SAID}`);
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
  assert.equal(twg(h, 'push').additionalContext, SAID, 'the next allowed call delivers it');
  assert.equal(twg(h, 'push'), null);

  // An ask that stays an ask is not a refusal: the hint goes with it.
  assert.equal(twg(h, 'push --force', SUB).additionalContext, undefined);
  const asked = twg(h, 'deploy --prod', { ...SUB, permission_mode: 'default' });
  assert.equal(asked.permissionDecision, 'ask');
  assert.equal(asked.additionalContext, SAID);
  // In auto mode the ask steps aside into a warning, and the hint follows it.
  const auto = twg(h, 'deploy --prod', { agent_id: 'a2', permission_mode: 'auto' });
  assert.equal(auto.permissionDecision, undefined);
  assert.match(auto.additionalContext, /^antibody \[twg\.prod\] /);
  assert.ok(auto.additionalContext.endsWith(`\n${SAID}`), auto.additionalContext);
  assert.deepEqual(events(h.env).filter((e) => e.kind === 'hint').map((e) => e.agent_id), [undefined, 'a1', 'a2']);
  h.done();
});

test('a delivery logs one hint event and its own said event; a warn on the same call logs its own', () => {
  const h = home(hintRule(), warnAll);
  const out = twg(h, 'list --all', { tool_use_id: 'both' });
  assert.equal(out.additionalContext, `${WARNED}\n${SAID}`, 'the hint comes after the warn, on a line of its own');
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule, e.call]), [['warn', 'twg.all', 'both'], ['hint', 'twg.keys', 'both']]);
  assert.deepEqual(said(h), [['warn', WARNED.length, undefined, ['twg.all']], ['hint', SAID.length, undefined, ['twg.keys']]]);
  twg(h, 'list --all');
  assert.deepEqual(said(h).map((s) => s[0]), ['warn', 'hint', 'warn'], 'the second call says only the warn');

  const t4 = cli(h.env, 'friction').out.split('\n').find((l) => l.startsWith('- T4 '));
  assert.ok(t4.includes(`hint 1x ${SAID.length}`), t4);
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
  assert.equal(twg(h).additionalContext, SAID);
  assert.equal(twg(h, undefined, SUB).additionalContext, SAID);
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
  writeFileSync(join(env.ANTIBODY_HOME, 'state', 'review.json'), JSON.stringify({ firstSeen: new Date(Date.now() - 9 * DAY).toISOString(), asked: new Date(Date.now() - 9 * DAY).toISOString() }));

  for (const source of ['compact', 'clear']) {
    assert.equal(twg(h).additionalContext, SAID);
    assert.equal(twg(h, undefined, SUB)?.additionalContext, source === 'compact' ? SAID : undefined, 'a subagent is told once, whatever happens to its parent');
    assert.equal(twg(h), null);
    assert.equal(start(source), null, `a ${source} start prints nothing`);
    assert.deepEqual(sessions(), [], `a ${source} start logs no session event`);
    assert.deepEqual(readdirSync(hintsDir(h)), [F('test-session', 'a1')], 'the subagent\'s context was not the one that changed');
  }
  assert.equal(twg(h).additionalContext, SAID, 'the hint is delivered again');
  assert.equal(twg(h, undefined, SUB), null);

  // The same start with source "startup" does speak and is logged, and leaves the markers alone.
  assert.match(start('startup').additionalContext, /review last ran never/);
  assert.deepEqual(sessions(), ['startup']);
  assert.equal(twg(h), null);
  h.done();
});

test('a compact start whose session id is only dots removes no other session\'s markers and nothing else', () => {
  const h = home(hintRule());
  assert.equal(twg(h).additionalContext, SAID);
  const state = join(h.env.ANTIBODY_HOME, 'state');
  writeFileSync(join(state, 'keep.json'), '{}');
  const compact = (session_id) => hook(h.env, { hook_event_name: 'SessionStart', session_id, cwd: '/repo', source: 'compact' });
  for (const id of ['.', '..', '...']) {
    assert.equal(compact(id), null);
    assert.ok(existsSync(join(state, 'keep.json')), `session id "${id}": the state folder stays`);
    assert.match((markers(h, F('test-session')) || []).join(' '), ONE_MARKER, `session id "${id}": another session's markers stay`);
  }
  // Such a session keeps its markers in a plain folder of its own, and a compaction clears just that.
  const odd = { session_id: '..' };
  assert.equal(twg(h, undefined, odd).additionalContext, SAID);
  assert.equal(twg(h, undefined, odd), null);
  assert.deepEqual(readdirSync(hintsDir(h)).sort(), [F('..'), F('test-session')].sort());
  assert.equal(compact('..'), null);
  assert.deepEqual(readdirSync(hintsDir(h)), [F('test-session')]);
  assert.equal(twg(h, undefined, odd).additionalContext, SAID);
  assert.equal(twg(h), null);
  h.done();
});

test('two agents whose ids make the same readable folder name each get the hint', () => {
  const h = home(hintRule());
  for (const pair of [[{ session_id: 'S', agent_id: 'a-b' }, { session_id: 'S-a', agent_id: 'b' }], [{ session_id: 'x'.repeat(80) + 'one' }, { session_id: 'x'.repeat(80) + 'two' }], [{ session_id: 'Case' }, { session_id: 'case' }]]) {
    for (const who of pair) assert.equal(twg(h, undefined, who)?.additionalContext, SAID, JSON.stringify(who));
  }
  // A compaction clears the main session's own folder, by the same name.
  hook(h.env, { hook_event_name: 'SessionStart', session_id: 'S', cwd: '/repo', source: 'compact' });
  assert.equal(twg(h, undefined, { session_id: 'S-a', agent_id: 'b' }), null, 'the other agent keeps its marker');
  h.done();
});

test('hint marker folders older than the sweep\'s limit are removed with the old call markers', () => {
  const h = home(hintRule());
  assert.equal(twg(h).additionalContext, SAID);
  assert.equal(twg(h, undefined, SUB).additionalContext, SAID);
  const old = new Date(Date.now() - 3 * DAY);
  utimesSync(join(hintsDir(h), F('test-session', 'a1')), old, old);
  // The sweep runs on one shell call in twenty. This makes the next call that one.
  const dice = join(h.dir, 'dice.cjs');
  writeFileSync(dice, 'Math.random = () => 0;\n');
  const r = spawnSync(process.execPath, ['-r', dice, HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls -la' }) }), env: h.env, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.deepEqual(readdirSync(hintsDir(h)), [F('test-session')], 'the three-day-old folder is gone, today\'s stays');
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
// The report's words for where an issue's failures fall, which the review's prompt quotes.
const groups = (after, first, never, early) =>
  `${after} in an agent after the hint's first match there (a hint could have helped), ${first} on the first matching call itself (only a deny can stop these), ` +
  `${never} where the trigger had not matched in that agent (the trigger is too narrow), ${early} before the hint's first hit (not judged)`;

test('an enforced hint with no usable stateChanged says which way it is wrong', () => {
  const now = Date.parse('2026-12-07');
  const rules = [hintOf('none.hint', 'enforce', { issue: 'AB-0001' }), hintOf('word.hint', 'enforce', { issue: 'AB-0001', stateChanged: 'soon' }), hintOf('later.hint', 'enforce', { issue: 'AB-0001', stateChanged: '2027-01-01' })];
  const lines = format(judge([], { rules, issues: ISSUES, now })).split('\n').filter((l) => l.includes('no rates'));
  assert.deepEqual(lines, [
    '  no rates before and after: the rule has no stateChanged date',
    '  no rates before and after: its stateChanged "soon" is not a date',
    '  no rates before and after: its stateChanged 2027-01-01 is in the future',
  ]);
});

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
      id: 'twg.keys', state: 'enforce', issue: 'AB-0001', reached: 4, failures: 8, after: 3, first: 2, never: 3, early: 0,
      // The day of the change is in neither span, so 2.5 of the 7 days after have passed, not 3.5.
      change: { at: '2026-12-03', before: { n: 3, sessions: 4, per100: 75 }, after: { n: 6, sessions: 4, per100: 150 }, days: 2.5, cant: null, rose: true },
    },
    { id: 'grep.tip', state: 'shadow', issue: 'AB-0002', reached: 2, failures: 1, after: 1, first: 0, never: 0, early: 0, change: null },
    { id: 'loose.hint', state: 'enforce', issue: null, cant: 'it names no issue' },
    { id: 'lost.hint', state: 'shadow', issue: 'AB-0404', cant: 'no such issue' },
    { id: 'blind.hint', state: 'enforce', issue: 'AB-0003', cant: 'its issue has no "when" matcher' },
  ]);
  assert.deepEqual(format(rows).split('\n'), [
    '- twg.keys [enforce] for AB-0001: reached 4 agents',
    `  8 failures of AB-0001: ${groups(3, 2, 3, 0)}`,
    '  ROSE per 100 sessions, 7 days before and 7 days after 2026-12-03 (the day itself left out): 75 -> 150 (3 failures in 4 sessions, then 6 in 4; 2.5 of the 7 days after so far)',
    '- grep.tip [shadow] for AB-0002: would have reached 2 agents',
    `  1 failure of AB-0002: ${groups(1, 0, 0, 0)}`,
    '- loose.hint [enforce]: can\'t be judged: it names no issue',
    '- lost.hint [shadow] for AB-0404: can\'t be judged: no such issue',
    '- blind.hint [enforce] for AB-0003: can\'t be judged: its issue has no "when" matcher',
  ]);

  // One failure fewer after the promotion: 2 more is under the 3 a rise needs, though the rate is up by two thirds.
  const log = hintLog(cut);
  const calmer = judge(log.filter((e) => e.call !== 'c5'), { rules, issues: ISSUES, days: 7, now })[0];
  assert.deepEqual([calmer.change.before.per100, calmer.change.after.per100, calmer.change.rose], [75, 125, false]);
  assert.doesNotMatch(format([calmer]), /ROSE/);
  assert.match(format([calmer]), /^ {2}per 100 sessions, 7 days before and 7 days after 2026-12-03 \(the day itself left out\): 75 -> 125 /m);
  // The eighth day after the change day ends the seven days after it.
  assert.equal(judge(log, { rules, issues: ISSUES, days: 30, now: cut + 9 * DAY })[0].change.days, 7);
});

// A small log builder for the cases below: `ago` is in days before `now`.
function logTo(now) {
  let seq = 0;
  const ev = (kind, ago, extra) => ({ id: `y${++seq}`, ts: new Date(now - ago * DAY + ++seq).toISOString(), kind, ...extra });
  const bad = (session_id, extra = {}) => ({ tool: 'Bash', command: 'twg jira workitem get --id MED-1', session_id, ...extra });
  return { ev, bad };
}
const counts = (row) => [row.failures, row.after, row.first, row.never, row.early];

test('judge: failures from before a hint\'s first hit are counted apart, and are not held against its trigger', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const { ev, bad } = logTo(now);
  // The review added a shadow hint yesterday. In the days before, the issue failed five times in five sessions.
  const log = [
    ...[6, 5, 4, 3, 2].map((ago, k) => ev('failure', ago, bad(`old${k}`))),
    ev('shadow', 1, { tool: 'Bash', command: 'twg list', rule: 'twg.keys', action: 'hint', session_id: 'n1', call: 'c1' }),
    ev('failure', 0.5, bad('n1', { call: 'c2' })),
    ev('failure', 0.5, bad('n2', { call: 'c3' })),
  ];
  const rules = [hintOf('twg.keys', 'shadow', { issue: 'AB-0001' })];
  const [row] = judge(log, { rules, issues: ISSUES, days: 7, now });
  assert.deepEqual(counts(row), [7, 1, 0, 1, 5], 'only the two failures since its first hit say anything about the hint');
  assert.equal(row.after + row.first + row.never + row.early, row.failures, 'every failure in the window is counted once');
  assert.equal(format([row]).split('\n')[1], `  7 failures of AB-0001: ${groups(1, 0, 1, 5)}`);
  // A hint that has not hit yet judges nothing.
  const [quiet] = judge(log.filter((e) => e.kind !== 'shadow'), { rules, issues: ISSUES, days: 7, now });
  assert.deepEqual(counts(quiet), [7, 0, 0, 0, 7]);
});

test('judge: the day of the change is in neither span', () => {
  const cut = Date.parse('2026-12-03');
  const now = cut + 9 * DAY;
  const { ev, bad } = logTo(now);
  const day = (d) => 9 - d; // days from the start of the change day, as `ago`
  const log = [
    ev('session', day(-9), { session_id: 'p0' }),
    ...['b1', 'b2', 'b3', 'b4'].map((s) => ev('session', day(-2), { session_id: s })),
    // The morning of the promotion, before it: three failures.
    ev('session', day(0.3), { session_id: 'd1' }),
    ...[1, 2, 3].map(() => ev('failure', day(0.3), bad('d1'))),
    ...['s1', 's2', 's3', 's4'].map((s) => ev('session', day(2), { session_id: s })),
    // The last millisecond before the day and the first one after it are counted.
    { id: 'edge1', ts: new Date(cut - 1).toISOString(), kind: 'failure', ...bad('b1') },
    { id: 'edge2', ts: new Date(cut + DAY).toISOString(), kind: 'failure', ...bad('s1') },
  ];
  const rules = [hintOf('twg.keys', 'enforce', { issue: 'AB-0001', stateChanged: '2026-12-03' })];
  const quarter = { n: 1, sessions: 4, per100: 25 };
  const [row] = judge(log, { rules, issues: ISSUES, days: 30, now });
  assert.deepEqual(row.change, { at: '2026-12-03', before: quarter, after: quarter, days: 7, cant: null, rose: false }, 'the three failures of that morning are neither before nor after');
  assert.equal(format([row]).split('\n')[2], '  per 100 sessions, 7 days before and 7 days after 2026-12-03 (the day itself left out): 25 -> 25 (1 failure in 4 sessions, then 1 in 4)');
  // On the day itself nothing has come after yet.
  const [today] = judge(log, { rules, issues: ISSUES, days: 30, now: cut + DAY / 2 });
  assert.deepEqual([today.change.days, today.change.after, today.change.rose], [0, { n: 0, sessions: 0, per100: null }, false]);
});

test('judge: a hint\'s own events add no session to a rate, and an agent is reached only by a delivery in the window', () => {
  const cut = Date.parse('2026-12-03');
  const now = cut + 9 * DAY;
  const { ev, bad } = logTo(now);
  const day = (d) => 9 - d;
  const many = (n, f) => Array.from({ length: n }, (_, k) => f(k));
  // What a delivery logs: the hint event and what was said, both in the session that used the tool.
  const told = (session_id, d) => [
    ev('hint', day(d), { tool: 'Bash', command: 'twg list', rule: 'twg.keys', action: 'hint', session_id, call: `h-${session_id}` }),
    ev('said', day(d), { what: 'hint', chars: MSG.length, rules: ['twg.keys'], session_id, call: `h-${session_id}` }),
  ];
  const log = [
    ev('session', day(-9), { session_id: 'p0' }),
    // Before: ten sessions with a logged start, four failures. After: ten more, seven failures.
    ...many(10, (k) => ev('session', day(-3), { session_id: `b${k}` })),
    ...many(4, (k) => ev('failure', day(-3), bad(`b${k}`))),
    ...many(10, (k) => ev('session', day(3), { session_id: `a${k}` })),
    ...many(7, (k) => ev('failure', day(3), bad(`a${k}`))),
    // Ten sessions with no logged start (resumed, or started before the span) that only used the tool
    // and got the hint. Before the promotion such a session logged nothing and was not counted.
    ...many(10, (k) => told(`r${k}`, 3)).flat(),
    // One more of them, told a day and a half after the change day began: before a 7-day window opens.
    ...told('r-old', 1.5),
  ].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const rules = [hintOf('twg.keys', 'enforce', { issue: 'AB-0001', stateChanged: '2026-12-03' })];
  const [row] = judge(log, { rules, issues: ISSUES, days: 7, now });
  assert.deepEqual(row.change.before, { n: 4, sessions: 10, per100: 40 });
  assert.deepEqual(row.change.after, { n: 7, sessions: 10, per100: 70 }, 'counted through their hints, the sessions after would be 21 and the rate 33.3: no rise');
  assert.equal(row.change.rose, true);
  assert.match(format([row]), /^ {2}ROSE per 100 sessions, 7 days before and 7 days after 2026-12-03 \(the day itself left out\): 40 -> 70 \(4 failures in 10 sessions, then 7 in 10\)$/m);
  assert.equal(row.reached, 10, 'the delivery from before the window reached no agent in it');
  assert.equal(judge(log, { rules, issues: ISSUES, days: 30, now })[0].reached, 11);
});

test('judge: rates are not compared, and no rise is flagged, when the days before reach back past the first logged session start', () => {
  const cut = Date.parse('2026-12-03');
  const now = cut + 9 * DAY;
  const { ev, bad } = logTo(now);
  const day = (d) => 9 - d;
  const many = (n, f) => Array.from({ length: n }, (_, k) => f(k));
  // Before: 100 sessions ran, but their starts weren't logged yet, so only the 20 that hit an event are seen.
  // After: 100 sessions with a logged start. The issue really went from 10 to 16 failures per 100 sessions.
  const log = [
    ...many(10, (k) => ev('failure', day(-3), bad(`b${k}`))),
    ...many(10, (k) => ev('failure', day(-3), { tool: 'Bash', command: 'curl x', session_id: `c${k}` })),
    ...many(100, (k) => ev('session', day(2), { session_id: `a${k}` })),
    ...many(16, (k) => ev('failure', day(2), bad(`a${k}`))),
  ];
  const rules = [hintOf('twg.keys', 'enforce', { issue: 'AB-0001', stateChanged: '2026-12-03' })];
  const judged = (events) => judge([...events].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)), { rules, issues: ISSUES, days: 30, now })[0];
  const row = judged(log);
  const since = log.find((e) => e.kind === 'session').ts.slice(0, 16).replace('T', ' ');
  assert.equal(row.change.cant, `session starts are logged only since ${since}, later than the 7 days before began, so the rate before would read high`);
  assert.equal(row.change.rose, false);
  assert.equal(format([row]).split('\n')[2], `  per 100 sessions, 7 days before and 7 days after 2026-12-03 (the day itself left out): can't be compared: session starts are logged only since ${since}, later than the 7 days before began, so the rate before would read high (10 failures before, 16 after)`);
  assert.doesNotMatch(format([row]), /ROSE|->/);

  // The same when the first logged start falls inside the days before, and when no start is logged at all.
  assert.match(judged([...log, ev('session', day(-3), { session_id: 'b0' })]).change.cant, /^session starts are logged only since 2026-11-30 /);
  const none = judged(log.filter((e) => e.kind !== 'session'));
  assert.equal(none.change.cant, 'no session start is logged, so both rates would read high');
  assert.equal(format([none]).split('\n')[2], '  per 100 sessions, 7 days before and 7 days after 2026-12-03 (the day itself left out): can\'t be compared: no session start is logged, so both rates would read high (10 failures before, 16 after)');
  // A start logged before those days began makes the two rates comparable.
  const whole = judged([...log, ev('session', day(-8), { session_id: 'p0' })]);
  assert.deepEqual([whole.change.cant, whole.change.before, whole.change.after], [null, { n: 10, sessions: 20, per100: 50 }, { n: 16, sessions: 100, per100: 16 }]);
});

test('a rise is at least 3 more failures and more than half again per 100 sessions', () => {
  const r = (n, sessions) => ({ n, sessions, per100: sessions ? (100 * n) / sessions : null });
  assert.equal(rose(r(6, 4), r(9, 4)), false, 'exactly half again is not more than half');
  assert.equal(rose(r(6, 40), r(9, 39)), true, 'a little more than half again');
  assert.equal(rose(r(6, 4), r(8, 1)), false, '2 more failures is noise at any rate');
  assert.equal(rose(r(0, 4), r(3, 10)), true, 'from none to 3');
  assert.equal(rose(r(9, 4), r(6, 4)), false);
  assert.equal(rose(r(0, 0), r(5, 5)), false, 'no sessions before, so nothing to compare with');
  // 1 in 9 against 4 in 24 is exactly half again; as two rates in floating point it comes out a hair over.
  assert.ok((100 * 4) / 24 > 1.5 * ((100 * 1) / 9), 'the fixture is one that float arithmetic gets wrong');
  assert.equal(rose(r(1, 9), r(4, 24)), false);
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
    // With 30 days in the window the two older failures count too. They are from before the hint first hit
    // (in shadow, two days before its promotion), so they are not judged: this line used to count them
    // among the 5 "where the trigger had not matched", which read as a trigger that is too narrow.
    `  10 failures of AB-0001: ${groups(3, 2, 3, 2)}`,
    `  ROSE per 100 sessions, 7 days before and 7 days after ${day} (the day itself left out): 75 -> 150 (3 failures in 4 sessions, then 6 in 4)`,
    '- grep.tip [shadow] for AB-0002: would have reached 2 agents',
    `  1 failure of AB-0002: ${groups(1, 0, 0, 0)}`,
  ]);
  // The rule list counts its four deliveries as hits, with the one match it logged while in shadow.
  assert.match(out.out, /^- twg\.keys \[enforce hint\] 5 hits in 4 sessions$/m);
  h.done();
});

test('report judges a hint against an archived issue too', () => {
  const h = home({ id: 'grep.tip', tools: ['Grep'], action: 'hint', issue: 'AB-0002', match: {}, message: 'Grep takes a regex.', cases: { fire: [{ input: { pattern: 'x' } }], pass: [{ tool: 'Glob', input: { pattern: '*' } }] } });
  // Where `antibody archive` moves a fixed, quiet issue: its matcher stays, and search still reads it.
  mkdirSync(join(h.env.ANTIBODY_HOME, 'issues', 'archive'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'issues', 'archive', 'AB-0002.md'), formatIssue({ ...ISSUES[1], body: ISSUES[1].title }));
  const out = cli(h.env, 'report').out;
  assert.match(out, /^- grep\.tip \[enforce\] for AB-0002: reached 0 agents$/m, out);
  assert.doesNotMatch(out, /no such issue/);
  h.done();
});

test('report has no Hints section when no rule is a hint', () => {
  const h = home(denyForce);
  twg(h, 'push --force');
  assert.doesNotMatch(cli(h.env, 'report').out, /## Hints/);
  h.done();
});

test('note --rule ties a note to that rule\'s newest event, in this folder first, so the report counts it as a dispute', () => {
  const h = home(hintRule(), warnAll);
  // The CLI's working directory is the resolved path (macOS's temp folder sits behind a symlink).
  h.dir = realpathSync(h.dir);
  const here = { cwd: h.dir };
  twg(h, undefined, { ...SUB, ...here });
  twg(h, undefined, { agent_id: 'a2', agent_type: 'Explore', cwd: '/elsewhere' });
  const [mine, theirs] = events(h.env).filter((e) => e.kind === 'hint');
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'git pull' }, here), error: 'Exit code 1\nfatal: no remote' });
  const failure = events(h.env).filter((e) => e.kind === 'failure').at(-1);

  const out = cli(h.env, 'note', '--rule', 'twg.keys', 'wrong here: this twg takes --id', { cwd: h.dir });
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, new RegExp(`noted on ${mine.id} as fix`), 'the hint delivered in this folder, not the newer one elsewhere, and not the newer failure');
  assert.match(cli(h.env, 'note', '--rule', 'twg.keys', 'from another folder').out, new RegExp(`noted on ${theirs.id}`), 'from a folder with none of its events: its newest event anywhere');
  assert.match(cli(h.env, 'note', 'no id, no rule', { cwd: h.dir }).out, new RegExp(`noted on ${failure.id}`), 'a note with neither still lands on the newest failure');

  twg(h, 'list --all', here);
  const warned = events(h.env).filter((e) => e.kind === 'warn').at(-1);
  assert.match(cli(h.env, 'note', '--rule', 'twg.all', 'listing all is what I need', { cwd: h.dir }).out, new RegExp(`noted on ${warned.id}`), 'a warning names its rule too');

  const report = cli(h.env, 'report').out.split('## Rules')[1];
  assert.match(report, /twg\.keys \[enforce hint\][^\n]*\n  disputed: wrong here: this twg takes --id/);
  assert.match(report, /twg\.all \[enforce warn\][^\n]*\n  disputed: listing all is what I need/);

  const main = events(h.env).filter((e) => e.kind === 'hint').at(-1);
  assert.deepEqual([main.rule, main.agent_id, main.cwd], ['twg.keys', undefined, h.dir], 'that call brought the main session its hint, in this folder');
  assert.match(cli(h.env, 'note', '--rule', 'twg.keys', 'everything', 'here', 'is', 'wrong', { cwd: h.dir }).out, new RegExp(`noted on ${main.id}`), 'the newest of its events here; with --rule a first word like "everything" is text, not an event id');
  assert.match(cli(h.env, 'note', 'elsewhere', 'it', 'works', { cwd: h.dir }).out, new RegExp(`noted on ${failure.id}`), 'nor is it without --rule: only the shape of a real id is');
  assert.deepEqual(events(h.env).filter((e) => e.kind === 'note').slice(-2).map((e) => e.text), ['everything here is wrong', 'elsewhere it works']);

  const old = Date.now() - 3 * DAY;
  appendFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: `e${old.toString(36)}beef`, ts: new Date(old).toISOString(), kind: 'hint', rule: 'twg.old', session_id: 'test-session' }) + '\n');
  assert.match(cli(h.env, 'note', '--rule', 'twg.old', 'a long session disputes it on day 3').out, new RegExp(`noted on e${old.toString(36)}beef`), 'a hint comes once a session, so a dispute reaches back 7 days');

  const none = cli(h.env, 'note', '--rule', 'twg.nope', 'x');
  assert.equal(none.code, 1);
  assert.match(none.err, /twg\.nope has no event in the last 7 days/);
  const typed = cli(h.env, 'note', '--rule', 'twg.keys', '--type', 'intended', 'x');
  assert.equal(typed.code, 1, 'the report lists only fix notes as disputes');
  assert.match(typed.err, /is a fix note/);
  assert.equal(cli(h.env, 'note', '--rule', 'twg.keys', 'test:', 'x').code, 1, 'the prefix too');
  assert.equal(cli(h.env, 'note', 'x', '--rule').code, 1, '--rule with no id');
  assert.equal(events(h.env).filter((e) => e.kind === 'note').length, 7, 'a refused note is not logged');
  h.done();
});
