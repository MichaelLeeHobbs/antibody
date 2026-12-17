// A lesson that something can't be done says where it failed: an issue's `limit` (#114).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addRule, call, cli, events, hook, pre, tempHome } from './helpers.mjs';
import { formatIssue, limitProblems, sayLimit } from '../lib/issues.mjs';

const limit = { on: 'the OPS board', tried: 'mycli task edit OPS-1 --points 3', because: "that board's edit screen has no points field.", worksOn: 'the WEB board' };
const SAID = "Known only for the OPS board: that board's edit screen has no points field. It works for the WEB board. Anywhere else, or once that has changed, this may not hold.";
const lesson = { title: 'points on a board without the field', when: { tool: 'Bash', command: 'mycli task edit .*--points' }, fix: 'Leave the points out there and say so.', limit };

function setup(fields = {}) {
  const h = tempHome();
  cli(h.env, 'init');
  const issues = join(h.env.ANTIBODY_HOME, 'issues');
  mkdirSync(issues, { recursive: true });
  writeFileSync(join(issues, 'AB-0001.md'), formatIssue({ id: 'AB-0001', body: 'body', ...lesson, ...fields }));
  return { h, issues };
}
const rule = (action, verb) => ({ id: `mycli.${action}`, issue: 'AB-0001', action, match: { name: 'mycli', command: `\\b${verb} OPS-` }, message: `no ${verb} on that board`, cases: { fire: [`mycli ${verb} OPS-1`, `mycli ${verb} OPS-2`], pass: [`mycli ${verb} WEB-1`, `mycli ${verb} --help`] } });

test('a limit needs where it failed, what was tried and the cause, and no key nothing reads', () => {
  for (const [given, want] of [
    [undefined, []],
    [limit, []],
    [{ ...limit, worksOn: undefined }, ['"worksOn" needs a text']],
    [{ on: 'x', tried: 'y' }, ['"because" needs a text']],
    [{ ...limit, on: ' ', cause: 'z' }, ['unknown key "cause" (known: on, tried, because, worksOn)', '"on" needs a text']],
    ['the OPS board', ['it takes an object with on, tried, because, worksOn']],
  ]) assert.deepEqual(limitProblems(given), want, JSON.stringify(given));
  const { worksOn: _w, ...rest } = limit;
  assert.deepEqual(limitProblems(rest), [], 'where it works is often not known');
  assert.equal(sayLimit({ limit: rest }), ` ${SAID.replace(' It works for the WEB board.', '')}`);
});

test('a session reads the limit with the fix, and with every message of a rule on the issue', () => {
  const { h } = setup();
  const failed = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'mycli task edit WEB-1 --points 3' }), error: 'Exit code 1\nfield not found' });
  assert.ok(failed.additionalContext.includes(`${lesson.fix} ${SAID}`), failed.additionalContext);

  for (const [action, verb] of [['deny', 'score'], ['ask', 'close'], ['warn', 'move'], ['hint', 'list']]) addRule(h, rule(action, verb));
  for (const [action, verb] of [['deny', 'score'], ['ask', 'close']]) {
    const r = pre(h, 'Bash', { command: `mycli ${verb} OPS-3` }, { permission_mode: 'default' });
    assert.equal(r.permissionDecision, action);
    assert.ok(r.permissionDecisionReason.includes(`no ${verb} on that board ${SAID}`), r.permissionDecisionReason);
  }
  for (const verb of ['move', 'list']) {
    const r = pre(h, 'Bash', { command: `mycli ${verb} OPS-3` });
    assert.ok(r.additionalContext.includes(`no ${verb} on that board ${SAID}`), r.additionalContext);
  }
  assert.ok(events(h.env).every((e) => !String(e.message ?? '').includes('Known only')), 'the log keeps the rule\'s own message');
  h.done();
});

test('a limit that can\'t be used costs its sentence and nothing else, and the report marks it', () => {
  const { h, issues } = setup({ limit: { on: 'the OPS board', because: 'no such field' } });
  addRule(h, rule('deny', 'score'));
  const refused = () => pre(h, 'Bash', { command: 'mycli score OPS-3' });
  assert.match(refused().permissionDecisionReason, /no score on that board Take the alternative/);
  assert.match(cli(h.env, 'report').out, /^- BAD LIMIT AB-0001 points on a board without the field: "tried" needs a text; sessions aren't told/m);
  writeFileSync(join(issues, 'AB-0001.md'), 'not an issue');
  assert.equal(refused().permissionDecision, 'deny', 'nor does an issue file that can\'t be read');
  h.done();
});

test('issue add and issue split refuse an incomplete limit and keep a whole one', () => {
  const { h, issues } = setup({ limit: undefined });
  addRule(h, rule('deny', 'score'));
  const file = (fields) => { const f = join(h.dir, 'new.md'); writeFileSync(f, formatIssue({ body: 'b', ...lesson, title: 'a new one', ...fields })); return f; };
  for (const args of [['issue', 'add', file({ limit: { on: 'the OPS board' } })], ['issue', 'split', 'AB-0001', file({ limit: { on: 'the OPS board' } }), '--rules', 'mycli.deny']]) {
    const r = cli(h.env, ...args);
    assert.equal(r.code, 1);
    assert.match(r.err, /"limit" says where something can't be done: "tried" needs a text; "because" needs a text\./);
  }
  assert.equal(cli(h.env, 'issue', 'split', 'AB-0001', file({}), '--rules', 'mycli.deny').code, 0);
  assert.ok(readFileSync(join(issues, 'AB-0002.md'), 'utf8').includes('"on": "the OPS board"'));
  assert.ok(pre(h, 'Bash', { command: 'mycli score OPS-3' }).permissionDecisionReason.includes(SAID), 'the moved rule speaks with its new issue\'s limit');
  h.done();
});

test('the names in a limit stay out of a bug draft, an export and a field report', () => {
  const { h } = setup({ fixedAt: new Date(Date.now() - 5 * 864e5).toISOString() });
  addRule(h, { ...rule('deny', 'score'), match: { name: 'mycli', command: '\\bscore X-' }, cases: { fire: ['mycli score X-1', 'mycli score X-2'], pass: ['mycli score Y-1', 'mycli score --help'] } });
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'mycli task edit X-1 --points 3' }), error: 'Exit code 1\nno such field' });
  const draft = cli(h.env, 'bug', '--issue', 'AB-0001').out;
  const report = cli(h.env, 'share').out;
  for (const [what, text] of [['bug', draft], ['export', cli(h.env, 'export', 'mycli.deny').out], ['share', report]]) {
    assert.ok(text.length > 100, `${what} printed something`);
    assert.doesNotMatch(text, /OPS|WEB board/, what);
  }
  assert.ok(draft.includes(lesson.fix) && report.includes(lesson.fix), 'both show the rest of the issue');
  h.done();
});
