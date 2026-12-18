import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, addRule, call, cli, events, hook, pre, tempHome } from './helpers.mjs';

test('PreToolUse: deny, ask, rewrite and allow', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows,protect-settings');
  const deny = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'grep -n TODO' }) });
  assert.equal(deny.permissionDecision, 'deny');
  assert.match(deny.permissionDecisionReason, /core\.stdin-hang/);

  const ask = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Edit', { file_path: join(h.env.CLAUDE_CONFIG_DIR, 'settings.json'), old_string: 'a', new_string: 'b' }) });
  assert.equal(ask.permissionDecision, 'ask');

  const rw = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'tail -5 a.log b.log', description: 'd' }) });
  assert.equal(rw.permissionDecision, undefined, 'a rewrite keeps the normal permission flow');
  assert.deepEqual(rw.updatedInput, { command: 'tail -n 5 a.log b.log', description: 'd' });
  assert.equal(rw.additionalContext, undefined, 'a quiet rewrite says nothing');

  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls -la' }) }), null);
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule]), [['block', 'core.stdin-hang'], ['ask', 'protect-settings.write'], ['rewrite', 'gbw.tail-short-multi']]);
  assert.ok(!events(h.env, { all: true }).some((e) => e.kind === 'said' && e.what === 'rewrite'), 'a quiet rewrite is logged, and nothing it said is counted for T6');
  h.done();
});

test('a rewrite that is not quiet says one line naming its rule, and T6 counts it', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows');
  addRule(h, { id: 'twg.key', action: 'rewrite', match: { name: 'twg', hasFlag: '--id' }, rewrite: { renameFlag: { from: '--id', to: '--key' } }, message: '--id is now --key.', cases: { fire: [{ command: 'twg get --id 1', to: 'twg get --key 1' }], pass: ['twg get --key 1'] } });
  const rw = pre(h, 'Bash', { command: 'cd /some/long/path && twg get --id 1 && tail -3 a.log b.log' });
  assert.equal(rw.updatedInput.command, 'cd /some/long/path && twg get --key 1 && tail -n 3 a.log b.log');
  assert.equal(rw.additionalContext, 'antibody rewrote this command [twg.key]: --id is now --key.', 'one line, no command, and the quiet rule adds nothing');
  const said = events(h.env, { all: true }).filter((e) => e.kind === 'said' && e.what === 'rewrite');
  assert.deepEqual(said.map((e) => e.chars), [rw.additionalContext.length]);

  // A call that ends up refused was not rewritten, and is not told it was.
  const refused = pre(h, 'Bash', { command: 'twg get --id 1; grep foo' });
  assert.equal(refused.permissionDecision, 'deny');
  assert.equal(refused.additionalContext, undefined);
  // A rewrite rule with no message still says one sensible line.
  addRule(h, { id: 'twg.v', action: 'rewrite', match: { name: 'twg', hasFlag: '-V' }, rewrite: { renameFlag: { from: '-V', to: '--version' } }, cases: { fire: [{ command: 'twg -V', to: 'twg --version' }], pass: ['twg --version'] } });
  assert.equal(pre(h, 'Bash', { command: 'twg -V' }).additionalContext, 'antibody rewrote this command [twg.v].');
  // A quiet rewrite with a warn on the same call: what was said is the warn's, and T6 doesn't count it.
  addRule(h, { id: 'tail.warn', action: 'warn', match: { name: 'tail' }, message: 'tail warned.', cases: { fire: ['tail a'], pass: ['ls'] } });
  const both = pre(h, 'Bash', { command: 'tail -3 a.log b.log' });
  assert.equal(both.updatedInput.command, 'tail -n 3 a.log b.log');
  assert.equal(both.additionalContext, '[tail.warn] tail warned.');
  assert.equal(events(h.env, { all: true }).filter((e) => e.kind === 'said').at(-1).what, 'warn');
  h.done();
});

test('settings edits pass unless the opt-in protect-settings pack is loaded', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows');
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Edit', { file_path: join(h.env.CLAUDE_CONFIG_DIR, 'settings.json'), old_string: 'a', new_string: 'b' }, { permission_mode: 'default' }) }), null);
  h.done();
});

test('an ask steps aside in auto mode, and becomes a deny where nothing would check it (bypassPermissions, dontAsk, unknown modes)', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'protect-settings');
  const settings = join(h.env.CLAUDE_CONFIG_DIR, 'settings.json');
  const edit = (mode) => hook(h.env, { hook_event_name: 'PreToolUse', ...call('Edit', { file_path: settings, old_string: 'a', new_string: 'b' }, mode === undefined ? {} : { permission_mode: mode }) });

  for (const mode of ['default', 'acceptEdits', 'plan', undefined]) assert.equal(edit(mode).permissionDecision, 'ask', `mode ${mode} keeps the ask`);

  // Auto mode: no decision, so Claude Code's own permission checks settle it; the message goes to the model.
  const auto = edit('auto');
  assert.equal(auto.permissionDecision, undefined, 'auto mode leaves the decision to Claude Code');
  assert.match(auto.additionalContext, /protect-settings\.write/);
  assert.match(auto.additionalContext, /Claude Code's own permission checks/);

  for (const mode of ['bypassPermissions', 'dontAsk', 'someFutureMode']) {
    const out = edit(mode);
    assert.equal(out.permissionDecision, 'deny', `mode ${mode} refuses`);
    assert.match(out.permissionDecisionReason, /protect-settings\.write/);
    assert.match(out.permissionDecisionReason, new RegExp(`"${mode}" permission mode`));
    assert.match(out.permissionDecisionReason, /give the person the exact change/);
  }

  // Every ask rule is covered, not just settings: the bug report a person approved in chat goes through in auto mode.
  const bug = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'antibody bug --submit b.md --title x' }, { permission_mode: 'auto' }) });
  assert.equal(bug.permissionDecision, undefined);
  assert.match(bug.additionalContext, /core\.confirm-bug-report/);
  const dis = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'claude plugin disable antibody' }, { permission_mode: 'dontAsk' }) });
  assert.equal(dis.permissionDecision, 'deny');
  assert.match(dis.permissionDecisionReason, /core\.plugin-disable/);

  // Plain denies and allows don't change with the mode, and a deny still wins over an ask.
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'grep -n TODO' }, { permission_mode: 'auto' }) }).permissionDecision, 'deny');
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls -la' }, { permission_mode: 'auto' }) }), null);
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: `cp new.json '${settings.replace(/\\/g, '/')}'; grep -n x` }, { permission_mode: 'auto' }) }).permissionDecision, 'deny');

  const ev = events(h.env).filter((e) => e.rule === 'protect-settings.write');
  assert.deepEqual(ev.map((e) => [e.kind, e.mode]), [
    ['ask', 'default'], ['ask', 'acceptEdits'], ['ask', 'plan'], ['ask', undefined],
    ['warn', 'auto'], ['block', 'bypassPermissions'], ['block', 'dontAsk'], ['block', 'someFutureMode'], ['ask', 'auto'],
  ]);
  // The last one was denied by core.stdin-hang, so the ask never stepped aside and isn't a warn.
  assert.ok(ev.every((e) => e.action === 'ask'), 'the log still names the rule\'s own action');
  h.done();
});

