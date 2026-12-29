import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { call, cli, hook, tempHome } from './helpers.mjs';

test('init, doctor and test on a fresh install', () => {
  const h = tempHome();
  const init = cli(h.env, 'init', '--packs', 'git-bash-windows,windows-orphans');
  assert.equal(init.code, 0, init.err);
  assert.match(init.out, /packs: core, git-bash-windows, windows-orphans\)/);
  assert.match(init.out, /Nothing else to do[\s\S]*Optional[\s\S]*^  node ".*antibody\.mjs" permissions --apply$/m, 'the one optional command for the person, on its own line');
  assert.match(init.out, /settings\.json and ~\/\.claude\/CLAUDE\.md/, 'says what that command changes');
  assert.doesNotMatch(init.out, /"deny"/, 'no JSON block: permissions lists the entries');
  assert.doesNotMatch(init.out, /&&/, 'nothing that breaks in Windows PowerShell 5.1');
  assert.ok(init.out.trimEnd().split('\n').length <= 10, `init stays short:\n${init.out}`);
  const doc = cli(h.env, 'doctor');
  assert.equal(doc.code, 0, doc.out + doc.err);
  const t = cli(h.env, 'test');
  assert.equal(t.code, 0, t.out);
  assert.match(t.out, /0 failing/);
  h.done();
});

test('permissions: lists missing entries, --apply backs up and adds only those', () => {
  const h = tempHome();
  cli(h.env, 'init');
  assert.doesNotMatch(cli(h.env, 'init').out, /Bash\(node /, 'no version-pinned entry');
  const dir = h.env.CLAUDE_CONFIG_DIR;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const pinned = 'Bash(node "C:/u/.claude/plugins/cache/antibody/antibody/0.2.0/bin/antibody.mjs" *)';
  writeFileSync(file, JSON.stringify({ model: 'm', permissions: { allow: ['Bash(ls *)', 'Bash(antibody *)', pinned], deny: ['Edit(~/.claude/settings.json)'] } }));
  const dry = cli(h.env, 'permissions');
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /\+ allow Edit\(.*issues/);
  assert.doesNotMatch(dry.out, /\+ allow Bash\(antibody/);
  assert.match(dry.out, /- Bash\(node /, 'points out the stale entry');
  assert.match(dry.out, /Nothing changed/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).permissions.allow.length, 3);
  const app = cli(h.env, 'permissions', '--apply');
  assert.equal(app.code, 0, app.err);
  assert.match(app.out, /Backed up to/);
  const j = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(j.model, 'm');
  assert.deepEqual(j.permissions.allow.slice(0, 3), ['Bash(ls *)', 'Bash(antibody *)', pinned], 'keeps existing entries in place');
  assert.equal(j.permissions.allow.length, 7);
  assert.equal(j.permissions.deny.length, 4);
  assert.equal(j.permissions.deny.filter((e) => e === 'Edit(~/.claude/settings.json)').length, 1);
  assert.match(cli(h.env, 'permissions', '--apply').out, /already there/);
  writeFileSync(file, '{ not json');
  const bad = cli(h.env, 'permissions', '--apply');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /isn't valid JSON/);
  assert.equal(readFileSync(file, 'utf8'), '{ not json');
  h.done();
});

test('permissions --apply also adds the learned.md line to CLAUDE.md, once, after a backup', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const dir = h.env.CLAUDE_CONFIG_DIR;
  const md = join(dir, 'CLAUDE.md');
  mkdirSync(dir, { recursive: true });
  writeFileSync(md, '# Mine\n\nKeep this.');
  // The test's data folder sits outside its Claude folder, so the line names it in full.
  const line = `@${h.env.ANTIBODY_HOME.replace(/\\/g, '/')}/learned.md`;
  const dry = cli(h.env, 'permissions');
  assert.ok(dry.out.includes(`CLAUDE.md: ${line}`), dry.out);
  assert.equal(readFileSync(md, 'utf8'), '# Mine\n\nKeep this.', 'a dry run changes nothing');
  const app = cli(h.env, 'permissions', '--apply');
  assert.equal(app.code, 0, app.err);
  assert.equal(readFileSync(md, 'utf8'), `# Mine\n\nKeep this.\n\n${line}\n`);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('CLAUDE.md.antibody-backup-')), 'backed up first');
  const again = cli(h.env, 'permissions', '--apply');
  assert.match(again.out, /already there/);
  assert.doesNotMatch(again.out, /CLAUDE\.md/);
  assert.equal(readFileSync(md, 'utf8').match(/learned\.md/g).length, 1);
  // An import someone wrote by hand, with a full path, counts too.
  writeFileSync(md, '@C:/Users/me/.claude/antibody/learned.md\n');
  assert.doesNotMatch(cli(h.env, 'permissions').out, /CLAUDE\.md:/);
  h.done();
});

