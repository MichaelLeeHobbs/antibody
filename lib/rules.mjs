// Rules: what antibody does before a tool call runs.
//
// A rule says when it applies (tools, scope, match), what it does (deny, ask, warn, rewrite or hint),
// the message the model sees, its state (enforce, shadow or retired) and its own test cases. An ask
// rule with `person: true` is for the person alone: where no person can answer (auto mode, and the
// modes that never prompt) the pre-call hook refuses it instead of leaving it to Claude Code. Most rules
// are data (JSON) so the healer can add and tune them without writing code. Rules that need real
// logic are predicates (a `check(ctx)` function) and ship only in reviewed packs, or as a person's
// own local guards.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, STATES, config, paths } from './config.mjs';
import { dialectFor, flagCount, flagValue, hasFlag, stages } from './shell.mjs';
import { compare } from './specificity.mjs';

export { STATES };
export const SHELL_TOOLS = ['Bash', 'PowerShell'];

// What a data rule may say. `rule add` checks a new rule against these lists (see vet()), so a new
// action, match key or scope key is one entry here.
export const ACTIONS = ['deny', 'ask', 'warn', 'rewrite', 'hint'];
// Actions that change the call itself, which antibody does only to a shell command.
const SHELL_ACTIONS = ['rewrite'];
// Match keys that hold for one stage of a shell command, and so may sit inside `any` and `not`.
const STAGE_KEYS = ['stage', 'name', 'command', 'raw', 'notRaw', 'hasFlag', 'anyFlag', 'lacksFlag', 'repeatedFlag', 'flagValue', 'next', 'redirect', 'noInput', 'any', 'not'];
// Match keys that hold for a call of any tool.
const INPUT_KEYS = ['input', 'notInput'];
export const MATCH_KEYS = [...INPUT_KEYS, 'filePath', 'whole', 'notWhole', ...STAGE_KEYS];
export const SCOPE_KEYS = ['os', 'cwd', 'agent'];

const rx = (src, flags = '') => (src instanceof RegExp ? src : new RegExp(src, flags));

// `agentId` and `agentType` are the hook input's agent_id and agent_type: a subagent's call has an
// id, the main session's has none. Only a shell tool has a `command` (and so stages): on any other
// tool a `command` field is an input field like the rest, matched with match.input.command. That
// keeps every rule written for shell commands, one on `*` included, on Bash and PowerShell.
export function makeContext({ tool, input = {}, cwd = '', session = '', platform = process.platform, agentId = '', agentType = '' }) {
  const command = SHELL_TOOLS.includes(tool) && typeof input.command === 'string' ? input.command : null;
  const dialect = dialectFor(tool);
  return {
    tool,
    input,
    cwd: String(cwd || ''),
    session,
    platform,
    agentId: String(agentId || ''),
    agentType: String(agentType || ''),
    dialect,
    command,
    filePath: input.file_path || input.notebook_path || null,
    stages: command ? stages(command, dialect) : [],
  };
}

export function withCommand(ctx, command) {
  return { ...ctx, command, input: { ...ctx.input, command }, stages: stages(command, ctx.dialect) };
}

// The stage's text from its command name on (leading VAR=value dropped), masked.
const line = (st) => (st.words.length ? st.masked.slice(st.words[0].start - st.start) : '');

function stageMatches(m, st) {
  if (m.stage === 'first' && st.index !== 0) return false;
  if (m.name && !(Array.isArray(m.name) ? m.name.includes(st.name) : rx(`^(?:${m.name})$`, 'i').test(st.name))) return false;
  if (m.command && !rx(m.command).test(line(st))) return false;
  if (m.raw && !rx(m.raw).test(st.orig)) return false;
  if (m.notRaw && rx(m.notRaw).test(st.orig)) return false;
  for (const f of [].concat(m.hasFlag || [])) if (!hasFlag(st, f)) return false;
  if ([].concat(m.anyFlag || []).length && ![].concat(m.anyFlag).some((f) => hasFlag(st, f))) return false;
  for (const f of [].concat(m.lacksFlag || [])) if (hasFlag(st, f)) return false;
  for (const f of [].concat(m.repeatedFlag || [])) if (flagCount(st, f) < 2) return false;
  for (const [f, v] of Object.entries(m.flagValue || {})) if (!rx(v, 'i').test(flagValue(st, f) ?? '\u0000')) return false;
  if (m.next && !(st.next && rx(m.next, 'i').test(line(st.next)))) return false;
  if (m.redirect && !st.redirects.some((r) => rx(m.redirect, 'i').test(r.target))) return false;
  if (m.noInput && (st.index !== 0 || st.redirects.some((r) => r.op.startsWith('<')))) return false;
  // Sub-matches on the same stage: `any` needs one of them to hold, `not` needs every one to fail.
  // Together they cover what guards wrote as `a && (b || c) && !d`.
  if (m.any && ![].concat(m.any).some((x) => stageMatches(x, st))) return false;
  if (m.not && [].concat(m.not).some((x) => stageMatches(x, st))) return false;
  return true;
}