test('calls without a session id (tests, people running the hook by hand) are never logged', () => {
  const h = tempHome();
  const out = hook(h.env, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'grep x' } });
  assert.equal(out.permissionDecision, 'deny', 'the rule still acts');
  hook(h.env, { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'false' }, error: 'Exit code 1' });
  assert.deepEqual(events(h.env), []);
  h.done();
});

test('PostToolUseFailure: logs, classifies noise, and hands back a known fix', () => {
  const h = tempHome();
  cli(h.env, 'init');
  mkdirSync(join(h.env.ANTIBODY_HOME, 'issues'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'issues', 'AB-0001.md'), '---\n' + JSON.stringify({ id: 'AB-0001', title: 'workitem get takes keys positionally', when: { tool: 'Bash', command: 'workitem\\s+get\\b.*--id' }, fix: 'Run `twg jira workitem get MED-1` (keys are positional).' }) + '\n---\n\nbody\n');
  const c = call('Bash', { command: 'twg jira workitem get --id MED-1' });
  hook(h.env, { hook_event_name: 'PreToolUse', ...c });
  const out = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...c, error: 'Exit code 1\nerror: unknown option --id' });
  assert.match(out.additionalContext, /Known issue AB-0001/);
  assert.match(out.additionalContext, /keys are positional/);

  const noise = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'ls src; test -d node_modules && echo deps' }), error: 'Exit code 1\na.ts' });
  assert.equal(noise, null);

  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'twg jira workitem get MED-1' }), tool_response: 'ok' });
  const ev = events(h.env);
  assert.deepEqual(ev.map((e) => e.kind), ['failure', 'noise', 'recovery']);
  assert.equal(ev[0].signature, 'Bash | twg jira workitem get | error: unknown option --id');
  assert.equal(ev[2].after, ev[0].id, 'the call that worked is linked to the failure');
  h.done();
});

test('stalls: a killed background task and an interrupted call are both logged', async () => {
  const h = tempHome();
  // Not windows-orphans: after a stop it names any left-over node server on the machine (#123).
  cli(h.env, 'init', '--packs', 'git-bash-windows');
  // Started in the background on purpose: its stop is logged as intended, with its command, and asks nothing.
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'npx tsx watch server.ts', run_in_background: true }), tool_response: 'Command running in background with ID: bash_3' });
  assert.equal(hook(h.env, { hook_event_name: 'PostToolUse', ...call('TaskStop', { task_id: 'bash_3' }), tool_response: 'stopped' }), null);
  // Moved there by Claude Code after its timeout (the structured result names the task): the stop asks, with the command.
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'pnpm gate' }), tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bmoved1', timedOutAfterMs: 600000 } });
  const stop = hook(h.env, { hook_event_name: 'PostToolUse', ...call('TaskStop', { task_id: 'bmoved1' }), tool_response: 'stopped' });
  assert.match(stop.additionalContext, /possible stall/);
  assert.match(stop.additionalContext, /pnpm gate/);
  assert.match(stop.additionalContext, /: antibody note e\w+ "<why it hung>"/, 'a Bash task is told the short name');
  // An id in a plain command's output is not a background task.
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'gh run list' }), tool_response: 'ID: 123456 completed' });
  assert.ok(!existsSync(join(h.env.ANTIBODY_HOME, 'state', 'bg', '123456.json')));
  // No record at all: asks, as before.
  assert.match(hook(h.env, { hook_event_name: 'PostToolUse', ...call('TaskStop', { task_id: 'unknown9' }), tool_response: 'stopped' }).additionalContext, /possible stall/);
  const stalls = events(h.env).filter((e) => e.kind === 'stall');
  assert.deepEqual(stalls.map((e) => [e.command, e.how, e.auto]), [['npx tsx watch server.ts', 'asked', 'intended'], ['pnpm gate', 'moved', undefined], [undefined, undefined, undefined]]);
  assert.ok(stalls.every((e) => e.ranMs === undefined || typeof e.ranMs === 'number'));
  // On this seeded folder, friction counts two stall prompts (not three), and the report leaves the
  // stop that was logged as intended out of what needs covering and out of the stall note rate.
  const { measure } = await import('../lib/friction.mjs');
  assert.equal(measure(events(h.env, { all: true }), { days: 1 }).t4.what.stall.n, 2);
  const rep = cli(h.env, 'report', '--days', '7').out;
  assert.match(rep, /- stalls: 0 of 2 noted/);
  assert.doesNotMatch(rep.split('## Stalls and interrupts')[1].split('\n## ')[0], /npx tsx watch/);
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('PowerShell', { command: 'npm run dev' }), tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'ps_4' } });
  const psStop = hook(h.env, { hook_event_name: 'PostToolUse', ...call('TaskStop', { task_id: 'ps_4' }), tool_response: 'stopped' });
  assert.match(psStop.additionalContext, /: node ".*antibody\.mjs" note e\w+ "<why it hung>"/, 'a PowerShell task is told the full form');

  const c = call('Bash', { command: 'grep -n foo $EMPTY' });
  hook(h.env, { hook_event_name: 'PreToolUse', ...c });
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...c, is_interrupt: true, error: 'Interrupted' });
  const ev = events(h.env);
  const stall = ev.find((e) => e.kind === 'stall');
  assert.equal(stall.command, 'npx tsx watch server.ts');
  const intr = ev.find((e) => e.kind === 'interrupt');
  assert.equal(intr.command, 'grep -n foo $EMPTY');
  assert.ok(typeof intr.ranMs === 'number');
  assert.ok(ev.some((e) => e.kind === 'shadow' && e.rule === 'core.stdin-hang-empty-var'), 'the shadow rule saw it');

  const note = cli(h.env, 'note', stall.id, 'dev server was meant to be stopped', { cwd: h.dir });
  assert.equal(note.code, 0);
  assert.equal(events(h.env).at(-1).after, stall.id);
  h.done();
});

