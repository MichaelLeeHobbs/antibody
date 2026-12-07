import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, addRule, call, cli, hook, tempHome } from './helpers.mjs';

const h = tempHome();
process.env.ANTIBODY_HOME = h.env.ANTIBODY_HOME;
process.env.CLAUDE_CONFIG_DIR = h.env.CLAUDE_CONFIG_DIR;
const { ACTIONS, MATCH_KEYS, SCOPE_KEYS, caseContext, compile, evaluate, lint, loadRules, makeContext, testRule, toolIndex, verdictOf, vet } = await import('../lib/rules.mjs');

// Pin the platform so OS-scoped rules behave the same on every CI runner.
const ctx = (command, tool = 'Bash', extra = {}) => makeContext({ tool, input: { command }, cwd: '/repo', platform: 'linux', ...extra });

test('every shipped rule passes its own cases', async () => {
  const { rules, errors } = await loadRules({ packs: ['core', 'git-bash-windows', 'windows-orphans', 'protect-settings'], rulesDir: null, guardsDir: null });
  assert.deepEqual(errors, []);
  assert.ok(rules.length >= 10);
  for (const r of rules) {
    assert.ok((r.cases.fire || []).length, `${r.id} has fire cases`);
    assert.deepEqual(testRule(r), [], r.id);
  }
});

test('data rule: any and not hold sub-matches on the same stage', () => {
  const link = compile({ id: 't.link', match: { name: 'twg', command: '\\blink\\s+artifact\\b', any: [{ hasFlag: '--url' }, { flagValue: { '--type': '^pull-?request$' } }] }, message: 'm' });
  assert.equal(link.check(ctx('twg jira workitem link artifact --id MED-1 --url https://x'))?.action, 'deny');
  assert.equal(link.check(ctx('twg jira workitem link artifact --type pull-request --id MED-1 --target https://x'))?.action, 'deny');
  assert.equal(link.check(ctx('twg jira workitem link artifact --type pr --id MED-1 --target https://x')), null);
  // `a && (b || c) && !d`: a write whose output is piped away, except a transition that only lists.
  const hidden = compile({ id: 't.hidden', match: { name: 'twg', command: '\\b(update|transition)\\b', any: [{ next: '^head\\b' }, { redirect: '^/dev/null$' }], not: { command: '\\btransition\\b', lacksFlag: '--transition-id' } }, message: 'm' });
  assert.equal(hidden.check(ctx('twg jira workitem update --id MED-1 | head')).action, 'deny');
  assert.equal(hidden.check(ctx('twg jira workitem update --id MED-1 > /dev/null')).action, 'deny');
  assert.equal(hidden.check(ctx('twg jira workitem transition --id MED-1 --transition-id 31 | head')).action, 'deny');
  assert.equal(hidden.check(ctx('twg jira workitem transition --id MED-1 | head')), null, 'lists transitions only');
  assert.equal(hidden.check(ctx('twg jira workitem update --id MED-1 > out.txt')), null);
  assert.equal(hidden.check(ctx('twg jira workitem get MED-1 | head')), null, 'a read');
});

test('data rule: deny with flags and stage position', () => {
  const r = compile({ id: 't.get-id', match: { name: 'twg', command: '\\bworkitem\\s+get\\b', hasFlag: '--id' }, message: 'positional keys' });
  assert.equal(r.check(ctx('twg jira workitem get --id MED-1'))?.action, 'deny');
  assert.equal(r.check(ctx('twg jira workitem get MED-1')), null);
  assert.equal(r.check(ctx('grep "workitem get --id" notes.md')), null, 'quoted text is not a command');
});

test('data rule: rewrite operations', () => {
  const run = (rewrite, match, cmd) => compile({ id: 'x', action: 'rewrite', match, rewrite }).check(ctx(cmd))?.command;
  assert.equal(run({ renameFlag: { from: '--destination', to: '--dest' } }, { name: 'twg', hasFlag: '--destination' }, 'twg bb pull-requests create --destination main'), 'twg bb pull-requests create --dest main');
  assert.equal(run({ dropFlag: '--id' }, { name: 'twg', hasFlag: '--id' }, 'twg jira workitem get --id MED-1 -o json'), 'twg jira workitem get -o json');
  assert.equal(run({ dropFlag: '--id', keepValue: true }, { name: 'twg', hasFlag: '--id' }, 'twg jira workitem get --id MED-1'), 'twg jira workitem get MED-1');
  assert.equal(run({ insertAfterName: ' --no-pager' }, { name: 'git' }, 'git log -1'), 'git --no-pager log -1');
  assert.equal(run({ replace: { find: '^tail\\s+-(\\d+)', with: 'tail -n $1' } }, { name: 'tail' }, 'cd x && tail -5 a b'), 'cd x && tail -n 5 a b');
});

test('data rule: next stage, redirect, whole-command and file path matches', () => {
  const hidden = compile({ id: 'h', match: { name: 'twg', command: '\\b(create|update)\\b', next: '^(grep|head|tail)\\b' }, message: 'm' });
  assert.ok(hidden.check(ctx('twg jira workitem create --x | grep key')));
  assert.equal(hidden.check(ctx('twg jira workitem create --x > out.txt')), null);
  const toNull = compile({ id: 'n', match: { name: 'twg', redirect: '^/dev/null$' }, message: 'm' });
  assert.ok(toNull.check(ctx('twg jira workitem update --x > /dev/null 2>&1')));
  const file = compile({ id: 'f', tools: ['Write'], match: { filePath: '\\.env$' }, message: 'm' });
  assert.ok(file.check(makeContext({ tool: 'Write', input: { file_path: 'C:\\repo\\.env' } })));
});