test('issues: add, fix, computed status, search', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const f = join(h.dir, 'issue.md');
  writeFileSync(f, '---\n{"title":"grep with no file hangs","when":{"kind":"stall","command":"^grep"}}\n---\n\n## What failed\ngrep waited on stdin.\n');
  const add = cli(h.env, 'issue', 'add', f);
  assert.match(add.out, /added AB-0001/);
  assert.match(cli(h.env, 'issue', 'add', f).err, /already has this title/);
  assert.match(cli(h.env, 'issues').out, /^open/m);
  cli(h.env, 'issue', 'fix', 'AB-0001', 'core.stdin-hang now refuses it');
  assert.match(cli(h.env, 'issues').out, /^watching/m);
  // A second fix restarts the watch: the review relies on it when it promotes a hint (commands/review.md, step 8).
  const stall = { id: 'x1', ts: new Date().toISOString(), kind: 'stall', session_id: 's1', tool: 'Bash', command: 'grep -n TODO' };
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify(stall) + '\n', { flag: 'a' });
  assert.match(cli(h.env, 'issues').out, /^recurring/m, 'the stall came after the first fix');
  // With no text the fix it holds is kept, quotes and all: that text is what a failure hands back.
  const exact = 'Name the file: `grep -E "a|b" C:\\tmp\\x`, it\'s never stdin.';
  cli(h.env, 'issue', 'fix', 'AB-0001', exact);
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ ...stall, id: 'x2', ts: new Date().toISOString() }) + '\n', { flag: 'a' });
  assert.match(cli(h.env, 'issues').out, /^recurring/m);
  assert.match(cli(h.env, 'issue', 'fix', 'AB-0001').out, /^AB-0001 fix kept; now watching for recurrence$/m);
  assert.match(cli(h.env, 'issues').out, /^watching/m, 'failures before the new fix no longer count against it');
  assert.equal(JSON.parse(cli(h.env, 'issue', 'show', 'AB-0001').out.split('---\n')[1]).fix, exact);
  // An issue that holds no fix has nothing to keep.
  writeFileSync(f, '---\n{"title":"another one","when":{"kind":"failure","command":"^twg"}}\n---\n\nbody\n');
  cli(h.env, 'issue', 'add', f);
  const none = cli(h.env, 'issue', 'fix', 'AB-0002');
  assert.notEqual(none.code, 0);
  assert.match(none.err, /Give the text\./);
  assert.equal(JSON.parse(cli(h.env, 'issue', 'show', 'AB-0002').out.split('---\n')[1]).fixedAt, undefined, 'and its watch does not start');
  assert.match(cli(h.env, 'search', 'stdin').out, /AB-0001/);
  h.done();
});

test('issue archive: clears the matcher, --project retires its rules', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const f = join(h.dir, 'issue.md');
  writeFileSync(f, '---\n{"title":"pnpm add rewrites workspace links","when":{"tool":"Bash","command":"^pnpm add"},"fix":"read the lockfile diff"}\n---\n');
  cli(h.env, 'issue', 'add', f);
  const r = join(h.dir, 'r.json');
  writeFileSync(r, JSON.stringify({ id: 'x.pnpm', issue: 'AB-0001', match: { name: 'pnpm', command: '\\badd(?![\\w-])' }, message: 'm', cases: { fire: ['pnpm add zod'], pass: ['pnpm install'] } }));
  assert.equal(cli(h.env, 'rule', 'add', r).code, 0);
  assert.match(cli(h.env, 'issue', 'archive', 'AB-0001').err, /Give the reason/);
  const out = cli(h.env, 'issue', 'archive', 'AB-0001', '--project', 'a the-portal version range, not a Claude failure');
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /archived as a project defect/);
  assert.match(out.out, /retired its rules: x\.pnpm/);
  assert.ok(!existsSync(join(h.env.ANTIBODY_HOME, 'issues', 'AB-0001.md')));
  const shown = cli(h.env, 'issue', 'show', 'AB-0001').out;
  assert.match(shown, /"cause": "project"/);
  assert.match(shown, /"whenWas"/);
  assert.match(cli(h.env, 'issues', '--all').out, /^project .*AB-0001/m);
  assert.match(cli(h.env, 'rules', '--state', 'retired').out, /x\.pnpm/);
  assert.match(cli(h.env, 'issue', 'fix', 'AB-0001', 'x').err, /archived by hand/);
  mkdirSync(join(h.env.ANTIBODY_HOME, 'guards'), { recursive: true });
  writeFileSync(join(h.dir, 'g.md'), '---\n{"title":"second"}\n---\n');
  cli(h.env, 'issue', 'add', join(h.dir, 'g.md'));
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'g.mjs'), "export default { id: 'g.one', issue: 'AB-0002', check: () => null };\n");
  assert.match(cli(h.env, 'issue', 'archive', 'AB-0002', '--project', 'x').out, /retired its rules: g\.one/);
  assert.equal(JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), 'utf8')).ruleState['g.one'], 'retired');
  h.done();
});

