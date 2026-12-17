import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, tempHome } from './helpers.mjs';

const block = (h, rule, command, session, n) => writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: `e${rule}${session}${n}`, ts: new Date().toISOString(), kind: 'block', tool: 'Bash', rule, command, session_id: session }) + '\n', { flag: 'a' });

test('the report lists a rule that refused 10 or more times in 2 or more sessions, and no other', () => {
  const h = tempHome();
  cli(h.env, 'init');
  // 10 refusals over 2 sessions: listed. 9 over 3, or 12 in one session: not.
  for (let k = 0; k < 10; k++) block(h, 'core.stdin-hang', `cat > /dev/null; grep -n x${k}`, k % 2 ? 's1' : 's2', k);
  for (let k = 0; k < 9; k++) block(h, 'core.protect-events', 'rm events.jsonl', `s${k % 3}`, k);
  for (let k = 0; k < 12; k++) block(h, 'core.plugin-disable', 'claude plugin disable antibody', 'runaway', k);
  const r = cli(h.env, 'report', '--days', '7');
  assert.equal(r.code, 0, r.err);
  const section = r.out.split('## Refused often')[1]?.split('\n## ')[0] ?? '';
  assert.match(section, /- core\.stdin-hang \[enforce deny\] 10 refusals in 2 sessions/);
  assert.match(section, /refused: "cat > \/dev\/null; grep -n x9"/);
  assert.doesNotMatch(section, /protect-events|plugin-disable/);

  const quiet = tempHome();
  cli(quiet.env, 'init');
  for (let k = 0; k < 9; k++) block(quiet, 'core.stdin-hang', 'grep -n x', `s${k % 2}`, k);
  assert.doesNotMatch(cli(quiet.env, 'report', '--days', '7').out, /## Refused often/);
  h.done();
  quiet.done();
});

const HOUR = 36e5;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const home = () => { const h = tempHome(); cli(h.env, 'init'); return h; };
const save = (h, log) => writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');
const start = (k, cwd = '/work/app') => ({ id: `s${k}`, ts: ago(3), kind: 'session', session_id: `s${k}`, cwd });
const refusal = (k, extra) => ({ id: `b${k}`, ts: ago(2), kind: 'block', tool: 'Bash', rule: 'core.stdin-hang', command: `grep -n x${k}`, session_id: `s${k}`, cwd: '/work/app', ...extra });
const some = (n, make) => Array.from({ length: n }, (_, k) => make(k));
// `agents` sessions that start, then `refusals` refusals, one per session.
const week = (agents, refusals) => [...some(agents, (k) => start(k)), ...some(refusals, (k) => refusal(k))];
const section = (h) => cli(h.env, 'report', '--days', '7').out.split('## Refused often')[1]?.split('\n## ')[0] ?? '';
const noSource = (h) => JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), 'utf8')).noSource;
const today = () => new Date().toISOString().slice(0, 10);

test('the rate counts agents, from the first session start, and leaves out hints, dismissed and older refusals', () => {
  const h = home();
  const log = [
    refusal('old', { ts: ago(24 * 10) }),
    refusal('before', { ts: ago(5), session_id: 'unstarted' }),
    ...week(20, 11),
    // Five subagents of one session: 25 agents in 20 sessions.
    ...some(5, (k) => refusal(`sub${k}`, { session_id: 's0', agent_id: `a${k}` })),
    { id: 'h1', ts: ago(2), kind: 'hint', action: 'hint', tool: 'Bash', rule: 'core.some-hint', command: 'ls', session_id: 'hinted' },
    refusal('meant', { session_id: 's12' }),
    { id: 'n1', ts: ago(1), kind: 'note', after: 'bmeant', type: 'test', text: 'a probe', session_id: 's12' },
  ];
  save(h, log);
  // 11 + 5 + the one before any session start are listed; the rate is 16 of 25 agents.
  assert.match(section(h), /^- core\.stdin-hang \[enforce deny\] 17 refusals in 12 sessions, 17 agents, 1 project; 64 per 100 agents that ran$/m);
  const r = cli(h.env, 'rule', 'no-source', 'core.stdin-hang');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(noSource(h), { 'core.stdin-hang': { on: today(), refusals: 16, agents: 25 } });
  h.done();
});