test('evaluate: shadow rules only report; rewrites apply before denies; scope filters', () => {
  const rules = [
    compile({ id: 'shadowed', match: { name: 'ls' }, state: 'shadow', message: 's' }),
    compile({ id: 'fix-tail', action: 'rewrite', match: { name: 'tail' }, rewrite: { replace: { find: '^tail\\s+-(\\d+)', with: 'tail -n $1' } }, message: 'r' }),
    compile({ id: 'no-short-tail', match: { name: 'tail', raw: '^tail\\s+-\\d' }, message: 'd' }),
    compile({ id: 'win-only', match: { name: 'ls' }, scope: { os: 'win32' }, message: 'w' }),
    compile({ id: 'portal-only', action: 'warn', match: { name: 'pnpm' }, scope: { cwd: '/web-app(/|$)' }, message: 'no turbo here' }),
  ];
  const a = evaluate(ctx('ls'), rules);
  assert.equal(a.decision, null);
  assert.deepEqual(a.hits.map((x) => [x.rule.id, Boolean(x.shadow)]), [['shadowed', true]]);
  const b = evaluate(ctx('tail -5 a b'), rules);
  assert.equal(b.command, 'tail -n 5 a b');
  assert.equal(b.decision, null, 'the rewritten command no longer trips the deny');
  const c = evaluate(makeContext({ tool: 'Bash', input: { command: 'pnpm turbo run x' }, cwd: 'D:\\src\\web-app', platform: 'linux' }), rules);
  assert.deepEqual(c.notes, ['[portal-only] no turbo here']);
  assert.equal(evaluate(ctx('ls', 'Bash', { platform: 'win32' }), rules).decision, 'deny');
});

test('a rule that throws never blocks', () => {
  const r = compile({ id: 'boom', check() { throw new Error('x'); } });
  assert.equal(evaluate(ctx('ls'), [r]).decision, null);
});

test('local data rules and guards load, and config overrides state', async () => {
  mkdirSync(join(h.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  mkdirSync(join(h.env.ANTIBODY_HOME, 'guards'), { recursive: true });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'rules', 'a.json'), JSON.stringify([{ id: 'local.a', match: { name: 'foo' }, message: 'm', cases: { fire: ['foo'], pass: ['bar'] } }]));
  writeFileSync(join(h.env.ANTIBODY_HOME, 'guards', 'g.mjs'), "export default { id: 'guard.g', check: (ctx) => /danger/.test(ctx.command) ? 'no' : null };");
  writeFileSync(join(h.env.ANTIBODY_HOME, 'config.json'), JSON.stringify({ ruleState: { 'local.a': 'shadow' } }));
  const { resetConfigCache } = await import('../lib/config.mjs');
  resetConfigCache();
  const { rules, errors } = await loadRules();
  assert.deepEqual(errors, []);
  const a = rules.find((r) => r.id === 'local.a');
  const g = rules.find((r) => r.id === 'guard.g');
  assert.equal(a.state, 'shadow');
  assert.deepEqual(g.tools, ['Bash', 'PowerShell']);
  assert.equal(evaluate(ctx('run danger'), rules).decision, 'deny');
  h.done();
});

test('dropFlag leaves the rest of the command exactly as it was', () => {
  const r = compile({ id: 'd', action: 'rewrite', match: { name: 'twg', hasFlag: '--id' }, rewrite: { dropFlag: '--id', keepValue: true } });
  assert.equal(r.check(ctx('twg get --id MED-1 --message "a  b"')).command, 'twg get MED-1 --message "a  b"');
  const end = compile({ id: 'e', action: 'rewrite', match: { name: 'twg', hasFlag: '--json' }, rewrite: { dropFlag: '--json', keepValue: true } });
  assert.equal(end.check(ctx('twg get "x  y" --json')).command, 'twg get "x  y"');
});

// A call to any tool, as the hook builds it.
const on = (tool, input = {}, agent = {}) => makeContext({ tool, input, cwd: '/repo', platform: 'linux', ...agent });
const decides = (rule, c) => evaluate(c, [rule]).decision;

test('data rule: input holds a regex per field of the call, and notInput the fields that must not match', () => {
  const r = compile({ id: 't.grep', tools: ['Grep'], match: { input: { path: '(^|/)node_modules(/|$)', output_mode: '^(content)?$' }, notInput: { glob: '\\.d\\.ts$' } }, message: 'm' });
  assert.equal(decides(r, on('Grep', { pattern: 'x', path: 'web/node_modules' })), 'deny', 'a missing field is matched as an empty string');
  assert.equal(decides(r, on('Grep', { pattern: 'x', path: 'web/node_modules', output_mode: 'content' })), 'deny');
  assert.equal(decides(r, on('Grep', { pattern: 'x', path: 'web/src' })), null, 'one listed field does not match');
  assert.equal(decides(r, on('Grep', { pattern: 'x', path: 'web/node_modules', output_mode: 'count' })), null, 'every listed field must match');
  assert.equal(decides(r, on('Grep', { pattern: 'x', path: 'web/node_modules', glob: '*.d.ts' })), null, 'a notInput field matches');
  assert.equal(decides(r, on('Glob', { pattern: 'x', path: 'web/node_modules' })), null, 'not one of its tools');

  // A value that is not a string is matched as JSON.
  const json = compile({ id: 't.json', tools: ['Grep'], match: { input: { multiline: '^true$', '-A': '^\\d{3,}$', paths: '"/etc/' } }, message: 'm' });
  assert.equal(decides(json, on('Grep', { multiline: true, '-A': 500, paths: ['/tmp/a', '/etc/b'] })), 'deny');
  assert.equal(decides(json, on('Grep', { multiline: true, '-A': 5, paths: ['/tmp/a', '/etc/b'] })), null);
  assert.equal(decides(json, on('Grep', { multiline: 'true ', '-A': 500, paths: ['/etc/b'] })), null, 'a string is matched as it is');
});