// Apply a data rewrite to one stage; returns the whole new command.
function rewriteStage(ctx, st, op) {
  const cmd = ctx.command;
  const before = cmd.slice(0, st.start);
  const after = cmd.slice(st.end);
  let text = st.orig;
  const rel = (i) => i - st.start;
  if (op.renameFlag) {
    const w = st.words.find((x) => x.masked === op.renameFlag.from || x.masked.startsWith(op.renameFlag.from + '='));
    if (!w) return null;
    text = text.slice(0, rel(w.start)) + op.renameFlag.to + text.slice(rel(w.start) + op.renameFlag.from.length);
  } else if (op.dropFlag) {
    const k = st.words.findIndex((x) => x.masked === op.dropFlag);
    if (k < 0) return null;
    let a = rel(st.words[k].start);
    let b = rel((op.keepValue ? st.words[k] : st.words[k + 1] || st.words[k]).end);
    // Take the blanks after the dropped words (or before them, at the end of the stage) and nothing else.
    const tail = text.slice(b).match(/^[ \t]+/);
    if (tail) b += tail[0].length;
    else { const lead = text.slice(0, a).match(/[ \t]+$/); if (lead) a -= lead[0].length; }
    text = text.slice(0, a) + text.slice(b);
  } else if (op.insertAfterName) {
    const w = st.words[0];
    if (!w) return null;
    text = text.slice(0, rel(w.end)) + op.insertAfterName + text.slice(rel(w.end));
  } else if (op.replace) {
    const re = rx(op.replace.find);
    if (!re.test(text)) return null;
    text = text.replace(re, op.replace.with); // $1 etc. refer to the find pattern's groups
  } else return null;
  return before + text + after;
}

// A field of a call's input as text: a string as it is, any other value as JSON, a missing field as ''.
const fieldText = (input, k) => (typeof input?.[k] === 'string' ? input[k] : input?.[k] === undefined ? '' : JSON.stringify(input[k]));

function inputMatches(m, input) {
  for (const [k, re] of Object.entries(m.input || {})) if (!rx(re).test(fieldText(input, k))) return false;
  for (const [k, re] of Object.entries(m.notInput || {})) if (rx(re).test(fieldText(input, k))) return false;
  return true;
}

// The fields of a call that a rule's match names. A rule hit logs these and nothing else of the
// input: an Agent prompt or an MCP payload can hold anything.
export function namedInput(rule, input) {
  const keys = INPUT_KEYS.flatMap((k) => Object.keys(rule.match?.[k] || {})).filter((k) => input?.[k] !== undefined);
  return keys.length ? Object.fromEntries(keys.map((k) => [k, input[k]])) : undefined;
}

