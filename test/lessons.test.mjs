// One issue holds one lesson: what flags an issue that holds more, and `issue split` (#111).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, cli, hook, tempHome } from './helpers.mjs';
import { formatIssue, overloaded, parseIssue, splitIssue } from '../lib/issues.mjs';

const DAY = 864e5;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const day = (ms) => ago(ms).slice(0, 10);

// A data folder with issues, rules and a log, written as the review and the hooks leave them.
function setup({ issues = [], rules = [], log = [] } = {}) {
  const h = tempHome();
  cli(h.env, 'init');
  const home = h.env.ANTIBODY_HOME;
  mkdirSync(join(home, 'issues', 'archive'), { recursive: true });
  mkdirSync(join(home, 'rules'), { recursive: true });
  for (const { archived, ...i } of issues) writeFileSync(join(home, 'issues', archived ? 'archive' : '', `${i.id}.md`), formatIssue({ body: 'body', ...i }));
  writeFileSync(join(home, 'rules', 'twg.json'), JSON.stringify(rules));
  writeFileSync(join(home, 'events.jsonl'), log.map((e, n) => JSON.stringify({ id: `e${n}`, session_id: 's1', cwd: '/repo', tool: 'Bash', kind: 'failure', ...e })).join('\n') + '\n');
  return {
    h,
    home,
    issue: (id) => parseIssue(readFileSync(join(home, 'issues', `${id}.md`), 'utf8')),
    rules: () => JSON.parse(readFileSync(join(home, 'rules', 'twg.json'), 'utf8')),
    file: (fields, name = 'new.md') => { const f = join(h.dir, name); writeFileSync(f, formatIssue({ body: 'Keys are positional.', ...fields })); return f; },
    flags: () => cli(h.env, 'report').out.split('## Issues')[1].split('\n## ')[0].split('\n').filter((l) => /^- (OVERLOADED|NO MATCHER|\d+ issues have)/.test(l)),
  };
}
const rule = (verb, extra = {}) => ({ id: `twg.${verb}`, issue: 'AB-0001', state: 'enforce', action: 'deny', match: { name: 'twg', command: `\\b${verb}(?![\\w-])`, hasFlag: '--id' }, message: `${verb} takes keys positionally`, cases: { fire: [`twg ${verb} --id X`], pass: [`twg ${verb} X`] }, ...extra });
const VERBS = ['get', 'comment', 'update', 'link', 'move'];
const catchAll = { id: 'AB-0001', title: 'twg mistakes', when: {}, fix: 'See the twg guard.', fixedAt: ago(60 * DAY) };
const getLesson = { title: 'twg get takes keys positionally', when: { tool: 'Bash', command: '\\btwg get(?![\\w-]).*--id' }, fix: 'Pass the key with no --id: twg get X.' };

test('overloaded counts live rules, whoever names them, up to the count the review called one lesson', () => {
  const five = VERBS.map((v) => rule(v));
  const issue = { id: 'AB-0001' };
  assert.equal(overloaded(issue, five), true);
  assert.equal(overloaded(issue, five.slice(1)), false, '4 rules can be one lesson');
  assert.equal(overloaded(issue, [...five.slice(1), rule('get', { state: 'retired' })]), false, 'a retired rule is no longer part of it');
  assert.equal(overloaded(issue, [...five.slice(1), rule('get', { issue: 'AB-0002' })]), false);
  const shipped = { id: 'core.stdin-hang', state: 'enforce' };
  assert.equal(overloaded({ ...issue, rules: ['core.stdin-hang'] }, [...five.slice(1), shipped]), true, 'a shipped rule counts through the issue\'s own list');
  assert.equal(overloaded({ ...issue, oneLesson: 5 }, five), false);
  assert.equal(overloaded({ ...issue, oneLesson: 5 }, [...five, rule('close')]), true, 'it grew since');
});