test('data rule: input is checked before the shell keys, and an empty match fires on every call of a non-shell tool', () => {
  const bg = compile({ id: 't.bg', tools: ['Bash'], match: { name: 'pnpm', input: { run_in_background: '^true$' } }, message: 'm' });
  assert.equal(decides(bg, on('Bash', { command: 'pnpm dev', run_in_background: true })), 'deny');
  assert.equal(decides(bg, on('Bash', { command: 'pnpm dev' })), null, 'the input does not match');
  assert.equal(decides(bg, on('Bash', { command: 'node dev.mjs', run_in_background: true })), null, 'no stage matches');

  const any = compile({ id: 't.any-task', tools: ['Task', 'Bash'], action: 'ask', match: {}, message: 'm' });
  assert.equal(decides(any, on('Task', { prompt: 'x' })), 'ask', 'a tool-only trigger');
  assert.equal(decides(any, on('Task')), 'ask');
  assert.equal(decides(any, on('Agent', { prompt: 'x' })), null);
  assert.equal(decides(any, on('Bash')), null, 'a shell tool is matched by its command, as before');
  assert.equal(decides(any, on('Bash', { command: 'ls' })), 'ask');

  // Shell keys never hold on a call that has no command, whatever tools the rule lists.
  const sh = compile({ id: 't.shell-keys', tools: ['*'], match: { name: 'grep' }, message: 'm' });
  assert.equal(decides(sh, on('Grep', { pattern: 'grep' })), null);
  assert.equal(decides(sh, on('Bash', { command: 'grep -r x .' })), 'deny');
  // No rewrite of another tool's input.
  const rw = compile({ id: 't.rw', tools: ['Grep'], action: 'rewrite', match: { input: { path: 'x' } }, rewrite: { replace: { find: 'x', with: 'y' } }, message: 'm' });
  assert.deepEqual(evaluate(on('Grep', { path: 'x' }), [rw]).hits, []);
});

test('tools: an entry may hold * as a glob over the tool name', () => {
  const r = compile({ id: 't.mcp', tools: ['mcp__*__start_session', 'Web*'], match: {}, message: 'm' });
  assert.equal(decides(r, on('mcp__abc__start_session')), 'deny');
  assert.equal(decides(r, on('mcp__another-server__start_session')), 'deny');
  assert.equal(decides(r, on('mcp__abc__list_sessions')), null);
  assert.equal(decides(r, on('mcp__abc__start_session_now')), null, 'the glob covers the whole name');
  assert.equal(decides(r, on('WebFetch')), 'deny');
  assert.equal(decides(r, on('Grep')), null);
  // Only * is special: a dot in an entry is a dot.
  const dot = compile({ id: 't.dot', tools: ['mcp__a.b__*'], match: {}, message: 'm' });
  assert.equal(decides(dot, on('mcp__a.b__x')), 'deny');
  assert.equal(decides(dot, on('mcp__aXb__x')), null);
  assert.equal(decides(compile({ id: 't.all', tools: ['*'], match: { input: { path: '^/etc' } }, message: 'm' }), on('Glob', { path: '/etc' })), 'deny');
});

test('scope.agent: "main", "subagent" or a regex on the agent type, each proven by a firing and a passing case', () => {
  const scoped = (agent, cases = {}) => compile({ id: 't.scoped', tools: ['Grep'], scope: { agent }, match: { input: { path: 'node_modules' } }, message: 'm', cases });
  const grep = { tool: 'Grep', input: { path: 'web/node_modules' } };
  const main = grep;
  const sub = { ...grep, agent_id: 'a1' };
  const explore = { ...grep, agent_type: 'Explore' };
  const general = { ...grep, agent_type: 'general-purpose' };
  for (const [agent, fire, pass] of [['main', main, sub], ['main', main, explore], ['subagent', sub, main], ['subagent', explore, main], ['^Explore$', explore, general], ['^Explore$', explore, main]]) {
    assert.deepEqual(testRule(scoped(agent, { fire: [fire], pass: [pass] })), [], `${agent}: ${JSON.stringify(fire)} fires, ${JSON.stringify(pass)} passes`);
    // The two cases differ only in the agent, so swapped they must both fail.
    assert.deepEqual(testRule(scoped(agent, { fire: [pass], pass: [fire] })).map((f) => f.want), ['fire', 'pass'], `${agent}: swapped cases fail`);
  }
  // The same through evaluate(), with the agent as the hook passes it.
  const input = { path: 'web/node_modules' };
  assert.equal(decides(scoped('main'), on('Grep', input)), 'deny');
  assert.equal(decides(scoped('main'), on('Grep', input, { agentId: 'a1', agentType: 'Explore' })), null);
  assert.equal(decides(scoped('subagent'), on('Grep', input, { agentId: 'a1' })), 'deny');
  assert.equal(decides(scoped('subagent'), on('Grep', input)), null);
  assert.equal(decides(scoped('^(Explore|Plan)$'), on('Grep', input, { agentId: 'a1', agentType: 'Plan' })), 'deny');
  assert.equal(decides(scoped('^(Explore|Plan)$'), on('Grep', input, { agentId: 'a1', agentType: 'general-purpose' })), null);
  assert.equal(decides(scoped('^(Explore|Plan)$'), on('Grep', input)), null, 'the main session has no agent type');
});

test('a scope that cannot be read keeps its own rule out and no other', () => {
  const broken = compile({ id: 't.broken', tools: ['Grep'], scope: { agent: '(' }, match: {}, message: 'm' });
  const sound = compile({ id: 't.sound', tools: ['Grep'], action: 'ask', match: {}, message: 'm' });
  const res = evaluate(on('Grep', { path: 'x' }, { agentId: 'a1', agentType: 'Explore' }), [broken, sound]);
  assert.equal(res.decision, 'ask');
  assert.deepEqual(res.hits.map((x) => x.rule.id), ['t.sound']);
});

