// antibody's one hook entry point, for SessionStart, SubagentStart, PreToolUse, PostToolUse,
// PostToolUseFailure, Stop and SubagentStop.
// It must never break a session: every error is swallowed and the hook exits 0, which lets the
// call through. A crash of antibody's own is recorded first, as an `error` event (crashed()).
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// Imported before the try that records a crash: recording needs it (and lib/events.mjs), so a
// release that can't import either can't record anything. The CLI imports both and fails loudly.
import { PLUGIN_ROOT, config, ensureDir, inside, paths } from '../lib/config.mjs';

const SHELLS = new Set(['Bash', 'PowerShell']);
const STOPPERS = new Set(['TaskStop', 'KillShell', 'KillBash']);
// Claude Code puts the plugin's bin/ on PATH for the Bash tool, so prompts say the short name (each
// one is said in every session that hits it, and the full path was ~90 characters of it). Whether
// PowerShell gets it depends on the version, and its shim drops a double quote inside a note, so a
// PowerShell call is told the full form.
const FULL_CLI = `node "${join(PLUGIN_ROOT, 'bin', 'antibody.mjs').replace(/\\/g, '/')}"`;
const cliFor = (tool) => (tool === 'PowerShell' ? FULL_CLI : 'antibody');

const out = (o) => process.stdout.write(JSON.stringify(o));
// An id as one plain file or folder name. A name of dots alone (".", "..") would be the folder
// itself or its parent, so its dots become underscores too.
const safe = (s) => String(s || 'nosession').replace(/[^\w.-]/g, '_').replace(/^\.+$/, (dots) => '_'.repeat(dots.length)).slice(0, 80);

function stateFile(...parts) {
  const dir = join(paths().state, ...parts.slice(0, -1));
  ensureDir(dir);
  return join(dir, parts[parts.length - 1]);
}
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

// What a crash's message keeps: quoted strings, anything that looks like a path and long numbers are
// cut, since they can name a person's folders, files or data, and a number can change on every call.
// A quote runs to its close or to the end of the text. A path may hold spaces: after its first word
// it goes on over up to two plain words when a word with a separator follows ("C:/Users/Alice Smith
// Jones/app"), and any other word holding a separator is a path too. Every scan is linear and the
// text is cut short first: this runs inside the hook, on errors that can be megabytes long.
const QUOTED = /"[^"]*(?:"|$)|(?<![A-Za-z0-9])'[^']*(?:'|$)|`[^`]*(?:`|$)/g;
const PATHLIKE = /(?:\b[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|(?<![\w.~-])[\\/](?=[^\s\\/]))[^\s"'`]{0,300}(?:(?: [^\s"'`\\/]{1,100}){0,2} [^\s"'`\\/]{0,100}[\\/][^\s"'`]{0,300}){0,20}/g;
const SLASHED = /(?<!\S)\S*[\\/]\S*/g;
const bare = (text) => String(text).slice(0, 4000).replace(QUOTED, '<quoted>').replace(PATHLIKE, '<path>').replace(SLASHED, '<path>').replace(/\d{4,}/g, '<n>').replace(/\s+/g, ' ').trim().slice(0, 300);
// The first stack line inside the plugin's own folder, as `lib/rules.mjs:311`: a person's own file
// further up the stack (a guard's helper) may sit under a folder named lib too. Stack lines name
// files as file:/// URLs, or as paths; either spelling of either root counts, in any case.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let frameRe;
function frameOf(err, message) {
  const stack = typeof err?.stack === 'string' ? err.stack : '';
  if (!frameRe) {
    const roots = [...new Set([PLUGIN_ROOT, dirname(dirname(fileURLToPath(import.meta.url)))])].flatMap((r) => [pathToFileURL(r).href, r]);
    const spelled = roots.map((r) => r.replace(/[\\/]+$/, '').split(/[\\/]+/).map(escapeRe).join('[\\\\/]+'));
    frameRe = new RegExp(`(?:${spelled.join('|')})[\\\\/]+((?:hooks|lib|bin)[\\\\/][\\w.-]{1,80}|packs[\\\\/][\\w.-]{1,80}[\\\\/][\\w.-]{1,80}):(\\d{1,7})`, 'i');
  }
  // The stack starts with the message, which could hold a line that only looks like a frame. It is
  // found by the message, not by the name, which can change after the stack was taken.
  const cut = typeof message === 'string' && message ? stack.indexOf(message) : -1;
  const rest = cut >= 0 ? stack.slice(cut + message.length) : stack;
  for (const line of rest.split('\n', 100)) {
    if (!/^\s{0,16}at /.test(line)) continue;
    const m = line.slice(0, 2000).match(frameRe);
    if (m) return `${m[1].replace(/\\/g, '/')}:${m[2]}`;
  }
  return undefined;
}
// append() swallows a failed write, so whether a line landed is read back from the end of the log.
function inLog(id) {
  const fd = openSync(paths().events, 'r');
  try {
    const size = fstatSync(fd).size;
    const n = Math.min(size, 65536);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    return buf.toString('utf8').includes(id);
  } finally {
    closeSync(fd);
  }
}

let input;
let event;

// One `error` event for a crash of antibody's own, at most once a day per crash: a hook that crashes
// on every call would otherwise write a line per call. It holds what failed and where in the plugin,
// never the call's input, the working folder or anything a session wrote. It runs only after
// something went wrong, and nothing in it can throw: with a state folder that can't be written,
// nothing is recorded, and a day marker whose event didn't reach the log is taken back. `parse`: the
// hook's input couldn't be read, and that error's message quotes the input, so only its name is
// kept; so is a JSON parse error's anywhere else, whose message quotes what was parsed.
async function crashed(err, { parse = false } = {}) {
  let marker;
  try {
    if (process.env.ANTIBODY_DRY_RUN) return;
    const get = (f) => { try { return f(); } catch { return undefined; } };
    const word = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : undefined);
    const name = get(() => (typeof err?.name === 'string' && /^[\w$.-]{1,60}$/.test(err.name) ? err.name : undefined)) ?? typeof err;
    const code = get(() => (Number.isInteger(err.code) || (typeof err.code === 'string' && /^[\w.-]{1,60}$/.test(err.code)) ? err.code : undefined));
    const raw = get(() => (err instanceof Error || typeof err?.message === 'string' ? err.message : undefined));
    const text = get(() => String(raw ?? err)) ?? '';
    const message = parse || (name === 'SyntaxError' && /JSON/.test(text)) ? name : bare(text);
    const frame = get(() => frameOf(err, raw));
    const { append } = await import('../lib/events.mjs');
    const { createHash } = await import('node:crypto');
    const version = await import('../lib/update.mjs').then((m) => m.installedVersion(), () => undefined);
    // Digits are left out of the key, so a crash that names a time or an offset is still one crash.
    const key = createHash('sha1').update(JSON.stringify([(message || '').replace(/\d+/g, '#'), frame ?? null])).digest('hex').slice(0, 16);
    const f = stateFile('errors', `${new Date().toISOString().slice(0, 10)}-${key}`);
    closeSync(openSync(f, 'wx'));
    marker = f;
    const e = append({ kind: 'error', session_id: word(input?.session_id, 200), hook: word(event, 60), tool: word(input?.tool_name, 200), name, code, message: message || undefined, frame, version: word(version, 40) });
    if (!inLog(e.id)) throw new Error('not logged');
  } catch {
    if (marker) try { rmSync(marker, { force: true }); } catch {}
  }
}