// Turn a data rule into a rule with a check(ctx) function.
export function compile(rule, source = 'local') {
  const r = { tools: ['Bash'], scope: {}, action: 'deny', state: 'enforce', cases: {}, ...rule, source };
  r.tools = [].concat(r.tools);
  // `person` turns an ask into a refusal where no person can answer it; on any other action it means nothing.
  if ('person' in r && !(r.person === true && r.action === 'ask')) delete r.person;
  if (typeof r.check === 'function') return r;
  const m = r.match || {};
  // With no key about a file path or a shell command, the match holds for a call of any tool, and an
  // empty one for every call of the rule's tools.
  const anyTool = Object.keys(m).every((k) => INPUT_KEYS.includes(k)) && !SHELL_ACTIONS.includes(r.action);
  r.check = (ctx) => {
    if (!inputMatches(m, ctx.input)) return null;
    if (m.filePath) return ctx.filePath && rx(m.filePath, 'i').test(ctx.filePath.replace(/\\/g, '/')) ? { action: r.action, message: r.message } : null;
    if (!ctx.command) return anyTool && !SHELL_TOOLS.includes(ctx.tool) ? { action: r.action, message: r.message } : null;
    if (m.whole && !rx(m.whole).test(ctx.command)) return null;
    if (m.notWhole && rx(m.notWhole).test(ctx.command)) return null;
    for (const st of ctx.stages) {
      if (!stageMatches(m, st)) continue;
      if (r.action === 'rewrite') {
        const command = rewriteStage(ctx, st, r.rewrite || {});
        if (command && command !== ctx.command) return { action: 'rewrite', message: r.message, command };
        continue;
      }
      // Only the stage that matched goes to the person, without its VAR=value prefix or redirects, never
      // what a session chained to it.
      return { action: r.action, message: r.message, ...(r.person ? { forPerson: st.words.map((w) => w.raw).join(' ') } : {}) };
    }
    return null;
  };
  return r;
}

// A `tools` entry as a pattern over the whole tool name. `*` stands for any run of characters: an MCP
// tool's name carries a server id that differs per install (mcp__*__start_session).
const literal = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const toolPattern = (entry) => '^' + String(entry).split('*').map(literal).join('.*') + '$';

// Patterns for the tools that the rules in effect name (a shadow rule runs too, a retired one does
// not). The pre-call hook keeps them, so a call to a tool none of them matches leaves before the
// rules load.
export const toolIndex = (rules) => [...new Set(rules.filter((r) => r.state !== 'retired').flatMap((r) => r.tools.map(toolPattern)))];

// Who is calling what: one of the rule's tools, from the main session, a subagent or an agent type.
function applies(r, ctx) {
  if (!r.tools.some((t) => t === ctx.tool || (t.includes('*') && rx(toolPattern(t)).test(ctx.tool)))) return false;
  const a = r.scope?.agent;
  return !a || (a === 'main' ? !ctx.agentId : a === 'subagent' ? Boolean(ctx.agentId) : rx(a).test(ctx.agentType));
}

function inScope(r, ctx, { anyCwd = false } = {}) {
  try {
    if (!applies(r, ctx)) return false;
    const s = r.scope || {};
    if (s.os && ![].concat(s.os).includes(ctx.platform)) return false;
    if (s.cwd && !anyCwd && !rx(s.cwd, 'i').test(ctx.cwd.replace(/\\/g, '/'))) return false;
    return true;
  } catch {
    return false; // a scope that can't be read keeps its own rule out, and no other
  }
}

