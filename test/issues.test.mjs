import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, tempHome } from './helpers.mjs';
import { formatIssue, sightings, status } from '../lib/issues.mjs';

// status() reads quietDays from the data folder's config, so this process gets a throwaway one too.
const home = tempHome();
process.env.ANTIBODY_HOME = home.env.ANTIBODY_HOME;
after(home.done);

const HOUR = 36e5;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
let seq = 0;
// An event as the hooks log it, `when` ms ago, for the command the issue is about.
const ev = (kind, when, extra = {}) => ({ id: `x${++seq}`, ts: ago(when), kind, session_id: 's1', cwd: '/repo', tool: 'Bash', command: 'tool --id 1', ...extra });
// Everything the issue's own rule logs when it acts on that command.
const ruleActs = (when, command = 'tool --id 1') => ['block', 'warn', 'shadow', 'rewrite'].map((kind) => ev(kind, when, { command, rule: 'local.tool-ids', action: 'deny' }));
// An issue fixed a day ago by a rule, matched by a command regex with no kind.
const fixedIssue = (extra = {}) => ({ id: 'AB-0001', title: 'tool takes ids positionally', when: { tool: 'Bash', command: '^tool\\b' }, fix: 'Pass the id as the first argument.', rules: ['local.tool-ids'], seen: [], fixedAt: ago(DAY), ...extra });

test('an issue whose own rule acted after the fix is watching, then fixed, not recurring', () => {
  for (const e of ruleActs(HOUR)) assert.equal(status(fixedIssue(), [e]), 'watching', `a ${e.kind} is the rule working`);
  const events = [ev('failure', 3 * DAY), ev('failure', 2 * DAY), ...ruleActs(HOUR)];
  assert.equal(status(fixedIssue(), events), 'watching');
  assert.equal(sightings(fixedIssue(), events), 2, 'the two failures the fix answered; the rule acting adds none');
  assert.equal(status(fixedIssue({ fixedAt: ago(30 * DAY) }), ruleActs(DAY)), 'fixed', 'quiet for longer than quietDays');
});

test('a failure, timeout, stall or interrupt after the fix makes the issue recurring', () => {
  for (const kind of ['failure', 'timeout', 'stall', 'interrupt']) {
    const events = [...ruleActs(2 * HOUR), ev(kind, HOUR)];
    assert.equal(status(fixedIssue(), events), 'recurring', kind);
    assert.equal(sightings(fixedIssue(), events), 1, kind);
  }
  assert.equal(status(fixedIssue(), [ev('failure', 2 * DAY)]), 'watching', 'the same failure before the fix is what the fix answered');
  const other = [ev('failure', HOUR, { command: 'other --id 1' })];
  assert.equal(status(fixedIssue(), other), 'watching', 'a failure of another command is not this issue');
  assert.equal(sightings(fixedIssue(), other), 0);
});

test('a kind the issue\'s own matcher names still counts', () => {
  const slow = [ev('slow', HOUR, { ranMs: 300000 })];
  for (const kind of ['slow', ['slow', 'timeout']]) {
    const issue = fixedIssue({ when: { kind, command: '^tool\\b' } });
    assert.equal(status(issue, slow), 'recurring', JSON.stringify(kind));
    assert.equal(sightings(issue, slow), 1, JSON.stringify(kind));
  }
  assert.equal(status(fixedIssue(), slow), 'watching', 'slow is not the issue coming back unless its matcher says so');
  assert.equal(sightings(fixedIssue(), slow), 0);
  const recovery = fixedIssue({ when: { kind: ['failure', 'recovery'], command: '^tool\\b' } });
  assert.equal(status(recovery, [ev('recovery', HOUR)]), 'watching', 'a recovery is the call that worked, whatever the matcher names');
  assert.equal(sightings(recovery, [ev('recovery', HOUR)]), 0);
});

