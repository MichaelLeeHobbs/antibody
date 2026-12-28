// A machine nobody sits at (#143): `antibody review --if-due`, the schedule line that runs it, and "unattended".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { CLI, HOOK, cli, tempHome } from './helpers.mjs';
import { reviewDue } from '../lib/due.mjs';
import { cronPath, ifDueCommand, modeOf, parseCrontab, parseLaunchd } from '../lib/schedule.mjs';

const HOUR = 36e5;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

const logged = (home, list) => writeFileSync(join(home, 'events.jsonl'), list.map((e, i) => JSON.stringify({ id: `e${i}`, session_id: 's1', cwd: '/repo', tool: 'Bash', ...e })).join('\n') + '\n');
const reviewed = (home, ms) => {
  const f = join(home, 'reviews', `${ago(ms).slice(0, 10)}.md`);
  writeFileSync(f, 'x');
  utimesSync(f, new Date(Date.now() - ms), new Date(Date.now() - ms));
};

// A set-up install whose `claude` logs its arguments and folder, then writes a review file or not.
function machine({ writes = true, exit = 0 } = {}) {
  const h = tempHome();
  const bin = join(h.dir, 'path');
  mkdirSync(bin);
  const log = join(h.dir, 'claude.log');
  writeFileSync(join(bin, 'claude.mjs'), `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), stdin }) + '\\n');
if (${writes}) writeFileSync('reviews/' + new Date().toISOString().slice(0, 10) + '.md', 'done');
process.exit(${exit});
`);
  writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0claude.mjs" %*\r\n`);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.mjs" "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  // Windows keeps the variable as Path, and an env with both spellings would use either.
  const env = Object.fromEntries(Object.entries(h.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  Object.assign(env, { PATH: `${bin}${delimiter}${process.env.PATH}`, CLAUDECODE: '', ANTIBODY_NO_UPDATE_CHECK: '1' });
  assert.equal(cli(env, 'init').code, 0);
  const home = env.ANTIBODY_HOME;
  return {
    ...h, env, home,
    runs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    events: (...list) => logged(home, list),
    reviewed: (ms) => reviewed(home, ms),
    ran: (s) => writeFileSync(join(home, 'state', 'review-run.json'), JSON.stringify(s)),
    ifDue: (extra = {}) => cli({ ...env, ...extra }, 'review', '--if-due'),
  };
}

test('a due review starts once, in the data folder and in Auto mode, and the next check starts nothing', () => {
  const m = machine();
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const first = m.ifDue();
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /Starting the review: 1 new/);
  const [run, ...more] = m.runs();
  assert.deepEqual(more, []);
  assert.deepEqual(run.args, ['-p', '/antibody:review', '--permission-mode', 'auto']);
  assert.ok(existsSync(join(run.cwd, 'config.json')), `runs in the data folder, not ${run.cwd}`);
  m.events({ kind: 'failure', ts: ago(HOUR) }, { kind: 'failure', ts: ago(0) });
  const second = m.ifDue();
  assert.equal(second.code, 0);
  assert.match(second.out, /No review due: the last one ran 0 hour\(s\) ago/);
  assert.equal(m.runs().length, 1);
  m.done();
});

test('of several checks at once, only one starts the review', async () => {
  const m = machine();
  // Enough to read that the checks overlap while deciding.
  m.events(...Array.from({ length: 20000 }, () => ({ kind: 'failure', ts: ago(HOUR) })));
  const codes = await Promise.all([1, 2, 3, 4].map(() => new Promise((done) => {
    spawn(process.execPath, [CLI, 'review', '--if-due'], { env: m.env, stdio: 'ignore' }).on('close', done);
  })));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.equal(m.runs().length, 1);
  m.done();
});

test('a check starts nothing while another is deciding, and takes over from one that died', () => {
  const m = machine();
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const lock = join(m.home, 'state', 'review-run.lock');
  writeFileSync(lock, `1 ${ago(0)}`);
  assert.match(m.ifDue().out, /No review due: another check is deciding/);
  assert.equal(m.runs().length, 0);
  writeFileSync(lock, `1 ${ago(2 * 60000)}`);
  assert.match(m.ifDue().out, /Starting the review/);
  assert.equal(m.runs().length, 1);
  assert.ok(!existsSync(lock));
  m.done();
});

test("what is piped to the command stays out of the review's prompt", () => {
  const m = machine();
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const r = spawnSync(process.execPath, [CLI, 'review', '--if-due'], { env: m.env, input: 'the job\'s own input', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.runs().map((x) => x.stdin), ['']);
  m.done();
});

const keepHome = (t) => {
  const set = process.env.ANTIBODY_HOME;
  t.after(() => { if (set === undefined) delete process.env.ANTIBODY_HOME; else process.env.ANTIBODY_HOME = set; });
};

test('dates from a clock that ran ahead do not put the next review off', (t) => {
  keepHome(t);
  const h = tempHome();
  const home = process.env.ANTIBODY_HOME = h.env.ANTIBODY_HOME;
  mkdirSync(join(home, 'reviews'), { recursive: true });
  mkdirSync(join(home, 'state'), { recursive: true });
  logged(home, [{ kind: 'failure', ts: ago(HOUR) }]);
  reviewed(home, -30 * DAY);
  assert.equal(reviewDue().due, true, 'a review file dated ahead');
  reviewed(home, 22 * HOUR);
  assert.equal(reviewDue().due, false, 'the real one still counts');
  reviewed(home, 25 * HOUR);
  rmSync(join(home, 'reviews', `${ago(22 * HOUR).slice(0, 10)}.md`), { force: true });
  reviewed(home, 25 * HOUR);
  writeFileSync(join(home, 'state', 'review-run.json'), JSON.stringify({ started: ago(-30 * DAY), finished: ago(-30 * DAY), ok: true }));
  assert.equal(reviewDue().due, true, 'a start recorded ahead');
  h.done();
});

test('a review counts as done when an older file is dated ahead', () => {
  const m = machine();
  m.reviewed(-30 * DAY);
  m.events({ kind: 'failure', ts: ago(HOUR) });
  assert.equal(m.ifDue().code, 0);
  assert.equal(JSON.parse(readFileSync(join(m.home, 'state', 'review-run.json'), 'utf8')).ok, true);
  m.done();
});

test('what makes a review due', (t) => {
  keepHome(t);
  const old = { kind: 'failure', ts: ago(20 * DAY) };
  const cases = [
    ['a new failure, at the same hour a day later', 23.75 * HOUR, [{ kind: 'failure', ts: ago(HOUR) }], true],
    ['a new block', 25 * HOUR, [{ kind: 'block', ts: ago(HOUR) }], true],
    ['a new note', 25 * HOUR, [{ kind: 'note', type: 'fix', text: 'use -N', ts: ago(HOUR) }], true],
    ['a new failure, less than a day after', 23.25 * HOUR, [{ kind: 'failure', ts: ago(HOUR) }], false],
    ['only failures from before the last review', 3 * DAY, [old], false],
    ['only a normal session', 3 * DAY, [old, { kind: 'session', ts: ago(HOUR) }], false],
    ['a failing test the hook classed itself', 3 * DAY, [{ kind: 'failure', auto: 'test', ts: ago(HOUR) }], false],
    ['a failure answered as intended', 3 * DAY, [{ kind: 'failure', ts: ago(HOUR) }, { kind: 'note', type: 'intended', after: 'e0', text: 'x', ts: ago(HOUR) }], false],
    ['a review session\'s own failure', 3 * DAY, 'review', false],
    ['nothing new, after a week', 8 * DAY, [old], true],
    ['never reviewed, a failure', null, [{ kind: 'failure', ts: ago(HOUR) }], true],
    ['never reviewed, nothing logged', null, [], false],
    ['never reviewed, quiet for a week', null, [{ kind: 'session', ts: ago(8 * DAY) }], true],
  ];
  for (const [name, last, events, due] of cases) {
    const h = tempHome();
    const home = process.env.ANTIBODY_HOME = h.env.ANTIBODY_HOME;
    mkdirSync(join(home, 'reviews'), { recursive: true });
    if (last !== null) reviewed(home, last);
    // Its session started in the data folder, and the failing call ran somewhere else.
    const list = events === 'review' ? [{ kind: 'session', session_id: 'r', cwd: home, ts: ago(HOUR) }, { kind: 'failure', session_id: 'r', ts: ago(HOUR) }] : events;
    if (list.length) logged(home, list);
    const r = reviewDue();
    assert.equal(r.due, due, `${name}: ${r.why}`);
    h.done();
  }
});

test('a review that fails is tried again a day later, and what it missed still counts', () => {
  for (const [how, exit, code] of [['no login', 1, 1], ['no review file', 0, 1], ['its own code', 3, 3]]) {
    const m = machine({ writes: false, exit });
    m.reviewed(3 * DAY);
    m.events({ kind: 'failure', ts: ago(2 * DAY) });
    const r = m.ifDue();
    assert.equal(r.code, code, how);
    assert.match(r.out, /without writing its file/, how);
    assert.match(m.ifDue().out, /No review due: the last one was started 0 hour\(s\) ago/, how);
    assert.equal(m.runs().length, 1, how);
    m.ran({ started: ago(25 * HOUR), finished: ago(24 * HOUR), ok: false });
    m.ifDue();
    assert.equal(m.runs().length, 2, how);
    m.done();
  }
});

test('an event logged while a review ran counts for the next one', () => {
  const m = machine();
  m.reviewed(25 * HOUR);
  m.ran({ started: ago(26 * HOUR), finished: ago(25 * HOUR - 1000), ok: true });
  m.events({ kind: 'failure', ts: ago(25.5 * HOUR) });
  assert.match(m.ifDue().out, /Starting the review: 1 new/);
  m.done();
});

test('no review starts from inside a Claude session, without --if-due, or with no data folder', () => {
  const m = machine();
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const inside = m.ifDue({ CLAUDECODE: '1' });
  assert.equal(inside.code, 1);
  assert.match(inside.out, /A review is due/);
  assert.match(inside.err, /Run \/antibody:review here/);
  assert.equal(cli(m.env, 'review').code, 1);
  assert.equal(m.ifDue({ ANTIBODY_HOME: join(m.dir, 'none') }).code, 1);
  assert.deepEqual(m.runs(), []);
  assert.ok(!existsSync(join(m.home, 'state', 'review-run.json')), 'nothing recorded');
  m.done();
});

test('the schedule line finds the newest installed version', { skip: process.platform === 'win32' }, () => {
  const h = tempHome();
  const cache = join(h.dir, 'a cache');
  for (const v of ['0.9.0', '0.12.1', '0.13.0']) {
    mkdirSync(join(cache, v, 'bin'), { recursive: true });
    writeFileSync(join(cache, v, 'bin', 'antibody.mjs'), `console.log(${JSON.stringify(v)}, process.env.ANTIBODY_HOME, ...process.argv.slice(2))`);
  }
  const line = ifDueCommand({ root: join(cache, '0.12.1'), env: { ANTIBODY_HOME: '/data here' } });
  assert.equal(execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8' }).trim(), '0.13.0 /data here review --if-due');
  h.done();
});

test('the schedule command is recognized in a crontab and a launchd agent, and a development copy is named as it is', () => {
  const command = ifDueCommand({ root: '/src/antibody', env: {} });
  assert.equal(command, 'node "/src/antibody/bin/antibody.mjs" review --if-due');
  const [job] = parseCrontab(`PATH=/x:/bin\n0 * * * * ${command} >> "/h/reviews/cron.log" 2>&1`);
  assert.equal(modeOf(job.command), 'auto');
  const plist = '<plist><array><string>node</string><string>/p/bin/antibody.mjs</string>\n<string>review</string>\n<string>--if-due</string></array></plist>';
  assert.equal(modeOf(parseLaunchd('a.plist', plist)[0].command), 'auto');
});

test('the cron line sets PATH, for its own job, only when node or claude is outside /usr/bin and /bin', () => {
  const at = (...files) => (f) => files.includes(f.replace(/\\/g, '/'));
  const path = ['/home/u/.local/bin', '/opt/node/bin', '/usr/bin'].join(delimiter);
  assert.equal(cronPath(path, at('/usr/bin/node', '/usr/bin/claude')), '');
  assert.equal(cronPath(path, at('/opt/node/bin/node', '/home/u/.local/bin/claude')), 'PATH="/opt/node/bin:/home/u/.local/bin:$PATH"; export PATH; ');
});

function start(env) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: '/repo' }), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('unattended: no notice goes into a session, doctor reports each, and turning it off brings them back', () => {
  const m = machine();
  const env = { ...m.env, ANTIBODY_NO_UPDATE_CHECK: '' };
  // Every notice is waiting: a release with a step by hand, a newer release, an overdue review and the question.
  m.events({ kind: 'failure', ts: ago(5 * DAY) });
  writeFileSync(join(m.home, 'state', 'update.json'), JSON.stringify({ seenVersion: '0.0.1', latest: '99.0.0', checkedAt: ago(0) }));
  writeFileSync(join(m.home, 'state', 'review.json'), JSON.stringify({ firstSeen: ago(5 * DAY) }));
  const state = () => readdirSync(join(m.home, 'state')).filter((f) => /^(update|review|share)\.json$/.test(f)).map((f) => [f, readFileSync(join(m.home, 'state', f), 'utf8')]);
  const before = state();
  const set = cli(env, 'init', '--unattended');
  assert.equal(set.code, 0, set.err);
  const config = JSON.parse(readFileSync(join(m.home, 'config.json'), 'utf8'));
  assert.equal(config.unattended, true);
  assert.ok(Array.isArray(config.packs), 'the settings that were there stay');
  assert.equal(start(env), '');
  assert.deepEqual(state(), before, 'nothing is marked as told');
  assert.match(readFileSync(join(m.home, 'events.jsonl'), 'utf8'), /"kind":"session"/, 'the start is still logged');
  const doctor = cli(env, 'doctor').out;
  for (const said of [/isn't confirmed yet/, /99\.0\.0 is out/, /review last ran never; it's meant/, /"unattended" is on/, /field report isn't answered/]) assert.match(doctor, said);
  writeFileSync(join(m.home, 'config.json'), JSON.stringify({ ...config, unattended: false }));
  const told = start(env);
  for (const said of [/has a step for you/, /99\.0\.0 is out/, /review last ran never/, /field report/]) assert.match(told, said);
  m.done();
});

test('unattended takes only true or false', () => {
  const m = machine();
  writeFileSync(join(m.home, 'config.json'), JSON.stringify({ unattended: 'false' }));
  assert.match(cli(m.env, 'doctor').out, /"unattended" takes true or false, not "false"/);
  m.done();
});

test('days without a review are fine only where --if-due runs and nothing new waits', () => {
  const m = machine();
  m.reviewed(4 * DAY);
  writeFileSync(join(m.home, 'state', 'update.json'), JSON.stringify({ seenVersion: '99.0.0' }));
  writeFileSync(join(m.home, 'state', 'share.json'), JSON.stringify({ question: ago(0) }));
  const reminded = () => /review last ran/.test(start(m.env));
  m.events({ kind: 'failure', ts: ago(5 * DAY) });
  assert.ok(reminded(), 'an install with a daily schedule');
  assert.match(cli(m.env, 'doctor').out, /it's meant to run daily/);
  assert.match(m.ifDue().out, /nothing new/);
  assert.ok(!reminded());
  assert.match(cli(m.env, 'doctor').out, /ok    the review last ran .*, with nothing new since/);
  // The last try failed an hour ago: none is due yet, and it is still a problem.
  m.events({ kind: 'failure', ts: ago(DAY) });
  m.ran({ started: ago(HOUR), finished: ago(HOUR), ok: false });
  assert.ok(reminded());
  const doctor = cli(m.env, 'doctor').out;
  assert.match(doctor, /it's meant to run daily/);
  assert.match(doctor, /WARN  the last review --if-due started \(.*\) ended without writing its file/);
  m.done();
});
