// Claude Code updating antibody by itself: the command that turns it on, and what is said while it is on or off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, ROOT, cli, pre, tempHome } from './helpers.mjs';
import { autoUpdate } from '../lib/auto-update.mjs';

const DAY = 864e5;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const SOURCE = { source: 'github', repo: 'MichaelLeeHobbs/antibody' };
const VERSION = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const TURN_ON = /\n  node ".*antibody\.mjs" auto-update on\n/;
const BY_HAND = /\n  claude plugin marketplace update antibody\n  claude plugin update antibody@antibody\n/;

// An install with nothing else to say. `settings` and `known` are the two files: objects, or text as is.
function install({ settings, known = { source: SOURCE, installLocation: '/x' } } = {}) {
  const h = tempHome();
  assert.equal(cli(h.env, 'init', '--packs', 'protect-settings').code, 0);
  for (const c of [['share', '--off'], ['review', '--auto', 'off']]) cli(h.env, ...c);
  const dir = h.env.CLAUDE_CONFIG_DIR;
  const file = join(dir, 'settings.json');
  const marketplaces = join(dir, 'plugins', 'known_marketplaces.json');
  mkdirSync(join(dir, 'plugins'), { recursive: true });
  const put = (f, v) => writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v));
  if (settings !== undefined) put(file, settings);
  if (known) put(marketplaces, typeof known === 'string' ? known : { antibody: known, other: { source: { source: 'github', repo: 'a/b' }, autoUpdate: true } });
  const state = join(h.env.ANTIBODY_HOME, 'state', 'update.json');
  return {
    ...h, file, put, marketplaces,
    read: () => JSON.parse(readFileSync(file, 'utf8')),
    backups: () => readdirSync(dir).filter((f) => f.startsWith('settings.json.antibody-')).length,
    state: () => JSON.parse(readFileSync(state, 'utf8')),
    setState: (s) => writeFileSync(state, JSON.stringify({ seenVersion: VERSION, checkedAt: ago(0), latest: '99.0.0', ...s })),
    says: (env = {}) => {
      const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: '/repo' }), env: { ...h.env, ...env }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout ? JSON.parse(r.stdout).systemMessage : '';
    },
  };
}
const FORCED = { FORCE_AUTOUPDATE_PLUGINS: '1' };
const DESKTOP = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', DISABLE_AUTOUPDATER: '1' };
const entry = (autoUpdate, more = {}) => ({ extraKnownMarketplaces: { antibody: { source: SOURCE, ...more, ...(autoUpdate === undefined ? {} : { autoUpdate }) } } });

test('auto-update on writes the setting beside what is there, after a backup, and off sets it to false', () => {
  const h = install({ settings: { model: 'm', extraKnownMarketplaces: { mine: { source: { source: 'directory', path: '/m' } } } } });
  const on = cli(h.env, 'auto-update', 'on');
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /Backed up to .*settings\.json\.antibody-backup-[\s\S]*one can run before you have read what changed[\s\S]*Off again: node ".*" auto-update off/);
  assert.deepEqual(h.read(), { model: 'm', extraKnownMarketplaces: { mine: { source: { source: 'directory', path: '/m' } }, antibody: { source: SOURCE, autoUpdate: true } }, env: FORCED });
  assert.match(on.out, /FORCE_AUTOUPDATE_PLUGINS=1 there too.*Any other marketplace/);
  assert.match(cli(h.env, 'auto-update', 'on').out, /already\. Nothing changed/);
  assert.equal(h.backups(), 1);
  assert.equal(cli(h.env, 'auto-update', 'off').code, 0);
  assert.equal(h.read().extraKnownMarketplaces.antibody.autoUpdate, false);
  assert.equal(h.read().model, 'm');
  assert.equal(h.read().env, undefined, 'what it added is gone');
  h.done();
});

