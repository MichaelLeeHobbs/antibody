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

// `agents` sessions that start, then `refusals` refusals of core.stdin-hang, one per session, spread over `folders`.
const week = (h, agents, refusals, folders = ['/work/app']) => {
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  const log = [];
  for (let k = 0; k < agents; k++) log.push({ id: `s${k}`, ts: at(36e5), kind: 'session', session_id: `s${k}`, cwd: folders[0] });
  for (let k = 0; k < refusals; k++) log.push({ id: `b${k}`, ts: at(18e5), kind: 'block', tool: 'Bash', rule: 'core.stdin-hang', command: `grep -n x${k}`, session_id: `s${k}`, cwd: folders[k % folders.length] });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');
};
const section = (h) => cli(h.env, 'report', '--days', '7').out.split('## Refused often')[1]?.split('\n## ')[0] ?? '';

test('a row counts agents and projects: a subagent is an agent, a worktree is its project', () => {
  const h = tempHome();
  cli(h.env, 'init');
  week(h, 200, 10, ['/work/app', '/work/app/.claude/worktrees/one', 'C:\\work\\site', 'c:/work/site/']);
  const sub = { ts: new Date().toISOString(), tool: 'Bash', rule: 'core.stdin-hang', command: 'grep -n y', session_id: 's0', agent_id: 'a1', cwd: '/work/app' };
  for (const id of ['x1', 'x2']) writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id, kind: 'block', ...sub }) + '\n', { flag: 'a' });
  // 10 main sessions and one subagent refused, of 201 agents; the subagent was refused twice.
  assert.match(section(h), /^- core\.stdin-hang \[enforce deny\] 12 refusals in 10 sessions, 11 agents, 2 projects; 6 per 100 agents that ran$/m);
  h.done();
});

test('`rule no-source` keeps a row to one line until the rule refuses clearly more often per agent', () => {
  const h = tempHome();
  cli(h.env, 'init');
  week(h, 100, 10);
  assert.match(section(h), /refused: "grep -n x9"/);
  const r = cli(h.env, 'rule', 'no-source', 'core.stdin-hang');
  assert.equal(r.code, 0, r.err);
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), 'utf8')).noSource, { 'core.stdin-hang': { on: today, refusals: 10, agents: 100 } });

  const line = (rate) => new RegExp(`^- core\\.stdin-hang .*; ${rate} per 100 agents that ran \\(10 per 100 agents that ran on ${today}\\); nothing teaches it$`, 'm');
  assert.match(section(h), line(10));
  assert.doesNotMatch(section(h), /refused:|ROSE/);
  week(h, 300, 30);
  assert.match(section(h), line(10), 'three times the refusals from three times the agents is no rise');
  week(h, 100, 15);
  assert.match(section(h), line(15), 'half again is not yet more than half');
  week(h, 100, 16);
  assert.match(section(h), /^ {2}ROSE from 10 per 100 agents that ran on /m);
  assert.match(section(h), /refused: "grep -n x15"/);
  h.done();
});

test('`rule no-source` records nothing without a rate to compare with, and a broken record hides no row', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const config = join(h.env.ANTIBODY_HOME, 'config.json');
  week(h, 20, 0);
  assert.match(cli(h.env, 'rule', 'no-source', 'core.stdin-hang').err, /refused nothing in the last 7 days/);
  // Refusals, but no session start in the log: how many agents ran isn't known.
  for (let k = 0; k < 10; k++) block(h, 'core.protect-events', 'rm events.jsonl', `s${k}`, k);
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), readFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), 'utf8').split('\n').filter((l) => !l.includes('"kind":"session"')).join('\n'));
  assert.equal(cli(h.env, 'rule', 'no-source', 'core.protect-events').code, 1);
  assert.match(cli(h.env, 'rule', 'no-source', 'no.such').err, /No rule no\.such/);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).noSource, undefined);

  week(h, 100, 10);
  for (const noSource of [{ 'core.stdin-hang': '2026-12-17' }, { 'core.stdin-hang': { on: '2026-12-17' } }, []]) {
    writeFileSync(config, JSON.stringify({ noSource }));
    assert.match(section(h), /refused: "grep -n x9"/, JSON.stringify(noSource));
  }
  h.done();
});
