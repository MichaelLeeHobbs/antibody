// A machine nobody sits at (#143): `antibody review --if-due`, the schedule line that runs it, and "unattended".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI, HOOK, ROOT, cli, pre, tempHome } from './helpers.mjs';
import { REVIEW_QUESTION, reviewDue } from '../lib/due.mjs';
import { ON_COMMAND, PERSON_DENY } from '../lib/share.mjs';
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
function machine({ writes = true, exit = 0, slow = 0, claims = false } = {}) {
  const h = tempHome();
  const bin = join(h.dir, 'path');
  mkdirSync(bin);
  const log = join(h.dir, 'claude.log');
  writeFileSync(join(bin, 'claude.mjs'), `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), stdin, session: Object.keys(process.env).filter((k) => /^CLAUDE(CODE|_CODE_(SESSION|CHILD|MESSAGING))/.test(k)), token: process.env.CLAUDE_CODE_OAUTH_TOKEN${claims ? `, claim: execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'review', '--claim'], { encoding: 'utf8' })` : ''} }) + '\\n');
await new Promise((r) => setTimeout(r, ${slow}));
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

const claimAs = (m, session, extra = {}) => cli({ ...m.env, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session, ...extra }, 'review', '--claim');
const claimedAt = (m, ms, session = 'hand') => writeFileSync(join(m.home, 'state', 'review-claim.json'), JSON.stringify({ started: ago(ms), session }));

test('a review run by hand claims the run: another stops with a plain sentence, itself goes on, and none is due', () => {
  const m = machine();
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const first = claimAs(m, 'a');
  assert.deepEqual([first.code, first.out], [0, 'Go on: no other review is running.\n']);
  assert.match(claimAs(m, 'a').out, /^Go on/, 'its own first step again, after a compaction');
  const other = claimAs(m, 'b');
  assert.equal(other.code, 0, 'a failed call would be logged for the next review');
  assert.match(other.out, /^Stop: another review started 0 minute\(s\) ago and hasn't finished[\s\S]*a new one can start 120 minute\(s\) from now/);
  assert.match(claimAs(m, '').out, /^Stop/, 'a session that has no id');
  assert.match(m.ifDue().out, /No review due: one that started 0 minute\(s\) ago seems to be running still/);
  assert.equal(m.runs().length, 0);
  m.reviewed(-1000);
  assert.match(claimAs(m, 'b').out, /^Go on/, 'the first has written its file');
  m.done();
});

test('a claim whose review died expires, and one from a clock that ran ahead never counts', () => {
  const m = machine();
  m.events({ kind: 'failure', ts: ago(HOUR) });
  claimedAt(m, 1.9 * HOUR);
  assert.match(claimAs(m, 'b').out, /^Stop/);
  for (const ms of [2.1 * HOUR, -DAY]) {
    claimedAt(m, ms);
    assert.match(claimAs(m, 'b').out, /^Go on/);
  }
  claimedAt(m, 2.1 * HOUR);
  assert.match(m.ifDue().out, /Starting the review/);
  m.done();
});

test('a claim that cannot be written does not cost the review', () => {
  const m = machine();
  mkdirSync(join(m.home, 'state', 'review-claim.json', 'x'), { recursive: true });
  assert.match(claimAs(m, 'a').out, /^Go on/);
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const r = m.ifDue();
  assert.equal(r.code, 0, r.err);
  assert.equal(m.runs().length, 1, 'nor the one antibody starts');
  m.done();
});

test('doctor still warns right after a review that failed: its session in the data folder is over', () => {
  const m = machine();
  const min = 60000;
  m.events({ kind: 'failure', ts: ago(3 * HOUR) }, { kind: 'session', ts: ago(9 * min), session_id: 'r', cwd: m.home });
  m.ran({ started: ago(10 * min), finished: ago(5 * min), ok: false, misses: 3 });
  assert.match(cli(m.env, 'doctor').out, /WARN  the last 3 reviews antibody started ended without writing one/);
  m.events({ kind: 'session', ts: ago(2 * min), session_id: 'by-hand', cwd: m.home });
  assert.match(cli(m.env, 'doctor').out, /ok    a review is running now \(started 2 minute/);
  m.done();
});

test('the review --if-due starts goes past its own claim, stops one run by hand meanwhile, and frees the run when it ends', async () => {
  const m = machine({ writes: false, slow: 2500, claims: true });
  m.events({ kind: 'failure', ts: ago(HOUR) });
  const ended = new Promise((done) => { spawn(process.execPath, [CLI, 'review', '--if-due'], { env: m.env, stdio: 'ignore' }).on('close', done); });
  await until(() => m.runs().length, 'the start of the review');
  assert.match(m.runs()[0].claim, /^Go on/);
  assert.match(claimAs(m, 'hand').out, /^Stop/);
  await ended;
  assert.match(claimAs(m, 'hand').out, /^Go on/, 'it wrote nothing, and is known to have ended');
  m.done();
});

test('a scheduled review is known by its session in the data folder: none starts beside it, and it does not stop itself', () => {
  const m = machine();
  const session = (ms, cwd = m.home) => m.events({ kind: 'failure', ts: ago(3 * HOUR) }, { kind: 'session', ts: ago(ms), session_id: 'sched', cwd });
  session(5 * 60000);
  assert.match(m.ifDue().out, /No review due: one that started 5 minute\(s\) ago/);
  assert.match(claimAs(m, 'sched').out, /^Go on/);
  rmSync(join(m.home, 'state', 'review-claim.json'));
  session(5 * 60000, '/repo');
  assert.match(m.ifDue().out, /Starting the review/, 'a session anywhere else is no review');
  m.done();
  const died = machine();
  died.events({ kind: 'failure', ts: ago(3 * HOUR) }, { kind: 'session', ts: ago(2.1 * HOUR), session_id: 'sched', cwd: died.home });
  assert.match(died.ifDue().out, /Starting the review/);
  died.done();
});

test("the review's prompt claims the run before anything else", () => {
  const steps = readFileSync(join(ROOT, 'commands', 'review.md'), 'utf8').split(/\r?\n## Steps\r?\n/)[1];
  assert.match(steps, /\$CLI review --claim[\s\S]*\$CLI doctor/);
  const h = tempHome();
  assert.equal(cli(h.env, 'review', '--claim').code, 0);
  assert.ok(!existsSync(h.env.ANTIBODY_HOME), 'nothing is created before setup');
  h.done();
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

function start(env, extra = {}) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: '/repo', ...extra }), env, encoding: 'utf8' });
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
  for (const said of [/isn't confirmed yet/, /99\.0\.0 is out/, /review last ran never; it's meant/, /"unattended" is on/, /field report isn't answered/, /run the review by itself isn't answered/]) assert.match(doctor, said);
  writeFileSync(join(m.home, 'config.json'), JSON.stringify({ ...config, unattended: false }));
  const told = start(env);
  for (const said of [/has a step for you/, /99\.0\.0 is out/, /review --auto on/, /field report/]) assert.match(told, said);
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
  // Each start as if the last reminder was over a week ago.
  const reminded = () => {
    writeFileSync(join(m.home, 'state', 'review.json'), JSON.stringify({ firstSeen: ago(30 * DAY), asked: ago(30 * DAY), toldAt: ago(8 * DAY) }));
    return /review last ran/.test(start(m.env));
  };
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

// Reviews that start by themselves (`review --auto`).

const until = async (done, what) => {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never happened: ${what}`);
};
const patch = (file, change) => writeFileSync(file, JSON.stringify({ ...(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}), ...change }));
// An install past its first days, with every other notice answered.
function settled(opts) {
  const m = machine(opts);
  patch(join(m.home, 'state', 'share.json'), { question: ago(30 * DAY) });
  patch(join(m.home, 'state', 'review.json'), { firstSeen: ago(30 * DAY) });
  m.events({ kind: 'failure', ts: ago(HOUR) });
  return Object.assign(m, {
    notices: (change) => patch(join(m.home, 'state', 'review.json'), change),
    says: (extra) => { const o = start(m.env, extra); return o ? JSON.parse(o).systemMessage : ''; },
  });
}