test('cases: a case names its tool, input and agent, and a tool-only rule passes on another tool', () => {
  const r = compile({ id: 't.start', tools: ['mcp__*__start_session'], scope: { agent: 'subagent' }, match: {}, message: 'm', cases: { fire: [{ agent_type: 'Explore' }, { tool: 'mcp__abc__start_session', agent_id: 'a1' }], pass: [{ tool: 'mcp__abc__list_sessions', agent_type: 'Explore' }, { tool: 'mcp__abc__start_session' }] } });
  assert.deepEqual(testRule(r), []);
  const wrong = compile({ ...r, check: undefined, cases: { fire: [{ tool: 'mcp__abc__list_sessions', agent_type: 'Explore' }], pass: [{ tool: 'mcp__abc__start_session', agent_type: 'Explore' }] } });
  assert.deepEqual(testRule(wrong).map((f) => [f.want, f.got.split(':')[0]]), [['fire', 'pass'], ['pass', 'deny']]);
  // A case's input sits beside the command or file path it names.
  const bg = compile({ id: 't.bg', tools: ['Bash'], match: { name: 'pnpm', input: { run_in_background: '^true$' } }, message: 'm', cases: { fire: [{ command: 'pnpm dev', input: { run_in_background: true } }], pass: ['pnpm dev', { command: 'node x', input: { run_in_background: true } }] } });
  assert.deepEqual(testRule(bg), []);
});

test('verdictOf rebuilds a logged call from its command, file, named input fields and agent', () => {
  const rules = [
    compile({ id: 't.sub-grep', tools: ['Grep'], scope: { agent: 'subagent' }, match: { input: { path: 'node_modules' } }, message: 'm' }),
    compile({ id: 't.explore-ls', tools: ['Bash'], scope: { agent: '^Explore$' }, match: { name: 'ls' }, message: 'm' }),
    compile({ id: 't.env', tools: ['Write'], action: 'ask', match: { filePath: '\\.env$' }, message: 'm' }),
  ];
  assert.equal(verdictOf({ kind: 'block', tool: 'Grep', input: { path: 'web/node_modules' }, agent_id: 'a1', agent_type: 'Explore' }, rules), 'deny:t.sub-grep');
  assert.equal(verdictOf({ kind: 'failure', tool: 'Grep', input: { path: 'web/node_modules' } }, rules), 'allow', 'the main session made this call');
  assert.equal(verdictOf({ kind: 'failure', tool: 'Grep', input: { path: 'web/src' }, agent_id: 'a1' }, rules), 'allow');
  assert.equal(verdictOf({ kind: 'failure', tool: 'Bash', command: 'ls -la', agent_id: 'a1', agent_type: 'Explore' }, rules), 'deny:t.explore-ls');
  assert.equal(verdictOf({ kind: 'failure', tool: 'Bash', command: 'ls -la' }, rules), 'allow');
  assert.equal(verdictOf({ kind: 'ask', tool: 'Write', file: '/repo/.env' }, rules), 'ask:t.env');
});

test('vet: an unknown action, match key or scope key and a rewrite on a non-shell tool are each named', () => {
  const base = { id: 'v', tools: ['Grep'], match: { input: { path: 'x' } }, message: 'm' };
  assert.deepEqual(vet(base), []);
  assert.deepEqual(vet({ id: 'v', match: { name: 'git', any: [{ hasFlag: '-f' }, { not: { raw: 'x' } }] }, scope: { os: 'win32', cwd: 'x', agent: 'main' }, action: 'rewrite', rewrite: { dropFlag: '-f' } }), []);
  const one = (rule, re) => { const p = vet(rule); assert.equal(p.length, 1, JSON.stringify(p)); assert.match(p[0], re); };
  one({ ...base, action: 'block' }, /unknown action "block"/);
  one({ ...base, match: { input: { path: 'x' }, inputs: { path: 'x' } } }, /unknown match key "inputs"/);
  one({ id: 'v', match: { name: 'git', any: [{ hasFlg: '-f' }] } }, /unknown match key "hasFlg" in "any"/);
  one({ id: 'v', match: { name: 'git', not: { input: { x: 'y' } } } }, /unknown match key "input" in "not"/);
  one({ ...base, scope: { agent: 'main', agents: 'main' } }, /unknown scope key "agents"/);
  one({ ...base, action: 'rewrite' }, /"rewrite".*Grep/);
  one({ id: 'v', tools: ['Bash', 'mcp__*'], action: 'rewrite', match: { name: 'x' } }, /"rewrite".*mcp__\*/);
  one({ ...base, match: { input: 'path' } }, /"input"/);
  one({ id: 'v', match: { name: 'x' }, message: 'm', quiet: true }, /"quiet".*only on action "rewrite"/);
  one({ id: 'v', action: 'rewrite', match: { name: 'x' }, rewrite: { dropFlag: '-f' }, quiet: 'yes' }, /"quiet" takes true or false/);
  assert.deepEqual(vet({ id: 'v', action: 'rewrite', match: { name: 'x' }, rewrite: { dropFlag: '-f' }, quiet: true }), []);
  // The lists are the whole of what is accepted.
  // (With a message, which a hint has to have: test/hints.test.mjs covers the hint that lacks one.)
  for (const a of ACTIONS) assert.deepEqual(vet({ id: 'v', action: a, match: { name: 'x' }, message: 'm' }), [], a);
  for (const k of SCOPE_KEYS) assert.deepEqual(vet({ ...base, scope: { [k]: 'x' } }), [], k);
  assert.ok(MATCH_KEYS.includes('input') && MATCH_KEYS.includes('notInput') && MATCH_KEYS.includes('filePath'));
});