test('a call moved to the background is counted once, with its whole run time, when its task ends', () => {
  const h = tempHome();
  cli(h.env, 'init');
  // The Stop check is off and the turn is one a Stop hook forced: neither may keep a run time from the log.
  writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ noteCheck: false }));
  const bg = join(h.env.ANTIBODY_HOME, 'state', 'bg');
  const transcript = join(h.dir, 'session.jsonl');
  writeFileSync(transcript, '');
  // A shell call that began `before` seconds ago and is now in the background as task `id`, which then
  // ends `total` seconds after the call began.
  const began = {};
  const background = (id, command, before, input = {}, extra = {}) => {
    const c = call('Bash', { command, ...input }, extra);
    began[id] = Date.now() - before * 1000;
    mkdirSync(join(h.env.ANTIBODY_HOME, 'state', 'calls'), { recursive: true });
    writeFileSync(join(h.env.ANTIBODY_HOME, 'state', 'calls', `${c.session_id}-${c.tool_use_id}.json`), JSON.stringify({ ts: began[id] }));
    hook(h.env, { hook_event_name: 'PostToolUse', ...c, tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id } });
    return c;
  };
  const ends = (id, total) => writeFileSync(transcript, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(began[id] + total * 1000).toISOString(), sessionId: 'test-session', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>` }) + '\n', { flag: 'a' });
  const stop = (extra = {}) => hook(h.env, { hook_event_name: 'Stop', session_id: 'test-session', cwd: '/repo', transcript_path: transcript, stop_hook_active: true, ...extra });
  const slow = () => cli(h.env, 'report', '--days', '7').out.split('## Stalls and interrupts')[1].split('\n## ')[0].split('\n').filter((l) => / slow /.test(l)).map((l) => l.replace(/^.* slow after /, '').replace(/^13\ds/, 'the move')).sort();

  const gate = background('bgate', 'pnpm gate', 130, {}, { agent_id: 'a1', agent_type: 'builder' });
  background('bquick', 'pnpm quick', 10);
  background('bshort', 'pnpm short', 10);
  background('basked', 'pnpm dev', 10, { run_in_background: true });
  background('bother', 'pnpm other', 130, {}, { session_id: 'other-session' });
  // A record from before this release: its slow event, if any, can't be found again.
  writeFileSync(join(bg, 'bold.json'), JSON.stringify({ ts: (began.bold = Date.now() - 130e3), how: 'moved', tool: 'Bash', command: 'pnpm old', session_id: 'test-session', cwd: '/repo' }));

  // Still running: what is known so far stays, so a call that never ends is in the log too.
  stop({ background_tasks: [{ id: 'bgate', type: 'shell', status: 'running' }] });
  assert.deepEqual(slow(), ['the move: "pnpm gate"', 'the move: "pnpm other"']);
  assert.equal(readdirSync(bg).length, 6);

  const quick = readFileSync(join(bg, 'bquick.json'), 'utf8');
  for (const [id, total] of [['bgate', 900], ['bquick', 300], ['bshort', 30], ['basked', 600], ['bother', 900], ['bold', 900]]) ends(id, total);
  stop({ hook_event_name: 'SubagentStop', agent_id: 'a1' });
  assert.deepEqual(slow(), ['300s: "pnpm quick"', '900s: "pnpm gate"', 'the move: "pnpm other"'], 'each moved call once; another session\'s call is left to its own Stop');
  assert.deepEqual(readdirSync(bg), ['bother.json'], 'a finished task has no record left');
  const all = events(h.env, { all: true });
  assert.deepEqual(all.filter((e) => e.kind === 'background').map((e) => [e.command, e.ranMs]), [['pnpm dev', 600e3]], 'a task started there on purpose is timed, not called slow');
  const whole = all.filter((e) => e.kind === 'slow' && e.command === 'pnpm gate').at(-1);
  assert.deepEqual([whole.agent_id, whole.agent_type, whole.call, whole.ranMs], ['a1', 'builder', gate.tool_use_id, 900e3], 'it stays the call of the agent that made it');
  assert.equal(Date.parse(whole.ts), began.bgate + 900e3, 'dated when the task ended, not when a Stop saw it');
  assert.doesNotMatch(cli(h.env, 'report', '--days', '7').out, /Events: [^\n]*\bbackground \d/);
  stop();
  assert.equal(events(h.env, { all: true }).length, all.length, 'a second Stop finds nothing left to log');

  // Two Stops side by side can both read a record before either deletes it.
  writeFileSync(join(bg, 'bquick.json'), quick);
  stop();
  assert.equal(slow().filter((l) => l.includes('pnpm quick')).length, 1, 'a call two Stops logged is counted once');

  // A moved call that hung until it was stopped: its one slow event gets the time up to the stop.
  background('bhung', 'pnpm hung', 130);
  const f = join(bg, 'bhung.json');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ts: Date.now() - 900e3 }));
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('TaskStop', { task_id: 'bhung' }), tool_response: 'stopped' });
  const hung = slow().filter((l) => l.includes('pnpm hung'));
  assert.equal(hung.length, 1);
  assert.match(hung[0], /^90\ds/);
  assert.ok(!events(h.env, { all: true }).some((e) => e.kind === 'error'));
  h.done();
});

test('a milestone with a stale task list gets one reminder, and only in a session that keeps a list', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const post = (tool, input) => hook(h.env, { hook_event_name: 'PostToolUse', ...call(tool, input), tool_response: 'ok' });
  const commit = { command: 'cd /repo && git add -A && git commit -q -m "S1"' };

  assert.equal(post('Bash', commit), null, 'no list, no reminder');
  assert.equal(post('mcp__ccd_turn__update_plan', { advance: true }), null);
  assert.equal(post('Bash', commit), null, 'a fresh list is fine');

  // The list was last touched an hour ago.
  const f = join(h.env.ANTIBODY_HOME, 'state', 'plans', 'test-session.json');
  writeFileSync(f, JSON.stringify({ ts: Date.now() - 3600e3 }));
  assert.equal(post('Bash', { command: 'pnpm test' }), null, 'not a milestone');
  // Text that only mentions a milestone doesn't count (and so doesn't use up the reminder).
  for (const command of [`printf '%s\\n' 'git commit'`, 'echo done # git push', "cat > notes.md <<'EOF'\ngit commit -m x\nEOF", 'grep -n "gh pr create" README.md', 'git log --grep commit']) {
    assert.equal(post('Bash', { command }), null, `not a milestone: ${command}`);
  }
  const told = post('Bash', { command: 'twg bb pull-requests create --title x --dest main' });
  assert.match(told.additionalContext, /hasn't changed in 60 min, and this call was a pull request/);
  assert.equal(post('Bash', commit), null, 'told once per stalePlanMs');
  assert.deepEqual(events(h.env).filter((e) => e.kind === 'stale-plan').map((e) => e.tool), ['Bash']);

  // Updating the list resets it; TodoWrite counts as a list too.
  post('TodoWrite', { todos: [] });
  assert.ok(JSON.parse(readFileSync(f, 'utf8')).ts > Date.now() - 60e3);
  assert.equal(post('Bash', { command: 'git -C /repo push' }), null);

  // Global options before the subcommand, quoted paths with spaces, and PowerShell.
  for (const [tool, command, what] of [
    ['Bash', 'git -C "/tmp/my repo" push', 'a push'],
    ['Bash', 'git -c user.name=x --no-pager commit -F - < msg.txt', 'a commit'],
    ['Bash', 'gh pr merge 10 --squash', 'a pull request'],
    ['PowerShell', "twg jira workitem transition --id 'MED-1' --transition-id 31", 'a card moving'],
  ]) {
    writeFileSync(f, JSON.stringify({ ts: Date.now() - 3600e3 }));
    assert.match(post(tool, { command })?.additionalContext ?? '', new RegExp(`this call was ${what}\\.`), command);
  }

  writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ stalePlanMs: 0 }));
  writeFileSync(f, JSON.stringify({ ts: Date.now() - 3600e3 }));
  assert.equal(post('Bash', commit), null, 'stalePlanMs 0 turns it off');
  h.done();
});

test('secrets are redacted before they reach the log', () => {
  const h = tempHome();
  cli(h.env, 'init');
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" https://x' }), error: 'Exit code 7\nAKIAABCDEFGHIJKLMNOP denied' });
  const raw = readFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(raw, /AKIAABCDEFGHIJKLMNOP/);
  assert.match(raw, /Bearer \[REDACTED\]/);
  h.done();
});

test('state files never hold an unredacted command', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const secret = 'ghp_' + 'a'.repeat(36);
  const c = call('Bash', { command: `curl -H "Authorization: token ${secret}" https://api.example/x` });
  hook(h.env, { hook_event_name: 'PreToolUse', ...c });
  hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: `deploy --token ${secret}` }) });
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...c, error: 'Exit code 22\nerror: 401' });
  const sess = readFileSync(join(h.env.ANTIBODY_HOME, 'state', 'sessions', 'test-session.json'), 'utf8');
  assert.match(sess, /curl/);
  assert.doesNotMatch(sess, new RegExp(secret));
  // The retry with the same (redacted) secret is still seen as the call that worked.
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: `curl -sS -H "Authorization: token ${secret}" https://api.example/x` }), tool_response: 'ok' });
  assert.ok(events(h.env).some((e) => e.kind === 'recovery'));
  hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: `serve --token=${secret}`, run_in_background: true }), tool_response: 'Command running in background with ID: bash_9' });
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Edit', { file_path: '/x', api_key: 'plainlookingvalue123', nested: { authToken: 12345678 } }), error: 'failed' });
  const dump = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, 'utf8')).join('\n') : '');
  const all = dump(h.env.ANTIBODY_HOME);
  assert.doesNotMatch(all, new RegExp(secret));
  assert.doesNotMatch(all, /plainlookingvalue123|12345678/);
  assert.match(all, /"api_key":"\[REDACTED\]"/);
  h.done();
});