test('the report marks an overloaded issue and a ruled issue with no matcher, also where `archive` hid it', () => {
  const s = setup({
    issues: [
      catchAll,
      { id: 'AB-0002', title: 'gh mistakes', when: {}, fix: 'x', fixedAt: ago(60 * DAY) },
      { id: 'AB-0003', title: 'a note nobody made a rule for', when: {} },
      { id: 'AB-0004', title: 'closed by hand', when: {}, archivedAt: ago(DAY), archived: true },
      { id: 'AB-0005', title: 'one lesson, five rules', when: { command: '^jq' }, oneLesson: 5 },
    ],
    rules: [...VERBS.map((v) => rule(v)), rule('gh', { issue: 'AB-0002' }), rule('old', { issue: 'AB-0004' }), ...VERBS.map((v) => rule(`jq-${v}`, { issue: 'AB-0005' }))],
  });
  const overloadedLine = '- OVERLOADED AB-0001 twg mistakes: 5 live rules and no "when" matcher, so its numbers mix several lessons; split it (step 4)';
  const blindLine = '- NO MATCHER AB-0002 gh mistakes: live rules (twg.gh) but no "when", so its failures aren\'t counted and its fix is never handed back; give it one (step 4)';
  const flags = s.flags();
  assert.deepEqual(flags.slice(0, 2), [overloadedLine, blindLine]);
  assert.match(flags[2], /^- 1 issues have no "when" matcher.*: AB-0003$/, 'with no rule on it, it stays in the last line');
  assert.equal(flags.length, 3);

  assert.match(cli(s.h.env, 'archive').out, /archived 2 /, 'with no matcher they can never be seen to fail');
  assert.deepEqual(s.flags().slice(0, 2), [`${overloadedLine} (archived)`, `${blindLine} (archived)`]);
  s.h.done();
});

test('issue show lists every rule that names the issue', () => {
  const s = setup({ issues: [{ ...catchAll, rules: ['core.stdin-hang'] }], rules: [rule('get'), rule('comment', { state: 'retired' }), rule('link', { issue: 'AB-0002' })] });
  const out = cli(s.h.env, 'issue', 'show', 'AB-0001').out;
  assert.match(out, /^Rules that name it \(2 live, 3 in all\):$/m);
  assert.match(out, /^- twg\.get \[enforce deny\] \(rules\/twg\.json\): get takes keys positionally$/m);
  assert.match(out, /^- twg\.comment \[retired deny\]/m);
  assert.match(out, /^- core\.stdin-hang \[enforce \w+\] \(pack core\)/m);
  assert.doesNotMatch(out, /twg\.link/);
  s.h.done();
});

test('issue split: the rules, the seen line and the fix date move, and the log already counts for the new issue', () => {
  const seen = [`${day(50 * DAY)}, get --id again`, `${day(49 * DAY)}, comment lost its body`];
  const s = setup({
    issues: [{ ...catchAll, seen, oneLesson: 9, rules: ['twg.get'] }],
    rules: VERBS.map((v) => rule(v)),
    log: [
      { ts: ago(70 * DAY), command: 'twg get --id A-1' },
      { ts: ago(3 * DAY), command: 'twg get --id A-2' },
      { ts: ago(2 * DAY), command: 'twg comment --id A-2' },
      { ts: ago(1 * DAY), command: 'twg get --id A-3', kind: 'block', rule: 'twg.get' },
    ],
  });
  const out = cli(s.h.env, 'issue', 'split', 'AB-0001', s.file({ ...getLesson, seen: [seen[0]] }), '--rules', 'twg.get,twg.update');
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /^added AB-0002: twg get takes keys positionally \(split from AB-0001\)$/m);
  assert.match(out.out, /^moved to it: twg\.get, twg\.update, and 1 "seen" line\(s\)$/m);
  assert.match(out.out, /^2 logged sighting\(s\) in the last 90 days match its "when"$/m, 'the block is its rule working');
  assert.match(out.out, /^AB-0001 keeps 3 live rule\(s\)$/m);

  const [was, now] = [s.issue('AB-0001'), s.issue('AB-0002')];
  assert.deepEqual([now.splitFrom, now.rules, now.seen, now.fixedAt], ['AB-0001', ['twg.get', 'twg.update'], [seen[0]], catchAll.fixedAt]);
  assert.deepEqual([was.seen, was.rules, was.oneLesson, was.fixedAt], [[seen[1]], [], undefined, catchAll.fixedAt]);
  assert.deepEqual(s.rules().map((r) => r.issue), ['AB-0002', 'AB-0001', 'AB-0002', 'AB-0001', 'AB-0001']);
  assert.deepEqual(s.rules().map(({ issue: _i, ...r }) => r), VERBS.map((v) => { const { issue: _i, ...r } = rule(v); return r; }), 'nothing else about a rule changes');

  assert.match(cli(s.h.env, 'issues').out, /^recurring +3x {2}AB-0002 /m, 'the failure 3 days ago came after the fix: the lesson has its own history at once');
  const failed = hook(s.h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'twg get --id A-9' }), error: 'Exit code 2\nunknown flag' });
  assert.match(failed.additionalContext, /Known issue AB-0002 .*Pass the key with no --id/);
  assert.deepEqual(s.flags(), ['- NO MATCHER AB-0001 twg mistakes: live rules (twg.comment, twg.link, twg.move) but no "when", so its failures aren\'t counted and its fix is never handed back; give it one (step 4)']);

  // The last lesson out leaves an issue with nothing in it.
  const rest = cli(s.h.env, 'issue', 'split', 'AB-0001', s.file({ title: 'the rest', when: { command: 'never-logged' }, fix: 'x' }), '--rules', 'twg.comment,twg.link,twg.move');
  assert.match(rest.out, /^No logged sighting in the last 90 days matches its "when"\./m);
  assert.match(rest.out, /^AB-0001 has no live rule left\. .* issue archive AB-0001 /m);
  s.h.done();
});

