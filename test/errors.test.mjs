// antibody's own hook crashes: recorded as `error` events, once a day each, with nothing of the call
// or the session in them, and shown by doctor and friction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOOK, ROOT, call, cli, events, tempHome } from './helpers.mjs';

const DAY = 864e5;
const VERSION = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const EVALUATE = 'export function evaluate(ctx, rules) {';

// A copy of the plugin with a fault put in on purpose, as a release could ship one. `edits` maps a
// file in the plugin to a change of its text.
function plugin(h, edits = {}) {
  const root = join(h.dir, 'plugin');
  for (const d of ['.claude-plugin', 'bin', 'hooks', 'lib', 'packs']) cpSync(join(ROOT, d), join(root, d), { recursive: true });
  for (const [f, change] of Object.entries(edits)) {
    const p = join(root, f);
    const before = existsSync(p) ? readFileSync(p, 'utf8') : '';
    const after = change(before);
    assert.notEqual(after, before, `the fault went into ${f}`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, after);
  }
  return root;
}
// The pre-call rules throw this, from inside lib/rules.mjs.
const throwing = (expr) => ({ 'lib/rules.mjs': (s) => s.replace(EVALUATE, `${EVALUATE} throw ${expr};`) });

function run(h, root, input, { env = {}, argv = [] } = {}) {
  const r = spawnSync(process.execPath, [join(root, 'hooks', 'hook.mjs'), ...argv], { input: typeof input === 'string' ? input : JSON.stringify(input), env: { ...h.env, CLAUDE_PLUGIN_ROOT: root, ...env }, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const QUIET = { status: 0, stdout: '', stderr: '' };
const bash = (command = 'ls -la') => ({ hook_event_name: 'PreToolUse', ...call('Bash', { command }) });
const errors = (h) => events(h.env, { all: true }).filter((e) => e.kind === 'error');
const rawLog = (h) => (existsSync(join(h.env.ANTIBODY_HOME, 'events.jsonl')) ? readFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), 'utf8') : '');
const home = () => {
  const h = tempHome();
  cli(h.env, 'init');
  return h;
};

test('a crash in the pre-call hook lets the call through, says nothing, and logs one error event a day with its frame in the plugin', () => {
  const h = home();
  const root = plugin(h, throwing("new TypeError('evaluate broke')"));
  assert.deepEqual(run(h, root, bash()), QUIET);
  const [e, ...more] = errors(h);
  assert.deepEqual(more, []);
  assert.match(e.frame, /^lib\/rules\.mjs:\d+$/);
  const { id, ts, frame, ...rest } = e;
  assert.deepEqual(rest, { kind: 'error', session_id: 'test-session', hook: 'PreToolUse', tool: 'Bash', name: 'TypeError', message: 'evaluate broke', version: VERSION }, 'what failed and where, and nothing of the call: no command, input or working folder');

  assert.deepEqual(run(h, root, bash('git status')), QUIET);
  assert.deepEqual(run(h, root, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls' }, { session_id: 'another-session' }) }), QUIET);
  assert.equal(errors(h).length, 1, 'the same crash again the same day, in any session, adds nothing');
  assert.equal(readdirSync(join(h.env.ANTIBODY_HOME, 'state', 'errors')).length, 1, 'one day marker for the crash');

  assert.deepEqual(run(h, root, bash(), { env: { ANTIBODY_DRY_RUN: '1' } }), QUIET);
  rmSync(join(h.env.ANTIBODY_HOME, 'state', 'errors'), { recursive: true });
  assert.deepEqual(run(h, root, bash(), { env: { ANTIBODY_DRY_RUN: '1' } }), QUIET);
  assert.equal(errors(h).length, 1, 'a dry run never reaches the log');
  assert.deepEqual(run(h, root, bash()), QUIET);
  assert.equal(errors(h).length, 2, 'the next day (its marker gone) it is recorded again');
  h.done();
});

test('input that is not JSON logs the error\'s name only, with no session id, and nothing of the input', () => {
  const h = home();
  const secret = 'swordfish-plain-words-42';
  const r = spawnSync(process.execPath, [HOOK, 'PreToolUse'], { input: `{"tool_name":"Bash","tool_input":{"command":"deploy ${secret}"`, env: h.env, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  const [e, ...more] = errors(h);
  assert.deepEqual(more, []);
  assert.equal(e.name, 'SyntaxError');
  assert.equal(e.message, 'SyntaxError', 'its message quotes the input, so only the name is kept');
  assert.equal(e.hook, 'PreToolUse', 'the hook event comes from the command line');
  assert.equal(e.session_id, undefined);
  assert.equal(e.tool, undefined);
  assert.doesNotMatch(rawLog(h), new RegExp(`${secret}|deploy`));
  h.done();
});

test('a crash message keeps neither its quoted strings nor its paths, spaces and all', () => {
  const h = home();
  const said = 'could not load "alice private project" from C:/Users/alice/My Projects/app/x.mjs or /home/alice/My Documents/notes.txt, tried \'other thing\' and \\\\fileserver\\alice share\\x';
  const root = plugin(h, throwing(`new Error(${JSON.stringify(said)})`));
  assert.deepEqual(run(h, root, bash()), QUIET);
  const [e] = errors(h);
  assert.equal(e.message, 'could not load <quoted> from <path> or <path> tried <quoted> and <path>');
  assert.match(e.frame, /^lib\/rules\.mjs:\d+$/);
  assert.doesNotMatch(rawLog(h), /alice|Projects|Documents|notes|private|other thing|fileserver/);
  h.done();
});

test('a crash message of 100,000 characters is cut short in time, and an apostrophe in a word is not a quote', () => {
  const h = home();
  const long = `can't open /srv/app/x.mjs ${'/a/ b/ "c" \'d '.repeat(9000)}${"'x".repeat(10000)}`;
  const root = plugin(h, throwing(`new Error(${JSON.stringify(long)})`));
  const t = Date.now();
  assert.deepEqual(run(h, root, bash()), QUIET);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
  const [e] = errors(h);
  assert.ok(e.message.length <= 300, `${e.message.length} characters`);
  assert.match(e.message, /^can't open <path> /);
  assert.match(e.frame, /^lib\/rules\.mjs:\d+$/);
  h.done();
});

test('something thrown that is not an Error, by a pack\'s after-call check, is logged with no frame, and nothing throws', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'boom,boom2,boom3');
  const root = plugin(h, {
    'packs/boom/post.mjs': () => 'export default () => { throw \'a plain string from "somewhere" at /home/alice/x\'; };\n',
    'packs/boom2/post.mjs': () => 'export default () => { throw Object.create(null); };\n',
    'packs/boom3/post.mjs': () => 'export default async () => { throw new RangeError(\'pack broke\'); };\n',
  });
  assert.deepEqual(run(h, root, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'ls' }), tool_response: 'ok' }), QUIET);
  const got = errors(h).map(({ id, ts, session_id, hook, tool, version, ...rest }) => [hook, tool, rest]);
  assert.equal(got.length, 3);
  assert.deepEqual(got[0], ['PostToolUse', 'Bash', { kind: 'error', name: 'string', message: 'a plain string from <quoted> at <path>' }]);
  assert.deepEqual(got[1], ['PostToolUse', 'Bash', { kind: 'error', name: 'object' }], 'a value with no text of its own: its type, and no message or frame');
  assert.deepEqual(got[2], ['PostToolUse', 'Bash', { kind: 'error', name: 'RangeError', message: 'pack broke', frame: 'packs/boom3/post.mjs:1' }]);
  h.done();
});

test('a hint that fails on its way out is logged, and the call goes through', () => {
  const h = home();
  mkdirSync(join(h.env.ANTIBODY_HOME, 'guards'), { recursive: true });
  // A rule id the hook can't put into text: the delivery throws inside the hook.
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'odd.mjs'), "export default { id: Symbol('odd'), action: 'hint', message: 'm', check: () => ({ action: 'hint', message: 'm' }) };\n");
  assert.deepEqual(run(h, ROOT, bash()), QUIET);
  const [e, ...more] = errors(h);
  assert.deepEqual(more, []);
  assert.equal(e.name, 'TypeError');
  assert.match(e.frame, /^hooks\/hook\.mjs:\d+$/);
  h.done();
});