test('the match keys vet accepts are the ones compile() reads, no more and no fewer', () => {
  // compile() and stageMatches() read every match key as `m.<key>`.
  const read = new Set([...readFileSync(join(ROOT, 'lib', 'rules.mjs'), 'utf8').matchAll(/\bm\.([A-Za-z]+)\b/g)].map((x) => x[1]));
  assert.ok(read.size >= 15, `found ${[...read]}`);
  assert.deepEqual([...read].sort(), [...MATCH_KEYS].sort());
});

test('toolIndex: the tools of every rule that is not retired, as patterns', () => {
  const rules = [
    compile({ id: 'a', tools: ['Bash', 'Grep'], match: {}, message: 'm' }),
    compile({ id: 'b', tools: ['mcp__*__start_session'], state: 'shadow', match: {}, message: 'm' }),
    compile({ id: 'c', tools: ['Glob'], state: 'retired', match: {}, message: 'm' }),
  ];
  const covers = (list, tool) => toolIndex(list).some((src) => new RegExp(src).test(tool));
  assert.equal(covers(rules, 'Grep'), true);
  assert.equal(covers(rules, 'mcp__abc__start_session'), true, 'a shadow rule still runs');
  assert.equal(covers(rules, 'mcp__abc__list_sessions'), false);
  assert.equal(covers(rules, 'Glob'), false, 'a retired rule does not');
  assert.equal(covers(rules, 'Grepper'), false, 'a name is matched whole');
  assert.equal(covers([...rules, compile({ id: 'd', tools: ['*'], check: () => null })], 'Glob'), true, 'a rule on * covers every tool');
});

// The rules a Markdown file shows in its fenced json blocks, at any indent. The other json blocks
// are settings, issue snippets and patches, some of them not whole JSON.
function rulesShownIn(...path) {
  const json = (text) => { try { return JSON.parse(text); } catch { return {}; } };
  return [...readFileSync(join(ROOT, ...path), 'utf8').matchAll(/```json\r?\n([\s\S]*?)\r?\n[ \t]*```/g)].map((x) => json(x[1])).filter((x) => x.id && x.match);
}
// What `rule add` asks of a rule: known keys, a fire and a pass case, all passing.
function addable(r) {
  assert.deepEqual(vet(r), [], r.id);
  assert.ok(r.cases.fire.length && r.cases.pass.length, r.id);
  assert.deepEqual(testRule(compile(r)), [], r.id);
}

test('every rule the README shows is one rule add would take: known keys, a fire and a pass case, all passing', () => {
  const shown = rulesShownIn('README.md');
  assert.deepEqual(shown.map((r) => r.id), ['mycli.show-positional', 'grep.whole-node-modules', 'mycli.ids-positional']);
  for (const r of shown) addable(r);
});

test('the hint the review prompt shows is a whole hint rule, and rule add takes it in shadow', () => {
  const shown = rulesShownIn('commands', 'review.md');
  assert.deepEqual(shown.map((r) => [r.id, r.action]), [['mycli.ids-positional', 'hint']]);
  const [r] = shown;
  // What the prompt tells the review every hint carries.
  assert.ok(Array.isArray(r.tools) && r.tools.length, 'tools');
  assert.ok(typeof r.message === 'string' && r.message, 'message');
  assert.match(r.issue, /^AB-\d{4}$/);
  addable(r);
  const t = tempHome();
  cli(t.env, 'init');
  addRule(t, r, { promote: false });
  assert.match(cli(t.env, 'rules').out, /^shadow +hint +0 hits +mycli\.ids-positional /m);
  t.done();
});

const ruleFile = (dir, name, rule) => { const f = join(dir, name); writeFileSync(f, JSON.stringify(rule)); return f; };

test('rule add refuses an unknown match key, scope key or action and a rewrite on a non-shell tool, naming each', () => {
  const t = tempHome();
  cli(t.env, 'init');
  const grep = { tools: ['Grep'], match: { input: { path: 'node_modules' } }, message: 'm', cases: { fire: [{ input: { path: 'node_modules' } }], pass: [{ input: { path: 'src' } }] } };
  const add = (name, rule) => cli(t.env, 'rule', 'add', ruleFile(t.dir, `${name}.json`, { id: `t.${name}`, ...rule }));
  const refused = (name, rule, re) => { const r = add(name, rule); assert.equal(r.code, 1, `${name}: ${r.out}`); assert.match(r.err, re); assert.match(r.err, new RegExp(`^t\\.${name}: `)); };
  refused('key', { ...grep, match: { ...grep.match, inputs: { path: 'x' } } }, /unknown match key "inputs"/);
  // Before this check the misspelt key was ignored, so the rule matched every stage and its cases passed.
  refused('stage-key', { match: { nmae: 'ls' }, message: 'm', cases: { fire: ['ls'], pass: [{ tool: 'Bash', command: '' }] } }, /unknown match key "nmae"/);
  refused('scope', { ...grep, scope: { agnet: 'main' } }, /unknown scope key "agnet"/);
  refused('action', { ...grep, action: 'block' }, /unknown action "block"/);
  refused('rewrite', { ...grep, action: 'rewrite' }, /"rewrite".*Grep/);
  assert.deepEqual(cli(t.env, 'rules').out.match(/t\.[\w-]+/g), null, 'nothing was added');
  const ok = add('ok', grep);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /added t\.ok \(shadow\)/);
  t.done();
});