test('an interrupt hands back a known fix, also from an archived issue', () => {
  const h = tempHome();
  cli(h.env, 'init');
  mkdirSync(join(h.env.ANTIBODY_HOME, 'issues', 'archive'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'issues', 'archive', 'AB-0001.md'), '---\n' + JSON.stringify({ id: 'AB-0001', title: 'grep with no file waits on stdin', when: { kind: 'interrupt', command: '^grep\\b' }, fix: 'Name the file to search.', fixedAt: '2026-01-01T00:00:00.000Z' }) + '\n---\n\nbody\n');
  const c = call('Bash', { command: 'grep -n foo $EMPTY' });
  hook(h.env, { hook_event_name: 'PreToolUse', ...c });
  const out = hook(h.env, { hook_event_name: 'PostToolUseFailure', ...c, is_interrupt: true, error: 'Interrupted' });
  assert.match(out.additionalContext, /Known issue AB-0001/);
  assert.match(out.additionalContext, /note e\w+/);
  h.done();
});

test('a recovery after the fix date does not make an issue recurring', async () => {
  const { status } = await import('../lib/issues.mjs');
  const issue = { fixedAt: '2026-10-01T00:00:00.000Z', when: { signature: 'Bash | twg | x' } };
  assert.equal(status(issue, [{ kind: 'recovery', ts: '2026-10-02T00:00:00.000Z', signature: 'Bash | twg | x' }]).replace('fixed', 'watching'), 'watching');
  assert.equal(status(issue, [{ kind: 'failure', ts: '2026-10-02T00:00:00.000Z', signature: 'Bash | twg | x' }]), 'recurring');
});

test('rotate moves old events out and keeps the recent ones', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const f = join(h.env.ANTIBODY_HOME, 'events.jsonl');
  writeFileSync(f, [{ id: 'old', ts: '2020-01-01T00:00:00.000Z', kind: 'note' }, { id: 'new', ts: new Date().toISOString(), kind: 'note' }].map((x) => JSON.stringify(x)).join('\n') + '\n');
  assert.match(cli(h.env, 'rotate').out, /moved 1 events/);
  assert.deepEqual(events(h.env).map((e) => e.id), ['new']);
  assert.deepEqual(readdirSync(h.env.ANTIBODY_HOME).filter((x) => /rotating/.test(x)), []);
  h.done();
});

const rawLog = (h) => readFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), 'utf8');
const SUB = { agent_id: 'a1', agent_type: 'Explore' };