test('a release whose files fail to import is logged', () => {
  const h = home();
  const thrown = plugin(h, { 'lib/suggest.mjs': () => "throw new Error('broken release');\n" });
  assert.deepEqual(run(h, thrown, bash()), QUIET);
  let [e] = errors(h);
  assert.deepEqual([e.name, e.message, e.frame], ['Error', 'broken release', 'lib/suggest.mjs:1']);
  rmSync(join(h.dir, 'plugin'), { recursive: true });
  const unparsed = plugin(h, { 'lib/suggest.mjs': (s) => `${s}\nexport const x = ;\n` });
  assert.deepEqual(run(h, unparsed, bash()), QUIET);
  e = errors(h)[1];
  assert.deepEqual([e.name, e.message], ['SyntaxError', 'Unexpected token <quoted>'], 'a file that does not parse: its stack names only Node\'s own loader, so there may be no frame');
  h.done();
});

test('with a file where the state folder should be, a crashing hook exits 0 and writes nothing', () => {
  const h = home();
  const root = plugin(h, throwing("new Error('evaluate broke')"));
  const state = join(h.env.ANTIBODY_HOME, 'state');
  rmSync(state, { recursive: true, force: true });
  writeFileSync(state, 'not a folder');
  assert.deepEqual(run(h, root, bash()), QUIET);
  assert.deepEqual(run(h, root, 'not json', { argv: ['PreToolUse'] }), QUIET);
  assert.equal(rawLog(h), '', 'nothing is logged');
  assert.equal(readFileSync(state, 'utf8'), 'not a folder');
  rmSync(state);
  assert.deepEqual(run(h, root, bash()), QUIET);
  assert.equal(errors(h).length, 1, 'with the folder back, the same crash is recorded');
  h.done();
});

