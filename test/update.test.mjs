import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { CLI, HOOK, ROOT, call, cli, events, hook, tempHome } from './helpers.mjs';
import { compareVersions } from '../lib/update.mjs';
import { QUESTION, WEEKLY_ASK } from '../lib/share.mjs';

const VERSION = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;

function start(env) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1' }), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

const writeState = (h, s) => {
  mkdirSync(join(h.env.ANTIBODY_HOME, 'state'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'state', 'update.json'), JSON.stringify(s));
};

test('a release names one version everywhere', () => {
  const read = (...p) => readFileSync(join(ROOT, ...p), 'utf8');
  assert.equal(JSON.parse(read('package.json')).version, VERSION, 'package.json and plugin.json agree');
  assert.ok(JSON.parse(read('.claude-plugin', 'marketplace.json')).plugins.every((p) => p.version === undefined), 'only plugin.json sets the version');
  assert.match(read('CHANGELOG.md'), new RegExp(`^## ${VERSION.replace(/\./g, '\\.')} `, 'm'), 'the changelog has a heading for it');
});

test('compareVersions', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('0.3.0', '0.4.0'), -1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('junk', '1.0.0'), 0);
});

test('update-check reads the latest version and says what to run', async () => {
  const server = createServer((req, res) => res.end(JSON.stringify({ name: 'antibody', version: '99.0.0' })));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_UPDATE_URL: `http://127.0.0.1:${server.address().port}/plugin.json` };
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'update-check'], { env, encoding: 'utf8' });
    assert.match(stdout, /antibody 99\.0\.0 is out/);
    assert.match(stdout, /\n  claude plugin marketplace update antibody\n  claude plugin update antibody@antibody\n/, 'one command per line, nothing joined');
    assert.match(cli(env, 'doctor').out, /note  antibody 99\.0\.0 is out/);
  } finally {
    server.close();
    h.done();
  }
});

test('state/update.json is replaced whole, so a reader never sees half of one', () => {
  const h = tempHome();
  writeState(h, { seenVersion: '0.1.0' });
  const file = join(h.env.ANTIBODY_HOME, 'state', 'update.json');
  const kept = join(h.dir, 'as-it-was.json');
  linkSync(file, kept);
  assert.equal(cli(h.env, 'whats-new', '--seen').code, 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).seenVersion, VERSION);
  assert.equal(JSON.parse(readFileSync(kept, 'utf8')).seenVersion, '0.1.0', 'the old file was not written into');
  assert.deepEqual(readdirSync(join(h.env.ANTIBODY_HOME, 'state')), ['update.json'], 'and nothing is left beside it');
  h.done();
});

test('an update check in flight keeps a confirmation written meanwhile', async () => {
  const h = tempHome();
  writeState(h, { seenVersion: '0.1.0', toldCount: 1 });
  // The confirmation lands while the request is out.
  const server = createServer((req, res) => {
    writeState(h, { seenVersion: '9.9.9', toldCount: 2 });
    res.end(JSON.stringify({ version: '99.0.0' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await promisify(execFile)(process.execPath, [CLI, 'update-check', '--quiet'], { env: { ...h.env, ANTIBODY_UPDATE_URL: `http://127.0.0.1:${server.address().port}/plugin.json` } });
    const s = JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'state', 'update.json'), 'utf8'));
    assert.equal(s.latest, '99.0.0');
    assert.equal(s.seenVersion, '9.9.9');
    assert.equal(s.toldCount, 2);
  } finally {
    server.close();
    h.done();
  }
});

test('a failed check is reported and not retried until tomorrow', () => {
  const h = tempHome();
  const r = cli(h.env, 'update-check');
  assert.equal(r.code, 1);
  assert.match(r.err, /Couldn't check for updates/);
  const s = JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'state', 'update.json'), 'utf8'));
  assert.ok(s.checkedAt && s.error);
  h.done();
});