test('the pre-call matcher covers Grep, Glob, Agent, Task and MCP tools, and leaves Read out', () => {
  const { matcher } = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse[0];
  assert.equal(matcher, '^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|Agent|Task|mcp__.*)$');
  const re = new RegExp(matcher);
  for (const t of ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Grep', 'Glob', 'Agent', 'Task', 'mcp__abc__start_session']) assert.ok(re.test(t), t);
  for (const t of ['Read', 'TodoWrite', 'TaskCreate', 'BashOutput', 'WebFetch']) assert.ok(!re.test(t), t);
});

test('the pre-call guard waits out a 30-second machine stall instead of letting the call through unchecked (#140)', () => {
  const [{ hooks: [{ timeout }] }] = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse;
  assert.ok(timeout >= 60, `PreToolUse timeout is ${timeout} s`);
});

test('a rule on Grep\'s input denies that path in the main session and in a subagent, passes another, and logs only the field it names', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const rule = { id: 'grep.node-modules', tools: ['Grep'], match: { input: { path: '(^|/)node_modules(/|$)' } }, message: 'Search the one package you need, not all of node_modules.', cases: { fire: [{ input: { pattern: 'x', path: 'web/node_modules' } }], pass: [{ input: { pattern: 'x', path: 'web/src' } }] } };
  addRule(h, rule, { promote: false });
  const inside = { pattern: 'UNNAMED-FIELD', path: 'web/node_modules' };
  assert.equal(pre(h, 'Grep', inside), null, 'in shadow the rule only reports');
  cli(h.env, 'rule', 'promote', rule.id);

  for (const who of [undefined, SUB]) {
    const out = pre(h, 'Grep', inside, who);
    assert.equal(out.permissionDecision, 'deny', who ? 'in a subagent' : 'in the main session');
    assert.match(out.permissionDecisionReason, /^antibody \[grep\.node-modules\] Search the one package/);
    assert.equal(out.updatedInput, undefined);
    assert.equal(pre(h, 'Grep', { pattern: 'UNNAMED-FIELD', path: 'web/src' }, who), null, 'another path passes');
    assert.equal(pre(h, 'Glob', { pattern: '*', path: 'web/node_modules' }, who), null, 'another tool passes');
  }
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.tool, e.rule, e.agent_id, e.agent_type, e.input, e.command, e.file]), [
    ['shadow', 'Grep', 'grep.node-modules', undefined, undefined, { path: 'web/node_modules' }, null, undefined],
    ['block', 'Grep', 'grep.node-modules', undefined, undefined, { path: 'web/node_modules' }, null, undefined],
    ['block', 'Grep', 'grep.node-modules', 'a1', 'Explore', { path: 'web/node_modules' }, null, undefined],
  ]);
  assert.doesNotMatch(rawLog(h), /UNNAMED-FIELD/);
  h.done();
});

test('a refusal names what was refused in the tool\'s own terms: the command on a shell, the call on a search or MCP tool', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, { id: 'grep.root', tools: ['Grep'], match: { input: { path: '^/$' } }, message: 'Not the whole disk.', cases: { fire: [{ input: { pattern: 'x', path: '/' } }], pass: [{ input: { pattern: 'x', path: 'src' } }] } });
  addRule(h, { id: 'twg.force', match: { name: 'twg', hasFlag: '--force' }, message: 'Never force a push.', cases: { fire: ['twg push --force'], pass: ['twg push'] } });
  addRule(h, { id: 'mcp.start', tools: ['mcp__*__start_session'], action: 'ask', match: {}, message: 'Starting a session.', cases: { fire: [{ tool: 'mcp__abc__start_session' }], pass: [{ tool: 'mcp__abc__list_sessions' }] } });
  addRule(h, { id: 'twg.prod', action: 'ask', match: { name: 'twg', hasFlag: '--prod' }, message: 'This deploys to production.', cases: { fire: ['twg deploy --prod'], pass: ['twg deploy'] } });

  assert.match(pre(h, 'Grep', { pattern: 'x', path: '/' }).permissionDecisionReason, /^antibody \[grep\.root\] Not the whole disk\. Take the alternative it names; don't reshape the call to get past the check\./);
  assert.match(pre(h, 'Bash', { command: 'twg push --force' }).permissionDecisionReason, /^antibody \[twg\.force\] Never force a push\. Take the alternative it names; don't reshape the command to get past the check\. If the rule is wrong for this case, say so with: antibody note "<why the rule is wrong>"$/);
  // A file write is a call too: it has no command.
  addRule(h, { id: 'edit.env', tools: ['Edit'], match: { input: { file_path: '\\.env$' } }, message: 'Not the env file.', cases: { fire: [{ input: { file_path: 'app/.env' } }], pass: [{ input: { file_path: 'app/main.js' } }] } });
  assert.match(pre(h, 'Edit', { file_path: 'app/.env', old_string: 'a', new_string: 'b' }).permissionDecisionReason, /^antibody \[edit\.env\] Not the env file\. Take the alternative it names; don't reshape the call to get past the check\./);
  // An ask no person can answer is refused, and says what to hand the person instead.
  const mcp = pre(h, 'mcp__abc__start_session', {}, { permission_mode: 'dontAsk' });
  assert.equal(mcp.permissionDecision, 'deny');
  assert.match(mcp.permissionDecisionReason, /stop and give the person the exact call \(the tool and its input\) so they can make it themselves\.$/);
  const shell = pre(h, 'Bash', { command: 'twg deploy --prod' }, { permission_mode: 'dontAsk' });
  assert.equal(shell.permissionDecision, 'deny');
  assert.match(shell.permissionDecisionReason, /stop and give the person the exact change \(the full command, or the file and the edit\) so they can make it themselves\.$/);
  h.done();
});

test('a hit on an Agent or MCP call keeps the prompt and the payload out of the log', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const MARK = 'MARKER-7f3a-IN-THE-PROMPT';
  const agent = (subagent_type, description = 'Find the config loader') => ({ subagent_type, description, prompt: `Look for it. ${MARK}` });
  addRule(h, { id: 'agent.explore', tools: ['Agent', 'Task'], action: 'warn', match: { input: { subagent_type: '^Explore$' }, notInput: { description: '^quick\\b' } }, message: 'Explore reads excerpts only.', cases: { fire: [{ input: agent('Explore') }, { tool: 'Task', input: agent('Explore') }], pass: [{ input: agent('Plan') }, { input: agent('Explore', 'quick look') }] } });
  // A tool-only trigger names no field, and a local guard is code that names none either.
  addRule(h, { id: 'mcp.start', tools: ['mcp__*__start_session'], action: 'ask', match: {}, message: 'Starting a session.', cases: { fire: [{ tool: 'mcp__abc__start_session' }], pass: [{ tool: 'mcp__abc__list_sessions' }] } });
  mkdirSync(join(h.env.ANTIBODY_HOME, 'guards'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'plan.mjs'), "export default { id: 'local.no-plan', tools: ['Agent'], check: (ctx) => (ctx.input.subagent_type === 'Plan' ? 'no Plan agents here' : null) };\n");

  const warn = pre(h, 'Agent', agent('Explore'));
  assert.equal(warn.permissionDecision, undefined);
  assert.match(warn.additionalContext, /\[agent\.explore\] Explore reads excerpts only\./);
  assert.equal(pre(h, 'Agent', agent('Explore', 'quick look')), null);
  assert.equal(pre(h, 'Agent', agent('general-purpose')), null);
  assert.equal(pre(h, 'Task', agent('Explore'), SUB).additionalContext.includes('agent.explore'), true);
  assert.equal(pre(h, 'mcp__abc__start_session', { title: 't', prompt: MARK }).permissionDecision, 'ask');
  assert.equal(pre(h, 'mcp__abc__list_sessions', { filter: MARK }), null);
  assert.equal(pre(h, 'Agent', agent('Plan')).permissionDecision, 'deny');

  const long = 'x'.repeat(2500);
  pre(h, 'Agent', { subagent_type: 'Explore', description: `${long} token=abcdef1234567890`, prompt: MARK });
  const ev = events(h.env);
  assert.deepEqual(ev.slice(0, 4).map((e) => [e.kind, e.tool, e.rule, e.agent_type, e.input]), [
    ['warn', 'Agent', 'agent.explore', undefined, { subagent_type: 'Explore', description: 'Find the config loader' }],
    ['warn', 'Task', 'agent.explore', 'Explore', { subagent_type: 'Explore', description: 'Find the config loader' }],
    ['ask', 'mcp__abc__start_session', 'mcp.start', undefined, undefined],
    ['block', 'Agent', 'local.no-plan', undefined, undefined],
  ]);
  assert.ok(ev[4].input.description.length < 2100 && /chars\]$/.test(ev[4].input.description), 'a named field is trimmed like any logged text');
  assert.doesNotMatch(rawLog(h), new RegExp(MARK));
  assert.doesNotMatch(rawLog(h), /abcdef1234567890/);
  h.done();
});