test('sightings recorded by hand count as before', () => {
  const day = (ms) => ago(ms).slice(0, 10);
  const issue = fixedIssue({ fixedAt: ago(3 * DAY), seen: [`${day(5 * DAY)}, wrong flag again`] });
  assert.equal(status(issue, ruleActs(HOUR)), 'watching', 'seen before the fix');
  assert.equal(sightings(issue, ruleActs(HOUR)), 1);
  issue.seen.push(`${day(DAY)}, and after the rule`);
  assert.equal(status(issue, ruleActs(HOUR)), 'recurring');
  assert.equal(sightings(issue, ruleActs(HOUR)), 2);
});

test('`issues` and `report` agree: the rule acting is not counted, a stall after the fix is', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const dir = join(h.env.ANTIBODY_HOME, 'issues');
  mkdirSync(dir, { recursive: true });
  const held = fixedIssue();
  const back = fixedIssue({ id: 'AB-0002', title: 'other hangs without a file', when: { tool: 'Bash', command: '^other\\b' }, rules: ['local.other-file'] });
  for (const i of [held, back]) writeFileSync(join(dir, `${i.id}.md`), formatIssue({ ...i, body: 'body' }));
  const log = [
    ev('failure', 3 * DAY),
    ev('failure', 2 * DAY),
    ...ruleActs(HOUR),
    ev('failure', 2 * DAY, { command: 'other' }),
    ...ruleActs(2 * HOUR, 'other'),
    ev('stall', HOUR, { command: 'other' }),
  ];
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const list = cli(h.env, 'issues');
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /^watching +2x  AB-0001 /m);
  assert.match(list.out, /^recurring +2x  AB-0002 /m);

  const report = cli(h.env, 'report');
  assert.equal(report.code, 0, report.err);
  const section = report.out.split('## Issues')[1].split('\n## ')[0];
  assert.match(section, /^2 issues: (watching 1, recurring 1|recurring 1, watching 1)\.$/m);
  assert.match(section, /^- RECURRING AB-0002 .*\(2x this period\)/m);
  assert.doesNotMatch(section, /AB-0001/, 'an issue that is holding is not listed');
  h.done();
});

test('bookkeeping is never a sighting: `issues`, `report` and `archive` agree on an issue that names it (#127)', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const dir = join(h.env.ANTIBODY_HOME, 'issues');
  mkdirSync(dir, { recursive: true });
  const build = { title: 'the build runs long', when: { kind: 'background', command: 'build' } };
  const recent = fixedIssue({ ...build });
  const quiet = fixedIssue({ ...build, id: 'AB-0002', title: 'the same, fixed long ago', fixedAt: ago(60 * DAY) });
  for (const i of [recent, quiet]) writeFileSync(join(dir, `${i.id}.md`), formatIssue({ ...i, body: 'body' }));
  const log = [3, 2, 1].map((n) => ev('background', n * HOUR, { command: 'npm run build', ranMs: 600000 }));
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const list = cli(h.env, 'issues').out;
  assert.match(list, /^watching +0x  AB-0001 /m);
  assert.match(list, /^fixed +0x  AB-0002 /m);
  assert.match(cli(h.env, 'report').out, /^2 issues: (watching 1, fixed 1|fixed 1, watching 1)\.$/m);
  assert.match(cli(h.env, 'archive').out, /^archived 1 fixed, quiet issues/);
  assert.match(cli(h.env, 'issues').out, /AB-0001[^]*^1 issues$/m, 'only the quiet one was archived');
  h.done();
});

test('`issue add` refuses a when.kind that names bookkeeping, alone or in a list', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const f = join(h.dir, 'issue.md');
  const add = (kind) => {
    writeFileSync(f, formatIssue({ title: 'the build runs long', when: { kind, command: 'build' }, body: 'body' }));
    return cli(h.env, 'issue', 'add', f);
  };
  for (const kind of ['background', ['slow', 'background']]) {
    const r = add(kind);
    assert.equal(r.code, 1, JSON.stringify(kind));
    assert.match(r.err, /"when\.kind" can't name background/);
  }
  assert.equal(add(['slow', 'timeout']).code, 0);
  h.done();
});