test('session start names a newer release in one session a week, and stays quiet when off or current', () => {
  const h = tempHome();
  // Caught up on what's new, so only the update notice can speak: session starts are logged, so the
  // log exists from the first one and a state file with no seenVersion would read as an old install.
  const seen = { seenVersion: VERSION };
  writeState(h, { ...seen, checkedAt: new Date().toISOString(), latest: '99.0.0' });
  const first = start(h.env);
  assert.match(first.systemMessage, new RegExp(`antibody 99\\.0\\.0 is out \\(you have ${VERSION.replace(/\./g, '\\.')}\\)`));
  assert.equal(first.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(first.hookSpecificOutput.additionalContext, /antibody 99\.0\.0 is out[\s\S]*end of your first reply/, 'Claude gets it too, for the desktop app');
  assert.match(first.systemMessage, /then start a new Claude session:\n  claude plugin marketplace update antibody\n  claude plugin update antibody@antibody\n/, 'the commands one per line, and the restart');
  assert.equal(start(h.env), null, 'told this week');
  // The state as the first start left it, told `days` ago, with a later release out by now.
  const file = join(h.env.ANTIBODY_HOME, 'state', 'update.json');
  const later = (days) => writeState(h, { ...JSON.parse(readFileSync(file, 'utf8')), latest: '99.0.1', toldAt: new Date(Date.now() - days * 864e5).toISOString() });
  later(6.9);
  assert.equal(start(h.env), null, 'a newer version waits for the week to end');
  assert.match(cli(h.env, 'doctor').out, /note  antibody 99\.0\.1 is out/, 'doctor says it meanwhile');
  later(7.1);
  assert.match(start(h.env).systemMessage, /antibody 99\.0\.1 is out/, 'a week later, the newest version by then');
  assert.equal(start(h.env), null, 'and once again only');
  writeState(h, { ...seen, checkedAt: new Date().toISOString(), latest: VERSION });
  assert.equal(start(h.env), null, 'nothing newer');
  writeState(h, { ...seen, checkedAt: new Date().toISOString(), latest: '99.0.0' });
  assert.equal(start({ ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' }), null, 'switched off by env');
  writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ updateCheck: false }));
  assert.equal(start(h.env), null, 'switched off in config');
  h.done();
});

test('an older version\'s record of a newer release told never gives a burst', () => {
  const h = tempHome();
  const old = (extra) => writeState(h, { seenVersion: VERSION, checkedAt: new Date().toISOString(), latest: '99.0.1', toldVersion: '99.0.0', ...extra });
  const ago = (d) => new Date(Date.now() - d * 864e5).toISOString();
  const told = () => [1, 2, 3].map(() => /is out/.test(start(h.env)?.systemMessage));
  old({ toldAt: ago(2), toldCount: 3 });
  assert.deepEqual(told(), [false, false, false], 'told two days ago');
  old({ toldAt: ago(0), toldCount: 1 });
  assert.deepEqual(told(), [false, false, false], 'told today, with two of its three left');
  for (const [toldAt, why] of [[ago(8), 'over a week ago'], [ago(-30), 'dated ahead by a clock since set back'], ['junk', 'no date'], [undefined, 'none']]) {
    old({ toldAt, toldCount: 3 });
    assert.deepEqual(told(), [true, false, false], why);
  }
  h.done();
});

test('the week\'s word on a newer release is not used up in the data folder or by a start that finds another deciding', () => {
  const h = tempHome();
  const home = h.env.ANTIBODY_HOME;
  writeState(h, { seenVersion: VERSION, checkedAt: new Date().toISOString(), latest: '99.0.0' });
  assert.equal(said(h.env, { cwd: home }), '', 'the review itself');
  const lock = join(home, 'state', 'update.lock');
  writeFileSync(lock, '');
  assert.doesNotMatch(said(h.env), /is out/, 'another start holds the lock');
  rmSync(lock);
  assert.match(said(h.env), /antibody 99\.0\.0 is out/);
  h.done();
});

test('session start reminds about an overdue review, in one session a week', () => {
  const h = tempHome();
  const home = h.env.ANTIBODY_HOME;
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  // Caught up on what's new and asked both questions, so only the review reminder can speak.
  writeState(h, { seenVersion: VERSION });
  writeFileSync(join(home, 'state', 'share.json'), JSON.stringify({ question: new Date().toISOString() }));
  writeFileSync(join(home, 'events.jsonl'), '');
  assert.equal(start(env), null, 'a fresh install gets two days');
  const ago = (d) => new Date(Date.now() - d * 864e5).toISOString();
  writeFileSync(join(home, 'state', 'review.json'), JSON.stringify({ firstSeen: ago(9), asked: ago(9) }));
  const first = start(env);
  assert.match(first.systemMessage, /review last ran never/);
  assert.match(first.hookSpecificOutput.additionalContext, /review last ran never/);
  assert.equal(start(env), null, 'one session');
  const state = join(home, 'state', 'review.json');
  const toldAgo = (d) => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), toldAt: ago(d) }));
  toldAgo(6.9);
  assert.equal(start(env), null, 'not again within the week');
  toldAgo(7.1);
  assert.match(start(env).systemMessage, /review last ran never/, 'a week later');
  mkdirSync(join(home, 'reviews'), { recursive: true });
  writeFileSync(join(home, 'reviews', `${ago(5).slice(0, 10)}.md`), 'x');
  writeFileSync(join(home, 'state', 'review.json'), JSON.stringify({ firstSeen: ago(30), asked: ago(30) }));
  assert.match(start(env).systemMessage, new RegExp(`review last ran ${ago(5).slice(0, 10)}`));
  writeFileSync(join(home, 'reviews', `${new Date().toISOString().slice(0, 10)}.md`), 'x');
  writeFileSync(join(home, 'state', 'review.json'), JSON.stringify({ firstSeen: ago(30), asked: ago(30) }));
  assert.equal(start(env), null, 'reviewed today');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ reviewReminder: false }));
  rmSync(join(home, 'reviews'), { recursive: true });
  assert.equal(start(env), null, 'switched off in config');
  h.done();
});