// The tools index (state/tools.json): a pattern for every tool that a rule in effect names, so a
// pre-call for any other tool leaves right here, before the rules and the rest of this file's
// imports load. It is believed only while it matches the rule files exactly; anything else (no file,
// a file that can't be read, other rule files) falls through to loading the rules, and pre() then
// writes it again. Shell and file-write calls never leave early: the rules that guard antibody's own
// files run on them, and nothing written into the state folder may switch those off.
const WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const ALWAYS = new Set([...SHELLS, ...WRITERS]);
// On a file system with a coarse clock, two edits close together can leave a rule file's size and
// time as they were. So an index is believed only if the rules behind it were read this long after
// the newest change to a rule file in the data folder.
const SETTLE_MS = 2000;
const ls = (dir, ext = '') => { try { return readdirSync(dir).filter((f) => f.endsWith(ext)).sort().map((f) => join(dir, f)); } catch { return []; } };
// The files the rules are read from: the plugin (its version and packs), config.json (packs and rule
// states), local rules and guards, but not what a guard imports. A folder's own time doesn't change
// when a file in it is edited in place, so each file is listed with its size and time.
function rulesStamp() {
  const p = paths();
  const row = (f) => { try { const s = statSync(f); return [f, s.size, s.mtimeMs]; } catch { return [f, -1, 0]; } };
  const shipped = [join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), ...ls(join(PLUGIN_ROOT, 'packs')).map((d) => join(d, 'rules.mjs'))].map(row);
  const local = [p.config, ...ls(p.rules, '.json'), ...ls(p.guards, '.mjs')].map(row);
  return { stamp: JSON.stringify([...shipped, ...local]), newest: Math.max(...local.map((r) => r[2])) };
}

try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  event = input.hook_event_name || process.argv[2];
} catch (e) {
  input = {};
  event = process.argv[2];
  await crashed(e, { parse: true });
  process.exit(0);
}
// Set when the index was looked at and not believed: the stamp to write it under. It is taken before
// the rules are read, so an index never claims newer rule files than the ones it was built from.
let stale = null;
if (event === 'PreToolUse' && typeof input.tool_name === 'string' && !ALWAYS.has(input.tool_name)) {
  try {
    const built = Date.now();
    const now = rulesStamp();
    const idx = readJson(join(paths().state, 'tools.json'));
    stale = { stamp: now.stamp, built };
    if (idx && idx.stamp === now.stamp && idx.built - now.newest >= SETTLE_MS && Array.isArray(idx.tools)) {
      if (!idx.tools.some((src) => new RegExp(src).test(input.tool_name))) process.exit(0);
      stale = null;
    }
  } catch {}
}

// How many characters of a Read's or a shell call's result the model was given. Claude Code replaces
// shell output over 30,000 characters with a 2 KB preview and names the file that holds the rest;
// `stdout` still carries 30,000 of it here, so only that name tells. An image or a PDF has no text.
function givenChars(input) {
  const r = input.tool_response;
  const len = (s) => (typeof s === 'string' ? s.length : 0);
  if (input.tool_name === 'Read') return r?.type === 'text' ? len(r.file?.content) : 0;
  return r?.persistedOutputPath || r?.isImage ? 0 : len(r?.stdout) + len(r?.stderr);
}
const isLarge = (input) => config().largeOutputChars > 0 && givenChars(input) >= config().largeOutputChars;
// The after-call hook runs on Read for its large results alone, so every other one leaves here.
try {
  if (event === 'PostToolUse' && input.tool_name === 'Read' && !isLarge(input)) process.exit(0);
} catch {}

// Loaded after that exit, so it costs little more than Node starting. A release whose files fail to
// import is recorded like any other crash.
let modules;
try {
  modules = await Promise.all([
    import('node:child_process'),
    import('node:crypto'),
    import('../lib/events.mjs'),
    import('../lib/rules.mjs'),
    import('../lib/issues.mjs'),
    import('../lib/shell.mjs'),
    import('../lib/suggest.mjs'),
    import('../lib/update.mjs'),
  ]);
} catch (e) {
  await crashed(e);
  process.exit(0);
}
const [
  { spawn },
  { createHash },
  { append, autoClass, errorText, isNoise, isRealTraffic, newId, notesByTarget, readEvents, redact, signature, commandHead, commandWords, trim },
  { evaluate, loadRules, makeContext, namedInput, toolIndex },
  { findMatches, listIssues, readIssue, withLimit },
  { dialectFor, stages },
  { MISSING, suggest },
  { checkEnabled, due, notice, whatsNew },
] = modules;

// A call's id: the hook's tool_use_id, or a hash of what was called.
const callId = (input) => safe(input.tool_use_id || createHash('sha1').update(JSON.stringify([input.tool_name, input.tool_input])).digest('hex').slice(0, 16));
// Claude Code gives a subagent's calls the parent's session_id and adds agent_id, so the recovery
// watch and the Stop check are kept per agent: a parent is never asked about calls it didn't make.
const who = (input) => safe(input.session_id) + (input.agent_id ? `-${safe(input.agent_id)}` : '');
const callFile = (input) => stateFile('calls', `${safe(input.session_id)}-${callId(input)}.json`);
// An agent's hint marker folder: its readable name and a hash of the ids as given, since safe() can
// make two agents' names one (session S with agent a-b and session S-a with agent b, ids alike in
// their first 80 characters, ids that differ only by case on Windows). A compaction clears the main
// session's folder by the same name.
const hintFolder = (session, agent) => `${safe(session)}${agent ? `-${safe(agent)}` : ''}-${createHash('sha1').update(JSON.stringify([String(session ?? ''), String(agent ?? '')])).digest('hex').slice(0, 8)}`;