// What is wrong with a data rule as it is written, one message per problem. An unknown key is
// refused because compile() would ignore it, and a rule that ignores half its match fires too often.
export function vet(rule) {
  const out = [];
  const action = rule.action || 'deny';
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (rule.match !== undefined && !isObject(rule.match)) out.push(`"match" takes an object of match keys, not ${JSON.stringify(rule.match)}`);
  const match = isObject(rule.match) ? rule.match : {};
  const tools = [].concat(rule.tools ?? ['Bash']);
  if (!tools.length) out.push('"tools" is empty: name at least one tool');
  for (const t of tools) if (typeof t !== 'string' || !t) out.push(`"tools" holds ${JSON.stringify(t)}, which is not a tool name`);
  const agent = rule.scope?.agent;
  if (agent !== undefined && typeof agent !== 'string') out.push(`scope key "agent" takes "main", "subagent" or a regex on the agent type, not ${JSON.stringify(agent)}`);
  const stage = (sub, where) => {
    for (const x of [].concat(sub || [])) {
      for (const k of Object.keys(x || {})) if (!STAGE_KEYS.includes(k)) out.push(`unknown match key "${k}" in "${where}" (a sub-match takes: ${STAGE_KEYS.join(', ')})`);
      for (const k of ['any', 'not']) stage(x?.[k], k);
    }
  };
  if (!ACTIONS.includes(action)) out.push(`unknown action "${action}" (known: ${ACTIONS.join(', ')})`);
  if ('quiet' in rule && (action !== 'rewrite' || typeof rule.quiet !== 'boolean')) out.push('"quiet" takes true or false, and only on action "rewrite": it rewrites without a word, for a change that is spelling only');
  // A hint with nothing to say would spend its once-per-agent marker and deliver nothing.
  if (action === 'hint' && !(typeof rule.message === 'string' && rule.message.trim())) out.push('action "hint" delivers the rule\'s "message", so it needs one: a string that is not empty');
  if (rule.person !== undefined && rule.person !== true && rule.person !== false) out.push(`"person" takes true or false, not ${JSON.stringify(rule.person)}`);
  else if (rule.person === true && action !== 'ask') out.push(`"person" makes an ask a refusal where no person can answer it, so it goes only on a rule whose action is "ask", not "${action}"`);
  for (const k of Object.keys(match)) if (!MATCH_KEYS.includes(k)) out.push(`unknown match key "${k}" (known: ${MATCH_KEYS.join(', ')})`);
  for (const k of ['any', 'not']) stage(match[k], k);
  for (const k of INPUT_KEYS) {
    const v = match[k];
    if (k in match && !(isObject(v) && Object.values(v).every((x) => typeof x === 'string'))) out.push(`match key "${k}" takes field names and a regex for each, like { "path": "node_modules" }`);
  }
  for (const k of Object.keys(rule.scope || {})) if (!SCOPE_KEYS.includes(k)) out.push(`unknown scope key "${k}" (known: ${SCOPE_KEYS.join(', ')})`);
  const others = tools.filter((t) => typeof t === 'string' && t && !SHELL_TOOLS.includes(t));
  if (SHELL_ACTIONS.includes(action) && others.length) out.push(`action "${action}" changes a shell command, so it works only on ${SHELL_TOOLS.join(' and ')}, not on ${others.join(', ')}`);
  return out;
}

async function importAll(file) {
  const mod = await import(pathToFileURL(resolve(file)).href);
  const v = mod.default ?? mod.rules ?? [];
  return Array.isArray(v) ? v : [v];
}

// A shipped rule whose state nobody changes: one only the person answers, or a `locked` one, which asks in
// the ordinary way.
export const fixed = (r) => r.person === true || r.locked === true;

// Load every rule in effect: shipped packs named in config, local data rules, local guards.
// `dirs` and `ruleState` let replay load an older copy of the local rules with the states it had.
export async function loadRules({ packs = config().packs, rulesDir = paths().rules, guardsDir = paths().guards, root = PLUGIN_ROOT, ruleState = config().ruleState || {} } = {}) {
  const out = [];
  const errors = [];
  const list = Array.isArray(packs) ? packs : [];
  for (const name of list) {
    const file = join(root, 'packs', name, 'rules.mjs');
    if (!existsSync(file)) {
      if (!existsSync(join(root, 'packs', name))) errors.push(`pack ${name}: not found in ${join(root, 'packs')}`);
      continue; // a pack may ship only after-call checks (post.mjs)
    }
    try { for (const r of await importAll(file)) out.push(compile({ ...r, pack: name }, 'pack')); } catch (e) { errors.push(`pack ${name}: ${e.message}`); }
  }
  // The rules that keep a yes the person's (fixed()) load whatever `packs` says: config.json is a file a
  // session can write, and taking `core` out of it must not let a report go out unasked.
  if (!list.includes('core')) {
    try { for (const r of await importAll(join(root, 'packs', 'core', 'rules.mjs'))) if (fixed(r)) out.push(compile({ ...r, pack: 'core' }, 'pack')); } catch (e) { errors.push(`pack core: ${e.message}`); }
  }
  if (rulesDir && existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir).filter((x) => x.endsWith('.json')).sort()) {
      try {
        const v = JSON.parse(readFileSync(join(rulesDir, f), 'utf8'));
        for (const r of [].concat(v)) out.push(compile({ ...r, file: f }, 'local'));
      } catch (e) { errors.push(`rules/${f}: ${e.message}`); }
    }
  }
  if (guardsDir && existsSync(guardsDir)) {
    for (const f of readdirSync(guardsDir).filter((x) => x.endsWith('.mjs')).sort()) {
      try {
        for (const r of await importAll(join(guardsDir, f))) out.push(compile({ tools: SHELL_TOOLS, ...r, id: r.id || f.replace(/\.mjs$/, ''), file: f }, 'guard'));
      } catch (e) { errors.push(`guards/${f}: ${e.message}`); }
    }
  }
  // Those keep their state too: `rule retire` refuses it, and a state written into config.json by hand is
  // not read for them.
  for (const r of out) if (r.source === 'pack' && fixed(r)) r.state = 'enforce';
  else if (ruleState[r.id]) r.state = ruleState[r.id];
  return { rules: out, errors };
}