test('bug drafts a report without home paths, and submit needs a title and a person', () => {
  const h = tempHome();
  cli(h.env, 'init');
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: `cat ${homedir()}/secret-project/x.txt` }, { agent_id: 'agent-7', agent_type: 'private-project-agent' }), error: 'Exit code 1\nno such file' });
  const id = events(h.env).at(-1).id;
  const out = join(h.dir, 'bug.md');
  const r = cli(h.env, 'bug', '--event', id, '--out', out);
  assert.equal(r.code, 0, r.err);
  const draft = readFileSync(out, 'utf8');
  assert.match(draft, /## What happened/);
  assert.match(draft, new RegExp(`antibody ${VERSION.replace(/\./g, '\\.')}`));
  assert.match(draft, /~\/secret-project/);
  assert.ok(!draft.includes(homedir()) && !draft.includes(homedir().replace(/\\/g, '/')), 'no home folder');
  assert.doesNotMatch(draft, /test-session/, 'no session id');
  assert.doesNotMatch(draft, /private-project-agent/, 'no agent type: a custom agent\'s name is the person\'s own text');
  assert.match(cli(h.env, 'bug', '--submit', out).err, /--title/);
  const pre = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: `antibody bug --submit ${out} --title x` }, { permission_mode: 'auto' }) });
  assert.equal(pre.permissionDecision, undefined, 'auto mode leaves it to Claude Code, which sees the approval in chat');
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: `antibody bug --submit ${out} --title x` }, { permission_mode: 'dontAsk' }) }).permissionDecision, 'deny');
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: `antibody bug --submit ${out} --title x` }, { permission_mode: 'default' }) }).permissionDecision, 'ask');
  h.done();
});

// A copy of the plugin at a pretend version, with a changelog of its own.
function fakePlugin(h, version, log) {
  const root = join(h.dir, 'plugin');
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'antibody', version }));
  writeFileSync(join(root, 'CHANGELOG.md'), log);
  return { ...h.env, CLAUDE_PLUGIN_ROOT: root, ANTIBODY_NO_UPDATE_CHECK: '1' };
}

const LOG = '# Changelog\r\n\r\n## Unreleased\r\n\r\n- next\r\n\r\nBy hand: later.\r\n\r\n## 0.7.0 (2026-12-01)\r\n\r\n- seven\r\n\r\nBy hand: nothing.\r\n\r\n## 0.6.0 (2026-11-10)\r\n\r\n- six\r\n\r\nBy hand: make the review daily. `antibody schedule` shows how.\r\n\r\n## 0.5.0 (2026-11-03)\r\n\r\n- five\r\n\r\nBy hand: nothing.\r\n';