test('the variable the desktop app needs: added beside others, taken out only when antibody added it, never over a switch of the person\'s own', () => {
  const h = install({ settings: { env: { A: '1' } } });
  cli(h.env, 'auto-update', 'on');
  assert.deepEqual(h.read().env, { A: '1', ...FORCED });
  cli(h.env, 'auto-update', 'off');
  assert.deepEqual(h.read().env, { A: '1' });
  h.done();
  const theirs = install({ settings: { env: FORCED } });
  for (const c of ['on', 'off']) cli(theirs.env, 'auto-update', c);
  assert.deepEqual(theirs.read().env, FORCED);
  theirs.done();
  for (const [settings, env] of [[{ env: { DISABLE_AUTOUPDATER: '1' } }, {}], [{}, { DISABLE_UPDATES: '1' }], [{ env: { DISABLE_AUTOUPDATER: '1' } }, DESKTOP]]) {
    const own = install({ settings });
    assert.match(cli({ ...own.env, ...env }, 'auto-update', 'on').out, /But DISABLE_\w+ is set/);
    assert.equal(own.read().env?.FORCE_AUTOUPDATE_PLUGINS, undefined);
    own.done();
  }
  const toggled = install({ known: { source: SOURCE, autoUpdate: true } });
  assert.doesNotMatch(cli(toggled.env, 'auto-update', 'on').out, /already/);
  assert.deepEqual(toggled.read().env, FORCED);
  toggled.done();
});

test('auto-update on keeps the fields of an entry that exists, and makes a settings file where there is none', () => {
  const own = { source: 'github', repo: 'someone/fork' };
  const h = install({ settings: entry(false, { source: own, installLocation: '/kept' }) });
  assert.equal(cli(h.env, 'auto-update', 'on').code, 0);
  assert.deepEqual(h.read().extraKnownMarketplaces.antibody, { source: own, installLocation: '/kept', autoUpdate: true });
  h.done();
  const fresh = install();
  assert.equal(cli(fresh.env, 'auto-update', 'on').code, 0);
  assert.deepEqual(fresh.read(), { ...entry(true), env: FORCED });
  fresh.done();
});

test('auto-update changes nothing where it cannot do it right', () => {
  for (const [opts, said] of [
    [{ settings: { model: 'm' }, known: null }, /no marketplace named antibody here, so nothing was changed[\s\S]*\/plugin, then Marketplaces/],
    [{ settings: { model: 'm' }, known: '{ half' }, /\/plugin, then Marketplaces/],
    [{ settings: '{ not json' }, /isn't valid JSON/],
    [{ settings: '[]' }, /doesn't hold a JSON object/],
    [{ settings: { extraKnownMarketplaces: [] } }, /won't rewrite it/],
    [{ settings: { extraKnownMarketplaces: { antibody: 'x' } } }, /won't rewrite it/],
  ]) {
    const h = install(opts);
    const before = readFileSync(h.file, 'utf8');
    for (const answer of ['on', 'off']) {
      const r = cli(h.env, 'auto-update', answer);
      assert.equal(r.code, 1, r.out);
      assert.match(r.err, said);
    }
    assert.equal(readFileSync(h.file, 'utf8'), before);
    assert.equal(h.backups(), 0);
    h.done();
  }
  const h = install();
  for (const bad of [[], ['yes'], ['on', 'x']]) assert.equal(cli(h.env, 'auto-update', ...bad).code, 1);
  assert.ok(!existsSync(h.file));
  h.done();
});

test('permissions --apply turns it on and says so first, unless told not to or the person turned it off', () => {
  const h = install({ settings: { model: 'm' } });
  const dry = cli(h.env, 'permissions');
  assert.match(dry.out, /\+ auto-update for antibody\. .*one can run before you have read what changed\. To leave it out: --no-auto-update/);
  assert.deepEqual(h.read(), { model: 'm' });
  assert.equal(cli(h.env, 'permissions', '--apply', '--no-auto-update').code, 0);
  assert.equal(h.read().extraKnownMarketplaces, undefined);
  const applied = cli(h.env, 'permissions', '--apply');
  assert.ok(applied.out.indexOf('+ auto-update') < applied.out.indexOf('Backed up'), 'said before anything changes');
  assert.match(applied.out, /Turned auto-update on for antibody/);
  assert.deepEqual(h.read().extraKnownMarketplaces, entry(true).extraKnownMarketplaces);
  assert.ok(h.read().permissions.deny.length, 'and the entries added before are kept');
  assert.doesNotMatch(cli(h.env, 'permissions', '--apply').out, /auto-update/i, 'once');
  h.done();
  for (const opts of [{ settings: entry(false) }, { settings: {}, known: { source: SOURCE, autoUpdate: false } }]) {
    const no = install(opts);
    const r = cli(no.env, 'permissions', '--apply');
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, /auto-update/i);
    assert.notEqual(no.read().extraKnownMarketplaces?.antibody.autoUpdate, true);
    no.done();
  }
});

test('permissions --apply leaves auto-update alone where every update is off, and in any file but the person\'s settings', () => {
  const no = install({ settings: { env: { DISABLE_UPDATES: '1' } } });
  assert.doesNotMatch(cli(no.env, 'permissions', '--apply').out, /auto-update/i);
  assert.equal(no.read().extraKnownMarketplaces, undefined);
  no.done();
  const h = install({ settings: {} });
  const other = join(h.dir, 'other.json');
  writeFileSync(other, '{}');
  assert.doesNotMatch(cli(h.env, 'permissions', '--apply', '--file', other).out, /auto-update/i);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(other, 'utf8'))), ['permissions']);
  assert.ok(!existsSync(join(h.env.ANTIBODY_HOME, 'state', 'auto-update.json')));
  h.done();
});