// A check may return a string (deny with that message) or { action, message, command }.
function normalise(res, rule) {
  if (!res) return null;
  if (typeof res === 'string') return { action: rule.action === 'rewrite' ? 'deny' : rule.action, message: res };
  // `forPerson`: the command a person rule hands the person when no one can be asked.
  return { action: res.action || rule.action, message: res.message ?? rule.message, command: res.command, ...(typeof res.forPerson === 'string' ? { forPerson: res.forPerson } : {}) };
}

export function runCheck(rule, ctx) {
  try {
    return normalise(rule.check(ctx), rule);
  } catch {
    return null; // a broken rule never blocks a call
  }
}

// Only a shell command is ever rewritten. On any other tool a result that asks for a rewrite, from a
// data rule or from code, is no result: not applied, and not reported in shadow.
function checked(rule, ctx) {
  const res = runCheck(rule, ctx);
  return res && !SHELL_TOOLS.includes(ctx.tool) && SHELL_ACTIONS.includes(res.action) ? null : res;
}

// What a rule does to a call whatever its state, or null. `anyCwd` ignores `scope.cwd`: a test case
// names no directory.
export const firesOn = (rule, ctx, opts) => (inScope(rule, ctx, opts) ? checked(rule, ctx) : null);

// Evaluate rules for one call. Shadow rules are checked against the original call and only
// reported. Enforced rewrites apply first, then deny / ask / warn on the result. Of the rules that
// deny (or ask), the most specific one gives the reason; every warn is said. A hint that matches is in
// `hits` and nowhere else: it decides nothing and adds no note, and the pre-call hook delivers it once
// per agent.
export function evaluate(ctx, rules, worded = (rule, message) => message) {
  const active = rules.filter((r) => r.state !== 'retired' && inScope(r, ctx));
  const hits = [];
  for (const r of active.filter((x) => x.state === 'shadow')) {
    const res = checked(r, ctx);
    if (res) hits.push({ rule: r, ...res, shadow: true });
  }
  let cur = ctx;
  const notes = [];
  // Apart from `notes`: a call that ends up refused was never rewritten, and says nothing about it.
  const rewrites = [];
  const rewriting = SHELL_TOOLS.includes(ctx.tool) ? active.filter((x) => x.state === 'enforce' && x.action === 'rewrite') : [];
  for (const r of rewriting.sort((a, b) => compare(a, b, 'rewrite'))) {
    const res = runCheck(r, cur);
    if (res && res.action === 'rewrite' && res.command && res.command !== cur.command) {
      hits.push({ rule: r, ...res, from: cur.command });
      // One line, never the command: the agent sees the call's result already. A quiet rule's change
      // is spelling only (`tail -5` to `tail -n 5`), so it says nothing.
      if (!r.quiet) rewrites.push(`antibody rewrote this command [${r.id}]${typeof res.message === 'string' && res.message.trim() ? `: ${res.message}` : '.'}`);
      cur = withCommand(cur, res.command);
    }
  }
  const stops = { deny: [], ask: [] };
  for (const r of active.filter((x) => x.state === 'enforce' && x.action !== 'rewrite')) {
    const res = checked(r, cur);
    if (!res) continue;
    hits.push({ rule: r, ...res });
    if (res.action === 'warn') notes.push(`[${r.id}] ${worded(r, res.message)}`);
    else if (Object.hasOwn(stops, res.action)) stops[res.action].push({ rule: r, message: res.message });
  }
  const decision = stops.deny.length ? 'deny' : stops.ask.length ? 'ask' : null;
  const first = decision && stops[decision].sort((a, b) => compare(a.rule, b.rule, decision))[0];
  const reason = first ? `[${first.rule.id}] ${worded(first.rule, first.message)}` : null;
  return { decision, reason, command: cur.command !== ctx.command ? cur.command : null, rewrites, notes, hits };
}