test('what\'s new with a step by hand shows in every session until the person confirms it', () => {
  const h = tempHome();
  const env = fakePlugin(h, '0.7.0', LOG);
  mkdirSync(h.env.ANTIBODY_HOME, { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), '');
  for (let i = 0; i < 5; i++) {
    const m = start(env);
    assert.match(m.systemMessage, /^antibody is now 0\.7\.0 and has a step for you \(from 0\.6\.0\): make the review daily\./, `session ${i + 1}`);
    assert.match(m.systemMessage, /\n  node ".*antibody\.mjs" whats-new --seen\n/, 'the confirm command works in the person\'s own terminal');
    assert.doesNotMatch(m.systemMessage, /(^|[^/])antibody (whats-new|schedule)/, 'never the bare antibody, which their terminal lacks');
    assert.match(m.systemMessage, /`node ".*antibody\.mjs" schedule` shows how/, 'the changelog\'s own command too');
    assert.doesNotMatch(m.systemMessage, /later/, 'Unreleased is not a release');
    assert.match(m.hookSpecificOutput.additionalContext, /--seen only after they say the step is done/);
  }
  assert.match(cli(env, 'doctor').out, /note  a step by hand from 0\.6\.0 isn't confirmed yet; to see it: node ".*antibody\.mjs" whats-new/);
  const notes = cli(env, 'whats-new').out;
  assert.match(notes, /## 0\.7\.0[\s\S]*## 0\.6\.0[\s\S]*tell Claude[\s\S]*\n  node ".*antibody\.mjs" whats-new --seen/, 'the person gets a command that works in their own terminal');
  assert.doesNotMatch(notes, /## 0\.5\.0/);
  assert.match(cli(env, 'whats-new', '--all').out, /## 0\.5\.0/);
  const pre = (mode) => hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'antibody whats-new --seen' }, { permission_mode: mode }) });
  assert.equal(pre('auto').permissionDecision, undefined, 'auto mode leaves it to Claude Code');
  assert.equal(pre('bypassPermissions').permissionDecision, 'deny', 'no check at all');
  assert.equal(pre('default').permissionDecision, 'ask');
  assert.match(cli(env, 'whats-new', '--seen').out, /Marked antibody 0\.7\.0/);
  assert.equal(start(env), null, 'confirmed');
  assert.doesNotMatch(cli(env, 'doctor').out, /step by hand/);
  assert.match(cli(env, 'whats-new').out, /Nothing new since 0\.7\.0/);
  h.done();
});

test('an update with nothing by hand says nothing; a fresh install has nothing to catch up on', () => {
  const h = tempHome();
  const home = h.env.ANTIBODY_HOME;
  let env = fakePlugin(h, '0.7.0', LOG);
  writeState(h, { seenVersion: '0.6.0' });
  writeFileSync(join(home, 'state', 'share.json'), JSON.stringify({ question: new Date().toISOString() }));
  assert.equal(start(env), null);
  assert.equal(JSON.parse(readFileSync(join(home, 'state', 'update.json'), 'utf8')).seenVersion, '0.7.0', 'and is recorded as seen');
  rmSync(home, { recursive: true });
  assert.equal(start(env), null, 'no data folder, no notice');
  assert.equal(cli(env, 'init').code, 0);
  assert.equal(start(env).systemMessage, QUESTION, 'init counts as caught up: the field report question is all a new data folder hears');
  env = fakePlugin(h, '0.8.0', LOG.replace('## Unreleased', '## 0.8.0 (2027-01-01)'));
  assert.match(start(env).systemMessage, /^antibody is now 0\.8\.0 and has a step for you: later\.\n/);
  h.done();
});

test('whats-new shows what the last update changed after a start that said nothing about it', () => {
  const h = tempHome();
  const shown = (env) => [...cli(env, 'whats-new').out.matchAll(/^## (\S+)/gm)].map((m) => m[1]);
  writeState(h, { seenVersion: '0.6.0' });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'state', 'share.json'), JSON.stringify({ question: new Date().toISOString() }));
  let env = fakePlugin(h, '0.7.0', LOG);
  for (let i = 0; i < 2; i++) assert.equal(start(env), null);
  for (let i = 0; i < 2; i++) assert.deepEqual(shown(env), ['0.7.0'], `asked ${i + 1} time(s)`);
  // The next update, again with nothing to do: before a session start and after it.
  const eight = LOG.replace(/## Unreleased[\s\S]*?later\./, '## 0.8.0 (2027-01-01)\r\n\r\n- eight\r\n\r\nBy hand: nothing.');
  env = fakePlugin(h, '0.8.0', eight);
  assert.deepEqual(shown(env), ['0.8.0']);
  assert.equal(start(env), null);
  assert.deepEqual(shown(env), ['0.8.0'], 'the last update only');
  // Then one with a step: told until confirmed, and nothing is left to show after that.
  env = fakePlugin(h, '0.9.0', eight.replace('## 0.8.0', '## 0.9.0 (2027-02-01)\r\n\r\nBy hand: run the nine.\r\n\r\n## 0.8.0'));
  for (let i = 0; i < 2; i++) assert.match(start(env).systemMessage, /has a step for you: run the nine\./);
  assert.deepEqual(shown(env), ['0.9.0']);
  assert.equal(cli(env, 'whats-new', '--seen').code, 0);
  assert.match(cli(env, 'whats-new').out, /Nothing new since 0\.9\.0/);
  h.done();
});

// An install nobody set up: no data folder, a failed call in its first session.
const fail = (env, session = 's1') => hook(env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'othertool sync' }, { session_id: session }), error: 'Exit code 1\nothertool: no remote' });