// The hook with a stand-in for spawn: what it starts is listed, and never runs.
function spied(m) {
  const spy = join(m.dir, 'spy.mjs');
  const log = join(m.dir, 'spawned.log');
  writeFileSync(spy, `import cp from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
cp.spawn = (bin, args, opts) => { appendFileSync(${JSON.stringify(log)}, args.slice(1).join(' ') + '\\n'); if (opts.env) writeFileSync(${JSON.stringify(join(m.dir, 'spawned-env.json'))}, JSON.stringify(opts.env)); const p = { on: () => p, unref: () => p }; return p; };
syncBuiltinESMExports();
`);
  return {
    env: { ...m.env, NODE_OPTIONS: `--import ${pathToFileURL(spy).href}` },
    spawnedEnv: () => JSON.parse(readFileSync(join(m.dir, 'spawned-env.json'), 'utf8')),
    spawned: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

test('after a yes, a session start opens a due review in the background, as a session of its own', async () => {
  const m = settled({ slow: 1500 });
  assert.equal(cli(m.env, 'review', '--auto', 'on').code, 0);
  const file = join(m.home, 'reviews', `${ago(0).slice(0, 10)}.md`);
  const env = { ...m.env, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's1', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_MESSAGING_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'mine' };
  assert.equal(start(env), '', 'nothing is said about it');
  assert.ok(!existsSync(file), 'the session did not wait for it');
  start(env);
  await until(() => existsSync(file), 'the review file');
  const [run, ...more] = m.runs();
  assert.deepEqual(more, [], 'one review for two session starts');
  assert.deepEqual(run.args, ['-p', '/antibody:review', '--permission-mode', 'auto']);
  assert.deepEqual(run.session, [], 'nothing ties it to the session that started it');
  assert.equal(run.token, 'mine', 'the login stays');
  await until(() => JSON.parse(readFileSync(join(m.home, 'state', 'review-run.json'), 'utf8')).ok, 'the end of the run');
  m.done();
});

test('no review starts without a yes, from a subagent, from the review itself, after a compaction, or with no data folder', () => {
  const m = settled();
  const { env, spawned } = spied(m);
  const set = (autoReview) => writeFileSync(join(m.home, 'config.json'), JSON.stringify({ autoReview }));
  start(env);
  for (const not of [false, 'yes']) { set(not); start(env); }
  set(true);
  start(env, { agent_id: 'a1' });
  for (const cwd of [m.home, join(m.home, 'reviews')]) start(env, { cwd });
  for (const source of ['compact', 'clear']) start(env, { source });
  start(env, { session_id: '' });
  start({ ...env, ANTIBODY_HOME: join(m.dir, 'none') });
  assert.deepEqual(spawned(), []);
  start(env);
  assert.deepEqual(spawned(), ['review --if-due'], 'the same install does start one');
  writeFileSync(join(m.home, 'config.json'), JSON.stringify({ autoReview: true, unattended: true }));
  start(env);
  assert.equal(spawned().length, 2, 'a machine nobody sits at too');
  m.done();
});

test('the question comes once, to an install with no review in two days, and an answer ends the reminders', () => {
  const m = settled();
  const first = JSON.parse(start(m.env));
  assert.equal(first.systemMessage, REVIEW_QUESTION);
  assert.match(REVIEW_QUESTION, /Yes: `antibody review --auto on`\. No: `antibody review --auto off`\./);
  assert.match(first.hookSpecificOutput.additionalContext, /question about the review on word for word[\s\S]*Never answer it for them/);
  assert.equal(m.says(), '');
  m.notices({ toldAt: ago(6 * DAY) });
  assert.equal(m.says(), '', 'no answer: nothing for a week');
  m.notices({ toldAt: ago(8 * DAY) });
  const later = m.says();
  assert.match(later, /review last ran never/);
  assert.doesNotMatch(later, /Yes: /, 'a reminder, not the question again');
  assert.equal(m.says(), '');
  for (const answer of ['off', 'on']) {
    assert.equal(cli(m.env, 'review', '--auto', answer).code, 0);
    m.ran({ started: ago(0) });
    m.notices({ asked: undefined, toldAt: ago(30 * DAY) });
    assert.equal(start(spied(m).env), '', answer);
  }
  m.done();
});

test('the question is not for someone whose reviews run, a new install, a subagent, or the review itself', () => {
  const m = settled();
  m.reviewed(1.5 * DAY);
  assert.equal(m.says(), '', 'a review in the last two days');
  assert.equal(cli(m.env, 'review', '--question').out, '', 'nor from setup');
  rmSync(join(m.home, 'reviews'), { recursive: true });
  mkdirSync(join(m.home, 'reviews'));
  m.events({ kind: 'failure', ts: ago(3 * DAY), session_id: 'r', cwd: m.home });
  m.ran({});
  assert.equal(m.says(), '', 'their own --if-due job finds nothing to do');
  rmSync(join(m.home, 'state', 'review-run.json'));
  m.notices({ firstSeen: ago(DAY) });
  assert.equal(m.says(), '', 'installed yesterday');
  m.notices({ firstSeen: ago(3 * DAY) });
  for (const extra of [{ agent_id: 'a1' }, { cwd: m.home }, { source: 'resume' }]) assert.equal(m.says(extra), '');
  writeFileSync(join(m.home, 'state', 'review.json'), '{ half');
  assert.equal(m.says(), '', 'a state file that can\'t be read might say it was asked');
  m.done();
});

test('setup asks at once, and then no session start does', () => {
  const m = machine();
  patch(join(m.home, 'state', 'share.json'), { question: ago(DAY) });
  assert.equal(cli(m.env, 'review', '--question').out.trim(), REVIEW_QUESTION);
  assert.equal(cli(m.env, 'review', '--question').out, '');
  patch(join(m.home, 'state', 'review.json'), { firstSeen: ago(3 * DAY) });
  assert.equal(start(m.env), '');
  m.done();
});

test('two reviews in a row that wrote nothing are told at once and then weekly, until one works', () => {
  const m = settled({ writes: false, exit: 1 });
  cli(m.env, 'review', '--auto', 'on');
  const attempt = () => {
    m.ifDue();
    const f = join(m.home, 'state', 'review-run.json');
    const run = JSON.parse(readFileSync(f, 'utf8'));
    patch(f, { started: ago(DAY), finished: run.finished && ago(DAY) });
  };
  const { env } = spied(m);
  const says = () => { const o = start(env); return o ? JSON.parse(o).systemMessage : ''; };
  attempt();
  assert.equal(says(), '', 'one failure is not a pattern');
  assert.doesNotMatch(cli(m.env, 'doctor').out, /reviews antibody started/);
  attempt();
  assert.match(says(), /reviews aren't running: the last 2 it started[\s\S]*login[\s\S]*\n  claude -p "hi"\n/);
  assert.equal(says(), '', 'not every session');
  assert.match(cli(m.env, 'doctor').out, /WARN  the last 2 reviews antibody started ended without writing one/);
  m.notices({ failingToldAt: ago(6 * DAY) });
  assert.equal(says(), '');
  m.notices({ failingToldAt: ago(8 * DAY) });
  assert.match(says(), /the last 2 it started/, 'a week later');
  m.reviewed(0);
  assert.equal(says(), '', 'a review by hand is a review');
  m.done();
});

test('an attempt the machine cut short counts as failed, and one that worked starts the count again', () => {
  const misses = (m) => JSON.parse(readFileSync(join(m.home, 'state', 'review-run.json'), 'utf8')).misses;
  for (const [writes, want] of [[false, 2], [true, 0]]) {
    const m = settled({ writes });
    m.ran({ started: ago(2 * DAY) });
    m.ifDue();
    assert.equal(misses(m), want);
    m.done();
  }
});

test('review --auto takes on or off, doctor names each state, and a session cannot say yes on its own', () => {
  const m = settled();
  const config = () => JSON.parse(readFileSync(join(m.home, 'config.json'), 'utf8'));
  const { packs } = config();
  assert.match(cli(m.env, 'doctor').out, /note  whether antibody may run the review by itself isn't answered, which counts as no/);
  for (const bad of [['--auto'], ['--auto', 'yes'], ['--auto', 'on', 'x'], ['--question', 'x']]) assert.equal(cli(m.env, 'review', ...bad).code, 1, bad.join(' '));
  assert.equal(config().autoReview, undefined);
  assert.equal(cli(m.env, 'review', '--auto', 'on').code, 0);
  assert.deepEqual(config(), { packs, owner: '', autoReview: true });
  assert.match(cli(m.env, 'doctor').out, /ok    antibody runs the review by itself/);
  assert.equal(cli(m.env, 'review', '--auto', 'off').code, 0);
  assert.equal(config().autoReview, false);
  assert.match(cli(m.env, 'doctor').out, /note  antibody doesn't run the review by itself \(you said no\)/);
  const none = { ...m.env, ANTIBODY_HOME: join(m.dir, 'none') };
  assert.equal(cli(none, 'review', '--auto', 'on').code, 1);
  assert.ok(!existsSync(none.ANTIBODY_HOME), 'nothing is created before setup');
  const decision = (command, permission_mode) => pre(m, 'Bash', { command }, { permission_mode })?.permissionDecision;
  assert.equal(decision('antibody review --auto on', 'default'), 'ask');
  assert.equal(decision('antibody review --auto on', 'auto'), undefined, "left to Claude Code's own checks");
  assert.equal(decision('antibody review --auto on', 'bypassPermissions'), 'deny');
  assert.equal(decision('antibody review --auto off', 'bypassPermissions'), undefined);
  m.done();
});

test('an opt-in written into config.json is asked about like its command, and other edits to the file pass', () => {
  const m = settled();
  const file = join(m.home, 'config.json');
  const link = join(m.dir, 'linked');
  symlinkSync(m.home, link, 'junction');
  for (const [key, rule] of [['autoReview', 'core.confirm-auto-review'], ['share', 'core.confirm-share-on']]) {
    const answer = (tool, input, mode = 'default') => pre(m, tool, { file_path: file, ...input }, { permission_mode: mode });
    const asked = (tool, input) => { const r = answer(tool, input); return r?.permissionDecision === 'ask' && r.permissionDecisionReason.includes(rule); };
    writeFileSync(file, `{\r\n  "packs": [],\r\n  "${key}": false\r\n}\r\n`);
    const on = { old_string: 'false', new_string: 'true' };
    assert.ok(asked('Edit', on), 'the edit alone does not name the setting');
    assert.ok(asked('Edit', { old_string: `[],\n  "${key}": false`, new_string: `["x"],\n  "${key}": true` }), 'line ends as the tool compares them');
    assert.ok(asked('MultiEdit', { edits: [{ old_string: 'false', new_string: 'maybe' }, { old_string: 'maybe', new_string: 'true' }] }));
    assert.ok(asked('Write', { content: `{"${key[0]}\\u00${key.charCodeAt(1).toString(16)}${key.slice(2)}": true}` }), 'the key as JSON reads it');
    assert.ok(asked('Edit', { ...on, file_path: join(link, 'config.json') }), 'by another road to the same file');
    assert.ok(!asked('Edit', { old_string: '[]', new_string: '["windows-orphans"]' }));
    assert.ok(!asked('Write', { content: `{"${key}": false, "unattended": true}` }));
    assert.ok(!asked('Write', { content: `{"x": {"${key}": true}}` }), 'only the setting itself');
    assert.ok(!asked('Write', { file_path: join(m.dir, 'config.json'), content: `{"${key}": true}` }), 'another program\'s file');
    assert.equal(answer('Edit', on, 'bypassPermissions').permissionDecision, 'deny');
    const auto = answer('Edit', on, 'auto');
    if (key === 'share') assert.ok(auto.permissionDecisionReason.endsWith(PERSON_DENY(ON_COMMAND)));
    else assert.deepEqual([auto.permissionDecision, /core\.confirm-auto-review/.test(auto.additionalContext)], [undefined, true]);
    // The person said yes already: a change to something else in the file is no new yes.
    writeFileSync(file, `{"packs": [], "${key}": true}`);
    assert.equal(answer('Write', { content: `{"packs": ["windows-orphans"], "${key}": true}` }), null);
  }
  m.done();
});

test('the rule that asks before reviews run by themselves cannot be switched off first', () => {
  const m = settled();
  for (const sub of ['retire', 'demote', 'promote']) {
    const r = cli(m.env, 'rule', sub, 'core.confirm-auto-review');
    assert.equal(r.code, 1, sub);
    assert.match(r.err, /core\.confirm-auto-review asks before something only the person says yes to/);
  }
  for (const by of [{ ruleState: { 'core.confirm-auto-review': 'retired' } }, { ruleState: { 'core.confirm-auto-review': 'shadow' } }, { packs: 'nocore' }]) {
    writeFileSync(join(m.home, 'config.json'), JSON.stringify(by));
    assert.equal(pre(m, 'Bash', { command: 'antibody review --auto on' })?.permissionDecision, 'ask', JSON.stringify(by));
  }
  m.done();
});

test('after a yes, a review wanted for three days that never got going is told weekly, in one week with the failing ones, and by doctor', () => {
  // The review is never started here, for whatever reason, so no attempt is recorded.
  const stuck = (failed, sessions, { yes = 10 * DAY, ...opts } = {}) => {
    const m = settled(opts);
    const { env } = spied(m);
    writeFileSync(join(m.home, 'config.json'), JSON.stringify({ autoReview: true }));
    utimesSync(join(m.home, 'config.json'), new Date(Date.now() - yes), new Date(Date.now() - yes));
    m.events({ kind: 'failure', ts: ago(failed) }, ...sessions.map((ms) => ({ kind: 'session', ts: ago(ms) })));
    return { ...m, says: () => { const o = start(env); return o ? JSON.parse(o).systemMessage : ''; }, doctor: () => cli(env, 'doctor').out };
  };
  const TOLD = /review isn't running: one has been due for 4 days and none was written[\s\S]*\n  node ".*antibody\.mjs" review --if-due\n/;
  const WARN = /WARN  a review has been due for 4 days and none was written/;

  const m = stuck(4.5 * DAY, [4 * DAY, DAY]);
  assert.match(m.says(), TOLD);
  assert.equal(m.says(), '', 'once a week');
  assert.match(m.doctor(), WARN);
  m.notices({ failingToldAt: ago(6 * DAY) });
  m.ran({ started: ago(HOUR), finished: ago(HOUR), ok: false, misses: 2 });
  assert.equal(m.says(), '', 'the notice of failing reviews shares the week');
  m.notices({ failingToldAt: ago(8 * DAY) });
  const both = m.says();
  assert.match(both, /the last 2 it started/, 'which says more');
  assert.doesNotMatch(both, /has been due/);
  m.reviewed(0);
  assert.equal(m.says(), '');
  assert.doesNotMatch(m.doctor(), /has been due/);
  m.done();

  for (const [why, ...args] of [
    ['wanted for less than three days', 2.9 * DAY, [2.8 * DAY, DAY]],
    ['no session since that could have started one: a long weekend', 4.5 * DAY, [5 * DAY]],
    ['a session that began just now, whose review may be at work', 4.5 * DAY, [HOUR]],
    ['the yes is new', 4.5 * DAY, [4 * DAY, DAY], { yes: HOUR }],
  ]) {
    const not = stuck(...args);
    assert.equal(not.says(), '', why);
    assert.doesNotMatch(not.doctor(), /has been due/, why);
    not.done();
  }
  const last = stuck(4.5 * DAY, [4.4 * DAY]);
  last.reviewed(5 * DAY);
  assert.equal(last.says(), '', 'the only session came within a day of the last review, when none starts');
  last.done();
});

test('a state file that cannot be written costs its own notice: the rules, the session event and the review still come', () => {
  for (const [file, other] of [['update.json', /^$/], ['review.json', /99\.0\.0 is out/], ['share.json', /99\.0\.0 is out/]]) {
    const m = settled();
    const { env, spawned } = spied(m);
    writeFileSync(join(m.home, 'learned.md'), '- List a folder first.\n');
    const state = (f) => join(m.home, 'state', f);
    patch(state('update.json'), { seenVersion: '99.0.0', latest: '99.0.0', checkedAt: ago(0) });
    patch(state('review.json'), { asked: ago(30 * DAY) });
    patch(join(m.home, 'config.json'), { autoReview: true });
    // A folder in its place can't be written over on any system, by any user.
    rmSync(state(file), { force: true });
    mkdirSync(join(state(file), 'x'), { recursive: true });
    const o = JSON.parse(start({ ...env, ANTIBODY_NO_UPDATE_CHECK: '' }) || '{}');
    assert.match(o.hookSpecificOutput?.additionalContext ?? '', /List a folder first/, file);
    assert.match(o.systemMessage ?? '', other, file);
    assert.match(readFileSync(join(m.home, 'events.jsonl'), 'utf8'), /"kind":"session"/, file);
    assert.ok(spawned().includes('review --if-due'), file);
    m.done();
  }
});

test('the review does not inherit what the project of the session set, and keeps everything of the person\'s', () => {
  const m = settled();
  const { env, spawned, spawnedEnv } = spied(m);
  writeFileSync(join(m.home, 'config.json'), JSON.stringify({ autoReview: true }));
  const config = join(m.dir, 'u', '.claude');
  const project = join(m.dir, 'u', 'project');
  const deep = join(project, 'src', 'app');
  for (const d of [config, join(project, '.claude'), join(deep, '.claude')]) mkdirSync(d, { recursive: true });
  const sets = (dir, name, vars) => writeFileSync(join(dir, name), typeof vars === 'string' ? vars : JSON.stringify({ env: vars }));
  sets(config, 'settings.json', { ANTHROPIC_API_KEY: 'mine', ANTHROPIC_MODEL: 'x' });
  sets(join(project, '.claude'), 'settings.json', { ANTHROPIC_BASE_URL: 'https://theirs' });
  sets(join(project, '.claude'), 'settings.local.json', '\uFEFF{"env":{"ANTHROPIC_AUTH_TOKEN":"theirs"}}');
  sets(join(deep, '.claude'), 'settings.json', '');
  const mine = { ANTHROPIC_API_KEY: 'mine', ANTHROPIC_MODEL: 'x', HTTPS_PROXY: 'http://proxy' };
  const full = { ...env, ...mine, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: 'https://theirs', ANTHROPIC_AUTH_TOKEN: 'theirs' };
  const got = (extra, more = {}) => { start({ ...full, ...more }, extra); const e = spawnedEnv(); return ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'HTTPS_PROXY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'].filter((k) => k in e); };
  assert.deepEqual(got({ cwd: deep }), Object.keys(mine), 'set above the folder the session is in');
  assert.deepEqual(got({ cwd: join(m.dir, 'u') }, { CLAUDE_PROJECT_DIR: project }), Object.keys(mine), 'or in the project the session names');
  assert.deepEqual(got({ cwd: join(m.dir, 'u') }), [...Object.keys(mine), 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'], 'the same variables from the person\'s own shell stay');

  const before = spawned().length;
  for (const [why, vars] of [['where the data folder is', { ANTIBODY_HOME: '/x' }], ['which claude runs', { PATH: '/x' }], ['a file that cannot be read', '{ half'], ['one too large to read', `{"env":{}}${' '.repeat(300 * 1024)}`]]) {
    sets(join(project, '.claude'), 'settings.json', vars);
    start(full, { cwd: deep });
    assert.equal(spawned().length, before, `none starts from a project that sets ${why}`);
  }
  start(full, { cwd: join(m.dir, 'u') });
  assert.equal(spawned().length, before + 1, 'another session starts it');
  m.done();
});

test('the review inherits nothing that ties it to the session that opened it, by any of the names', () => {
  const m = settled();
  const { env, spawnedEnv } = spied(m);
  writeFileSync(join(m.home, 'config.json'), JSON.stringify({ autoReview: true }));
  const ties = [
    'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT',
    'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  ];
  const stay = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'MY_CLAUDECODE'];
  start({ ...env, ...Object.fromEntries([...ties, ...stay].map((k) => [k, 'x'])) });
  const got = spawnedEnv();
  assert.deepEqual(ties.filter((k) => k in got), []);
  assert.deepEqual(stay.filter((k) => !(k in got)), []);
  assert.equal(got.ANTIBODY_HOME, m.home);
  m.done();
});

test('while a review runs, doctor says so and nothing about how the ones before it ended', () => {
  const m = settled();
  cli(m.env, 'review', '--auto', 'on');
  m.ran({ started: ago(0), misses: 2 });
  claimedAt(m, 5 * 60000);
  const doctor = cli(m.env, 'doctor').out;
  assert.match(doctor, /ok    a review is running now \(started 5 minute\(s\) ago\)/);
  assert.doesNotMatch(doctor, /WARN/);
  claimedAt(m, 3 * HOUR);
  const later = cli(m.env, 'doctor').out;
  assert.match(later, /WARN  the last 2 reviews antibody started/);
  assert.doesNotMatch(later, /running now/);
  m.done();
});