test('neither command changes the settings from inside a Claude session', () => {
  const h = install({ settings: { model: 'm' } });
  for (const c of [['auto-update', 'on'], ['auto-update', 'off'], ['permissions', '--apply']]) {
    const r = cli({ ...h.env, CLAUDECODE: '1' }, ...c);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`Nothing changed[\\s\\S]*in your own terminal:\\n  node ".*" ${c.join(' ')}`));
  }
  assert.equal(cli({ ...h.env, CLAUDECODE: '1' }, 'permissions').code, 0, 'looking is fine');
  assert.deepEqual(h.read(), { model: 'm' });
  assert.equal(h.backups(), 0);
  h.done();
});

test('off takes out the variable antibody added also when auto-update was already turned off some other way', () => {
  const h = install({ settings: {} });
  cli(h.env, 'auto-update', 'on');
  const s = h.read();
  s.extraKnownMarketplaces.antibody.autoUpdate = false;
  h.put(h.file, s);
  assert.doesNotMatch(cli(h.env, 'auto-update', 'off').out, /Nothing changed/);
  assert.equal(h.read().env, undefined);
  assert.match(cli(h.env, 'auto-update', 'off').out, /off for antibody already\. Nothing changed/);
  h.done();
  const zero = install({ settings: { env: { FORCE_AUTOUPDATE_PLUGINS: '0' } } });
  for (const c of ['on', 'off']) cli(zero.env, 'auto-update', c);
  assert.equal(zero.read().env.FORCE_AUTOUPDATE_PLUGINS, '0', 'their own value stays');
  zero.done();
});

test('the settings stay as private as they were', { skip: process.platform === 'win32' && 'Windows has no file modes' }, () => {
  const h = install({ settings: { env: { KEY: 'x' } } });
  for (const mode of [0o600, 0o644]) {
    chmodSync(h.file, mode);
    cli(h.env, 'auto-update', mode === 0o600 ? 'on' : 'off');
    assert.equal(statSync(h.file).mode & 0o777, mode);
  }
  h.done();
  const fresh = install();
  cli(fresh.env, 'auto-update', 'on');
  assert.equal(statSync(fresh.file).mode & 0o777, 0o600);
  fresh.done();
});