test('an install that was never set up hears only of releases that came after it', () => {
  const h = tempHome();
  const today = new Date().toISOString().slice(0, 10);
  const log = (rest) => LOG.replace('## Unreleased', `${rest}## Unreleased`);
  let env = fakePlugin(h, '0.7.0', LOG);
  assert.equal(start(env), null, 'the first session');
  fail(env);
  assert.doesNotMatch(start(env)?.systemMessage ?? '', /step for you|was updated/, '0.6.0 came out before it was installed');
  assert.doesNotMatch(cli(env, 'doctor').out, /step by hand/);
  // Released on the very day of the install, but after it.
  env = fakePlugin(h, '0.8.0', log(`## 0.8.0 (${today})\n\n- eight\n\nBy hand: run the eight.\n\n`));
  for (let i = 0; i < 2; i++) assert.match(start(env).systemMessage, /^antibody is now 0\.8\.0 and has a step for you: run the eight\./);
  h.done();
});

test('an older log with no confirmed version is dated by its oldest event, wherever that is', () => {
  const event = (ts) => JSON.stringify({ id: 'e1', ts: `${ts}T12:00:00.000Z`, kind: 'note', text: '"ts":"2020-01-01"' }) + '\n';
  const told = (files) => {
    const h = tempHome();
    const env = fakePlugin(h, '0.7.0', LOG);
    mkdirSync(h.env.ANTIBODY_HOME, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(h.env.ANTIBODY_HOME, f), text);
    const steps = [1, 2].map(() => /has a step for you \(from 0\.6\.0\)/.test(start(env)?.systemMessage));
    assert.equal(steps[0], steps[1], 'the second session hears what the first did');
    h.done();
    return steps[0];
  };
  assert.equal(told({ 'events.jsonl': event('2026-11-20') }), false, 'installed after 0.6.0');
  assert.equal(told({ 'events.jsonl': event('2026-11-06') }), true, 'installed before it');
  assert.equal(told({ 'events.jsonl': event('2026-11-10') }), true, 'the same day: it may have come after');
  assert.equal(told({ 'events.jsonl': event('2026-12-05') + event('2026-11-06') }), true, 'an older line after a newer one');
  assert.equal(told({ 'events.jsonl': event('2026-12-05'), 'events-2026-12-04.jsonl': event('2026-11-06') }), true, 'older lines rotated out');
});