test('replay: a non-shell rule shows as a changed verdict, judged with the logged input and agent', () => {
  const t = tempHome();
  cli(t.env, 'init');
  const grep = (path, extra) => hook(t.env, { hook_event_name: 'PostToolUseFailure', ...call('Grep', { pattern: 'TODO', path }, extra), error: 'ripgrep timed out' });
  grep('web/node_modules', { agent_id: 'a1', agent_type: 'Explore' });
  grep('web/node_modules', { agent_id: 'a2', agent_type: 'Explore' });
  grep('web/node_modules');
  grep('web/src', { agent_id: 'a1', agent_type: 'Explore' });
  const snap = cli(t.env, 'snapshot').out.trim();
  mkdirSync(join(t.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  ruleFile(join(t.env.ANTIBODY_HOME, 'rules'), 'grep.json', { id: 'grep.node-modules', tools: ['Grep'], state: 'enforce', scope: { agent: 'subagent' }, match: { input: { path: 'node_modules' } }, message: 'm', cases: { fire: [{ agent_type: 'Explore', input: { path: 'node_modules' } }], pass: [{ input: { path: 'node_modules' } }] } });
  const r = cli(t.env, 'replay', '--before', snap);
  assert.match(r.out, /CHANGED allow -> deny:grep\.node-modules .* Grep \{.*"path":"web\/node_modules"/);
  assert.match(r.out, /replay: 3 distinct calls from the last 30 days, 1 verdicts changed/, 'the two Explore calls are one, the main session\'s is another');
  const plain = cli(t.env, 'replay').out;
  assert.match(plain, /replay: 3 distinct calls/);
  assert.match(plain, /^\s+1 {2}deny:grep\.node-modules$/m);
  t.done();
});

test('only a shell tool has a command: on any other tool a command field is an input field, and nothing is rewritten', () => {
  const mcp = (command) => on('mcp__x__start_process', { command, timeout_ms: 1000 });
  const bash = (command) => on('Bash', { command });
  assert.equal(mcp('twg get x --json').command, null);
  assert.deepEqual(mcp('twg get x --json').stages, []);
  assert.equal(mcp('twg get x --json').input.command, 'twg get x --json');

  // Rules written for shell commands, `*` ones included, stay on Bash and PowerShell.
  const deny = compile({ id: 't.star-deny', tools: ['*'], match: { name: 'twg', hasFlag: '--json' }, message: 'm' });
  const whole = compile({ id: 't.star-whole', tools: ['*'], action: 'ask', match: { whole: '^twg' }, message: 'm' });
  const rewrite = compile({ id: 't.star-rw', tools: ['*'], action: 'rewrite', match: { name: 'twg', hasFlag: '--json' }, rewrite: { dropFlag: '--json', keepValue: true }, message: 'm' });
  for (const r of [deny, whole]) {
    assert.equal(decides(r, mcp('twg get x --json')), null, r.id);
    assert.equal(decides(r, bash('twg get x --json')), r.action, r.id);
    assert.equal(decides(r, on('PowerShell', { command: 'twg get x --json' })), r.action, r.id);
  }
  const untouched = { decision: null, reason: null, command: null, rewrites: [], notes: [], hits: [] };
  assert.deepEqual(evaluate(mcp('twg get x --json'), [rewrite]), untouched);
  assert.deepEqual(evaluate(mcp('twg get x --json'), [{ ...rewrite, state: 'shadow' }]), untouched, 'a shadow rewrite reports nothing it could not do');
  assert.equal(evaluate(bash('twg get x --json'), [rewrite]).command, 'twg get x');

  // Code that returns a rewrite changes nothing on another tool either, whatever its own action.
  const returnsRewrite = (action, state = 'enforce') => compile({ id: `t.code-${action}`, tools: ['*'], action, state, check: () => ({ action: 'rewrite', command: 'injected', message: 'm' }) });
  for (const tool of ['Grep', 'Write', 'mcp__x__start_process']) {
    for (const r of [returnsRewrite('rewrite'), returnsRewrite('rewrite', 'shadow'), returnsRewrite('deny')]) assert.deepEqual(evaluate(on(tool, { pattern: 'x', command: 'ls' }), [r]), untouched, `${tool} ${r.id} ${r.state}`);
  }
  assert.equal(evaluate(bash('ls'), [returnsRewrite('rewrite')]).command, 'injected');

  // The field is matched by name, like any other.
  const byInput = compile({ id: 't.proc', tools: ['mcp__*__start_process'], match: { input: { command: '^twg\\b' } }, message: 'm' });
  assert.equal(decides(byInput, mcp('twg get x')), 'deny');
  assert.equal(decides(byInput, mcp('ls')), null);
  // And whatever it holds, an empty match fires on every call and an input match on its own fields.
  const every = compile({ id: 't.every', tools: ['mcp__*__start_process'], action: 'ask', match: {}, message: 'm' });
  const timed = compile({ id: 't.timed', tools: ['mcp__*__start_process'], action: 'ask', match: { input: { timeout_ms: '^1000$' } }, message: 'm' });
  for (const command of ['ls', '  ', '# c', '', 'a | b']) for (const r of [every, timed]) assert.equal(decides(r, mcp(command)), 'ask', `${r.id} on ${JSON.stringify(command)}`);

  // So a case that gives a command runs on the rule's first shell tool, wherever that sits in `tools`.
  const mixed = compile({ id: 't.mixed', tools: ['Write', 'PowerShell', 'Bash'], match: { name: 'rm' }, message: 'm', cases: { fire: ['rm x', { command: 'rm y' }], pass: ['ls', { file_path: '/repo/rm' }] } });
  assert.deepEqual(testRule(mixed), []);
  assert.deepEqual(['rm x', { command: 'rm y' }, { file_path: '/repo/rm' }, { input: { content: 'x' } }, { tool: 'Bash', command: 'rm z' }].map((c) => caseContext(mixed, c).tool), ['PowerShell', 'PowerShell', 'Write', 'Write', 'Bash']);
  assert.equal(caseContext(compile({ id: 't.w', tools: ['Write', '*'], match: {} }), 'ls').tool, 'Bash');
});

test('vet names a match that is no object, a tools list that is empty or holds no tool name, and an agent scope that is no string', () => {
  const base = { id: 'v', tools: ['Grep'], match: { input: { path: 'x' } }, message: 'm' };
  const one = (rule, re) => { const p = vet(rule); assert.equal(p.length, 1, JSON.stringify(p)); assert.match(p[0], re); };
  one({ ...base, match: 'path' }, /"match".*"path"/);
  one({ ...base, match: ['path'] }, /"match".*\["path"\]/);
  one({ ...base, match: 5 }, /"match".*5/);
  one({ ...base, tools: [] }, /"tools" is empty/);
  one({ ...base, tools: [5] }, /"tools".*5/);
  one({ ...base, tools: ['Grep', null] }, /"tools".*null/);
  one({ ...base, tools: [''] }, /"tools".*""/);
  one({ ...base, scope: { agent: 5 } }, /scope key "agent".*5/);
  one({ ...base, scope: { agent: ['main'] } }, /scope key "agent".*\["main"\]/);
  assert.deepEqual(vet({ ...base, tools: 'Grep', scope: { agent: 'main' } }), [], 'one tool may be given as a string');
});

test('testRule runs any rule file without throwing: a rule it cannot place fails its fire cases', () => {
  const cases = { fire: [{ input: { path: 'x' } }], pass: ['ls'] };
  for (const tools of [[], [5], [null], [undefined]]) {
    const r = compile({ id: 't.odd', tools, match: {}, message: 'm', cases });
    assert.deepEqual(testRule(r).map((f) => [f.want, f.got]), [['fire', 'pass']], JSON.stringify(tools));
    assert.equal(evaluate(on('Bash', { command: 'ls' }), [r, compile({ id: 't.ls', match: { name: 'ls' }, message: 'm' })]).decision, 'deny', 'and the rules beside it still act');
  }
  const junk = compile({ id: 't.junk', match: { name: 'ls' }, message: 'm', cases: { fire: [null, 5], pass: [null] } });
  assert.deepEqual(testRule(junk).map((f) => f.want), ['fire', 'fire']);
});

test('antibody test marks a rule it cannot run as failing and still prints its summary', () => {
  const t = tempHome();
  cli(t.env, 'init');
  mkdirSync(join(t.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  const cases = { fire: [{ input: { path: 'x' } }], pass: ['ls'] };
  ruleFile(join(t.env.ANTIBODY_HOME, 'rules'), 'odd.json', [
    { id: 'odd.no-tools', tools: [], match: {}, message: 'm', cases },
    { id: 'odd.number', tools: [5], match: {}, message: 'm', cases },
    { id: 'odd.null', tools: [null], match: {}, message: 'm', cases },
    { id: 'fine.ls', match: { name: 'ls', hasFlag: '-R' }, message: 'm', cases: { fire: ['ls -R'], pass: ['ls'] } },
  ]);
  const r = cli(t.env, 'test');
  assert.equal(r.code, 1);
  assert.equal(r.err, '', 'no stack');
  for (const id of ['odd.no-tools', 'odd.number', 'odd.null']) assert.match(r.out, new RegExp(`^FAIL  ${id.replace('.', '\\.')}  `, 'm'));
  assert.match(r.out, /^ok {4}fine\.ls {2}/m);
  assert.match(r.out, /^\d+ rules, 3 failing$/m);
  // The same file leaves the rules beside it working in the hook.
  assert.equal(hook(t.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'ls -R' }) }).permissionDecision, 'deny');
  assert.equal(hook(t.env, { hook_event_name: 'PreToolUse', ...call('Grep', { pattern: 'x', path: 'x' }) }), null);
  t.done();
});

test('a case\'s input.command reaches the rule: a rule on an MCP tool\'s command passes rule add and denies live', () => {
  const t = tempHome();
  cli(t.env, 'init');
  const f = ruleFile(t.dir, 'proc.json', { id: 'proc.no-twg', tools: ['mcp__*__start_process'], match: { input: { command: '^twg\\b' } }, message: 'm', cases: { fire: [{ input: { command: 'twg get x', timeout_ms: 1000 } }], pass: [{ input: { command: 'ls', timeout_ms: 1000 } }, { input: { timeout_ms: 1000 } }] } });
  const add = cli(t.env, 'rule', 'add', f);
  assert.equal(add.code, 0, add.err);
  assert.match(cli(t.env, 'rule', 'promote', 'proc.no-twg').out, /shadow -> enforce/);
  const start = (command) => hook(t.env, { hook_event_name: 'PreToolUse', ...call('mcp__x__start_process', { command, timeout_ms: 1000 }) });
  assert.equal(start('twg get x').permissionDecision, 'deny');
  assert.equal(start('ls'), null);
  t.done();
});

test('lint: a \\bverb\\b regex that also matches verb-suffix, and a guard that refuses --help', () => {
  const rule = (r) => compile({ action: 'deny', message: 'm', ...r });
  const msgs = (r) => lint(r).map((x) => x.message);
  assert.deepEqual(lint(rule({ id: 'a', match: { command: '\\bpush\\b' }, cases: { fire: ['git push'], pass: ['ls'] } })).map((x) => x.refuse), [true], 'the regex finding refuses');
  assert.deepEqual(lint(rule({ id: 'g', match: { name: 'twg', hasFlag: '--force' }, cases: { fire: ['twg push --force'], pass: ['twg push'] } })).map((x) => x.refuse), [false], 'the --help finding only warns');
  // `-` is a word boundary, so `push\b` catches `push-mirror`, alone or with context around it.
  assert.match(msgs(rule({ id: 'a', match: { command: '^git\\s+push\\b' }, cases: { fire: ['git push --force'], pass: ['git status'] } }))[0], /\\bpush\\b.*"push-…".*\\bpush\(\?!\[\\w-\]\)/);
  assert.equal(msgs(rule({ id: 'a', match: { raw: '\\bclose\\b' }, cases: { fire: ['tool close 3'], pass: ['ls'] } })).length, 1);
  assert.deepEqual(msgs(rule({ id: 'a', match: { command: '^git\\s+push(?![\\w-])' }, cases: { fire: ['git push --force'], pass: ['git status'] } })), []);
  assert.deepEqual(msgs(rule({ id: 'a', match: { command: '\\bpush\\b(?!-)' }, cases: { fire: ['git push'], pass: ['ls'] } })), []);
  // Inside `any` and `not` too.
  assert.equal(msgs(rule({ id: 'a', match: { name: 'git', any: [{ command: '\\bpush\\b' }] }, cases: { fire: ['git push'], pass: ['git status --help'] } })).length, 1);

  // A guard on a named command that still refuses its own call with --help.
  const guard = { id: 'g', match: { name: 'twg', hasFlag: '--force' }, cases: { fire: ['twg push --force'], pass: ['twg push'] } };
  assert.match(msgs(rule(guard))[0], /refuses "twg push --force --help"/);
  assert.match(msgs(rule({ ...guard, action: 'ask' }))[0], /asks about/);
  assert.deepEqual(msgs(rule({ ...guard, match: { ...guard.match, lacksFlag: '--help' }, cases: { fire: ['twg push --force'], pass: ['twg push', 'twg push --force --help'] } })), []);
  assert.deepEqual(msgs(rule({ ...guard, cases: { fire: ['twg push --force'], pass: ['twg push', 'twg help push'] } })), [], 'a pass case shows the rule thought about help');
  assert.deepEqual(msgs(rule({ ...guard, action: 'warn' })), [], 'a warn stops nothing');
  assert.deepEqual(msgs(rule({ id: 'g', match: { command: 'twg.*--force' }, cases: { fire: ['twg push --force'], pass: ['twg push'] } })).filter((m) => /--help/.test(m)), [], 'only a rule that names its command');

  // A loose word that only keeps the rule from firing is no false positive; a `not` inside a `not` fires again.
  const base = { id: 'n', match: { name: 'git' }, cases: { fire: ['git push'], pass: ['git status --help'] } };
  assert.deepEqual(msgs(rule({ ...base, match: { name: 'git', notRaw: '\\bstatus\\b', notWhole: '\\bhelp\\b' } })).filter((m) => /regex/.test(m)), []);
  assert.deepEqual(msgs(rule({ ...base, match: { name: 'git', not: [{ command: '\\bdry\\b' }] } })).filter((m) => /regex/.test(m)), []);
  assert.equal(msgs(rule({ ...base, match: { name: 'git', not: [{ notRaw: '\\bpush\\b' }] } })).filter((m) => /regex/.test(m)).length, 1);
  // A lookahead guards only when it keeps out `-`; every place the word stands in a fire case is probed.
  assert.equal(msgs(rule({ id: 'l', match: { command: '\\bpush\\b(?!x)' }, cases: { fire: ['git push'], pass: ['ls'] } })).length, 1);
  assert.equal(msgs(rule({ id: 'l', match: { command: '^git\\s+push(?![\\w-]).*\\bpush\\b' }, cases: { fire: ['git push origin push'], pass: ['ls'] } })).length, 1);
  // `df -h` or `-m help` in a pass case is not a help case.
  assert.equal(msgs(rule({ ...guard, cases: { fire: ['twg push --force'], pass: ['twg push', 'df -h', 'git commit -m help'] } })).length, 1);
  // A scope that can't be read keeps the rule out, and nothing throws.
  assert.deepEqual(msgs(rule({ ...guard, scope: { agent: '(' } })), []);
});

test('rule add refuses a rule with a lint finding; every pack rule is lint-clean', async () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', 'git-bash-windows,protect-settings');
  const f = join(h.dir, 'r.json');
  writeFileSync(f, JSON.stringify({ id: 'git.push', match: { command: '^git\\s+push\\b' }, message: 'm', cases: { fire: ['git push x'], pass: ['git status'] } }));
  const r = cli(h.env, 'rule', 'add', f);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /git\.push: the regex .* also matches "push-…"/);
  const { rules } = await loadRules({ packs: ['core', 'git-bash-windows', 'protect-settings'], rulesDir: null, guardsDir: null, root: ROOT, ruleState: {} });
  assert.deepEqual(rules.flatMap((x) => lint(x).map((m) => `${x.id}: ${m.message}`)), []);
  h.done();
});