test('settings kept elsewhere behind a link: the real file is changed, the link stays, the backup is a copy', (t) => {
  const h = install();
  const real = join(h.dir, 'dotfiles.json');
  writeFileSync(real, '{"model":"m"}');
  try { symlinkSync(real, h.file); } catch { h.done(); t.skip('this account may not make links'); return; }
  assert.equal(cli(h.env, 'auto-update', 'on').code, 0);
  assert.ok(lstatSync(h.file).isSymbolicLink());
  const now = JSON.parse(readFileSync(real, 'utf8'));
  assert.equal(now.model, 'm');
  assert.equal(now.extraKnownMarketplaces.antibody.autoUpdate, true);
  const backup = join(h.env.CLAUDE_CONFIG_DIR, readdirSync(h.env.CLAUDE_CONFIG_DIR).find((f) => f.startsWith('settings.json.antibody-backup')));
  assert.ok(!lstatSync(backup).isSymbolicLink());
  assert.equal(readFileSync(backup, 'utf8'), '{"model":"m"}');
  h.done();
});

test('whether it is on: the person\'s settings, else what /plugin wrote, else off; and a variable can turn it off', (t) => {
  const names = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_PLUGIN_CACHE_DIR', 'DISABLE_UPDATES', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'FORCE_AUTOUPDATE_PLUGINS', 'CLAUDE_CODE_ENTRYPOINT'];
  const before = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of names) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; });
  const toggled = (autoUpdate) => ({ source: SOURCE, autoUpdate });
  for (const [want, opts, env = {}] of [
    ['unset', { known: null }], ['unset', {}], ['unset', { settings: entry(undefined) }],
    ['on', { settings: entry(true) }], ['on', { known: toggled(true) }], ['on', { settings: entry(undefined), known: toggled(true) }],
    ['off', { settings: entry(false), known: toggled(true) }], ['on', { settings: entry(true), known: toggled(false) }], ['off', { known: toggled(false) }],
    ['unset', { settings: '{ half', known: '[1' }], ['unset', { settings: 'null', known: '"x"' }], ['unset', { settings: entry('yes') }], ['unset', { settings: { extraKnownMarketplaces: 'x' } }],
    ...['DISABLE_UPDATES', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].flatMap((k) => [
      ['off', { settings: entry(true) }, { [k]: '1' }], ['on', { settings: entry(true) }, { [k]: '1', FORCE_AUTOUPDATE_PLUGINS: '1' }], ['off', { settings: { ...entry(true), env: { [k]: '1' } } }],
    ]),
    ['off', { settings: entry(true) }, { DISABLE_UPDATES: '1', FORCE_AUTOUPDATE_PLUGINS: '0' }],
    // In the desktop app: still off until the command adds what the app needs, unless the person chose off.
    ['unset', {}, DESKTOP], ['unset', { known: toggled(true) }, DESKTOP], ['on', { settings: { ...entry(true), env: FORCED } }, DESKTOP],
    ['off', { settings: entry(false) }, DESKTOP], ['off', { settings: { ...entry(true), env: { DISABLE_AUTOUPDATER: '1' } } }, DESKTOP], ['off', { settings: entry(true) }, { ...DESKTOP, DISABLE_UPDATES: '1' }],
  ]) {
    const h = install(opts);
    for (const k of names) delete process.env[k];
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: h.env.CLAUDE_CONFIG_DIR }, env);
    assert.equal(autoUpdate(), want, JSON.stringify([opts, env]));
    h.done();
  }
});

