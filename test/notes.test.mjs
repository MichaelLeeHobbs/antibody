import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK, ROOT, call, cli, events, hook, tempHome } from './helpers.mjs';
import { notesByTarget, noteType, parseNote } from '../lib/events.mjs';

const stop = (env, extra = {}) => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'test-session', cwd: '/repo', ...extra }), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const fail = (env, command, error = 'Exit code 2\nerror: no such thing') => hook(env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command }), error });
const idIn = (text) => text.match(/event (e\w+)/)[1];

test('the note type comes from --type or from a test:/intended: prefix, and defaults to fix', () => {
  assert.deepEqual(parseNote('quote the glob'), { type: 'fix', text: 'quote the glob' });
  assert.deepEqual(parseNote('test: vitest found a real regression'), { type: 'test', text: 'vitest found a real regression' });
  assert.deepEqual(parseNote('Intended: probing for the file'), { type: 'intended', text: 'probing for the file' });
  assert.deepEqual(parseNote('intended'), { type: 'intended', text: 'intended' }, 'the bare word older stall prompts asked for');
  assert.equal(parseNote('testing showed the path was wrong').type, 'fix', 'only the word followed by a colon counts');
  assert.equal(parseNote('test run needs --run').type, 'fix');
  assert.deepEqual(parseNote('test: x', 'fix'), { type: 'fix', text: 'test: x' }, 'the flag wins');
  assert.equal(noteType({ text: 'test: old note' }), 'test', 'notes logged before types existed');
  assert.equal(noteType({ type: 'intended', text: 'whatever' }), 'intended');

  const h = tempHome();
  cli(h.env, 'init');
  const id = idIn(fail(h.env, 'pnpm test').additionalContext);
  assert.match(cli(h.env, 'note', id, '--type', 'test', 'expected red test').out, /as test/);
  assert.match(cli(h.env, 'note', '--type', 'intended', id, 'flag first').out, /as intended/);
  assert.match(cli(h.env, 'note', id, 'test:', 'from the prefix').out, /as test/);
  assert.match(cli(h.env, 'note', id, 'the real fix').out, /as fix/);
  assert.deepEqual(events(h.env).filter((e) => e.kind === 'note').map((e) => [e.type, e.text, e.after]), [
    ['test', 'expected red test', id], ['intended', 'flag first', id], ['test', 'from the prefix', id], ['fix', 'the real fix', id],
  ]);
  cli(h.env, 'note', id, '--type', 'fix', 'test: a step named test');
  assert.deepEqual([events(h.env).at(-1).type, events(h.env).at(-1).text], ['fix', 'test: a step named test'], 'with --type the text is kept as written');
  const bad = cli(h.env, 'note', id, '--type', 'oops', 'x');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /--type is one of fix, test, intended/);
  assert.equal(cli(h.env, 'note', id, 'x', '--type').code, 1, '--type with no value');
  h.done();
});

test('a note on a recovery also answers the failure it followed', () => {
  const map = notesByTarget([
    { id: 'f1', kind: 'failure' }, { id: 'r1', kind: 'recovery', after: 'f1' }, { id: 'n1', kind: 'note', after: 'r1', text: 'x' },
  ]);
  assert.deepEqual([...map.keys()].sort(), ['f1', 'r1']);
});