test('an archived issue that fails again is known to the report, listed RECURRING, and moved back by archive', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const dir = join(h.env.ANTIBODY_HOME, 'issues');
  mkdirSync(dir, { recursive: true });
  const fixedAt = new Date(Date.now() - 30 * 864e5).toISOString();
  writeFileSync(join(dir, 'AB-0001.md'), '---\n' + JSON.stringify({ id: 'AB-0001', title: 'get takes keys positionally', when: { tool: 'Bash', command: 'jira\\s+get\\b.*--id' }, fix: 'Keys are positional.', fixedAt }) + '\n---\n\nbody\n');
  assert.match(cli(h.env, 'archive').out, /archived 1 /);
  assert.ok(existsSync(join(dir, 'archive', 'AB-0001.md')));
  const failed = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'twg jira get --id MED-1' }), error: 'Exit code 2\nunknown flag --id' });
  assert.match(failed.additionalContext, /Known issue AB-0001/, 'the control: the hook hands back the archived issue\'s fix');
  const report = cli(h.env, 'report', '--days', '7').out;
  assert.match(report, /## Not covered by any issue \(0 events\)/, report);
  assert.match(report, /^- RECURRING AB-0001 get takes keys positionally \(1x this period, archived\): the fix did not hold; strengthen it$/m);
  const moved = cli(h.env, 'archive');
  assert.match(moved.out, /moved 1 back out of the archive/);
  assert.ok(existsSync(join(dir, 'AB-0001.md')) && !existsSync(join(dir, 'archive', 'AB-0001.md')));
  assert.match(cli(h.env, 'report', '--days', '7').out, /^- RECURRING AB-0001 get takes keys positionally \(1x this period\)/m, 'active again');

  // Archived by hand: it stays where it is and out of the report, whatever its status.
  writeFileSync(join(dir, 'AB-0002.md'), '---\n' + JSON.stringify({ id: 'AB-0002', title: 'pnpm add rewrites links', when: { tool: 'Bash', command: '^pnpm add' }, fix: 'x', fixedAt }) + '\n---\n\nbody\n');
  assert.equal(cli(h.env, 'issue', 'archive', 'AB-0002', '--project', 'the project pins it').code, 0);
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'pnpm add zod' }), error: 'Exit code 1\nERR_PNPM' });
  assert.match(cli(h.env, 'archive').out, /^archived 0 fixed, quiet issues \(search still reads them\)$/m);
  assert.ok(existsSync(join(dir, 'archive', 'AB-0002.md')) && !existsSync(join(dir, 'AB-0002.md')));
  assert.doesNotMatch(cli(h.env, 'report', '--days', '7').out.split('## Issues')[1], /AB-0002/);

  // A new issue with the title of one `archive` moved is that issue; one archived by hand is not.
  const titled = (title) => {
    const f = join(h.dir, 'new.md');
    writeFileSync(f, `---\n${JSON.stringify({ title })}\n---\n`);
    return cli(h.env, 'issue', 'add', f);
  };
  writeFileSync(join(dir, 'AB-0003.md'), '---\n' + JSON.stringify({ id: 'AB-0003', title: 'quiet one', fix: 'x', fixedAt }) + '\n---\n\nbody\n');
  assert.match(cli(h.env, 'archive').out, /archived 1 /);
  assert.match(titled('Quiet one').err, /AB-0003 already has this title/);
  assert.equal(titled('pnpm add rewrites links').code, 0);
  h.done();
});

test('rules: add starts in shadow, promote runs the cases, report shows hits', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const f = join(h.dir, 'twg.json');
  writeFileSync(f, JSON.stringify({ id: 'twg.get-positional', match: { name: 'twg', command: '\\bworkitem\\s+get(?![\\w-])', hasFlag: '--id' }, message: 'keys are positional', cases: { fire: ['twg jira workitem get --id MED-1'], pass: ['twg jira workitem get MED-1'] } }));
  const add = cli(h.env, 'rule', 'add', f);
  assert.equal(add.code, 0, add.err);
  assert.match(add.out, /\(shadow\)/);
  const out = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'twg jira workitem get --id MED-9' }) });
  assert.equal(out, null, 'a shadow rule does not act');
  hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'twg jira workitem get --id MED-10' }, { session_id: 'other' }) });
  hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'twg jira workitem get --id MED-11' }) });
  assert.match(cli(h.env, 'report').out, /twg\.get-positional \[shadow deny\] 3 hits in 2 sessions -> ready to promote/);
  assert.match(cli(h.env, 'rule', 'promote', 'twg.get-positional').out, /shadow -> enforce/);
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'twg jira workitem get --id MED-12' }) }).permissionDecision, 'deny');
  assert.match(cli(h.env, 'rule', 'demote', 'core.stdin-hang').out, /config\.json/);
  assert.equal(JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), 'utf8')).ruleState['core.stdin-hang'], 'shadow');
  writeFileSync(f.replace('twg', 'bad'), JSON.stringify({ id: 'bad.one', match: { name: 'ls' }, message: 'x', cases: { fire: ['pwd'], pass: ['ls'] } }));
  assert.match(cli(h.env, 'rule', 'add', f.replace('twg', 'bad')).err, /own cases fail/);
  h.done();
});