// The call a logged event stands for, as far as the log kept it: the command, the file, the input
// fields (all of them on a failure, the ones its rule names on a rule hit) and the agent.
export function eventContext(e) {
  const input = { ...(e.input && typeof e.input === 'object' ? e.input : {}), ...(typeof e.command === 'string' ? { command: e.command } : {}), ...(e.file ? { file_path: e.file } : {}) };
  return makeContext({ tool: e.tool, input, cwd: e.cwd || '', agentId: e.agent_id, agentType: e.agent_type });
}

// What the rules decide for a logged event's call: allow, rewrite:<rule>, deny:<rule> or ask:<rule>.
export function verdictOf(e, rules) {
  const res = evaluate(eventContext(e), rules);
  if (res.decision) return `${res.decision}:${res.reason.match(/^\[([^\]]+)\]/)?.[1]}`;
  return res.command ? `rewrite:${res.hits.find((h) => h.action === 'rewrite')?.rule.id}` : 'allow';
}

// The call a rule's test case stands for: a command (a bare string is one), a file path or any
// tool's input, from the main session unless it names an agent (an agent type alone stands for a
// subagent of that type). Unless the case names its tool, a command runs on the rule's first shell
// tool and anything else on its first tool; `*` stands for Bash, and a glob has its `*` filled in.
export function caseContext(rule, c, base = {}) {
  const k = typeof c === 'string' ? { command: c } : c;
  const names = rule.tools.filter((t) => typeof t === 'string');
  const first = (typeof k.command === 'string' && names.find((t) => t === '*' || SHELL_TOOLS.includes(t))) || names[0];
  const tool = first === undefined || first === '*' ? 'Bash' : first.replace(/\*/g, 'x');
  // The case's own command or file path sits beside its input, and replaces neither field when the case gives none.
  const input = { ...k.input, ...(k.file_path ? { file_path: k.file_path } : typeof k.command === 'string' ? { command: k.command } : {}) };
  return makeContext({ tool: k.tool || tool, input, cwd: k.cwd || base.cwd || '', platform: k.platform || (rule.scope?.os ? [].concat(rule.scope.os)[0] : process.platform), agentId: k.agent_id || (k.agent_type ? 'case' : ''), agentType: k.agent_type });
}

// Two shapes of false positive that kept turning up in data rules the review wrote (#64). Returns one
// message per problem; `rule add` refuses a rule with any, `antibody test` lists them.
// - `\bverb\b` in a regex also matches `verb-suffix`: `-` is a word boundary, so a rule on
//   `git push\b` caught `git push-mirror` and a rule on `\bclose\b` caught `close-all`.
// - A deny or ask that still fires on its own command with `--help` added refuses a call that only
//   prints help, unless a pass case shows the rule means it. Only a warning: the write guards this
//   was found in can't be told from any other deny by their shape, and most denies never see --help.
// Each finding is { refuse: true|false, message }.
// Only a regex that makes the rule fire: in `notRaw`, `notWhole` or a `not` sub-match a loose word
// makes it fire less, which is no false positive. A `not` inside a `not` fires again.
function regexesOf(m, out = [], fires = true) {
  for (const k of fires ? ['command', 'raw', 'whole'] : ['notRaw', 'notWhole']) if (typeof m?.[k] === 'string') out.push(m[k]);
  for (const x of [].concat(m?.any || [])) regexesOf(x, out, fires);
  for (const x of [].concat(m?.not || [])) regexesOf(x, out, !fires);
  return out;
}
// The literal words a regex ends with `\b` (`push` in `git\s+push\b` and in `\bpush\b`), skipping a
// `\b` that a lookahead already guards and the letter of an escape before the word (`\s` in `\spush`).
function wordsBeforeBoundary(src) {
  const out = new Set();
  for (let i = src.indexOf('\\b'); i >= 0; i = src.indexOf('\\b', i + 2)) {
    let slashes = 0;
    while (src[i - 1 - slashes] === '\\') slashes++;
    // A lookahead that already keeps out `-` guards it; any other is no guard (the probe judges it).
    if (slashes % 2 || /^\(\?![^)]*-/.test(src.slice(i + 2))) continue;
    let j = i;
    while (j > 0 && /\w/.test(src[j - 1])) j--;
    let w = src.slice(j, i);
    if (src[j - 1] === '\\') w = w.slice(1);
    if (/^[A-Za-z][\w]+$/.test(w)) out.add(w);
  }
  return out;
}