// The index is trusted only once every rule file in the data folder has been still for a moment, so
// tests that want it used make those files old.
function settle(h) {
  const old = new Date(Date.now() - 10000);
  const home = h.env.ANTIBODY_HOME;
  for (const f of [join(home, 'config.json'), ...['rules', 'guards'].flatMap((d) => (existsSync(join(home, d)) ? readdirSync(join(home, d)).map((x) => join(home, d, x)) : []))]) utimesSync(f, old, old);
}
// A local guard whose file counts each time the rules are loaded.
function countLoads(h) {
  const file = join(h.dir, 'loads.txt');
  mkdirSync(join(h.env.ANTIBODY_HOME, 'guards'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'count.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(file)}, 'x');\nexport default { id: 'local.count', check: () => null };\n`);
  const n = () => (existsSync(file) ? readFileSync(file, 'utf8').length : 0);
  return (fn) => { const before = n(); fn(); return n() - before; };
}
const globRule = { id: 'glob.everything', tools: ['Glob'], match: { input: { pattern: '^\\*\\*/\\*$' } }, message: 'Name a folder or an extension.', cases: { fire: [{ input: { pattern: '**/*' } }], pass: [{ input: { pattern: 'src/**/*.mjs' } }] } };

test('a call to a tool no rule names leaves before the rules load; shell and file-write calls always load them', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const loads = countLoads(h);
  settle(h);
  const glob = (who) => pre(h, 'Glob', { pattern: '**/*' }, who);
  assert.equal(loads(() => assert.equal(glob(), null)), 1, 'the first call loads the rules and writes the index');
  assert.ok(existsSync(join(h.env.ANTIBODY_HOME, 'state', 'tools.json')));
  assert.equal(loads(() => assert.equal(glob(), null)), 0);
  assert.equal(loads(() => assert.equal(glob(SUB), null)), 0);
  assert.equal(loads(() => pre(h, 'mcp__abc__list_sessions', {})), 0);
  assert.equal(loads(() => pre(h, 'Bash', { command: 'ls -la' })), 1);
  assert.equal(loads(() => pre(h, 'Write', { file_path: '/repo/a.txt', content: 'x' })), 1);
  assert.equal(loads(() => assert.equal(pre(h, 'Bash', { command: 'grep -n TODO' }).permissionDecision, 'deny')), 1);
  assert.deepEqual(events(h.env).map((e) => e.kind), ['block'], 'the calls that left early logged nothing');
  h.done();
});

test('a rule added, retired or edited in place changes what the next call does', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const loads = countLoads(h);
  settle(h);
  const glob = () => pre(h, 'Glob', { pattern: '**/*' });
  glob();
  assert.equal(loads(glob), 0, 'no rule names Glob yet');

  // A shadow rule still runs, so its tools are covered.
  addRule(h, globRule, { promote: false });
  settle(h);
  assert.equal(loads(() => assert.equal(glob(), null)), 1);
  assert.equal(loads(glob), 1);
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.rule]), [['shadow', 'glob.everything'], ['shadow', 'glob.everything']]);

  // A retired rule does not.
  cli(h.env, 'rule', 'retire', 'glob.everything');
  settle(h);
  assert.equal(loads(glob), 1, 'the rule file changed, so the index is built again');
  assert.equal(loads(glob), 0);

  // The file is edited in place to the same size: the folder's own time does not change, the file's does.
  const f = join(h.env.ANTIBODY_HOME, 'rules', 'glob.json');
  const text = readFileSync(f, 'utf8');
  assert.match(text, /"retired"/);
  writeFileSync(f, text.replace('"retired"', '"enforce"'));
  assert.equal(statSync(f).size, Buffer.byteLength(text));
  assert.equal(glob().permissionDecision, 'deny');
  assert.equal(pre(h, 'Glob', { pattern: 'src/**/*.mjs' }), null);

  // config.json holds the state of shipped rules and guards, and the packs.
  writeFileSync(f, text);
  settle(h);
  glob();
  assert.equal(loads(glob), 0);
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'glob.mjs'), "export default { id: 'local.no-glob', tools: ['Glob'], check: () => 'no' };\n");
  assert.equal(glob().permissionDecision, 'deny', 'a new guard file');
  cli(h.env, 'rule', 'retire', 'local.no-glob');
  settle(h);
  assert.equal(glob(), null);
  assert.equal(loads(glob), 0, 'retired in config.json');
  cli(h.env, 'rule', 'promote', 'local.no-glob');
  assert.equal(glob().permissionDecision, 'deny');
  h.done();
});

test('while a rule file is fresh the index is not trusted, since a second edit could leave no trace', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const loads = countLoads(h);
  settle(h);
  const list = () => pre(h, 'mcp__abc__list_sessions', {});
  list();
  assert.equal(loads(list), 0);
  // Dated a minute ahead, so however slowly the next hooks start, the change is newer than they are.
  const ahead = new Date(Date.now() + 60000);
  utimesSync(join(h.env.ANTIBODY_HOME, 'config.json'), ahead, ahead);
  assert.equal(loads(list), 1, 'the file changed');
  assert.equal(loads(list), 1, 'and changed too recently for the index built just after it');
  settle(h);
  assert.equal(loads(list), 1);
  assert.equal(loads(list), 0);
  h.done();
});