test('a log that is only being rotated is not a new install', () => {
  const h = tempHome();
  const env = fakePlugin(h, '0.7.0', LOG);
  mkdirSync(h.env.ANTIBODY_HOME, { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl.rotating-1'), JSON.stringify({ id: 'e1', ts: '2026-11-06T12:00:00.000Z', kind: 'note' }) + '\n');
  fail(env);
  assert.match(start(env).systemMessage, /has a step for you \(from 0\.6\.0\)/);
  h.done();
});

test('schedule leads with the desktop app and prints a PowerShell-safe Windows command', () => {
  const h = tempHome();
  const out = cli({ ...h.env, ANTIBODY_HOME: join(h.dir, "it's here") }, 'schedule').out;
  assert.match(out, /desktop app[\s\S]*\/antibody:review/);
  assert.match(out, /claude setup-token/);
  if (process.platform === 'win32') {
    assert.match(out, /Register-ScheduledTask .*-WorkingDirectory '.*it''s here'/);
    assert.doesNotMatch(out, /\\"/, 'no cmd.exe-style escapes');
  }
  h.done();
});

// Field reports at session start (#54). Every test runs on a data folder made by init, with the
// update check off and its notes read, so only the field report parts can speak.
const DAY = 864e5;
const daysAgo = (d) => new Date(Date.now() - d * DAY).toISOString();
const begin = (env, extra = {}) => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: '/repo', ...extra }), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const said = (env, extra) => begin(env, extra)?.systemMessage ?? '';
function reports({ share, state = { question: daysAgo(30) } } = {}) {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  assert.equal(cli(env, 'init', '--packs', '').code, 0);
  const home = env.ANTIBODY_HOME;
  if (share !== undefined) writeFileSync(join(home, 'config.json'), JSON.stringify({ packs: [], share }));
  if (state) writeFileSync(join(home, 'state', 'share.json'), JSON.stringify(state));
  const shareState = () => JSON.parse(readFileSync(join(home, 'state', 'share.json'), 'utf8'));
  return {
    h,
    env,
    // The log: a session start and what happened in it, `hours` back.
    log: (...evs) => writeFileSync(join(home, 'events.jsonl'), evs.map((e) => JSON.stringify(e)).join('\n') + '\n'),
    shareState,
    // Every stored date in state/share.json moved back by `days`, as if they had passed.
    pass: (days) => {
      const s = shareState();
      const back = (iso) => new Date(Date.parse(iso) - days * DAY).toISOString();
      writeFileSync(join(home, 'state', 'share.json'), JSON.stringify({ ...s, asked: s.asked && back(s.asked), round: (s.round || []).map(back) }));
    },
  };
}
const logged = (kind, hoursAgo, extra = {}) => ({ id: `e${kind}${hoursAgo}`, ts: new Date(Date.now() - hoursAgo * 36e5).toISOString(), kind, session_id: 'old', ...extra });
const week = [logged('session', 30), logged('failure', 29, { tool: 'Bash', command: 'make', error: 'Exit code 2' })];

test('with share absent or false, no session start says anything about reports, whatever the dates', () => {
  for (const share of [undefined, false]) {
    for (const state of [{ question: daysAgo(30) }, { question: daysAgo(30), asked: daysAgo(8) }, { question: daysAgo(400), asked: daysAgo(100), round: [daysAgo(50)] }]) {
      const r = reports({ share, state });
      r.log(...week, logged('error', 5, { hook: 'PreToolUse', name: 'TypeError' }), logged('block', 4, { rule: 'core.stdin-hang', action: 'deny' }));
      for (let i = 0; i < 3; i++) assert.doesNotMatch(said(r.env), /field report|antibody share|\/antibody:share/i, `${share} ${JSON.stringify(state)}`);
      r.pass(30);
      assert.doesNotMatch(said(r.env), /field report/i);
      r.h.done();
    }
  }
});

test('the weekly ask: once a day on up to three days, then not until 7 days after the last of them', () => {
  const r = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(8) } });
  r.log(...week);
  const first = begin(r.env);
  assert.equal(first.systemMessage, WEEKLY_ASK, 'the ask, and nothing else');
  assert.match(first.hookSpecificOutput.additionalContext, /Never start \/antibody:share yourself/);
  assert.equal(said(r.env), '', 'a second session the same day');
  r.pass(1);
  assert.equal(said(r.env), WEEKLY_ASK, 'the next day\'s first session');
  assert.equal(said(r.env), '');
  r.pass(1);
  assert.equal(said(r.env), WEEKLY_ASK, 'the third day');
  r.pass(1);
  assert.equal(said(r.env), '', 'three days used: none on the fourth');
  r.pass(5);
  assert.equal(said(r.env), '', 'six days after the last showing');
  r.pass(1);
  assert.equal(said(r.env), WEEKLY_ASK, 'seven days after the last showing, a new round');
  assert.equal(r.shareState().round.length, 1);
  r.h.done();
});

test('the weekly ask waits a week after share --on, and a week after a report is sent', () => {
  const r = reports({ state: null });
  r.log(...week);
  assert.equal(cli(r.env, 'share', '--on').code, 0);
  assert.equal(said(r.env), '', 'turned on today: no ask');
  r.pass(6);
  assert.equal(said(r.env), '', 'six days later');
  r.pass(1);
  r.log(...week);
  assert.equal(said(r.env), WEEKLY_ASK, 'seven days later');
  writeFileSync(join(r.env.ANTIBODY_HOME, 'state', 'share.json'), JSON.stringify({ ...r.shareState(), sent: [{ date: new Date().toISOString(), url: 'https://github.com/MichaelLeeHobbs/antibody/issues/1' }] }));
  r.pass(1);
  assert.equal(said(r.env), '', 'a report went out after the ask: the next round counts from it');
  r.h.done();
});

