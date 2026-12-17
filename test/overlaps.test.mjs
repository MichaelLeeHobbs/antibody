// Two live rules on one call: which one answers, and that the pair is found (#110, #115).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ROOT, addRule, cli, events, pre, tempHome } from './helpers.mjs';
import { describe, overlaps } from '../lib/overlaps.mjs';
import { compile, evaluate, loadRules, makeContext } from '../lib/rules.mjs';
import { literalLength } from '../lib/specificity.mjs';

const bash = (command, extra = {}) => makeContext({ tool: 'Bash', input: { command }, ...extra });
const rule = (id, match, extra = {}) => compile({ id, match, message: `says ${id}`, state: 'enforce', ...extra });
const code = (id, action, source, when = /^twg\b/) => compile({ id, action, message: `says ${id}`, check: (c) => (when.test(c.command) ? { action, message: `says ${id}` } : null) }, source);

// Two rules of the shape #110 and #115 report: every hidden transition is also a hidden write.
const write = { id: 'twg.hidden-write', match: { name: 'twg', command: '\\b(?:create|update|transition)(?![\\w-])', redirect: '^/dev/null$' }, message: 'a write needs its output', cases: { fire: ['twg item update X > /dev/null', 'twg item transition X > /dev/null'], pass: ['twg item update X', 'twg item get X > /dev/null'] } };
const transition = { id: 'twg.hidden-transition', match: { name: 'twg', command: '\\btransition(?![\\w-])', redirect: '^/dev/null$' }, message: 'read the transition it prints', cases: { fire: ['twg item transition X > /dev/null'], pass: ['twg item transition X', 'twg item get X > /dev/null'] } };

test('literalLength counts the least text a regex needs', () => {
  const table = [
    ['push', 4], ['\\bpush(?![\\w-])', 4], ['^git\\s+push$', 7],
    ['push|pull|fetch', 4], ['(?:create|rm) x', 4], ['(a|)b', 1],
    ['colou?r', 5], ['a*b+c{0,2}d{2,}', 2], ['(?:--force)?x', 1], ['x*?y', 1],
    ['[abc]+\\d\\.js', 3], ['[\\]]a', 1], ['(?=.*--all)x', 6], ['(?<!no)(?<n>ab)', 2],
    ['\\/dev\\/null', 9], ['\\x41\\u0042', 2], ['.*', 0], ['', 0],
    ['(unclosed', 8], ['stray)end', 8], ['[open', 0], ['end\\', 3],
  ];
  assert.deepEqual(table.map(([re]) => [re, literalLength(re)]), table);
});

test('the most specific deny gives the reason, in whichever order the rules load', () => {
  const general = { name: 'git', command: 'push' };
  // [what makes the first match narrower, narrower, broader, a command both catch]
  const table = [
    ['more of the command', { name: 'git', command: 'push\\s+origin' }, general, 'git push origin --force'],
    ['a flag', { ...general, hasFlag: '--force' }, general, 'git push origin --force'],
    ['a flag value', { ...general, flagValue: { '--repo': 'x/y' } }, { ...general, hasFlag: '--repo' }, 'git push --repo x/y'],
    ['a condition with no text of its own', { ...general, lacksFlag: '--dry-run' }, general, 'git push'],
    ['one branch of an alternation', { name: 'git', command: 'push' }, { name: 'git', command: 'push|pull|fetch|clone' }, 'git push'],
    ['one branch of any', { name: 'git', any: [{ command: 'push' }] }, { name: 'git', any: [{ command: 'push' }, { command: 'pull' }] }, 'git push'],
    ['one of several names', { name: 'git' }, { name: ['git', 'hub'] }, 'git push'],
    ['one flag of several', { name: 'git', anyFlag: ['-f'] }, { name: 'git', anyFlag: ['-f', '-n'] }, 'git push -f'],
    ['text, though the name is asked for twice', { command: '^git\\s+push\\s+-f' }, { name: 'git', command: '^git\\s+push' }, 'git push -f'],
    ['text, though the name is asked for twice, as a list', { name: 'git', command: '^git\\s+push\\s+-f' }, { name: ['git'], command: '^git\\s+push' }, 'git push -f'],
    ['one of several names the command spells too', { name: 'pnpm', command: '^pnpm\\s+install' }, { name: ['npm', 'pnpm'], command: '^(?:npm|pnpm)\\s+install' }, 'pnpm install'],
    ['text, though the flag is asked for twice', { command: 'push\\s+origin\\s+--force' }, { command: 'push.*--force', hasFlag: '--force' }, 'git push origin --force'],
    ['text, though one flag of several is asked for twice', { command: 'push\\s+origin\\s+--force' }, { command: 'push.*--force', anyFlag: ['--force'] }, 'git push origin --force'],
    ['text, though the flag with a value is asked for twice', { command: 'push\\s+origin\\s+--repo' }, { command: 'push.*--repo', flagValue: { '--repo': '.' } }, 'git push origin --repo x'],
  ];
  for (const [why, narrow, broad, command] of table) {
    const rules = [rule('broad', broad), rule('narrow', narrow)];
    for (const order of [rules, [...rules].reverse()]) {
      const res = evaluate(bash(command), order);
      assert.equal(res.hits.length, 2, `${why}: both rules catch it`);
      assert.deepEqual([res.decision, res.reason], ['deny', '[narrow] says narrow'], why);
    }
  }
  const scoped = evaluate(bash('git push', { cwd: '/web-app' }), [rule('anywhere', general), rule('here', general, { scope: { cwd: '/web-app' } })]);
  assert.equal(scoped.reason, '[here] says here', 'a rule for this project');
});