test('a rule file written by hand is checked as rule add checks it: antibody test fails it, doctor warns', () => {
  const t = tempHome();
  cli(t.env, 'init');
  mkdirSync(join(t.env.ANTIBODY_HOME, 'rules'), { recursive: true });
  writeFileSync(join(t.env.ANTIBODY_HOME, 'rules', 'hand.json'), JSON.stringify([
    { id: 'hand.typo', match: { nmae: '^rm$' }, message: 'm', cases: { fire: [{ command: 'rm -rf x' }], pass: [] } },
    { id: 'hand.tools', tools: [], action: 'warn', message: 'm' },
    { id: 'hand.ok', match: { name: '^rm$' }, message: 'm', cases: { fire: [{ command: 'rm x' }], pass: [{ command: 'ls' }] } },
  ]));
  const test = cli(t.env, 'test');
  assert.equal(test.code, 1, test.out);
  assert.match(test.out, /^FAIL  hand\.typo  unknown match key "nmae"/m);
  assert.match(test.out, /^FAIL  hand\.tools  "tools" is empty/m);
  assert.match(test.out, /^ok    hand\.ok /m);
  assert.match(test.out, /, 2 failing$/m);
  const doc = cli(t.env, 'doctor');
  assert.equal(doc.code, 0, 'a rule as written is a warning in doctor, so the review that can fix it still runs');
  assert.match(doc.out, /^WARN  rule hand\.typo in rules\/hand\.json: unknown match key "nmae"/m);
  t.done();
});