test('issue split says when the old matcher still takes the new lesson\'s failures', () => {
  const s = setup({ issues: [{ ...catchAll, when: { command: '^twg' }, fixedAt: undefined }], rules: [rule('get')], log: [{ ts: ago(DAY), command: 'twg get --id A-1' }] });
  const out = cli(s.h.env, 'issue', 'split', 'AB-0001', s.file(getLesson), '--rules', 'twg.get').out;
  assert.match(out, /^1 of them still match AB-0001 too, so they count for both: narrow the "when" of AB-0001$/m);
  assert.match(out, /^AB-0001 has no live rule left\. .* issue archive AB-0001 /m, 'a matcher with no rule behind it only counts the failures twice');
  assert.match(out, /^AB-0001 has no fix date, so AB-0002 is open until: .* issue fix AB-0002$/m);
  assert.equal(s.issue('AB-0002').fixedAt, undefined);
  s.h.done();
});

test('issue split refuses what would lose or blur a lesson, and then changes nothing', () => {
  const s = setup({ issues: [{ ...catchAll, seen: ['2026-01-02, a line'] }, { id: 'AB-0002', title: 'another' }], rules: [rule('get'), rule('link', { issue: 'AB-0002' })] });
  mkdirSync(join(s.home, 'guards'), { recursive: true });
  writeFileSync(join(s.home, 'guards', 'g.mjs'), "export default { id: 'g.twg', issue: 'AB-0001', check: () => null };\n");
  const split = (fields, rules = 'twg.get', id = 'AB-0001') => cli(s.h.env, 'issue', 'split', id, s.file({ ...getLesson, ...fields }), '--rules', rules);
  const before = [s.issue('AB-0001'), s.rules()];
  for (const [why, got, want] of [
    ['no matcher', split({ when: {} }), /needs a "when" matcher of its own/],
    ['a misspelt "when" key, which would match everything', split({ when: { cmd: 'twg get' } }), /"when" takes an object with tool, .*, not cmd\./],
    ['a "when" that is no object', split({ when: 'twg get' }), /not "twg get"\./],
    ['a space after the comma', cli(s.h.env, 'issue', 'split', 'AB-0001', s.file(getLesson), '--rules', 'twg.get,', 'twg.link'), /Usage: issue split/],
    ['no fix', split({ fix: ' ' }), /needs a "fix" of its own/],
    ['a title already taken', split({ title: 'Another' }), /AB-0002 already has this title/],
    ['another issue\'s rule', split({}, 'twg.get,twg.link'), /twg\.link is not a rule of AB-0001\. Its rules: twg\.get, g\.twg/],
    ['a guard', split({}, 'g.twg'), /g\.twg: a guard names its issue in its own code/],
    ['a seen line the issue lacks', split({ seen: ['2026-01-02, a lime'] }), /It has no: 2026-01-02, a lime/],
    ['no such issue', split({}, 'twg.get', 'AB-0099'), /No issue AB-0099/],
    ['no rules', cli(s.h.env, 'issue', 'split', 'AB-0001', s.file(getLesson)), /Usage: issue split/],
  ]) {
    assert.equal(got.code, 1, why);
    assert.match(got.err, want, why);
  }
  // Moving a rule reads every file in rules/, so one that is broken has to stop the split before it starts.
  writeFileSync(join(s.home, 'rules', 'a-broken.json'), '{');
  assert.match(split({}).err, /Nothing was split: rules\/a-broken\.json/);
  assert.deepEqual([s.issue('AB-0001'), s.rules()], before);
  assert.equal(existsSync(join(s.home, 'issues', 'AB-0003.md')), false);
  s.h.done();
});