test('what outranks specificity: a deny over an ask, a shipped ask over a local one, any data rule over code; a tie keeps load order', () => {
  const twg = rule('data', { name: 'twg' });
  const reason = (...rules) => evaluate(bash('twg item get'), rules).reason;
  assert.equal(reason(rule('ask', { name: 'twg', command: 'item\\s+get' }, { action: 'ask' }), twg), '[data] says data');
  assert.equal(reason(code('shipped', 'deny', 'pack'), twg), '[data] says data');
  assert.equal(reason(code('guard', 'deny', 'guard'), code('guard2', 'deny', 'guard')), '[guard] says guard');
  assert.equal(reason(rule('one', { name: 'twg' }), twg), '[one] says one');
  assert.equal(reason(twg, rule('one', { name: 'twg' })), '[data] says data');
  const local = rule('local', { name: 'twg', command: 'item\\s+get' }, { action: 'ask' });
  assert.equal(reason(local, code('shipped', 'ask', 'pack')), '[shipped] says shipped', 'no local rule can hide what a person is asked to approve');
});

test('every warn is said beside a deny, and a match that cannot be read stops no other rule', () => {
  const res = evaluate(bash('twg x'), [rule('w1', { name: 'twg' }, { action: 'warn' }), rule('d', { name: 'twg' }), rule('w2', { name: 'twg' }, { action: 'warn' })]);
  assert.deepEqual([res.reason, res.notes], ['[d] says d', ['[w1] says w1', '[w2] says w2']]);
  const broken = compile({ id: 'broken', match: { name: 'twg', flagValue: 7, any: [null] }, check: () => 'says broken' });
  assert.equal(evaluate(bash('twg x'), [broken, rule('d', { name: 'twg' })]).decision, 'deny');
});

test('the more specific of two rewrites runs first, after the shipped ones', () => {
  const swap = (id, match, find, to, extra) => rule(id, match, { action: 'rewrite', rewrite: { replace: { find, with: to } }, ...extra });
  const rules = [swap('wide', { name: 'tool' }, 'old', 'wide'), swap('narrow', { name: 'tool', command: 'old' }, 'old', 'narrow')];
  for (const order of [rules, [...rules].reverse()]) assert.equal(evaluate(bash('tool old'), order).command, 'tool narrow');
  const shipped = { ...swap('shipped', { name: 'tool' }, 'old', 'shipped'), source: 'pack' };
  assert.equal(evaluate(bash('tool old'), [...rules, shipped]).command, 'tool shipped');
});

const ids = (list) => list.map((o) => [o.a.rule.id, o.b.rule.id]);

test('a pair is found by its cases, says which rule answers, and is gone once one is narrowed or retired', () => {
  const load = (...rules) => rules.map((r) => compile({ state: 'enforce', ...r }));
  const [pair, ...more] = overlaps(load(write, transition));
  assert.deepEqual(more, []);
  assert.equal(describe(pair), 'twg.hidden-write [enforce deny] + twg.hidden-transition [enforce deny]: same shape (1 of 2 fire cases of twg.hidden-write, 1 of 1 fire cases of twg.hidden-transition). twg.hidden-transition answers: it ranks as the more specific.');
  const states = (w, t) => describe(overlaps(load({ ...write, state: w }, { ...transition, state: t }))[0]).split('. ')[1];
  assert.equal(states('enforce', 'shadow'), 'Once twg.hidden-transition is enforced, twg.hidden-transition answers: it ranks as the more specific.', 'a shadow rule counts, and is not said to answer yet');
  assert.equal(states('shadow', 'shadow'), 'Once twg.hidden-write and twg.hidden-transition are enforced, twg.hidden-transition answers: it ranks as the more specific.');
  const ask = (id, match, source) => ({ ...rule(id, match, { action: 'ask', cases: { fire: ['twg x y'], pass: [] } }), source });
  assert.match(describe(overlaps([ask('shipped', { name: 'twg' }, 'pack'), ask('local', { name: 'twg', command: 'x y' }, 'user')])[0]), /\. shipped answers: it is the shipped one\.$/);
  assert.deepEqual(overlaps(load(write, { ...transition, state: 'retired' })), []);
  const narrowed = { ...write, match: { ...write.match, command: '\\b(?:create|update)(?![\\w-])' } };
  assert.deepEqual(overlaps(load(narrowed, transition)), []);
  assert.match(describe(overlaps(load(write, { ...write, id: 'twg.copy' }))[0]), /twg\.hidden-write answers: a tie, so only the order of their files decides\.$/);
});