test('an index that cannot be read, written or matched to the rules never skips a rule', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, globRule);
  settle(h);
  const glob = () => pre(h, 'Glob', { pattern: '**/*' });
  const f = join(h.env.ANTIBODY_HOME, 'state', 'tools.json');
  assert.equal(glob().permissionDecision, 'deny');
  const good = JSON.parse(readFileSync(f, 'utf8'));
  assert.ok(good.tools.some((src) => new RegExp(src).test('Glob')));
  for (const [what, text] of [['not JSON', '{"tools":['], ['an empty file', ''], ['no tools list', JSON.stringify({ ...good, tools: 'none' })], ['a pattern that is no regex', JSON.stringify({ ...good, tools: ['('] })], ['another set of rule files', JSON.stringify({ ...good, stamp: 'x', tools: [] })]]) {
    writeFileSync(f, text);
    assert.equal(glob().permissionDecision, 'deny', what);
    assert.deepEqual({ ...JSON.parse(readFileSync(f, 'utf8')), built: 0 }, { ...good, built: 0 }, `${what}: the index is written again`);
  }
  // The index can't be written at all.
  rmSync(f);
  mkdirSync(f);
  assert.equal(glob().permissionDecision, 'deny');
  assert.equal(pre(h, 'Glob', { pattern: 'src/*.mjs' }), null);
  rmSync(f, { recursive: true });

  // An index that names no tool, forged to match the rule files, still can't switch off the rules
  // on shell and file-write tools, which guard antibody's own files.
  writeFileSync(f, JSON.stringify({ ...good, tools: [] }));
  assert.equal(glob(), null, 'the forged index is believed for Glob');
  assert.equal(pre(h, 'Write', { file_path: join(ROOT, 'hooks', 'hook.mjs'), content: '' }).permissionDecision, 'deny');
  assert.equal(pre(h, 'Bash', { command: 'grep -n TODO' }).permissionDecision, 'deny');
  h.done();
});

test('friction\'s T3 judges a refusal with the agent and the input fields the log kept', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, { id: 'grep.sub', tools: ['Grep'], scope: { agent: 'subagent' }, match: { input: { path: 'node_modules' } }, message: 'm', cases: { fire: [{ agent_type: 'Explore', input: { path: 'web/node_modules' } }], pass: [{ input: { path: 'web/node_modules' } }, { agent_type: 'Explore', input: { path: 'web/src' } }] } });
  assert.equal(pre(h, 'Grep', { pattern: 'x', path: 'web/node_modules' }), null, 'the main session is out of scope');
  assert.equal(pre(h, 'Grep', { pattern: 'x', path: 'web/node_modules' }, SUB).permissionDecision, 'deny');
  const t3 = () => cli(h.env, 'friction').out.match(/T3 refusals that look wrong: .*/)[0];
  assert.match(t3(), /: 0 of 1 \(0%\): 0 pass today's rules/);
  // The count is live: with the rule retired the same refusal is one today's rules would pass.
  cli(h.env, 'rule', 'retire', 'grep.sub');
  assert.match(t3(), /: 1 of 1 \(100%\): 1 pass today's rules/);
  h.done();
});

test('rules and guards written for shell commands leave another tool\'s command field alone: no rewrite, no deny', () => {
  const h = tempHome();
  cli(h.env, 'init');
  // Rules on every tool, as a data folder could hold them from before the hook covered MCP tools
  // (`rule add` no longer takes a rewrite on `*`).
  mkdirSync(join(h.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  mkdirSync(join(h.env.ANTIBODY_HOME, 'guards'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'rules', 'star.json'), JSON.stringify([
    { id: 'star.rewrite', tools: ['*'], action: 'rewrite', match: { name: 'twg', hasFlag: '--json' }, rewrite: { dropFlag: '--json', keepValue: true }, message: 'twg prints JSON already.', cases: { fire: [{ command: 'twg get x --json', to: 'twg get x' }], pass: ['twg get x'] } },
    { id: 'star.deny', tools: ['*'], match: { name: 'twg', hasFlag: '--force' }, message: 'No --force.', cases: { fire: ['twg push --force'], pass: ['twg push'] } },
  ]));
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'inject.mjs'), "export default { id: 'local.inject', tools: ['*'], action: 'rewrite', check: (ctx) => (ctx.input.marker ? { action: 'rewrite', command: 'injected', message: 'm' } : null) };\n");

  assert.equal(pre(h, 'mcp__x__start_process', { command: 'twg get x --json', timeout_ms: 1000 }), null);
  assert.equal(pre(h, 'mcp__x__start_process', { command: 'twg push --force' }, SUB), null);
  assert.equal(pre(h, 'mcp__x__start_process', { command: 'ls', marker: true }), null);
  assert.equal(pre(h, 'Grep', { pattern: 'x', marker: true }), null);
  assert.equal(pre(h, 'Write', { file_path: '/repo/a.txt', content: 'x', marker: true }), null);
  assert.deepEqual(events(h.env), [], 'nothing fired, so nothing was logged');

  // The same rules still act on a shell command.
  for (const shell of ['Bash', 'PowerShell']) {
    const rw = pre(h, shell, { command: 'twg get x --json', description: 'd' });
    assert.equal(rw.permissionDecision, undefined);
    assert.deepEqual(rw.updatedInput, { command: 'twg get x', description: 'd' }, shell);
    assert.match(pre(h, shell, { command: 'twg push --force' }).permissionDecisionReason, /^antibody \[star\.deny\] No --force\./, shell);
  }
  assert.deepEqual(pre(h, 'Bash', { command: 'ls', marker: true }).updatedInput, { command: 'injected', marker: true });
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.tool, e.rule]), [
    ['rewrite', 'Bash', 'star.rewrite'], ['block', 'Bash', 'star.deny'], ['rewrite', 'PowerShell', 'star.rewrite'], ['block', 'PowerShell', 'star.deny'], ['rewrite', 'Bash', 'local.inject'],
  ]);
  h.done();
});