test('the weekly ask needs something to report: hint hits alone are not, one error event is', () => {
  const r = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(8) } });
  r.log(logged('session', 30), logged('hint', 29, { rule: 'local.h', action: 'hint' }), logged('shadow', 28, { rule: 'local.s', action: 'hint' }), logged('failure', 24 * 9, { tool: 'Bash' }));
  assert.equal(said(r.env), '', 'hints only, and a failure from before the window');
  r.log(logged('session', 30), logged('error', 29, { hook: 'PostToolUse', name: 'TypeError' }));
  assert.equal(said(r.env), WEEKLY_ASK, 'a crash of antibody\'s own');
  r.h.done();
  const quiet = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(8) } });
  quiet.log(logged('failure', 29, { tool: 'Bash' }));
  assert.equal(said(quiet.env), '', 'no logged session start in the window');
  quiet.h.done();
});

test('only a session\'s own start shows the weekly ask: not after a compaction, a clear or a resume, and never in a subagent', () => {
  const r = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(8) } });
  r.log(...week);
  for (const source of ['compact', 'clear', 'resume']) assert.equal(said(r.env, { source }), '', source);
  assert.equal(said(r.env, { agent_id: 'agent-7', agent_type: 'Explore' }), '', 'a subagent');
  assert.deepEqual(r.shareState().round ?? [], [], 'none of them used up the day');
  assert.equal(said(r.env), WEEKLY_ASK);
  r.h.done();
});

test('friction counts the weekly ask\'s characters once, out of the one said event of its session start', () => {
  const r = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(8) } });
  r.log(...week);
  mkdirSync(join(r.env.ANTIBODY_HOME, 'reviews'), { recursive: true });
  writeFileSync(join(r.env.ANTIBODY_HOME, 'state', 'review.json'), JSON.stringify({ firstSeen: daysAgo(9), asked: daysAgo(9) }));
  const res = begin(r.env);
  const out = res.systemMessage;
  assert.ok(out.includes(WEEKLY_ASK) && /review last ran never/.test(out), 'the ask goes out in the same message as the other notices');
  // What the session is told to do with the notices, ASK_HOW included, rides along in additionalContext.
  const how = res.hookSpecificOutput.additionalContext.split('\n').at(-1);
  assert.match(how, /Never start \/antibody:share yourself/);
  const starts = events(r.env, { all: true }).filter((e) => e.kind === 'said');
  assert.equal(starts.length, 1, 'one said event');
  assert.equal(starts[0].chars, out.length + how.length, 'the notices and what the session is told to do with them');
  assert.equal(starts[0].parts['share-ask'], WEEKLY_ASK.length);
  assert.equal(starts[0].parts.instructions, how.length);
  const f = cli(r.env, 'friction').out;
  assert.match(f, new RegExp(`share-ask 1x ${WEEKLY_ASK.length}\\b`));
  assert.match(f, new RegExp(`instructions 1x ${how.length}\\b`));
  assert.match(f, new RegExp(`session-start 1x ${out.length - WEEKLY_ASK.length}\\b`), 'the rest of the message, once');
  r.h.done();
});

test('dates in state/share.json later than now (a clock set back, a synced folder) never give a second ask the same day', () => {
  const tomorrow = new Date(Date.now() + DAY).toISOString();
  const r = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(20), round: [tomorrow] } });
  r.log(...week);
  for (let i = 0; i < 3; i++) assert.equal(said(r.env), '', `a showing dated tomorrow counts as today (${i})`);
  r.h.done();
  for (const state of [{ question: daysAgo(30), asked: new Date(Date.now() + 30 * DAY).toISOString() }, { question: daysAgo(30), asked: daysAgo(20), sent: [{ date: tomorrow, url: 'x' }] }]) {
    const f = reports({ share: true, state });
    f.log(...week);
    assert.equal(said(f.env), '', JSON.stringify(state));
    f.h.done();
  }
});