test('crash markers older than two days are swept with the others', () => {
  const h = home();
  const root = plugin(h, throwing("new Error('evaluate broke')"));
  run(h, root, bash());
  const dir = join(h.env.ANTIBODY_HOME, 'state', 'errors');
  const [marker] = readdirSync(dir);
  assert.match(marker, /^\d{4}-\d{2}-\d{2}-[0-9a-f]{16}$/);
  const old = new Date(Date.now() - 3 * DAY);
  utimesSync(join(dir, marker), old, old);
  // The sweep runs on one shell call in twenty. This makes the next call that one.
  const dice = join(h.dir, 'dice.cjs');
  writeFileSync(dice, 'Math.random = () => 0;\n');
  const r = spawnSync(process.execPath, ['-r', dice, HOOK], { input: JSON.stringify(bash()), env: h.env, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.deepEqual(readdirSync(dir), []);
  h.done();
});

test('error events leave report and friction counts as they were; doctor warns and still passes, and friction counts them', () => {
  const h = home();
  const hookOk = (input) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env: h.env, encoding: 'utf8' });
  hookOk({ hook_event_name: 'SessionStart', session_id: 'test-session', source: 'startup', cwd: '/repo' });
  hookOk({ hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'make build' }), error: 'Exit code 2\nmake: *** No rule to make target' });
  const report = () => cli(h.env, 'report').out;
  const friction = () => cli(h.env, 'friction').out;
  const reportBefore = report();
  const frictionBefore = friction();
  assert.match(frictionBefore, /^antibody's own hook crashes: none logged$/m);
  assert.doesNotMatch(cli(h.env, 'doctor').out, /hook crashed/);

  const root = plugin(h, throwing("new TypeError('evaluate broke')"));
  run(h, root, bash());
  const [today] = errors(h);
  const at = (days) => new Date(Date.now() - days * DAY).toISOString();
  const logged = (days, message) => appendFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ ...today, id: `e${days}old0000abcd`, ts: at(days), message }) + '\n');
  logged(1, today.message);
  logged(3, 'another crash');
  logged(9, 'too old to count');

  assert.equal(report(), reportBefore, 'the review\'s report is unchanged');
  const withoutLine = (s) => s.split('\n').filter((l) => !l.startsWith("antibody's own hook crashes:")).join('\n');
  assert.equal(withoutLine(friction()), withoutLine(frictionBefore), 'friction is unchanged but for its crash line');
  assert.match(friction(), /^antibody's own hook crashes: 2 distinct crashes on 3 days \(antibody doctor shows the newest\)$/m);
  const doc = cli(h.env, 'doctor');
  assert.equal(doc.code, 0, doc.out);
  assert.match(doc.out, new RegExp(`^WARN  antibody's own hook crashed 2 way\\(s\\) on 3 of the last 7 days \\(each time it let the call through\\)\\. Newest: TypeError: evaluate broke \\(lib/rules\\.mjs:\\d+\\)\\. That's a bug in antibody, not in your work: /antibody:bug reports it \\(event ${today.id}\\)\\.$`, 'm'));
  appendFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: 'e0newest0000abcd', ts: new Date(Date.now() + 1000).toISOString(), kind: 'error', hook: 'Stop', name: 'string', message: 'thrown text' }) + '\n');
  assert.match(cli(h.env, 'doctor').out, /^WARN {2}antibody's own hook crashed 3 way\(s\) on 3 of the last 7 days \(each time it let the call through\)\. Newest: string: thrown text\. That's a bug/m, 'no frame, no brackets for one');
  h.done();
});