test('a project is the folder the session started in, in any spelling, and a worktree is its project', () => {
  const h = home();
  const folders = ['/work/app', '/work/app/.claude/worktrees/one', 'C:\\work\\site', 'c:/work/site/', '/c/work/site'];
  save(h, [...some(10, (k) => start(k, folders[k % 5])), ...some(10, (k) => refusal(k, { cwd: `/work/app/packages/p${k}` }))]);
  assert.match(section(h), /, 10 agents, 2 projects; /);
  h.done();
});

test('a rule the review has settled leaves the list: its refusals count only while it would still make them', () => {
  const h = home();
  const log = week(100, 10);
  save(h, log.map((e) => (e.kind === 'block' ? { ...e, command: `grep -n x a${e.id}.ts` } : e)));
  assert.equal(section(h), '', 'today these calls pass');
  save(h, log);
  assert.match(section(h), /core\.stdin-hang/);
  cli(h.env, 'rule', 'demote', 'core.stdin-hang');
  assert.equal(section(h), '');
  h.done();
});

test('`rule no-source` keeps a row to one line until the rule refuses clearly more often per agent', () => {
  const h = home();
  save(h, week(100, 10));
  assert.match(section(h), /refused: "grep -n x9"/);
  writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ noSource: { 'x.other': { on: '2026-12-01', refusals: 12, agents: 90 } } }));
  const r = cli(h.env, 'rule', 'no-source', 'core.stdin-hang');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(noSource(h), { 'x.other': { on: '2026-12-01', refusals: 12, agents: 90 }, 'core.stdin-hang': { on: today(), refusals: 10, agents: 100 } });

  const line = (rate) => new RegExp(`^- core\\.stdin-hang .*; ${rate} per 100 agents that ran \\(10 per 100 agents that ran on ${today()}\\); nothing teaches it$`, 'm');
  assert.match(section(h), line(10));
  assert.doesNotMatch(section(h), /refused:|ROSE/);
  save(h, week(300, 30));
  assert.match(section(h), line(10), 'three times the refusals from three times the agents is no rise');
  save(h, week(100, 15));
  assert.match(section(h), line(15), 'half again is not yet more than half');
  save(h, week(100, 16));
  assert.match(section(h), /^ {2}ROSE from 10 per 100 agents that ran on /m);
  assert.match(section(h), /refused: "grep -n x15"/);
  // No session start in the window: there is no rate to compare, so the row isn't called settled.
  save(h, some(10, (k) => refusal(k)));
  assert.match(section(h), /^- core\.stdin-hang \[enforce deny\] 10 refusals in 10 sessions, 10 agents, 1 project\n {2}refused: /m);
  h.done();
});

test('`rule no-source` records nothing without a rate to compare with, and a broken record hides no row', () => {
  const h = home();
  save(h, week(20, 9));
  assert.match(cli(h.env, 'rule', 'no-source', 'core.stdin-hang').err, /core\.stdin-hang: 9 refusals in the last 7 days that still stand/);
  // Refusals, but no session start in the log: how many agents ran isn't known.
  save(h, some(10, (k) => refusal(k)));
  assert.match(cli(h.env, 'rule', 'no-source', 'core.stdin-hang').err, /core\.stdin-hang: 0 refusals/);
  // Ten in 30 days, but not in the last 7.
  save(h, [...some(20, (k) => ({ ...start(k), ts: ago(k < 10 ? 3 : 24 * 10) })), ...some(10, (k) => refusal(k, { ts: ago(k < 5 ? 2 : 24 * 9) }))].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)));
  assert.match(cli(h.env, 'rule', 'no-source', 'core.stdin-hang').err, /core\.stdin-hang: 5 refusals/);
  assert.equal(section(h), '');
  assert.match(cli(h.env, 'rule', 'no-source', 'no.such').err, /No rule no\.such/);
  assert.equal(noSource(h), undefined);

  save(h, week(100, 10));
  for (const broken of [{ 'core.stdin-hang': '2026-12-17' }, { 'core.stdin-hang': { on: '2026-12-17' } }, { 'core.stdin-hang': { refusals: 10, agents: 100 } }, []]) {
    writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ noSource: broken }));
    assert.match(section(h), /refused: "grep -n x9"/, JSON.stringify(broken));
  }
  h.done();
});