test('what is no overlap: a hint, a rewrite ahead of a deny, rules for two projects, two shipped rules', () => {
  const on = (id, extra) => rule(id, { name: 'tool', command: 'old' }, { cases: { fire: ['tool old'], pass: [] }, ...extra });
  const rewrite = { action: 'rewrite', rewrite: { replace: { find: 'old', with: 'new' } } };
  assert.equal(overlaps([on('a'), on('b')]).length, 1, 'the base pair is one');
  assert.deepEqual(overlaps([on('a'), on('b', { action: 'hint' })]), []);
  assert.deepEqual(overlaps([on('a'), on('b', rewrite)]), []);
  assert.deepEqual(overlaps([on('a'), on('b'), on('fix', rewrite)]), [], 'the enforced rewrite leaves neither deny anything to catch');
  assert.equal(overlaps([on('a', rewrite), on('b', rewrite)]).length, 1, 'two rewrites of one call are');
  assert.deepEqual(overlaps([on('a', { scope: { cwd: '/one' } }), on('b', { scope: { cwd: '/two' } })]), []);
  assert.equal(overlaps([on('a', { scope: { cwd: '/one' } }), on('b')]).length, 1, 'a project rule meets a general one there');
  assert.deepEqual(overlaps([{ ...on('a'), source: 'pack' }, { ...on('b'), source: 'pack' }]), []);
});

test('logged calls show a pair no case shares, once per call, from the fields each rule logged', () => {
  const id = rule('twg.id', { name: 'twg', hasFlag: '--id' }, { cases: { fire: ['twg get --id 1'], pass: [] } });
  const piped = rule('twg.piped', { name: 'twg', next: '^head' }, { action: 'warn', cases: { fire: ['twg get 1 | head'], pass: [] } });
  const hit = (r, call, command) => ({ kind: 'block', id: `${call}${r}`, call, rule: r, tool: 'Bash', command });
  const log = [hit('twg.id', 'c1', 'twg get --id 1 | head'), hit('twg.piped', 'c1', 'twg get --id 1 | head'), hit('twg.id', 'c2', 'twg get --id 2')];
  const [pair] = overlaps([id, piped], { events: log });
  assert.equal(describe(pair), 'twg.id [enforce deny] + twg.piped [enforce warn]: no shared case; 1 logged calls. twg.id answers, and the warn is added to it.');

  const grep = (r, input) => compile({ id: r, tools: ['Grep'], match: { input }, message: 'm' });
  const call = (r, input) => ({ kind: 'block', id: r, call: 'g1', rule: r, tool: 'Grep', input });
  const both = [grep('g.path', { path: 'node_modules' }), grep('g.glob', { glob: 'ts' })];
  assert.deepEqual(ids(overlaps(both, { events: [call('g.path', { path: 'node_modules' }), call('g.glob', { glob: '*.ts' })] })), [['g.path', 'g.glob']]);
});

test('no two shipped rules deny the same call', async () => {
  const packs = readdirSync(join(ROOT, 'packs'));
  const { rules } = await loadRules({ packs, rulesDir: null, guardsDir: null, root: ROOT, ruleState: {} });
  assert.ok(rules.length > 10);
  const found = overlaps(rules.map((r) => ({ ...r, source: 'guard' })));
  // Two asks about sending a report meet on purpose: each covers a way to send one that the other doesn't.
  assert.deepEqual(found.filter((o) => o.a.action === 'deny' && o.b.action === 'deny').map(describe), []);
});