// Every event says where it came from: the session, the subagent and its type, and the call. A field
// the hook input lacks is left out, so `call` is always the hook's own tool_use_id (never callId()'s
// hash) and joins a rule hit, a failure and what antibody said about the same call.
const log = (input, event) => append({ kind: event.kind, session_id: input.session_id, agent_id: input.agent_id, agent_type: input.agent_type || undefined, call: input.tool_use_id || undefined, ...event });

const logSlow = (input, run) => log(input, { kind: 'slow', ...run, signature: signature(run.tool, run.command, 'slow') });

// Everything antibody says to the model is logged as a `said` event: which message, how long, and to
// which agent. `antibody friction` adds these up, so what a session pays for antibody is measured
// from the log and not guessed from the wording of transcripts.
function tell(input, what, text, extra = {}) {
  if (text && isRealTraffic(input)) log(input, { kind: 'said', what, chars: text.length, ...extra });
  return text;
}

// A marker that can't be reached (the state folder is blocked) costs the call's run time in the log,
// never the failure's own log entry or the fix it hands back.
function startedAt(input) {
  try {
    const f = callFile(input);
    const m = readJson(f);
    try { rmSync(f, { force: true }); } catch {}
    return m ? m.ts : null;
  } catch {
    return null;
  }
}

// Old markers are swept now and then, each folder after the age its markers stop mattering at. A
// marker's time is when it was last written (a hint folder's, that of its newest marker). Plans and
// Stop checks outlive a pause, since a session can be resumed; a background task's marker gives a
// stall its command and run time, and one still here belongs to a task nothing saw end; errors holds
// the day markers of recorded crashes. Snapshots are the review's, and files at the top of state (the
// tools index, the review and update checks) are each one file, so neither is swept. A folder added
// here later must be listed to be swept.
const SWEEP_DAYS = { calls: 2, hints: 2, sessions: 2, errors: 2, bg: 7, plans: 14, stop: 14 };
function sweep() {
  if (Math.random() > 0.05) return;
  for (const [sub, days] of Object.entries(SWEEP_DAYS)) {
    const old = Date.now() - days * 864e5;
    try {
      const dir = join(paths().state, sub);
      for (const f of readdirSync(dir)) {
        try {
          const p = join(dir, f);
          if (statSync(p).mtimeMs < old) rmSync(p, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }
}

// A hint is delivered once per agent. Its marker is one file per agent and rule (a shadow hint has
// its own, so a promoted hint still comes), created exclusively: parallel calls from one agent start
// parallel hook processes, and only the one whose create succeeds delivers. Any error here, a marker
// that exists or a folder that can't be written, means "not on this call" and nothing more.
// The file's name is the rule id made safe, for a person to read, and a hash of the id as written,
// which keeps two rules apart when their safe names are one file: ids that differ only by case on a
// file system that ignores it, or only after the 80th character.
function firstUse(input, rule, shadow) {
  try {
    const name = `${safe(rule.id)}-${createHash('sha1').update(String(rule.id)).digest('hex').slice(0, 8)}`;
    closeSync(openSync(stateFile('hints', hintFolder(input.session_id, input.agent_id), name + (shadow ? '~shadow' : '')), 'wx'));
    return true;
  } catch {
    return false;
  }
}

// An ask reaches a person only in the modes where Claude Code prompts. Auto mode has its own
// permission checks, which see the conversation (an approval given in chat, say), so there an ask
// steps aside: no decision, its message as a warning. bypassPermissions/dontAsk never prompt and
// have no such check, so there an ask becomes a deny, as it does in a mode this list doesn't know.
// With no mode in the input at all, the ask stands. An ask rule with `person: true` is for the person
// alone, so in auto mode it is refused too: a public post under someone's name must not depend on a
// classifier reading the conversation.
const ATTENDED = new Set(['default', 'acceptEdits', 'plan']);
const unattended = (mode) => typeof mode === 'string' && mode !== '' && mode !== 'auto' && !ATTENDED.has(mode);

// A rule's message with where its lesson holds. Its issue is read only when the rule speaks, and one
// that can't be read costs that sentence, never the rule's verdict.
function worded(rule, message) {
  try { return rule.issue ? withLimit(message, readIssue(rule.issue)) : message; } catch { return message; }
}

async function pre(input) {
  const tool = input.tool_name;
  const real = isRealTraffic(input);
  if (SHELLS.has(tool) && real) {
    // Only the start time: the command itself stays out of state files (it may hold a secret). A
    // marker that can't be written costs the call's run time in the log, never the rules below.
    try { writeFileSync(callFile(input), JSON.stringify({ ts: Date.now() })); } catch {}
    sweep();
  }
  const { rules } = await loadRules();
  if (stale && real) try { writeFileSync(stateFile('tools.json'), JSON.stringify({ ...stale, tools: toolIndex(rules) })); } catch {}
  const ctx = makeContext({ tool, input: input.tool_input || {}, cwd: input.cwd, session: input.session_id, agentId: input.agent_id, agentType: input.agent_type });
  const res = evaluate(ctx, rules, worded);
  const mode = input.permission_mode;
  const forPerson = res.decision === 'ask' && (mode === 'auto' || unattended(mode)) ? res.hits.find((h) => !h.shadow && h.action === 'ask' && h.rule.person === true) : undefined;
  const noPerson = res.decision === 'ask' && (Boolean(forPerson) || unattended(mode));
  const stepAside = res.decision === 'ask' && mode === 'auto' && !forPerson;
  // What a hit keeps of the input: a shell call's command (ctx.command is null on any other tool),
  // the file path of a file-write call or for a rule that matches on it, and the fields the
  // rule's match names. Nothing else: another tool's input can hold anything.
  const fileOf = (h) => (WRITERS.has(tool) || h.rule.match?.filePath ? ctx.filePath || undefined : undefined);
  const logHit = (h, kind) => log(input, { kind, cwd: input.cwd, tool, rule: h.rule.id, action: h.action, mode, command: h.from ?? ctx.command, file: fileOf(h), input: namedInput(h.rule, ctx.input), message: h.message, to: h.command });
  const isHint = (h) => h.action === 'hint';
  if (real) {
    for (const h of res.hits.filter((x) => !isHint(x))) {
      logHit(h, h.shadow ? 'shadow' : h.action === 'deny' || (h.action === 'ask' && noPerson) ? 'block' : h.action === 'ask' && stepAside ? 'warn' : h.action);
    }
  }
  const hso = { hookEventName: 'PreToolUse' };
  // A refusal names what was refused in the tool's own terms: a search, an Agent or an MCP call has
  // no command to reshape and no file to edit.
  const shell = SHELLS.has(tool);
  const exact = shell || WRITERS.has(tool) ? 'the exact change (the full command, or the file and the edit)' : 'the exact call (the tool and its input)';
  if (forPerson?.forPerson) {
    // The rule builds the command from what it matched; the session's own text never goes to the person.
    const { PERSON_DENY } = await import('../lib/share.mjs');
    hso.permissionDecision = 'deny';
    hso.permissionDecisionReason = `antibody [${forPerson.rule.id}] ${forPerson.message} ${PERSON_DENY(forPerson.forPerson)}`;
  } else if (noPerson) {
    hso.permissionDecision = 'deny';
    hso.permissionDecisionReason =
      `antibody ${res.reason} This session runs in "${mode}" permission mode, where Claude Code settles an ask without showing it to a person, so antibody refuses it instead. ` +
      `Don't retry it another way: stop and give the person ${exact} so they can make it themselves.`;
  } else if (stepAside) {
    res.notes.unshift(`antibody ${res.reason} In auto mode antibody leaves this to Claude Code's own permission checks.`);
  } else if (res.decision) {
    hso.permissionDecision = res.decision;
    hso.permissionDecisionReason =
      `antibody ${res.reason}` +
      (res.decision === 'deny'
        ? ` Take the alternative it names; don't reshape the ${shell ? 'command' : 'call'} to get past the check. If the rule is wrong for this case, say so with: ${cliFor(tool)} note "<why the rule is wrong>"`
        : '');
  }
  // Only a shell command is rewritten: no other tool's input is ever changed.
  const rewritten = shell && res.command && hso.permissionDecision !== 'deny';
  if (rewritten) hso.updatedInput = { ...(input.tool_input || {}), command: res.command };
  const told = [...(rewritten ? res.rewrites : []), ...res.notes];
  if (told.length) hso.additionalContext = told.join('\n');
  const said = [hso.permissionDecisionReason, hso.additionalContext].filter(Boolean).join('\n');
  // `rewrite` only when a rewrite said something: T6 counts these, and a quiet one says nothing.
  tell(input, hso.permissionDecision || (rewritten && res.rewrites.length ? 'rewrite' : 'warn'), said, { rules: [...new Set(res.hits.filter((h) => !h.shadow && !isHint(h)).map((h) => h.rule.id))] });
  // Hints come last, when everything above is settled, so a hint can never cost a refusal, an ask or
  // a rewrite. A refused call carries none and marks none: its text might not be shown, and the hint
  // would be spent. It comes with the agent's next matching call. A shadow hint is only logged, once
  // per agent, where an enforced one would have been delivered. A hint with no message has nothing to
  // deliver: `rule add` refuses one, but a rule file written by hand gets here, and it must not spend
  // its marker or log a delivery that said nothing.
  try {
    const hasText = (h) => typeof h.message === 'string' && h.message.trim() !== '';
    const hints = real && hso.permissionDecision !== 'deny' ? res.hits.filter((h) => isHint(h) && hasText(h) && firstUse(input, h.rule, h.shadow)) : [];
    for (const h of hints) logHit(h, h.shadow ? 'shadow' : 'hint');
    const given = hints.filter((h) => !h.shadow);
    // Said and logged apart from a warn or rewrite on the same call. Each hint starts by saying what
    // it is and which rule sent it: with no lead-in it reads as part of the tool's own result.
    const hint = tell(input, 'hint', given.map((h) => `antibody hint [${h.rule.id}]: ${worded(h.rule, h.message)}`).join('\n'), { rules: given.map((h) => h.rule.id) });
    if (hint) hso.additionalContext = [hso.additionalContext, hint].filter(Boolean).join('\n');
  } catch (e) {
    await crashed(e);
  }
  // A rule that refuses, asks or rewrites has the last word, in every mode.
  try {
    if (!res.decision && !rewritten && shell && String(ctx.command).includes('antibody') && (await import('../lib/note.mjs')).isPlainNote(tool, input.tool_input)) hso.permissionDecision = 'allow';
  } catch (e) {
    await crashed(e);
  }
  if (Object.keys(hso).length > 1) out({ hookSpecificOutput: hso });
}

function remember(input, ev, known, auto) {
  // Watch the next few calls in this session for the one that worked. ev is the redacted copy. A
  // watch that can't be written costs the recovery prompt, never what the failure hands back.
  try { writeFileSync(stateFile('sessions', `${who(input)}.json`), JSON.stringify({ event: ev.id, ts: Date.now(), tool: ev.tool, command: ev.command, signature: ev.signature, known, auto, left: config().recoveryWindow })); } catch {}
}

const isNote = (line) => line.includes('"kind":"note"');
const answered = (ids) => {
  const notes = notesByTarget(readEvents({ keep: (l) => isNote(l) || (l.includes('"kind":"recovery"') && ids.some((id) => l.includes(id))) }));
  return ids.some((id) => notes.has(id));
};

// commandHead() falls back to the tool's name when no stage names a command (`FOO=1`, a comment).
const named = (tool, command) => SHELLS.has(tool) && typeof command === 'string' && commandHead(tool, command) !== tool;
// Whether a later call reruns the failed one's job (#97): their commandWords() are equal, or the
// shorter, of two words or more, starts the longer (`git merge origin/main` retried as `git merge
// --continue`). A bare command name would start every call of it, so it matches only itself. Over the
// 728 recoveries logged up to 2026-12-07, matching the first two words instead added about three false
// recoveries for each real one, and a false one also drops the failure from the Stop check, where a
// missed one is still asked about.
function sameJob(a, b) {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length > 0 && (short.length === long.length || short.length >= 2) && short.every((w, i) => long[i] === w);
}

const ANSWER_TYPES = 'If it was a test, lint or typecheck run doing its job, or expected, answer with --type test or --type intended instead.';
const oneLine = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

function failure(input) {
  const tool = input.tool_name;
  if (!isRealTraffic(input)) return;
  const command = input.tool_input?.command;
  const text = errorText(input);
  const started = SHELLS.has(tool) ? startedAt(input) : null;
  const ranMs = started ? Date.now() - started : undefined;
  const base = { cwd: input.cwd, tool, input: input.tool_input, command, ranMs };
  // The person pressed stop: a long-running shell call that gets stopped is usually a stall. It still
  // goes through recall, so an issue with when.kind "interrupt" hands back its fix.
  const interrupt = Boolean(input.is_interrupt);
  // A runner that reported findings, or a probe of a path that isn't there: logged in full (issues
  // and the review still see it), asked about nowhere. A note can still reclassify it. A runner whose
  // findings say a test "timed out" ran to its summary, so it is no call that timed out.
  const cls = interrupt ? null : autoClass(tool, command, text);
  const kind = interrupt ? 'interrupt' : cls === 'test' ? 'failure' : /\b(timed out|timeout)\b/i.test(text) && SHELLS.has(tool) ? 'timeout' : isNoise(tool, command, text) ? 'noise' : 'failure';
  const auto = kind === 'failure' ? cls || undefined : undefined;
  const ev = log(input, interrupt ? { kind, ...base, signature: signature(tool, command, 'interrupted') } : { kind, ...base, error: text, signature: signature(tool, command, text), auto });
  if (kind === 'noise') return;
  const hits = findMatches(ev);
  // A recovery is a later shell call that runs the same command, so only a shell call with a command
  // name is watched. The watch is one per agent: a failed Read armed it with no command, ended the
  // watch on an earlier shell failure, and a later `FOO=1` read as its fix (#47). No Read,
  // Grep or Glob gets a recovery (decided on #47): the after-call hook doesn't run on Grep or Glob,
  // and on Read it leaves at once unless the result is large (#113).
  if (!interrupt && named(tool, command)) remember(input, ev, hits.length > 0, auto);
  if (auto && !hits.length) return;
  const lines = [];
  for (const i of hits.slice(0, 3)) lines.push(`Known issue ${i.id} (${i.title}): ${withLimit(i.fix || 'no fix recorded yet; see the issue file.', i)}`);
  // A path that isn't there: no rule can stop a wrong guess, so the tracked files or folders of that
  // name come back with the failure. Read names a file, Glob a folder, Grep either. The paths go to
  // the model only; the log keeps how many there were.
  const asked = tool === 'Read' ? input.tool_input?.file_path : tool === 'Grep' || tool === 'Glob' ? input.tool_input?.path : null;
  const found = !interrupt && typeof asked === 'string' && MISSING.test(text) ? suggest(asked, input.cwd, { error: text, files: tool !== 'Glob', folders: tool !== 'Read' }) : [];
  if (found.length) lines.push(`Tracked files with that name: ${found.join(', ')}`);
  lines.push(
    hits.length
      ? `antibody logged this as event ${ev.id}. If the known fix didn't work, say so: ${cliFor(tool)} note ${ev.id} "<what did work>"`
      : `antibody logged this as event ${ev.id}. Once you find what works, record it in one line: ${cliFor(tool)} note ${ev.id} "<the fix>". ${ANSWER_TYPES}`,
  );
  if (kind === 'timeout') lines.unshift('This call timed out. If it was waiting for input (a command with no file operand reads stdin), name the file or add `< /dev/null`.');
  out({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: tell(input, hits.length ? 'recall' : 'failure', lines.join('\n'), { about: ev.id, suggested: found.length || undefined }) } });
}

const BG_ID = /(?:background with ID|shell[_ ]?id|task[_ ]?id|bash[_ ]?id|\bID)["':\s]+([\w-]{4,})/i;

// The task list a person watches: Claude Code's TodoWrite and Task tools, and the desktop app's
// update_plan. A milestone is a call that finishes a piece of work the list should already show.
const PLANS = /^(TodoWrite|TaskCreate|TaskUpdate|mcp__.+__update_plan)$/;
// Matched on parsed words, so quoted text, comments and heredoc bodies never count.
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
function milestone(tool, command) {
  for (const st of stages(command, dialectFor(tool))) {
    const a = st.argv;
    if (st.name === 'git') {
      let k = 1;
      while (k < a.length && a[k].startsWith('-')) k += GIT_VALUE_OPTS.has(a[k]) ? 2 : 1;
      if (a[k] === 'commit') return 'a commit';
      if (a[k] === 'push') return 'a push';
    }
    const pair = (x, ys) => a.some((w, i) => w === x && ys.includes(a[i + 1]));
    if ((st.name === 'gh' && pair('pr', ['create', 'merge'])) || pair('pull-requests', ['create', 'merge'])) return 'a pull request';
    if (pair('workitem', ['transition'])) return 'a card moving';
  }
  return null;
}
const planFile = (input) => stateFile('plans', `${safe(input.session_id)}.json`);

// A long run can leave its task list on step one while commits and PRs pile up (2026-11-03: two
// hours, three PRs, the list still on "Read epic design"). Only a session that keeps a list hears
// about it, and only when a milestone shows real progress since.
function stalePlan(input, tool, command) {
  const limit = config().stalePlanMs;
  // A subagent shares its parent's session id but can't update the list the person watches. Up to
  // 2026-12-06, 43% of these reminders went to subagents, and none led to a list update.
  if (!limit || !command || input.agent_id) return null;
  const what = milestone(tool, command);
  if (!what) return null;
  const f = planFile(input);
  const p = readJson(f);
  const now = Date.now();
  if (!p || now - p.ts < limit) return null;
  // Each reminder the list didn't answer doubles the wait for the next one (15, 30, 60 min...), so a
  // session whose list is still right isn't asked all day (one got 48). Updating the list starts over.
  const told = p.toldAt ? p.told || 1 : 0;
  if (told && now - p.toldAt < limit * 2 ** (told - 1)) return null;
  const mins = Math.round((now - p.ts) / 60000);
  const ev = log(input, { kind: 'stale-plan', cwd: input.cwd, tool, command, staleMs: now - p.ts, told: told + 1, signature: signature(tool, command, 'stale-plan') });
  writeFileSync(f, JSON.stringify({ ...p, toldAt: now, told: told + 1, toldId: ev.id }));
  return (
    `antibody: your task list hasn't changed in ${mins} min, and this call was ${what}. The person follows progress on that list, not in chat. ` +
    'If it no longer shows the step you are on, update it now (mark what is done, start the current step). If it is still right, carry on.'
  );
}

// A result this large stays in the context for the rest of the session, and most of it is often not
// needed. Each one is logged; the cheaper form is named once per agent and tool, as a hint is, and the
// call is never refused (#113). A Read that gave a range has used the form the text names.
function largeOutput(input) {
  const read = input.tool_name === 'Read';
  const ti = input.tool_input || {};
  const ranged = read && (ti.offset !== undefined || ti.limit !== undefined);
  const hint = ranged ? undefined : firstUse(input, { id: read ? 'large-output:read' : 'large-output:shell' }) ? 'given' : 'had';
  const chars = givenChars(input);
  const ev = log(input, { kind: 'large-output', cwd: input.cwd, tool: input.tool_name, command: read ? undefined : ti.command, input: read ? ti : undefined, chars, hint });
  if (hint !== 'given') return null;
  const form = read
    ? 'When you need only part of a file this size, Read it with offset and limit, or Grep for the lines first.'
    : 'When you need only part of an output this size: count or list files first (grep -c, grep -l), use the Grep tool with head_limit, print a line range and not the whole file, or run git diff --stat before the diff.' +
      (input.agent_id ? '' : ' For a wide search, an Explore subagent hands back only what it found.');
  return tell(input, 'large-output', `antibody: that result put ${chars.toLocaleString('en-US')} characters in your context. ${form} If you needed all of it, carry on.`, { about: ev.id });
}

async function post(input) {
  const tool = input.tool_name;
  if (!isRealTraffic(input)) return;
  const ti = input.tool_input || {};
  const context = [];
  if (PLANS.test(tool)) {
    // A subagent's own list isn't the one the person watches, so it never resets the session's clock.
    if (input.agent_id) return;
    const f = planFile(input);
    const p = readJson(f);
    // The list changed after a reminder: logged, so the share of reminders that worked can be counted.
    if (p?.toldId) log(input, { kind: 'plan-update', cwd: input.cwd, tool, after: p.toldId, afterMs: Date.now() - p.toldAt });
    writeFileSync(f, JSON.stringify({ ts: Date.now() }));
    return;
  }
  if (SHELLS.has(tool)) {
    const stale = stalePlan(input, tool, ti.command);
    if (stale) context.push(tell(input, 'stale-plan', stale));
    const started = startedAt(input);
    const ranMs = started ? Date.now() - started : null;
    const slow = ranMs && ranMs > config().slowMs && !ti.run_in_background ? logSlow(input, { cwd: input.cwd, tool, command: ti.command, ranMs }) : null;
    // A task in the background: one Claude asked for, or a call Claude Code moved there (it ran past
    // its timeout, or the person sent it there), whose result carries the task's id with no
    // run_in_background. Until 2026-12, only the first kind was recorded, so a stop of the second
    // logged no command, though it held most of the real hangs. Only the structured field is read
    // for a moved call: any command's output can say "ID: x". The record names the call's fields as
    // the hook input does, for settle()'s log(). `event` is the id of the one event the call gets, and
    // `slow` says it is in the log already.
    const r = input.tool_response;
    const bgId = r && typeof r === 'object' && typeof r.backgroundTaskId === 'string' ? r.backgroundTaskId : null;
    const id = bgId || (ti.run_in_background ? (typeof r === 'string' ? r : JSON.stringify(r ?? '')).match(BG_ID)?.[1] : null);
    if (id) writeFileSync(stateFile('bg', `${safe(id)}.json`), JSON.stringify({ ts: started || Date.now(), how: ti.run_in_background ? 'asked' : 'moved', tool, command: redact(ti.command), session_id: input.session_id, agent_id: input.agent_id, agent_type: input.agent_type, tool_use_id: input.tool_use_id, cwd: input.cwd, event: slow?.id ?? newId(), slow: !!slow }));
    const sf = stateFile('sessions', `${who(input)}.json`);
    const m = readJson(sf);
    if (m) {
      // m.command was logged, so redacted and cut to length (trim); compare like with like.
      const now = trim(ti.command);
      // A watch written before only named shell calls armed one may hold no command.
      if (named(tool, now) && named(tool, m.command) && sameJob(commandWords(tool, now), commandWords(tool, m.command)) && now !== m.command) {
        log(input, { kind: 'recovery', cwd: input.cwd, tool, command: ti.command, after: m.event, failed: m.command, signature: m.signature });
        rmSync(sf, { force: true });
        // The fix is in hand now, not at the failure (docs/design.md, "Notes"). A known issue's prompt already asked for a note only if its fix failed.
        // A failure classed as test or intended was never asked about, so neither is its fix.
        if (!m.known && !m.auto && !answered([m.event])) {
          context.push(tell(
            input,
            'recovery',
            `antibody: that worked after event ${m.event} failed (\`${oneLine(m.command)}\`). Record the fix now, in one line: ${cliFor(tool)} note ${m.event} "<what changed>". ${ANSWER_TYPES}`,
            { about: m.event },
          ));
        }
      } else if (--m.left <= 0) rmSync(sf, { force: true });
      else writeFileSync(sf, JSON.stringify(m));
    }
  }
  if (STOPPERS.has(tool)) {
    const id = ti.task_id || ti.shell_id || ti.bash_id || ti.id || '';
    const bgf = id ? join(paths().state, 'bg', `${safe(id)}.json`) : null;
    const bg = bgf ? readJson(bgf) : null;
    if (bgf) try { rmSync(bgf, { force: true }); } catch {}
    // Stopping a task Claude started in the background on purpose was answered `intended` 78 times in
    // 81 up to 2026-12-06, long or short, so it is logged as that and asks nothing. A record from
    // before `how` existed was always one of these. A task moved there, or one with no record, asks.
    const asked = bg && (bg.how || 'asked') === 'asked';
    if (bg?.slow) logSlow(bg, { id: bg.event, cwd: bg.cwd, tool: bg.tool, command: bg.command, ranMs: Date.now() - bg.ts });
    const ev = log(input, { kind: 'stall', cwd: input.cwd, tool: bg ? 'Bash' : tool, command: bg?.command, task: id, ranMs: bg ? Date.now() - bg.ts : undefined, how: bg?.how, signature: signature('Bash', bg?.command, 'stall'), auto: asked ? 'intended' : undefined });
    if (!asked) context.push(tell(
      input,
      'stall',
      `antibody logged this stop as a possible stall (event ${ev.id}${bg ? `: \`${String(bg.command).slice(0, 120)}\`` : ''}). ` +
        `If the task hung or misbehaved, record why in one line: ${cliFor(bg?.tool)} note ${ev.id} "<why it hung>". If you stopped it on purpose and it was fine, run: ${cliFor(bg?.tool)} note ${ev.id} --type intended "<why you stopped it>"`,
      { about: ev.id },
    ));
  }
  if ((tool === 'Read' || SHELLS.has(tool)) && isLarge(input)) {
    const large = largeOutput(input);
    if (large) context.push(large);
  }
  // Packs can add their own after-call checks (windows-orphans names leftover dev servers).
  for (const name of config().packs) {
    const f = join(PLUGIN_ROOT, 'packs', name, 'post.mjs');
    if (!existsSync(f)) continue;
    try {
      const mod = await import(pathToFileURL(f).href);
      const msg = await mod.default?.(input);
      if (msg) context.push(tell(input, 'pack', msg, { pack: name }));
    } catch (e) {
      await crashed(e);
    }
  }
  if (context.length) out({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context.join('\n') } });
}

// The run time of every call of this session that went to the background and has ended. No hook runs
// when a task ends, but its notice is in the session's transcript by the Stop of the turn it wakes. A
// moved call may have a slow event already, with the time up to the move; the whole run is logged under
// that event's id, so readEvents() gives one event. A subagent's tasks are in the main session's
// transcript too, which is the transcript_path SubagentStop gets.
async function settle(input) {
  if (!isRealTraffic(input)) return;
  const dir = join(paths().state, 'bg');
  const running = new Set((Array.isArray(input.background_tasks) ? input.background_tasks : []).map((t) => `${safe(t?.id)}.json`));
  const open = new Map(ls(dir, '.json').map((f) => [basename(f), readJson(f)]).filter(([name, r]) => r?.session_id === input.session_id && !running.has(name)));
  if (!open.size) return;
  const { completions } = await import('../lib/transcripts.mjs');
  for (const [id, at] of completions(input.transcript_path)) {
    const name = `${safe(id)}.json`;
    const r = open.get(name);
    if (!r) continue;
    // Stops can run side by side (a subagent's and its parent's), and on some systems both deletes
    // work. Both then log the id in the record, which readEvents() counts once.
    try { rmSync(join(dir, name)); } catch { continue; }
    // A record an older version wrote doesn't say whether the call was logged.
    if (!r.event) continue;
    const run = { id: r.event, ts: new Date(at).toISOString(), cwd: r.cwd, tool: r.tool, command: r.command, ranMs: Math.max(0, at - r.ts) };
    if (r.how !== 'moved') log(r, { kind: 'background', ...run });
    else if (r.slow || run.ranMs > config().slowMs) logSlow(r, run);
  }
}

// Each check covers only events since the last one, and a continuation that a Stop hook forced
// (stop_hook_active) is never blocked, so this can't loop. SubagentStop checks the subagent's own calls.
const STOP_KINDS = new Set(['failure', 'timeout']);
const STOP_LIST = 8;
function stop(input) {
  if (!isRealTraffic(input) || config().noteCheck === false || input.stop_hook_active) return;
  const f = stateFile('stop', `${who(input)}.json`);
  const s = readJson(f) || {};
  const now = new Date().toISOString();
  const since = s.checkedAt || new Date(Date.now() - DAY).toISOString();
  const sid = `"session_id":${JSON.stringify(input.session_id)}`;
  const evs = readEvents({ keep: (l) => isNote(l) || l.includes(sid) });
  const agent = input.agent_id || null;
  const notes = notesByTarget(evs);
  const shown = new Set(s.shown || []);
  let issues;
  const known = (e) => findMatches(e, (issues ??= listIssues({ archived: true }))).length > 0;
  // A failure a later call recovered from was asked about then, by the recovery prompt; one forced turn
  // more for it is the cost item 8 of #30 cut. Only a failure nobody has asked about blocks.
  const recovered = new Set(evs.filter((e) => e.kind === 'recovery').map((e) => e.after));
  const open = evs.filter((e) => e.session_id === input.session_id && (e.agent_id || null) === agent && STOP_KINDS.has(e.kind) && !e.auto && e.ts > since && !shown.has(e.id) && !notes.has(e.id) && !recovered.has(e.id) && !known(e));
  writeFileSync(f, JSON.stringify({ checkedAt: now, shown: open.map((e) => e.id) }));
  if (!open.length) return;
  const lines = open.slice(0, STOP_LIST).map((e) => `- ${e.id} ${e.tool}: \`${oneLine(e.command ?? e.error, 80)}\``);
  if (open.length > STOP_LIST) lines.push(`- and ${open.length - STOP_LIST} more (antibody report lists them)`);
  // One PowerShell call in the list and the full form, which works in either shell, is the safe one.
  const cli = cliFor(open.some((e) => e.tool === 'PowerShell') ? 'PowerShell' : 'Bash');
  const reason =
    `antibody: ${open.length === 1 ? 'a failed call' : `${open.length} failed calls`} in this ${agent ? 'subagent' : 'session'} ${open.length === 1 ? 'has' : 'have'} no note yet:\n` +
    `${lines.join('\n')}\nAnswer each in one line before you finish: ${cli} note <id> "<the fix>", or add --type test (a test, lint or typecheck run doing its job) or --type intended (expected). antibody asks once.`;
  // A Stop block forces one more turn, so each one is logged with the events it asked about.
  out({ decision: 'block', reason: tell(input, 'stop', reason, { events: open.map((e) => e.id) }) });
}

// The CLI in a process of its own that outlives this hook, so nothing it does holds up the session.
const DAY = 864e5;
const background = (args, opts) => spawn(process.execPath, [join(PLUGIN_ROOT, 'bin', 'antibody.mjs'), ...args], { detached: true, stdio: 'ignore', windowsHide: true, ...opts }).on('error', () => {}).unref();

// What ties a process to the session it was started in. The review is a session of its own: with
// CLAUDECODE set `review --if-due` refuses to start one. Everything else stays, the login and the
// proxy settings among it.
const SESSION_ENV = /^(?:CLAUDECODE|CLAUDE_(?:PID|PROJECT_DIR|ENV_FILE)|CLAUDE_CODE_(?:ENTRYPOINT|SSE_PORT|CHILD_\w+|SESSION_\w+|MESSAGING_\w+))$/i;

// Started from the data folder: a process that sits in the session's folder keeps Windows from deleting it.
const startReview = () => background(['review', '--if-due'], { cwd: paths().home, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !SESSION_ENV.test(k))) });

// Tell the person about a step by hand they haven't confirmed since an update, about a newer release,
// and about reviews. The update check itself runs in its own process, at most once a day, so a slow
// network never holds up the session; what it finds shows at the next start.
async function sessionStart(input) {
  // One part's failure (a state file that can't be written) costs that part and never the others.
  const attempt = async (fn, otherwise = null) => {
    try {
      return await fn();
    } catch (e) {
      await crashed(e);
      return otherwise;
    }
  };
  const learned = await attempt(async () => (await import('../lib/lessons.mjs')).lessonsFor(input.cwd), { text: null, chars: 0 });
  // A resumed session still has what its first start was given.
  const lessons = () => (input.source === 'resume' ? null : tell(input, 'learned', learned.text));
  // After a compaction or a clear, Claude Code loads CLAUDE.md again but not what a hook said earlier,
  // so the learned rules are given again, and the session's hints must come again: its own markers go (a
  // subagent's context is not the one that changed, so its markers stay). Nothing else happens at such a start.
  if (input.source === 'compact' || input.source === 'clear') {
    if (isRealTraffic(input)) try { rmSync(join(paths().state, 'hints', hintFolder(input.session_id)), { recursive: true, force: true }); } catch {}
    const again = lessons();
    if (again) out({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: again } });
    return;
  }
  // Each notice is a part, named, so `antibody friction` can count a part's characters out of the one
  // `said` event that carries them all.
  // On an unattended machine none is asked for: asking counts as telling. The update check still runs,
  // for doctor.
  const quiet = config().unattended;
  const parts = quiet ? [] : [['whats-new', await attempt(whatsNew)]];
  // The rest is for a session's own start: never in a subagent, and never in the data folder, where the
  // review itself runs and nobody reads a notice.
  const setUp = existsSync(paths().home);
  const own = setUp && !input.agent_id && isRealTraffic(input) && !(typeof input.cwd === 'string' && inside(input.cwd, paths().home));
  if (checkEnabled()) {
    await attempt(() => { if (due()) background(['update-check', '--quiet']); });
    if (!quiet && own) parts.push(['update', await attempt(notice)]);
  }
  if (own && config().autoReview === true) await attempt(startReview);
  // Reviews, then field reports: the one opt-in question and the weekly ask for those who said yes. All
  // are decided before this start is logged, and not at a resume.
  if (!quiet && own && input.source === 'startup') {
    const about = await attempt(async () => (await import('../lib/due.mjs')).reviewNotice());
    if (about) parts.push(about);
    parts.push(...await attempt(async () => {
      const { question, weeklyAsk } = await import('../lib/share.mjs');
      return [['share-question', question()], ['share-ask', weeklyAsk()]];
    }, []));
  }
  // Every session start is logged, so rates can be counted per session and not only per session that
  // had a failure. It comes after the notices, which tell a fresh install from an older one by
  // whether the log exists yet, and an install that was never set up logs nothing.
  // `learned` is how many characters of learned.md this session starts with.
  if (setUp && isRealTraffic(input)) log(input, { kind: 'session', cwd: input.cwd, source: input.source, learned: learned.chars });
  const rules = lessons();
  const shown = parts.filter(([, t]) => t);
  const text = shown.map(([, t]) => t).join('\n');
  if (!text) {
    if (rules) out({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: rules } });
    return;
  }
  const has = (what) => shown.some(([w]) => w === what);
  const questions = [has('review-question') && 'the question about the review', has('share-question') && 'the field report question'].filter(Boolean).join(' and ');
  const how = [
    questions ? `Pass ${questions} on word for word at the end of your first reply, and anything else in one line.` : 'Pass it on in one line at the end of your first reply.',
    'Run the update, the review or `antibody whats-new --seen` only when the person asks; --seen only after they say the step is done.',
  ];
  if (has('review-question')) how.push((await import('../lib/due.mjs')).REVIEW_QUESTION_HOW);
  if (has('share-question') || has('share-ask')) {
    const { ASK_HOW, QUESTION_HOW } = await import('../lib/share.mjs');
    if (has('share-question')) how.push(QUESTION_HOW);
    if (has('share-ask')) how.push(ASK_HOW);
  }
  const instructions = how.join(' ');
  // What the session is told to do with the notices is said too, so it is counted as one more part.
  const counted = { chars: text.length + instructions.length, parts: { ...Object.fromEntries(shown.map(([w, t]) => [w, t.length])), instructions: instructions.length } };
  // The CLI shows systemMessage, but the desktop app doesn't, so Claude gets the text too and passes it on.
  out({
    systemMessage: setUp ? tell(input, 'session-start', text, counted) : text,
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${rules ? `${rules}\n\n` : ''}antibody notice for the person (their app may not show it on screen): ${text}\n${instructions}` },
  });
}

// A subagent started. Only logged, so `antibody friction` can count subagent starts by type: nothing
// is said at spawn, where text would be one more always-loaded list. Like a session start, an install
// that was never set up logs nothing.
function agentStart(input) {
  if (existsSync(paths().home) && isRealTraffic(input)) log(input, { kind: 'agent' });
}

try {
  if (event === 'SessionStart') await sessionStart(input);
  else if (event === 'SubagentStart') agentStart(input);
  else if (event === 'PreToolUse') await pre(input);
  else if (event === 'PostToolUseFailure') failure(input);
  else if (event === 'PostToolUse') await post(input);
  else if (event === 'Stop' || event === 'SubagentStop') {
    // A failure here costs a run time, never the check.
    await settle(input).catch(crashed);
    stop(input);
  }
} catch (e) {
  await crashed(e);
}
process.exit(0);