test('the new watch starts at the old fix, or at the lesson\'s last enforced rule when that is later', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');
  const from = { id: 'AB-0001', fixedAt: '2026-11-01T08:00:00.000Z' };
  const at = (moved, issue = from, fields = {}) => splitIssue(issue, fields, moved, now).child.fixedAt;
  for (const [why, want, moved] of [
    ['a rule with no date of its own', from.fixedAt, [{ id: 'a', state: 'enforce' }]],
    ['a rule enforced before the fix', from.fixedAt, [{ id: 'a', state: 'enforce', stateChanged: '2026-10-01' }]],
    ['the last of two enforced since, at the end of its day', '2026-11-20T23:59:59.999Z', [{ id: 'a', state: 'enforce', stateChanged: '2026-11-20' }, { id: 'b', state: 'enforce', stateChanged: '2026-11-09' }]],
    ['a rule that went back to shadow stops nothing', from.fixedAt, [{ id: 'a', state: 'shadow', stateChanged: '2026-11-20' }]],
    ['a rule enforced today: never a time still to come', now.toISOString(), [{ id: 'a', state: 'enforce', stateChanged: '2026-12-10' }]],
  ]) assert.equal(at(moved), want, why);
  assert.equal(at([{ id: 'a', state: 'enforce', stateChanged: '2026-11-20' }], { id: 'AB-0001' }), undefined, 'an issue with no fix stays open');
  assert.equal(at([{ id: 'a' }], from, { fixedAt: '2026-11-05T00:00:00.000Z' }), '2026-11-05T00:00:00.000Z', 'the date the file gives');
});

test('rule add and guard port say when they put too many rules under one issue', () => {
  const s = setup({ issues: [catchAll], rules: VERBS.slice(0, 3).map((v) => rule(v)) });
  const add = (r) => { const f = join(s.h.dir, 'r.json'); writeFileSync(f, JSON.stringify(r)); return cli(s.h.env, 'rule', 'add', f).out; };
  assert.doesNotMatch(add(rule('link')), /OVERLOADED/);
  assert.match(add(rule('move')), /^note: OVERLOADED {2}AB-0001 has 5 live rules with these\./m);

  const p = setup({ issues: [catchAll] });
  mkdirSync(join(p.home, 'guards'), { recursive: true });
  writeFileSync(join(p.home, 'guards', 'twg.mjs'), "export default { id: 'local.twg', issue: 'AB-0001', check: (ctx) => (/^twg \\w+ --id/.test(ctx.command || '') ? 'keys are positional' : null) };\n");
  const port = (issue, ...more) => { const f = join(p.h.dir, 'port.json'); writeFileSync(f, JSON.stringify(VERBS.map((v, n) => rule(v, { state: undefined, issue: issue(n) })))); return cli(p.h.env, 'guard', 'port', 'local.twg', f, ...more); };
  const dry = port(() => 'AB-0001');
  assert.equal(dry.code, 0, dry.out + dry.err);
  assert.match(dry.out, /^note: OVERLOADED {2}AB-0001 has 5 live rules with these\./m, 'in the dry run, while it costs nothing to fix');
  const apart = port((n) => `AB-000${n + 1}`, '--apply');
  assert.match(apart.out, /added 5 rules/);
  assert.doesNotMatch(apart.out, /OVERLOADED/);
  s.h.done();
  p.h.done();
});