test('the failure prompt offers --type test|intended, and the recovery asks for the note right away', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const out = fail(h.env, 'twg jira get --id MED-1');
  assert.match(out.additionalContext, /Once you find what works/);
  assert.match(out.additionalContext, /--type test or --type intended/);
  const id = idIn(out.additionalContext);

  const rec = hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'twg jira get MED-1' }), tool_response: 'ok' });
  assert.match(rec.additionalContext, new RegExp(`that worked after event ${id} failed \\(\`twg jira get --id MED-1\`\\)`));
  assert.match(rec.additionalContext, new RegExp(`: antibody note ${id} "<what changed>"`));
  assert.match(out.additionalContext, new RegExp(`: antibody note ${id} "<the fix>"`));
  const ps = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('PowerShell', { command: 'Get-Thing -Bad' }), error: 'Exit code 1\nerror: bad' });
  assert.match(ps.additionalContext, /: node ".*antibody\.mjs" note e\w+ "<the fix>"/, 'PowerShell gets the full form');
  assert.match(rec.additionalContext, /--type test or --type intended/);
  assert.ok(events(h.env).some((e) => e.kind === 'recovery' && e.after === id));

  // Already noted: the recovery stays quiet.
  const id2 = idIn(fail(h.env, 'gh pr view --bad').additionalContext);
  cli(h.env, 'note', id2, 'drop --bad');
  assert.equal(hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'gh pr view 3' }), tool_response: 'ok' }), null);
  h.done();
});

test('a recovery follows only a failed shell call with a command, and a failed Read does not end the watch on an earlier shell failure', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const ok = (command) => hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command }), tool_response: 'ok' });
  const failRead = () => hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Read', { file_path: '/repo/nope.md' }), error: 'File does not exist.' });
  failRead();
  for (const c of ['FOO=1', '# a comment', '']) assert.equal(ok(c), null, `\`${c}\` is not the recovery of a failed Read`);
  const id = idIn(fail(h.env, 'twg jira get --id MED-1').additionalContext);
  failRead();
  assert.match(ok('twg jira get MED-1').additionalContext, new RegExp(`that worked after event ${id} failed`), 'the shell failure\'s watch outlived the failed Read');
  const failedNameless = idIn(fail(h.env, 'FOO=1').additionalContext);
  assert.equal(ok('BAR=2'), null, 'a failed shell call with no command name arms no watch');
  assert.deepEqual(events(h.env).filter((e) => e.kind === 'recovery').map((e) => e.after), [id]);
  assert.ok(failedNameless);
  h.done();
});

test('a recovery is a later run of the same command, not any call that shares its first word (#97)', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const ok = (command) => hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command }), tool_response: 'ok' });
  const recoveries = () => events(h.env).filter((e) => e.kind === 'recovery').map((e) => [e.after, e.command]);
  const push = idIn(fail(h.env, 'git push origin no-such-branch', 'Exit code 1\nerror: src refspec no-such-branch does not match any').additionalContext);
  assert.equal(ok('git log -1'), null, 'git log fixed nothing');
  assert.equal(ok('git diff'), null);
  assert.equal(ok('git push origin main'), null, 'another branch is another push, and Stop still asks about the failure');
  assert.match(ok('git push --set-upstream origin no-such-branch').additionalContext, new RegExp(`that worked after event ${push} failed`), 'the same push with a flag added');
  // Flags are skipped, not stopped at: a flag before the subcommand doesn't make every call one job.
  const wt = idIn(fail(h.env, 'git -C wt push origin feat', 'Exit code 1\nerror: failed to push some refs').additionalContext);
  assert.equal(ok('git -C wt log -1'), null);
  assert.equal(ok('node --version'), null, 'a bare command name starts every call of it, so it matches only itself');
  assert.match(ok('git -C wt push --force-with-lease origin feat').additionalContext, new RegExp(`that worked after event ${wt} failed`));
  // A trailing guard is not the job, and a timeout's duration is a value.
  const guarded = idIn(fail(h.env, 'pnpm test || exit 1', 'Exit code 1\nERR_PNPM_NO_SCRIPT Missing script: test').additionalContext);
  assert.equal(ok('git status || exit 1'), null);
  assert.equal(hook(h.env, { hook_event_name: 'PostToolUse', ...call('PowerShell', { command: 'git log -1; if ($?) { "ok" }' }), tool_response: 'ok' }), null);
  assert.match(ok('pnpm test --if-present || exit 1').additionalContext, new RegExp(`that worked after event ${guarded} failed`));
  const slow = idIn(fail(h.env, 'timeout 60 node build.mjs', 'Exit code 124\nerror: killed').additionalContext);
  assert.match(ok('timeout 300 node build.mjs').additionalContext, new RegExp(`that worked after event ${slow} failed`));
  // A path counts by its last part, so the same tool on another file is another job.
  fail(h.env, 'sed -n 1,5p src/a.ts', 'Exit code 2\nsed: can\'t read src/a.ts: No such file or directory');
  assert.equal(ok('sed -n 1,5p lib/b.ts'), null);
  assert.deepEqual(recoveries().map(([after]) => after), [push, wt, guarded, slow]);
  h.done();
});