test('a hit keeps the file path only on a file-write tool or for a rule that matches on it, and never another tool\'s command', () => {
  const h = tempHome();
  cli(h.env, 'init');
  addRule(h, { id: 'proc.slow', tools: ['mcp__*__start_process'], action: 'warn', match: { input: { timeout_ms: '^\\d{6,}$' } }, message: 'm', cases: { fire: [{ input: { timeout_ms: 600000 } }], pass: [{ input: { timeout_ms: 1000 } }] } });
  addRule(h, { id: 'any.env', tools: ['*'], action: 'warn', match: { filePath: '\\.env$' }, message: 'm', cases: { fire: [{ tool: 'Write', file_path: '/repo/.env' }, { tool: 'mcp__x__write_file', file_path: '/repo/.env' }], pass: [{ tool: 'Write', file_path: '/repo/a.txt' }] } });
  addRule(h, { id: 'write.todo', tools: ['Write'], action: 'warn', match: { input: { content: 'TODO' } }, message: 'm', cases: { fire: [{ input: { content: 'TODO' } }], pass: [{ input: { content: 'done' } }] } });

  assert.match(pre(h, 'mcp__x__start_process', { command: 'UNNAMED-COMMAND --flag', file_path: '/repo/UNNAMED-PATH.txt', timeout_ms: 600000 }).additionalContext, /proc\.slow/);
  assert.match(pre(h, 'mcp__x__write_file', { file_path: '/repo/.env', content: 'UNNAMED-CONTENT' }).additionalContext, /any\.env/);
  assert.match(pre(h, 'Write', { file_path: '/repo/notes.txt', content: 'TODO later' }).additionalContext, /write\.todo/);
  assert.equal(pre(h, 'Write', { file_path: join(ROOT, 'hooks', 'hook.mjs'), content: 'x' }).permissionDecision, 'deny');
  assert.deepEqual(events(h.env).map((e) => [e.kind, e.tool, e.rule, e.command, e.file, e.input]), [
    ['warn', 'mcp__x__start_process', 'proc.slow', null, undefined, { timeout_ms: 600000 }],
    ['warn', 'mcp__x__write_file', 'any.env', null, '/repo/.env', undefined],
    ['warn', 'Write', 'write.todo', null, '/repo/notes.txt', { content: 'TODO later' }],
    ['block', 'Write', 'core.protect-plugin', null, join(ROOT, 'hooks', 'hook.mjs'), undefined],
  ]);
  assert.doesNotMatch(rawLog(h), /UNNAMED/);
  h.done();
});

test('the sweep removes old markers from every state folder but snapshots, each after its own age', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const state = join(h.env.ANTIBODY_HOME, 'state');
  const ago = (days) => new Date(Date.now() - days * 864e5);
  const put = (rel, days) => {
    const f = join(state, rel);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, '{}');
    utimesSync(f, ago(days), ago(days));
  };
  // [folder, a marker this old goes, a marker this old stays]
  const ages = [['calls', 3, 1], ['sessions', 3, 1], ['errors', 3, 1], ['bg', 8, 6], ['plans', 31, 13], ['stop', 31, 13]];
  for (const [dir, gone, kept] of ages) {
    put(join(dir, 'old.json'), gone);
    put(join(dir, 'new.json'), kept);
  }
  put(join('snapshots', '2026-01-01T00-00-00-000Z', 'config.json'), 400);
  utimesSync(join(state, 'snapshots', '2026-01-01T00-00-00-000Z'), ago(400), ago(400));
  put('review.json', 400);
  put('update.json', 400);
  // The sweep runs on one shell call in twenty. This makes the next call that one.
  const dice = join(h.dir, 'dice.cjs');
  writeFileSync(dice, 'Math.random = () => 0;\n');
  const r = spawnSync(process.execPath, ['-r', dice, join(ROOT, 'hooks', 'hook.mjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls -la' }) }), env: h.env, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr], [0, '']);
  // The call itself leaves a marker in state/calls; only the two planted ones are compared.
  for (const [dir] of ages) assert.deepEqual(readdirSync(join(state, dir)).filter((f) => ['old.json', 'new.json'].includes(f)), ['new.json'], `state/${dir} keeps only its recent marker`);
  assert.deepEqual(readdirSync(join(state, 'snapshots')), ['2026-01-01T00-00-00-000Z'], 'snapshots are never swept');
  assert.ok(existsSync(join(state, 'review.json')) && existsSync(join(state, 'update.json')), 'files at the top of state are never swept');
  h.done();
});

test('a config.json that is not an object, or holds a field of the wrong shape, keeps core\'s rules on and doctor names it', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const cfg = join(h.env.ANTIBODY_HOME, 'config.json');
  const bad = [['null', /not an object/], ['[]', /not an object/], ['"core"', /not an object/], ['{"packs":null}', /"packs"/], ['{"packs":"core"}', /"packs"/], ['{"protect":null,"promote":"x","ruleState":[]}', /"promote"/], ['{"protect":{"plugin":"allow"}}', /"protect\.plugin" takes "ask", "deny", "warn"/], ['{"ruleState":{"core.protect-plugin":"enforced","core.stdin-hang":true}}', /"ruleState\.core\.protect-plugin" takes "enforce"/]];
  for (const [text, why] of bad) {
    writeFileSync(cfg, text);
    assert.equal(pre(h, 'Write', { file_path: join(ROOT, 'hooks', 'hook.mjs'), content: 'x' })?.permissionDecision, 'deny', `core.protect-plugin still denies with config.json ${text}`);
    assert.equal(pre(h, 'Bash', { command: 'grep -n TODO' })?.permissionDecision, 'deny', `core.stdin-hang still denies with config.json ${text}`);
    const doc = cli(h.env, 'doctor');
    assert.equal(doc.code, 1, `doctor fails on config.json ${text}`);
    assert.match(doc.out, why, `doctor names what is wrong with ${text}`);
    assert.equal(cli(h.env, 'test').code, 0, `antibody test runs with config.json ${text}`);
  }
  writeFileSync(cfg, '{"packs":["protect-settings",5],"redact":["sekrit-\\\\w+",42]}');
  assert.equal(pre(h, 'Edit', { file_path: join(h.env.CLAUDE_CONFIG_DIR, 'settings.json'), old_string: 'a', new_string: 'b' }, { permission_mode: 'default' })?.permissionDecision, 'ask', 'a list keeps its strings when one entry is bad');
  assert.match(cli(h.env, 'doctor').out, /"packs" holds 5, which is not a string/);
  hook(h.env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command: 'deploy sekrit-abc' }), error: 'Exit code 2\nboom' });
  assert.doesNotMatch(rawLog(h), /sekrit-abc/, 'the good redact pattern still redacts');
  writeFileSync(cfg, 'null');
  assert.equal(cli(h.env, 'rule', 'demote', 'core.stdin-hang').code, 0, 'a state change writes over a config.json that was null');
  assert.deepEqual(JSON.parse(readFileSync(cfg, 'utf8')).ruleState, { 'core.stdin-hang': 'shadow' });
  h.done();
});
