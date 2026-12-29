// What setup used to need `permissions --apply` for: the learned rules at a session start, and a note
// that needs no approval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOOK, ROOT, addRule, call, cli, events, hook, pre, tempHome } from './helpers.mjs';
import { LEARNED_LEAD } from '../lib/lessons.mjs';
import { MAX_BYTES, offLimits } from '../lib/local-files.mjs';

const RULES = '# Learned rules\n\nShort rules.\n\n- List a folder before naming files in it. (AB-0012, 2026-12-07)\n';

// An install with nothing to tell the person, unless `asks`.
function install({ rules = RULES, asks = false } = {}) {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1' };
  assert.equal(cli(env, 'init', '--packs', '').code, 0);
  if (!asks) for (const c of [['share', '--off'], ['review', '--auto', 'off']]) cli(env, ...c);
  if (rules) writeFileSync(join(env.ANTIBODY_HOME, 'learned.md'), rules);
  const work = join(h.dir, 'work', 'deep');
  mkdirSync(work, { recursive: true });
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  return { ...h, env, work, claudeMd: (text) => writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), text) };
}
function start(env, extra = {}) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: '/repo', ...extra }), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}
const given = (env, extra) => start(env, extra)?.hookSpecificOutput.additionalContext ?? null;

test('with no import, a session gets the learned rules at its start and after a compaction or a clear', () => {
  const h = install();
  for (const source of ['startup', 'compact', 'clear']) {
    const o = start(h.env, { source });
    assert.deepEqual(o, { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${LEARNED_LEAD}\n${RULES.trim()}` } }, source);
  }
  assert.equal(start(h.env, { source: 'resume' }), null, 'a resumed session has them already');
  const log = events(h.env, { all: true });
  assert.deepEqual(log.filter((e) => e.kind === 'said').map((e) => [e.what, e.chars]), Array(3).fill(['learned', LEARNED_LEAD.length + 1 + RULES.trim().length]));
  assert.ok(log.filter((e) => e.kind === 'session').every((e) => e.learned === RULES.length));
  h.done();
});

test('the learned rules stay apart from a notice for the person, and come on an unattended machine too', () => {
  const h = install({ asks: true });
  const o = start(h.env);
  assert.doesNotMatch(o.systemMessage, /List a folder/);
  const [rules, notice, ...more] = o.hookSpecificOutput.additionalContext.split('\n\nantibody notice for the person');
  assert.equal(rules, `${LEARNED_LEAD}\n${RULES.trim()}`);
  assert.match(notice, /word for word at the end of your first reply/);
  assert.doesNotMatch(notice, /List a folder/);
  assert.deepEqual(more, []);
  cli(h.env, 'init', '--unattended');
  assert.equal(given(h.env), rules);
  h.done();
});

test('a file with no lesson in it is not worth a word', () => {
  const h = install({ rules: null });
  assert.equal(start(h.env), null, 'as init writes it');
  writeFileSync(join(h.env.ANTIBODY_HOME, 'learned.md'), '');
  assert.equal(start(h.env), null);
  assert.ok(events(h.env, { all: true }).filter((e) => e.kind === 'session').every((e) => e.learned === 0), 'and none of it was loaded');
  h.done();
});

test('the rules never load twice: whatever CLAUDE.md imports them, the hook says nothing', () => {
  const h = install();
  const learned = join(h.env.ANTIBODY_HOME, 'learned.md').replace(/\\/g, '/');
  const silent = (why, cwd = h.work) => { for (const source of ['startup', 'compact', 'clear']) assert.equal(given(h.env, { source, cwd }), null, why); };
  h.claudeMd(`# Mine\n\n@${learned}\n`);
  silent('its own line');
  h.claudeMd(`Rules are in @${learned} for all projects.\n`);
  silent('inside a sentence');
  h.claudeMd('@more.md\n');
  writeFileSync(join(h.env.CLAUDE_CONFIG_DIR, 'more.md'), '@../antibody/learned.md\n');
  silent('through another file, by a relative path');
  h.claudeMd('nothing here\n');
  writeFileSync(join(h.dir, 'work', 'CLAUDE.md'), `@${learned}\n`);
  silent('a project above the working folder');
  assert.ok(given(h.env, { cwd: h.dir }), 'but not outside that project');
  h.done();
  const applied = install();
  assert.equal(cli(applied.env, 'permissions', '--apply').code, 0);
  assert.equal(given(applied.env), null, 'the line permissions --apply adds');
  applied.done();
});

test('text that only looks like the import does not count, since nothing loads through it', () => {
  const h = install();
  const learned = join(h.env.ANTIBODY_HOME, 'learned.md').replace(/\\/g, '/');
  for (const text of [`\`@${learned}\`\n`, `\`\`\`\n@${learned}\n\`\`\`\n`, `<!-- @${learned} -->\n`, `me@${learned}\n`, '@/somewhere/else/antibody/learned.md\n', '@CLAUDE.md\n']) {
    h.claudeMd(text);
    assert.match(given(h.env) ?? '', /List a folder/, text);
  }
  h.done();
});

// Every path the hook gives to the file system, by a stand-in for node:fs that lists them.
function touched(h, extra) {
  const spy = join(h.dir, 'spy.mjs');
  const log = join(h.dir, 'touched.log');
  writeFileSync(log, '');
  writeFileSync(spy, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const write = fs.appendFileSync;
let busy = false;
const watch = (o, k) => { const real = o[k]; o[k] = Object.assign((p, ...a) => { if (!busy && typeof p === 'string') { busy = true; write(${JSON.stringify(log)}, p + '\\n'); busy = false; } return real(p, ...a); }, real); };
for (const k of ['openSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync', 'readlinkSync', 'realpathSync', 'readdirSync', 'accessSync']) watch(fs, k);
watch(fs.realpathSync, 'native');
syncBuiltinESMExports();
`);
  const text = given({ ...h.env, NODE_OPTIONS: `--import ${pathToFileURL(spy).href}` }, extra);
  return { text, paths: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

test('an import that leads to a share or a device is never opened, however it is written', () => {
  const h = install();
  const names = ['//far-host/share/x.md', '\\\\far-host\\share\\x.md', '/\\far-host/share/x.md', '\\/far-host\\share\\x.md', '//?/UNC/far-host/share/x.md', '\\\\?\\UNC\\far-host\\share\\x.md', '//./pipe/far-host', '\\\\.\\pipe\\far-host', '\\??\\UNC\\far-host\\x.md', '//far-host/share/antibody/learned.md', '\\\\far-host\\antibody\\learned.md'];
  writeFileSync(join(h.work, 'CLAUDE.md'), names.map((n) => `@${n}\n`).join(''));
  const { text, paths } = touched(h, { cwd: h.work });
  assert.match(text ?? '', /List a folder/, 'so the hook gives the rules itself');
  assert.ok(paths.some((p) => /[\\/]deep[\\/]CLAUDE\.md$/.test(p)), 'the file that names them was read');
  assert.deepEqual(paths.filter((p) => p.includes('far-host')), []);
  h.done();
});

test('a link that leads to a share is read as a link and not followed; one that stays here is followed', { skip: process.platform === 'win32' && 'links need a privilege there' }, () => {
  const h = install();
  symlinkSync('//far-host/share', join(h.work, 'dir'));
  symlinkSync('\\\\far-host\\share\\more.md', join(h.work, 'file.md'));
  writeFileSync(join(h.work, 'CLAUDE.md'), '@dir/learned.md\n@dir/more.md\n@file.md\n');
  const { text, paths } = touched(h, { cwd: h.work });
  assert.match(text ?? '', /List a folder/);
  assert.ok(['/deep/dir', '/deep/file.md'].every((end) => paths.some((p) => p.endsWith(end))), 'each link was looked at');
  assert.deepEqual(paths.filter((p) => /far-host|deep\/dir\//.test(p)), []);
  writeFileSync(join(h.dir, 'mine.md'), `@${join(h.env.ANTIBODY_HOME, 'learned.md')}\n`);
  symlinkSync('../../mine.md', join(h.work, 'here.md'));
  writeFileSync(join(h.work, 'CLAUDE.md'), '@here.md\n');
  assert.equal(given(h.env, { cwd: h.work }), null);
  h.done();
});

test('in a session whose folder is on a share, no import is followed', () => {
  const h = install();
  // To Linux and macOS a second slash means nothing, so the file is really there.
  writeFileSync(join(h.work, 'CLAUDE.md'), `@${join(h.env.ANTIBODY_HOME, 'learned.md')}\n`);
  assert.match(given(h.env, { cwd: process.platform === 'win32' ? '\\\\localhost\\none\\work' : `/${h.work}` }) ?? '', /List a folder/);
  h.done();
});

test('a share and a device are told by the text of a path', () => {
  for (const p of ['//h/s', '\\\\h\\s', '/\\h', '\\/h', '\\\\?\\C:\\x', '//./COM1', '\\??\\C:\\x']) for (const os of ['win32', 'linux']) assert.equal(offLimits(p, os), true, `${p} on ${os}`);
  for (const p of ['C:\\x\\NUL', 'C:/x/con.md', 'com1', 'x/aux/y.md', 'LPT1:']) assert.deepEqual([offLimits(p, 'win32'), offLimits(p, 'linux')], [true, false], p);
  for (const p of ['C:\\x\\y.md', '/home/u/x.md', 'docs/console.md', '../x.md', 'C:/x//y.md', 'com10.md']) assert.equal(offLimits(p, 'win32'), false, p);
});

test('an import that is no plain file of a sensible size ends the search there, without a wait', { skip: process.platform === 'win32' && 'no fifo there' }, () => {
  const h = install();
  assert.equal(spawnSync('mkfifo', [join(h.work, 'pipe.md')]).status, 0);
  const learned = `@${join(h.env.ANTIBODY_HOME, 'learned.md')}\n`;
  writeFileSync(join(h.work, 'big.md'), learned + 'x'.repeat(MAX_BYTES));
  for (const to of ['pipe.md', 'big.md', '/dev/zero', '/dev/tty', '/proc/kmsg']) {
    writeFileSync(join(h.work, 'CLAUDE.md'), `@${to}\n`);
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: h.work }), env: h.env, encoding: 'utf8', timeout: 5000 });
    assert.equal(r.signal, null, `${to} held the session up`);
    assert.match(r.stdout, /List a folder/, to);
  }
  writeFileSync(join(h.work, 'big.md'), learned);
  writeFileSync(join(h.work, 'CLAUDE.md'), '@big.md\n');
  assert.equal(given(h.env, { cwd: h.work }), null, 'the same file, small');
  h.done();
});

test('a project with imports without end costs a session start a bounded look', () => {
  const h = install();
  for (let i = 0; i < 400; i++) writeFileSync(join(h.work, `f${i}.md`), `@f${i + 1}.md\n`);
  writeFileSync(join(h.work, 'CLAUDE.md'), Array.from({ length: 400 }, (_, i) => `@f${i}.md @none${i}.md\n`).join(''));
  const { text, paths } = touched(h, { cwd: h.work });
  assert.match(text ?? '', /List a folder/);
  const looked = new Set(paths.filter((p) => /[\\/](?:f|none)\d+\.md$/.test(p)));
  assert.ok(looked.size > 20 && looked.size <= 200, `${looked.size} files`);
  // Comments that never close: searched for their end one by one, this took minutes.
  writeFileSync(join(h.work, 'CLAUDE.md'), '<!--'.repeat(MAX_BYTES / 4 - 1));
  const begun = Date.now();
  assert.match(given(h.env, { cwd: h.work }) ?? '', /List a folder/);
  assert.ok(Date.now() - begun < 3000);
  h.done();
});

test('with a config folder that is not ~/.claude, permissions --apply writes a path Claude Code can follow', () => {
  const h = install();
  const env = { ...h.env, ANTIBODY_HOME: '' };
  assert.equal(cli(env, 'init', '--packs', '').code, 0);
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'antibody', 'learned.md'), RULES);
  assert.equal(cli(env, 'permissions', '--apply').code, 0);
  const md = readFileSync(join(env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), 'utf8').trim();
  assert.equal(md, `@${env.CLAUDE_CONFIG_DIR.replace(/\\/g, '/')}/antibody/learned.md`);
  cli(env, 'share', '--off');
  assert.equal(given(env), null);
  h.done();
});

test('permissions --apply writes a path that holds a space the way Claude Code reads one', () => {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_NO_UPDATE_CHECK: '1', ANTIBODY_HOME: '', CLAUDE_CONFIG_DIR: join(h.dir, 'my config dir') };
  assert.equal(cli(env, 'init', '--packs', '').code, 0);
  for (const c of [['share', '--off'], ['review', '--auto', 'off']]) cli(env, ...c);
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'antibody', 'learned.md'), RULES);
  assert.equal(cli(env, 'permissions', '--apply').code, 0);
  assert.match(readFileSync(join(env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), 'utf8'), /^@.*\/my\\ config\\ dir\/antibody\/learned\.md\n$/);
  assert.equal(given(env), null, 'so the import counts, and the rules load once');
  assert.doesNotMatch(cli(env, 'permissions').out, /learned\.md/, 'and is not added again');
  h.done();
});

test('the hook never writes to settings.json or CLAUDE.md, and doctor says how the rules load', () => {
  const h = install();
  start(h.env);
  pre(h, 'Bash', { command: 'antibody note "x"' });
  for (const f of ['settings.json', 'CLAUDE.md']) assert.ok(!existsSync(join(h.env.CLAUDE_CONFIG_DIR, f)), f);
  assert.match(cli(h.env, 'doctor').out, /ok    1 learned rule\(s\), loaded by the hook at each session start; a plain antibody note needs no approval/);
  cli(h.env, 'permissions', '--apply');
  assert.match(cli(h.env, 'doctor').out, /ok    1 learned rule\(s\), loaded by your CLAUDE\.md/);
  h.done();
});

const FULL = `node "${join(ROOT, 'bin', 'antibody.mjs').replace(/\\/g, '/')}"`;
const decide = (h, tool, input, extra) => pre(h, tool, typeof input === 'string' ? { command: input } : input, extra)?.permissionDecision;

test('a plain note is approved, by either name, in both shells and every mode', () => {
  const h = install();
  for (const tool of ['Bash', 'PowerShell']) {
    for (const cli of ['antibody', FULL]) {
      for (const args of [
        'emy7xppdb4b39 "drop --fast"', 'emy7xppdb4b39 --type test "a red test (vitest), as expected"', '--type intended emy7xppdb4b39 "checking it isn\'t there"',
        '--rule core.stdin-hang \'it had a file\'', 'emy7xppdb4b39 plain words', '"café: use é, not e"', 'x  "two spaces" ',
      ]) assert.equal(decide(h, tool, `${cli} note ${args}`), 'allow', `${tool}: ${cli} note ${args}`);
    }
  }
  for (const permission_mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) assert.equal(decide(h, 'Bash', 'antibody note "x"', { permission_mode }), 'allow', permission_mode);
  assert.equal(decide(h, 'Bash', { command: 'antibody note "x"', description: 'Answer a failure', timeout: 5000, run_in_background: false }), 'allow');
  assert.ok(!events(h.env, { all: true }).some((e) => e.what === 'allow'), 'an approval says nothing, so nothing is logged as said');
  h.done();
});

test('anything more than a plain note is never approved', () => {
  const h = install();
  const both = [
    // more than one command
    'antibody note "x"; id', 'antibody note "x" && id', 'antibody note "x" || id', 'antibody note "x" | tee f', 'antibody note "x" & id', 'antibody note "x" &', 'antibody note "x"\nid', 'antibody note "x"\r\nid', 'antibody note x\n', 'id; antibody note "x"', 'id\nantibody note "x"', 'cd /tmp && antibody note "x"',
    // redirects
    'antibody note "x" > ~/.bashrc', 'antibody note "x" >> f', 'antibody note "x" 2>f', 'antibody note "x" < f', 'antibody note "x" <<< y', 'antibody note "x" <<EOF\ny\nEOF',
    // expansions, bare and inside double quotes
    'antibody note $(id)', 'antibody note "$(id)"', 'antibody note `id`', 'antibody note "`id`"', 'antibody note $HOME', 'antibody note "$HOME"', 'antibody note "${HOME}"', 'antibody note "$((1+1))"', 'antibody note "$env:PATH"', "antibody note $'x'", 'antibody note <(id)', 'antibody note >(id)', 'antibody note "%PATH%"', 'antibody note "a !! b"', 'antibody note ~', 'antibody note *', 'antibody note {a,b}', 'antibody note =ls', 'antibody note [a]',
    // the same characters as text: refused too, since cmd.exe or a curly quote can bring them to life
    'antibody note "a; b"', 'antibody note "a&calc"', 'antibody note "a | b"', 'antibody note "a > b"', 'antibody note "a\nb"', "antibody note 'a&b'", "antibody note 'a\nb'", 'antibody note "x\u201d (calc) \u201cy"', "antibody note 'x\u2019 (calc) \u2018y'", 'antibody note "a\u2028b"', 'antibody note "a\u0000b"',
    // PowerShell syntax in an argument
    'antibody note (calc)', 'antibody note @(calc)', 'antibody note {calc}', 'antibody note @x', 'antibody note --% x', 'antibody note a,b', 'antibody note x #y',
    // quoting that doesn't close, or that escapes
    'antibody note "x', "antibody note 'x", 'antibody note "x\\" y"', 'antibody note \\$x', 'antibody note "a"b"c', 'antibody note "a""b"', 'antibody note a"b"',
    // another program, command or prefix
    'FOO=1 antibody note "x"', 'env antibody note "x"', 'sudo antibody note "x"', 'timeout 5 antibody note "x"', './antibody note "x"', '/tmp/antibody note "x"', 'antibody.cmd note "x"', '"antibody" note "x"', ' antibody note "x"', 'antibody\tnote "x"', '& antibody note "x"', 'xantibody note "x"', 'antibody-x note "x"',
    'antibody', 'antibody note', 'antibody notes "x"', 'antibody share --off', 'antibody apply 2026-11-05 2 --dry-run', 'antibody permissions --apply', 'antibody --x note "y"', 'echo antibody note "x"', 'echo "antibody note x"',
    'node "/tmp/bin/antibody.mjs" note "x"', `${FULL.replace(/"/g, '')} note "x"`, `${FULL.replace('node ', 'node -r /tmp/x.js ')} note "x"`, `${FULL.replace('node ', '/tmp/node ')} note "x"`, `${FULL} "note" "x"`, `NODE_OPTIONS=-r/tmp/x ${FULL} note "x"`, `${FULL} report`,
  ];
  for (const tool of ['Bash', 'PowerShell']) for (const command of both) assert.notEqual(decide(h, tool, command), 'allow', `${tool}: ${JSON.stringify(command)}`);
  const note = 'antibody note "x"';
  for (const more of [{ dangerouslyDisableSandbox: true }, { run_in_background: true }, { somethingNew: 'x' }]) assert.notEqual(decide(h, 'Bash', { command: note, ...more }), 'allow', JSON.stringify(more));
  assert.notEqual(decide(h, 'mcp__shell__run', note), 'allow', 'only the two shells');
  assert.notEqual(decide(h, 'Bash', { command: [note] }), 'allow');
  h.done();
});

test('a rule that refuses, asks or rewrites has the last word on a note', () => {
  const rule = (id, action, more = {}) => ({ id, action, match: { name: 'antibody', raw: 'secret' }, message: 'Not that.', cases: { fire: ['antibody note "secret"'], pass: ['antibody note "x"'] }, ...more });
  for (const [action, permission_mode, want] of [['deny', 'default', 'deny'], ['ask', 'default', 'ask'], ['ask', 'auto', undefined], ['ask', 'bypassPermissions', 'deny'], ['warn', 'default', 'allow']]) {
    const h = install();
    addRule(h, rule(`my.${action}`, action));
    assert.equal(decide(h, 'Bash', 'antibody note "secret"', { permission_mode }), want, `${action} in ${permission_mode}`);
    assert.equal(decide(h, 'Bash', 'antibody note "x"', { permission_mode }), 'allow', 'a note the rule passes');
    h.done();
  }
  const h = install();
  addRule(h, { id: 'my.rewrite', action: 'rewrite', match: { name: 'antibody', hasFlag: '--kind' }, rewrite: { renameFlag: { from: '--kind', to: '--type' } }, message: 'It is --type.', cases: { fire: [{ command: 'antibody note --kind test "x"', to: 'antibody note --type test "x"' }], pass: ['antibody note "x"'] } });
  const res = pre(h, 'Bash', { command: 'antibody note --kind test "x"' });
  assert.equal(res.updatedInput.command, 'antibody note --type test "x"');
  assert.equal(res.permissionDecision, undefined);
  h.done();
});

test('a plugin folder whose name the shell would read is not approved by its full path', () => {
  const h = install();
  const root = join(h.dir, 'a$HOME');
  for (const f of ['.claude-plugin', 'hooks', 'lib', 'bin', 'packs', 'package.json']) cpSync(join(ROOT, f), join(root, f), { recursive: true });
  const env = { ...h.env, CLAUDE_PLUGIN_ROOT: root };
  const ask = (command) => hook(env, { hook_event_name: 'PreToolUse', ...call('Bash', { command }) })?.permissionDecision;
  assert.notEqual(ask(`node "${root.replace(/\\/g, '/')}/bin/antibody.mjs" note "x"`), 'allow');
  assert.equal(ask('antibody note "x"'), 'allow');
  h.done();
});