test('a newer release while it is off: the command that turns it on comes first; someone who turned it off gets the two by hand', () => {
  const h = install();
  h.setState({});
  const unset = h.says();
  assert.match(unset, /^antibody 99\.0\.0 is out \(you have /);
  assert.ok(unset.search(TURN_ON) > 0 && unset.search(TURN_ON) < unset.search(BY_HAND), unset);
  assert.match(unset, /in your own terminal:\n  node/);
  assert.match(unset, /one can run before you have read what changed/);
  h.done();
  for (const [opts, env] of [[{ settings: entry(false) }], [{ known: { source: SOURCE, autoUpdate: false } }], [{ settings: entry(true) }, { DISABLE_AUTOUPDATER: '1' }]]) {
    const no = install(opts);
    no.setState({});
    const text = no.says(env);
    assert.match(text, /^antibody 99\.0\.0 is out \(you have /);
    assert.match(text, BY_HAND);
    assert.doesNotMatch(text, /auto-update/i, 'it is not suggested again');
    no.done();
  }
});

test('a newer release while it is on is told only once auto-update had a week and did not bring it', () => {
  const h = install({ settings: entry(true) });
  h.setState({});
  assert.equal(h.says(), '');
  assert.equal(h.state().toldAt, undefined, 'and the week is not used up');
  const behind = (since, again, have = VERSION) => h.setState({ behind: { have, since: ago(since), ...(again ? { again: ago(again) } : {}) } });
  behind(6.9 * DAY, 5 * DAY);
  assert.equal(h.says(), '');
  behind(10 * DAY);
  assert.equal(h.says(), '', 'the first start after some time away: auto-update works after a start');
  assert.equal(h.says(), '', 'nor in the minutes after it');
  behind(10 * DAY, 9 * DAY, '0.0.1');
  assert.equal(h.says(), '', 'it brought one since, so the count starts again');
  behind(8.5 * DAY, 7 * DAY);
  const text = h.says();
  assert.match(text, /^antibody 99\.0\.0 is out \(you have .*in 8 days, so auto-update doesn't seem to be working/);
  assert.match(text, BY_HAND);
  assert.doesNotMatch(text, TURN_ON);
  assert.equal(h.says(), '', 'once a week');
  assert.match(cli(h.env, 'doctor').out, /WARN  auto-update is on for antibody, but nothing newer has arrived in 8 days/);
  // Turned off and on again: what came before says nothing about it.
  h.put(h.file, entry(undefined));
  h.says();
  assert.equal(h.state().behind, undefined);
  h.done();
});

test('a machine nobody sits at gets no notice, and doctor can still tell that auto-update does not work', () => {
  const h = install({ settings: entry(true) });
  cli(h.env, 'init', '--unattended');
  h.setState({});
  assert.equal(h.says(), '');
  assert.equal(h.state().behind?.have, VERSION);
  h.setState({ behind: { have: VERSION, since: ago(30 * DAY), again: ago(29 * DAY) } });
  assert.equal(h.says(), '');
  assert.match(cli(h.env, 'doctor').out, /WARN  auto-update is on for antibody, but nothing newer has arrived in 30 days/);
  h.done();
});

test('files that cannot be read cost a session start nothing', () => {
  const h = install({ settings: '{ half', known: '{ half' });
  h.setState({});
  assert.match(h.says(), /99\.0\.0 is out/);
  assert.equal(readFileSync(h.file, 'utf8'), '{ half');
  h.done();
});

test('doctor and init say how it stands', () => {
  for (const [opts, doctor, offered, env] of [
    [{}, /note  auto-update is off for antibody, as it is until you turn it on.*auto-update on/, true],
    [{ settings: entry(true) }, /ok    auto-update is on for antibody/, false],
    [{ settings: entry(false) }, /note  auto-update is off for antibody \(you turned it off\)/, false],
    [{ settings: entry(true) }, /note  auto-update is off for antibody \(DISABLE_UPDATES is set\)/, false, { DISABLE_UPDATES: '1' }],
  ]) {
    const h = install(opts);
    assert.match(cli({ ...h.env, ...env }, 'doctor').out, doctor);
    assert.equal(TURN_ON.test(cli({ ...h.env, ...env }, 'init').out), offered);
    if (env) assert.match(cli({ ...h.env, ...env }, 'auto-update', 'on').out, /But DISABLE_UPDATES is set/);
    h.done();
  }
});

test('a session is kept from it as from permissions --apply', () => {
  const h = install();
  for (const command of ['antibody permissions --apply', 'antibody auto-update on', 'antibody auto-update off']) {
    assert.equal(pre(h, 'Bash', { command })?.permissionDecision, 'ask', command);
    assert.equal(pre(h, 'Bash', { command }, { permission_mode: 'bypassPermissions' })?.permissionDecision, 'deny', command);
  }
  const setup = readFileSync(join(ROOT, 'commands', 'setup.md'), 'utf8').split('\n');
  for (const c of ['`auto-update on`', '`permissions --apply`']) assert.ok(setup.some((l) => l.includes(c) && /yourself, even if asked/.test(l)), c);
  h.done();
});