test('a recovery after a known issue does not ask for a note', () => {
  const h = tempHome();
  cli(h.env, 'init');
  mkdirSync(join(h.env.ANTIBODY_HOME, 'issues'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'issues', 'AB-0001.md'), '---\n' + JSON.stringify({ id: 'AB-0001', title: 'get takes keys positionally', when: { tool: 'Bash', command: 'jira\\s+get\\b.*--id' }, fix: 'Keys are positional.' }) + '\n---\n\nbody\n');
  assert.match(fail(h.env, 'twg jira get --id MED-1').additionalContext, /Known issue AB-0001/);
  assert.equal(hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'twg jira get MED-1' }), tool_response: 'ok' }), null);
  assert.equal(stop(h.env), null, 'and the Stop check skips it');
  h.done();
});

test('Stop blocks once for unnoted failures and never loops', () => {
  const h = tempHome();
  cli(h.env, 'init');
  assert.equal(stop(h.env), null, 'nothing logged, nothing to say');

  const a = idIn(fail(h.env, 'ls src/*.zz').additionalContext);
  const b = idIn(fail(h.env, 'pnpm lint').additionalContext);
  const c = idIn(fail(h.env, 'cargo build').additionalContext);
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'make' }, { session_id: 'someone-else' }), error: 'Exit code 2\nerror: x' });
  cli(h.env, 'note', c, 'add the feature flag');

  const first = stop(h.env);
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /2 failed calls in this session have no note yet/);
  assert.match(first.reason, new RegExp(`- ${a} Bash: \`ls src/\\*\\.zz\`\\n- ${b} Bash: \`pnpm lint\`\\n`), 'one line per event');
  assert.match(first.reason, /antibody note <id> "<the fix>"/, 'the note command is said once, by its short name');
  assert.doesNotMatch(first.reason, /antibody\.mjs/);
  assert.doesNotMatch(first.reason, new RegExp(c), 'a noted failure is not listed');
  assert.doesNotMatch(first.reason, /make/, 'another session\'s failure is not listed');
  assert.match(first.reason, /--type test .* --type intended/);
  const state = JSON.parse(readFileSync(join(h.env.ANTIBODY_HOME, 'state', 'stop', 'test-session.json'), 'utf8'));
  assert.deepEqual(state.shown, [a, b], 'what was shown is recorded');

  // The continuation the block forced, and any later stop, are not blocked again for the same events.
  assert.equal(stop(h.env, { stop_hook_active: true }), null);
  assert.equal(stop(h.env), null);
  assert.equal(stop(h.env), null);

  // A new failure in a later turn is listed on its own.
  const d = idIn(fail(h.env, 'tsc -p .').additionalContext);
  const again = stop(h.env);
  assert.match(again.reason, /a failed call in this session has no note yet/);
  assert.match(again.reason, new RegExp(d));
  assert.doesNotMatch(again.reason, new RegExp(`${a}|${b}`));
  assert.equal(stop(h.env), null);

  // A failure during a forced continuation waits for the next real stop rather than blocking again.
  const e = idIn(fail(h.env, 'go vet').additionalContext);
  assert.equal(stop(h.env, { stop_hook_active: true }), null);
  assert.match(stop(h.env).reason, new RegExp(e));

  // A failure a later call recovered from was asked about by the recovery prompt, so Stop doesn't block for it.
  const g = idIn(fail(h.env, 'cargo test --relase').additionalContext);
  assert.match(hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'cargo test' }), tool_response: 'ok' }).additionalContext, new RegExp(`that worked after event ${g}`));
  const lone = idIn(fail(h.env, 'make deploy').additionalContext);
  const both = stop(h.env);
  assert.match(both.reason, new RegExp(lone));
  assert.doesNotMatch(both.reason, new RegExp(g), 'the recovered failure is not listed');
  const g2 = idIn(fail(h.env, 'cargo test --relase').additionalContext);
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'cargo test' }), tool_response: 'ok' });
  assert.equal(stop(h.env), null, `only a recovered failure (${g2}): no block`);

  // A note through the recovery counts.
  const f = idIn(fail(h.env, 'npm run build --if-presnt').additionalContext);
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'npm run build --if-present' }), tool_response: 'ok' });
  const rec = events(h.env).find((x) => x.kind === 'recovery' && x.after === f);
  cli(h.env, 'note', rec.id, 'typo in the flag');
  assert.equal(stop(h.env), null);

  writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ noteCheck: false }));
  fail(h.env, 'rustc x.rs');
  assert.equal(stop(h.env), null, 'noteCheck false turns it off');
  h.done();
});