test('replay: a rule change shows up as changed verdicts against a snapshot', () => {
  const h = tempHome();
  cli(h.env, 'init');
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'twg bb pull-requests list --state OPEN' }), error: 'Exit code 1\nerror: unknown command list' });
  const snap = cli(h.env, 'snapshot').out.trim();
  mkdirSync(join(h.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'rules', 'bb.json'), JSON.stringify({ id: 'bb.no-list', state: 'enforce', match: { name: 'twg', command: '\\bpull-requests\\s+list\\b' }, message: 'use query', cases: { fire: ['twg bb pull-requests list'], pass: ['twg bb pull-requests query'] } }));
  const r = cli(h.env, 'replay', '--before', snap);
  assert.match(r.out, /CHANGED allow -> deny:bb\.no-list/);
  assert.match(r.out, /1 verdicts changed/);

  // A guard retired after the snapshot (its state lives in config.json): the before side keeps the
  // state the snapshot's own config had, so the change shows.
  cli(h.env, 'rule', 'retire', 'bb.no-list');
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'nolist.mjs'), "export default { id: 'local.nolist', check: (ctx) => (/pull-requests\\s+list/.test(ctx.command || '') ? 'use query' : null) };\n");
  const snap2 = cli(h.env, 'snapshot').out.trim();
  assert.match(cli(h.env, 'rule', 'retire', 'local.nolist').out, /config\.json ruleState/);
  const r2 = cli(h.env, 'replay', '--before', snap2);
  assert.match(r2.out, /CHANGED deny:local\.nolist -> allow/);
  assert.match(r2.out, /1 verdicts changed/);
  h.done();
});

test('the antibody shims run the CLI', () => {
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
  const sh = readFileSync(join(bin, 'antibody'), 'utf8');
  assert.ok(sh.startsWith('#!/bin/sh\n'), 'the sh shim keeps LF endings');
  const out = process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/c', join(bin, 'antibody.cmd'), 'help'], { encoding: 'utf8' })
    : execFileSync('sh', [join(bin, 'antibody'), 'help'], { encoding: 'utf8' });
  assert.match(out, /^antibody: learn from/);
});

test('the cmd shim runs the person\'s node, not one lying in the current folder, and leaves their shell as it was', () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'antibody.cmd');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l && !/^(?:@echo off|rem )/.test(l));
  assert.deepEqual(lines, ['setlocal', 'set "NoDefaultCurrentDirectoryInExePath=1"', 'node "%~dp0antibody.mjs" %*'], 'setlocal keeps the variable in, and node comes last so its exit code is the shim\'s');
  if (process.platform !== 'win32') return;
  const h = tempHome();
  writeFileSync(join(h.dir, 'node.cmd'), '@echo planted\r\n');
  writeFileSync(join(h.dir, 'run.cmd'), `@echo off\r\ncall "${file}" help\r\nset NoDefaultCurrentDirectoryInExePath\r\necho done\r\n`);
  const env = Object.fromEntries(Object.entries(h.env).filter(([k]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(k)));
  const r = spawnSync('cmd.exe', ['/d', '/c', join(h.dir, 'run.cmd')], { cwd: h.dir, env, encoding: 'utf8' });
  assert.match(r.stdout, /^antibody: learn from[\s\S]*done/);
  assert.doesNotMatch(r.stdout, /planted|InExePath=1/);
  h.done();
});

test('export strips local details and ships in shadow', () => {
  const h = tempHome();
  cli(h.env, 'init');
  mkdirSync(join(h.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'rules', 'a.json'), JSON.stringify({ id: 'x.a', state: 'enforce', issue: 'AB-0003', scope: { cwd: 'D:/src/secret-repo' }, match: { name: 'foo' }, message: 'm', cases: { fire: ['foo'], pass: ['bar'] } }));
  const out = JSON.parse(cli(h.env, 'export', 'x.a').out);
  assert.equal(out[0].state, 'shadow');
  assert.equal(out[0].issue, undefined);
  assert.equal(out[0].scope.cwd, undefined);
  assert.ok(existsSync(join(h.env.ANTIBODY_HOME, 'rules', 'a.json')));
  h.done();
});