export function lint(rule) {
  const out = [];
  const fires = [].concat(rule.cases?.fire || []).map((c) => (typeof c === 'string' ? c : c?.command)).filter((c) => typeof c === 'string');
  for (const src of regexesOf(rule.match)) {
    for (const word of wordsBeforeBoundary(src)) {
      let re;
      try { re = new RegExp(src); } catch { break; }
      // The word with a suffix, alone and inside each fire case, so a regex with context around it
      // (`^git\s+push\b`) is probed where it would really match.
      // Each place the word stands in a fire case, one at a time.
      const at = (c) => [...c.matchAll(new RegExp(`\\b${word}\\b`, 'g'))].map((hit) => c.slice(0, hit.index + word.length) + '-x' + c.slice(hit.index + word.length));
      const probes = [`${word}-x`, ...fires.flatMap(at)];
      if (probes.some((p) => re.test(p))) out.push({ refuse: true, message: `the regex ${JSON.stringify(src)} has \\b${word}\\b, which also matches "${word}-…" (a "-" is a word boundary). Write \\b${word}(?![\\w-]) to end the word there.` });
    }
  }
  // Only a data rule that guards a named command: `--help` on that command prints help. Appended to
  // anything else (`echo x >> f --help`) it is just another word, and a pack rule's code is reviewed.
  if (['deny', 'ask'].includes(rule.action) && rule.match?.name && rule.tools.some((t) => SHELL_TOOLS.includes(t) || t === '*')) {
    // `--help` anywhere, or `help` as the command's first or second word (`git help push`), not any
    // `-h` or "help" (`df -h`, `-m help`).
    const helpPass = [].concat(rule.cases?.pass || []).some((c) => /(^|\s)--help(\s|$)|^\S+(\s+\S+)?\s+help(\s|$)/.test(typeof c === 'string' ? c : c?.command || ''));
    for (const c of [].concat(rule.cases?.fire || [])) {
      const command = typeof c === 'string' ? c : c?.command;
      if (typeof command !== 'string' || /[;&|\n]/.test(command) || helpPass) continue;
      let fired = false;
      // A scope that can't be read (a bad agent regex) keeps the rule out here, as it does at run time.
      try {
        const ctx = caseContext(rule, { ...(typeof c === 'object' ? c : {}), command: `${command} --help` });
        fired = Boolean(applies(rule, ctx) && runCheck(rule, ctx));
      } catch {}
      if (fired) {
        out.push({ refuse: false, message: `it still ${rule.action === 'deny' ? 'refuses' : 'asks about'} "${command} --help", which only prints help. If it guards a write, add a pass case for the --help form and narrow the match (for example "lacksFlag": "--help").` });
        break;
      }
    }
  }
  return out;
}

// Run a rule's own cases. Returns a list of failures (empty means all pass). A case on a tool or
// from an agent the rule doesn't cover passes, which is how a rule with an empty match gets a pass
// case; the rule's os and cwd are not held against a case.
export function testRule(rule, base = {}) {
  const fails = [];
  const toCtx = (c) => caseContext(rule, c, base);
  // A rule or a case that can't be read (a tools entry that is no name, a case that is no call) is a
  // case that doesn't fire, so a bad rule file fails its own cases and stops no other rule's.
  const run = (c) => {
    try {
      const ctx = toCtx(c);
      return applies(rule, ctx) ? runCheck(rule, ctx) : null;
    } catch {
      return null;
    }
  };
  for (const c of [].concat(rule.cases?.fire || [])) {
    const res = run(c);
    const want = typeof c === 'object' ? c : {};
    if (!res) fails.push({ case: c, want: 'fire', got: 'pass' });
    else if (want.to && res.command !== want.to) fails.push({ case: c, want: want.to, got: res.command });
    else if (want.message && !String(res.message).includes(want.message)) fails.push({ case: c, want: `message containing ${want.message}`, got: res.message });
  }
  for (const c of [].concat(rule.cases?.pass || [])) {
    const res = run(c);
    if (res) fails.push({ case: c, want: 'pass', got: `${res.action}: ${res.message}` });
  }
  return fails;
}