test('Stop: test and intended answers count, non-shell failures show their error, and a long list is cut', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const t = idIn(fail(h.env, 'pnpm test').additionalContext);
  const i = idIn(fail(h.env, 'test -d gone').additionalContext);
  cli(h.env, 'note', t, 'test: a real regression');
  cli(h.env, 'note', i, '--type', 'intended', 'checking it is gone');
  const edit = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Edit', { file_path: '/x.ts', old_string: 'a', new_string: 'b' }), error: 'String to replace not found in file.' });
  const e = idIn(edit.additionalContext);
  const out = stop(h.env);
  assert.match(out.reason, /a failed call in this session/);
  assert.match(out.reason, new RegExp(`- ${e} Edit: \`String to replace not found in file\\.\``));

  for (let k = 0; k < 10; k++) fail(h.env, `cmd${k} --x`);
  const many = stop(h.env);
  assert.match(many.reason, /10 failed calls/);
  assert.equal((many.reason.match(/^- e\w+ /gm) || []).length, 8);
  assert.match(many.reason, /- and 2 more/);
  // Eight listed calls cost about 100 characters each in the old shape (a command line plus a note
  // line with the plugin's full path); one line each now.
  assert.ok(many.reason.length < 8 * 100, `listing of 8 is ${many.reason.length} characters`);

  // A PowerShell call anywhere in the list gets the full form, which works in either shell.
  fail(h.env, 'cargo test');
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('PowerShell', { command: 'Get-Thing -Bad' }), error: 'Exit code 1\nerror: bad' });
  assert.match(stop(h.env).reason, /: node ".*antibody\.mjs" note <id> "<the fix>"/);
  h.done();
});

test('a subagent is asked about its own failures at SubagentStop, and its parent is not', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const sub = { agent_id: 'agent-7', agent_type: 'general-purpose' };
  const s = idIn(hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'ls nope' }, sub), error: 'Exit code 2\nno such file' }).additionalContext);
  assert.equal(events(h.env).at(-1).agent_id, 'agent-7');
  const p = idIn(fail(h.env, 'cat missing').additionalContext);

  const parent = stop(h.env);
  assert.match(parent.reason, new RegExp(p));
  assert.doesNotMatch(parent.reason, new RegExp(s));
  const child = stop(h.env, { hook_event_name: 'SubagentStop', ...sub });
  assert.match(child.reason, /a failed call in this subagent/);
  assert.match(child.reason, new RegExp(s));
  assert.doesNotMatch(child.reason, new RegExp(p));
  assert.equal(stop(h.env, { hook_event_name: 'SubagentStop', ...sub }), null);

  // The subagent's recovery watch is its own: the parent's next call isn't taken as its fix.
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'ls src' }), tool_response: 'ok' });
  assert.ok(!events(h.env).some((x) => x.kind === 'recovery' && x.after === s));
  h.done();
});