test('rule add, rule promote, antibody test and the report each say an overlap, and none of them fails for it', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, write);
  const f = join(h.dir, 'transition.json');
  writeFileSync(f, JSON.stringify(transition));
  const said = /OVERLAP {1,2}twg\.hidden-.+same shape .+twg\.hidden-transition answers: it ranks as the more specific\. e\.g\. "twg item transition X > \/dev\/null"/;
  const add = cli(h.env, 'rule', 'add', f);
  assert.equal(add.code, 0, add.err);
  assert.match(add.out, said);
  assert.match(cli(h.env, 'rule', 'promote', transition.id).out, said);
  const run = cli(h.env, 'test');
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, said);

  const res = pre(h, 'Bash', { command: 'twg item transition Y > /dev/null' });
  assert.match(res.permissionDecisionReason, /^antibody \[twg\.hidden-transition\]/);
  assert.equal(events(h.env).filter((e) => e.kind === 'block').length, 2, 'both hits are logged');
  const section = cli(h.env, 'report').out.split('## Overlapping rules')[1].split('\n## ')[0];
  assert.match(section, /same shape .+; 1 logged calls\. twg\.hidden-transition answers/);

  cli(h.env, 'rule', 'retire', write.id);
  assert.doesNotMatch(cli(h.env, 'test').out, /OVERLAP/);
  assert.doesNotMatch(cli(h.env, 'report').out, /Overlapping rules/);
  h.done();
});

test('the report names the tool of an overlapping call that had none of the fields its rules look for', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const missing = (field, other) => ({ id: `agent.${field}`, action: 'warn', tools: ['Agent'], match: { notInput: { [field]: '.' } }, message: `give a ${field}`, cases: { fire: [{ input: { prompt: 'x', [other]: 'y' } }], pass: [{ input: { prompt: 'x', [field]: 'y' } }] } });
  addRule(h, missing('model', 'description'));
  addRule(h, missing('description', 'model'));
  pre(h, 'Agent', { prompt: 'do it' });
  const report = cli(h.env, 'report');
  assert.equal(report.code, 0, report.err);
  assert.match(report.out, /agent\.model .+ \+ agent\.description .+: no shared case; 1 logged calls\..+\n {2}e\.g\. .*Agent/);
  h.done();
});

test('rule add files a rule by the first part of its id, or where --into says, after the rules already there', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const dir = join(h.env.ANTIBODY_HOME, 'rules');
  const simple = (id) => ({ id, match: { name: id.replace(/\W/g, '') }, message: 'm', cases: { fire: [id.replace(/\W/g, '')], pass: ['ls'] } });
  let n = 0;
  const add = (list, ...more) => {
    const f = join(h.dir, `scratch-${++n}.json`);
    writeFileSync(f, JSON.stringify(list));
    return cli(h.env, 'rule', 'add', f, ...more);
  };
  const layout = () => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, [].concat(JSON.parse(readFileSync(join(dir, f), 'utf8'))).map((r) => r.id)]));

  assert.match(add([simple('twg.a'), simple('Git.a'), simple('plain')]).out, /added twg\.a \(shadow\) to rules\/twg\.json\nadded Git\.a \(shadow\) to rules\/git\.json\nadded plain \(shadow\) to rules\/local\.json/);
  add(simple('twg.b'));
  assert.match(add(simple('twg.c'), '--into', 'git.json').out, /to rules\/git\.json/);
  add(simple('twg.d'), '--into', 'topic');
  const want = { 'git.json': ['Git.a', 'twg.c'], 'local.json': ['plain'], 'topic.json': ['twg.d'], 'twg.json': ['twg.a', 'twg.b'] };
  assert.deepEqual(layout(), want);
  assert.match(cli(h.env, 'rule', 'promote', 'twg.b').out, /saved in rules\/twg\.json/);

  assert.match(add(simple('x.a'), '--into', '../config.json').err, /--into takes the name of a file in rules/);
  assert.match(add([simple('x.a'), simple('x.a')]).err, /x\.a already exists/);
  writeFileSync(join(dir, 'zz.json'), '{ broken');
  assert.match(add([simple('x.a'), simple('zz.a')]).err, /rules\/zz\.json can't be read .+ nothing was added/);
  assert.equal(readFileSync(join(dir, 'zz.json'), 'utf8'), '{ broken');
  assert.deepEqual(readdirSync(dir).sort(), [...Object.keys(want), 'zz.json'].sort(), 'and x.json was not written either');
  h.done();
});

test('moving a rule to another file changes no verdict', async () => {
  const h = tempHome();
  const dir = join(h.dir, 'rules');
  mkdirSync(dir);
  const answers = async (first, second) => {
    for (const [f, r] of [['a.json', first], ['b.json', second]]) writeFileSync(join(dir, f), JSON.stringify({ ...r, state: 'enforce' }));
    const { rules } = await loadRules({ packs: ['core'], rulesDir: dir, guardsDir: null, root: ROOT, ruleState: {} });
    return evaluate(bash('twg item transition X > /dev/null'), rules).reason;
  };
  assert.equal(await answers(write, transition), '[twg.hidden-transition] read the transition it prints');
  assert.equal(await answers(transition, write), '[twg.hidden-transition] read the transition it prints');
  h.done();
});