test('a session start that finds another deciding says nothing about reports; a lock left by a dead process is taken after a minute', () => {
  const r = reports({ state: null });
  r.log(...week);
  const lock = join(r.env.ANTIBODY_HOME, 'state', 'share.lock');
  writeFileSync(lock, '');
  assert.equal(said(r.env), '', 'another start holds the lock');
  assert.ok(existsSync(lock), 'and it is left to its holder');
  const old = new Date(Date.now() - 2 * 60000);
  utimesSync(lock, old, old);
  assert.equal(said(r.env), QUESTION);
  assert.ok(!existsSync(lock), 'released');
  r.h.done();
});

test('a state/share.json that can\'t be read asks nothing: not the question, and the weekly gate starts again', () => {
  const absent = reports({ state: null });
  absent.log(...week);
  writeFileSync(join(absent.env.ANTIBODY_HOME, 'state', 'share.json'), '{"question":');
  assert.equal(said(absent.env), '', 'the question may have been shown: it isn\'t shown again');
  assert.equal(cli(absent.env, 'share', '--question').out, '');
  absent.h.done();
  const on = reports({ share: true, state: null });
  on.log(...week);
  writeFileSync(join(on.env.ANTIBODY_HOME, 'state', 'share.json'), '[');
  assert.equal(said(on.env), '');
  assert.ok(Date.now() - Date.parse(on.shareState().asked) < 60000, 'counted from now');
  on.h.done();
});

test('a session started in the data folder (the scheduled review) never uses up the question or a showing of the weekly ask', () => {
  const r = reports({ state: null });
  r.log(...week);
  const home = r.env.ANTIBODY_HOME;
  const file = join(home, 'state', 'share.json');
  const inside = [home, join(home, 'reviews'), home.replace(/\\/g, '/') + '/'];
  if (process.platform === 'win32') inside.push(home.toUpperCase());
  for (const cwd of inside) {
    assert.equal(said(r.env, { cwd }), '', cwd);
    assert.equal(existsSync(file), false, `nothing recorded for ${cwd}`);
  }
  assert.equal(said(r.env, { cwd: `${home}-other` }), QUESTION, 'a folder that only starts with its name is elsewhere');
  r.h.done();
  // The same folder by another road: on Windows an administrative share or a \\?\ path, elsewhere a
  // symbolic link to the data folder.
  const far = reports({ state: null });
  far.log(...week);
  const h2 = far.env.ANTIBODY_HOME;
  const roads = [];
  if (process.platform === 'win32') {
    roads.push(`\\\\?\\${h2}`, join(h2, 'reviews').replace(/^([A-Za-z]):/, (m, d) => `\\\\localhost\\${d}$`));
  } else {
    const link = join(far.h.dir, 'linked');
    symlinkSync(h2, link);
    roads.push(link, join(link, 'reviews'));
  }
  for (const cwd of roads) {
    assert.equal(said(far.env, { cwd }), '', cwd);
    assert.equal(existsSync(join(h2, 'state', 'share.json')), false, `nothing recorded for ${cwd}`);
  }
  far.h.done();
  const on = reports({ share: true, state: { question: daysAgo(30), asked: daysAgo(8) } });
  on.log(...week);
  const before = readFileSync(join(on.env.ANTIBODY_HOME, 'state', 'share.json'), 'utf8');
  assert.equal(said(on.env, { cwd: on.env.ANTIBODY_HOME }), '');
  assert.equal(readFileSync(join(on.env.ANTIBODY_HOME, 'state', 'share.json'), 'utf8'), before, 'state/share.json unchanged');
  assert.equal(said(on.env), WEEKLY_ASK, 'the next start elsewhere');
  on.h.done();
});

test('an existing install hears the question in one session start and never again, answered or not', () => {
  for (const answer of [null, '--off', '--on']) {
    const r = reports({ state: null });
    r.log(...week);
    const first = begin(r.env);
    assert.equal(first.systemMessage, QUESTION);
    assert.match(first.hookSpecificOutput.additionalContext, /field report question on word for word/);
    if (answer) assert.equal(cli(r.env, 'share', answer).code, 0);
    for (let i = 0; i < 3; i++) assert.doesNotMatch(said(r.env), /antibody can ask you once a week/, String(answer));
    assert.equal(cli(r.env, 'share', '--question').out, '', 'setup afterwards asks nothing either');
    r.h.done();
  }
});