test('the Stop and SubagentStop hooks are registered', () => {
  const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.match(hooks.Stop[0].hooks[0].command, /hook\.mjs" Stop$/);
  assert.match(hooks.SubagentStop[0].hooks[0].command, /hook\.mjs" SubagentStop$/);
});

test('the report shows the note rate, lists recovered-but-not-noted pairs, and leaves out test and intended answers', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const fixed = idIn(fail(h.env, 'twg get --id X-1').additionalContext);
  cli(h.env, 'note', fixed, 'keys are positional');
  const silent = idIn(fail(h.env, 'gh run list --limt 5').additionalContext);
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'gh run list' }), tool_response: 'ok' });
  const red = idIn(fail(h.env, 'pnpm vitest run', 'Exit code 1\nFAIL src/a.test.ts expected 2').additionalContext);
  cli(h.env, 'note', red, 'test: a real failing test in the project');
  const meant = idIn(fail(h.env, 'test -f missing.txt', 'Exit code 1\nerror: missing').additionalContext);
  cli(h.env, 'note', meant, '--type', 'intended', 'checking it is gone');
  // Moved to the background by Claude Code, so its stop is asked about (one started there on purpose isn't).
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'npx tsx watch s.ts' }), tool_response: { stdout: '', backgroundTaskId: 'bash_1', timedOutAfterMs: 120000 } });
  const st = events(h.env);
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('TaskStop', { task_id: 'bash_1' }), tool_response: 'stopped' });
  const stall = events(h.env).filter((e) => !st.some((x) => x.id === e.id)).find((e) => e.kind === 'stall');
  cli(h.env, 'note', stall.id, 'intended');

  mkdirSync(join(h.env.ANTIBODY_HOME, 'issues'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'issues', 'AB-0001.md'), '---\n' + JSON.stringify({ id: 'AB-0001', title: 'known', when: { tool: 'Bash', command: '^knowncmd\\b' }, fix: 'x' }) + '\n---\n\nbody\n');
  fail(h.env, 'knowncmd --a');
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'knowncmd --b' }), tool_response: 'ok' });

  const out = cli(h.env, 'report').out;
  assert.match(out, /- failures: 3 of 4 noted \(75%\)/);
  assert.match(out, /\(1 more failures matched a known issue and aren't counted\.\)/);
  assert.doesNotMatch(out.split('## Recovered')[1].split('## Stalls')[0], /knowncmd/, 'a known issue\'s recovery is not listed as unnoted');
  assert.match(out, /- failures with a recovery: 0 of 1 noted \(0%\)/);
  assert.match(out, /- stalls: 1 of 1 noted \(100%\)/);
  assert.match(out, /Answers: intended 2, fix 1, test 1\./);
  assert.match(out, /## Recovered but not noted \(1 events\)/);
  assert.match(out, new RegExp(`failed \\(${silent}\\): "gh run list --limt 5"\\n  worked: "gh run list"`));

  const notCovered = out.split('## Not covered')[1].split('## Recovered')[0];
  assert.match(notCovered, /twg get/);
  assert.match(notCovered, /note: keys are positional/);
  assert.doesNotMatch(notCovered, /vitest|missing\.txt/, 'test and intended answers take their events out of the review');
  assert.doesNotMatch(out.split('## Stalls and interrupts')[1].split('## Issues')[0], /tsx watch/);
  const sessionNotes = out.split('## Notes from sessions')[1];
  assert.match(sessionNotes, /keys are positional/);
  assert.doesNotMatch(sessionNotes, /real failing test|checking it is gone/);
  assert.match(sessionNotes, /3 test and intended answers left out/);
  h.done();
});
