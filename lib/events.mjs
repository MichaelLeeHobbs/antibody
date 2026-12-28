// The event log: one JSON line per thing worth learning from. Only antibody's hooks and CLI write it.
//
// kinds: failure (a tool call errored), interrupt (the person pressed stop), timeout, stall (a
// background task was killed), slow (a call ran past slowMs), block / rewrite / warn (a rule acted),
// hint (a hint was delivered: once per agent and rule), shadow (a rule in shadow mode would have
// acted; a shadow hint logs it once per agent), recovery (a later call that worked after a
// failure), note (a session's answer to an event: the fix, or that it was a test run or intended), stale-plan (a milestone landed while the task list
// had gone stale).
//
// Seven more kinds are antibody's own bookkeeping, never counted as trouble:
// session (a session started, and how many characters of learned.md it loaded), agent (a subagent
// started, and its type), said (antibody told the model something: which message, how many
// characters, to which agent, `suggested`, how many tracked paths a missing-path failure was given,
// and for a session start `parts`, the characters of each notice in it and of the instructions that
// go with them), plan-update (the task list changed after a stale-plan reminder), background (a task
// started with run_in_background ended: its command and how long it ran), large-output (a Read or shell result
// of largeOutputChars or more reached the model whole: its characters, and `hint`, whether this call was
// `given` the cheaper form or its agent `had` it already; a Read of a range has none) and error (antibody's own
// hook crashed: the hook event, the tool, the error's name and code, its message with quoted strings
// and paths cut out, the first stack frame inside the plugin and antibody's version; at most once a
// day per crash, and with no session id when the hook's input couldn't be read).
//
// An event from a hook says where it came from, as far as the hook input does: session_id, agent_id
// (a subagent's), agent_type, and call (the tool_use_id, shared by every event about one call).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { config, ensureDir, paths } from './config.mjs';
import { parse, stages, subcommands, dialectFor } from './shell.mjs';
import { markInstalled } from './update.mjs';

const MAX = 2000;

const hideAll = (m, keep) => (typeof keep === 'string' && m.startsWith(keep) ? keep : '') + '[REDACTED]';
// A variable or command substitution says where a secret comes from without showing it, and rules
// matching the logged command still see it.
const isReference = (v) => /^\$[{(A-Za-z_]/.test(v.replace(/^["']/, ''));
const hideValue = (m, keep, value) => (isReference(value) ? m : keep + '[REDACTED]');
// After `key:` a plain word is prose, not a credential: "token: missing workflow scope.", "secret:
// not-found", or a rule id ending in -token followed by ": enforce". After `=` any value counts.
const PLAIN_WORD = /^[A-Za-z][a-z]*(?:-[a-z]+)*[.!?):]*$/;
const hideKeyValue = (m, keep, sep, value) => ((sep === ':' && PLAIN_WORD.test(value)) || isReference(value) ? m : keep + '[REDACTED]');
// An upper-case variable name that holds a credential: the credential word ends it (GITHUB_TOKEN,
// AWS_SECRET_ACCESS_KEY, PGPASSWORD). TOKEN_LIMIT, API_KEY_FILE or GOOGLE_APPLICATION_CREDENTIALS name
// a count, a path or a setting, and bare PWD is the working folder. Over-redacting a command also
// hides a retry from the recovery check, which compares redacted commands.
const SECRET_NAME = /(?:^|_)(?:SECRET|TOKEN|PAT|(?:API|ACCESS|SECRET|PRIVATE|AUTH|CLIENT|SIGNING|ENCRYPTION|MASTER)_?KEY(?:_BASE)?)$|PASSW(?:OR)?D$|._PWD$/;
const SETTING_NAME = /^(?:NO|SKIP|DISABLE|ENABLE|USE|REQUIRE|ALLOW|MAX|MIN)_/;
const hideEnv = (m, name, value) => (SECRET_NAME.test(name) && !SETTING_NAME.test(name) && !isReference(value) ? `${name}=[REDACTED]` : m);

// The repeats are bounded: trim() redacts error text before it cuts it to MAX, and an unbounded lazy
// scan from every `mysql` in a long text is quadratic. A backtick ends an unquoted value: a field
// report sets names in Markdown code spans, and a value that took the closing backtick with it would
// let the rest of the line render (#53).
const VALUE = `("[^"]*"|'[^']*'|[^\\s"';&|\`]+)`;
const COMMAND_START = `(?:^|[\\s;&|(/\\\\\`])`;
const AT_COMMAND = (names) => `(${COMMAND_START}(?:${names})(?:\\.exe)?(?:\\s[^\\n|;&]{0,300}?)?\\s-p`;

const SECRETS = [
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, hideAll], // AWS access key ids
  [/\bATATT[0-9A-Za-z_\-=]{20,}/g, hideAll], // Atlassian API tokens
  [/\bgh[pousr]_[0-9A-Za-z]{30,}\b/g, hideAll], // GitHub tokens
  [/\bxox[abprs]-[0-9A-Za-z-]{10,}/g, hideAll], // Slack tokens
  [/\bsk-[A-Za-z0-9_-]{20,}/g, hideAll], // API keys in the sk- style
  [/\b[sr]k_(?:live|test)_[0-9A-Za-z]{10,}/g, hideAll], // Stripe keys
  [/\bglpat-[0-9A-Za-z_-]{20,}/g, hideAll], // GitLab personal access tokens
  [/\bnpm_[0-9A-Za-z]{30,}/g, hideAll], // npm tokens
  [/\bAIza[0-9A-Za-z_-]{35}/g, hideAll], // Google API keys
  [/\beyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}/g, hideAll], // JWTs
  [/(Bearer\s+)[0-9A-Za-z._~+/-]{16,}=*/gi, hideAll],
  [/(Authorization["']?\s*[:=]\s*["']?Basic\s+)[A-Za-z0-9+/]+=*/gi, hideAll],
  // A password in a URL, up to the last @ before the host: a raw @ in it is common. The scheme starts
  // where a scheme can't continue, so a long run of letters is tried once, not from every letter.
  [/((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{0,256}:)([^\s/]{1,256})(?=@[^\s@/]{0,300}(?:[\s/]|$))/gi, hideValue],
  [new RegExp(`(--(?:password|passwd|token)(?:=|\\s+))("[^"]*"|'[^']*'|[^\\s"'\`-][^\\s"'\`]*)`, 'g'), hideValue],
  // -p<password> is mysql's; elsewhere -p is a port, a parent folder, a patch or a print.
  [new RegExp(`${AT_COMMAND('mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlshow|mysqlpump|mariadb(?:-[a-z]+)?')})${VALUE}`, 'g'), hideValue],
  // Only sshpass's own flags may come first: a later -p belongs to the ssh it runs (a port).
  [new RegExp(`(${COMMAND_START}sshpass(?:\\.exe)?(?:\\s+-[vh])*\\s+-p\\s*)${VALUE}`, 'g'), hideValue],
  [/((?:password|passwd|secret|token|api[_-]?key)["']?\s*([:=])\s*["']?)([^\s"',;`]{6,})/gi, hideKeyValue],
  [/\b([A-Z][A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s"';&|`]+)/g, hideEnv],
  // The body stops at the next `-----`, so a BEGIN with no END is not scanned to the end of the text.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[^-]*(?:-(?!----)[^-]*)*-----END [A-Z ]*PRIVATE KEY-----/g, hideAll],
];

export function redact(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const [re, hide] of SECRETS) out = out.replace(re, hide);
  for (const src of config().redact || []) {
    try { out = out.replace(new RegExp(src, 'g'), '[REDACTED]'); } catch {}
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A path separator as logged text holds it: a slash, or backslashes escaped any number of times by
// JSON (one, two, four... up to 16, so a long run of backslashes is not rescanned from each one), also
// before a slash (`\/`).
const SEP = '(?:\\\\{1,16}/?|/)';

// For text that leaves the machine: redacts, and replaces the home folder with ~ in every spelling
// logged text holds it in: as the OS gives it, with forward slashes or escaped backslashes, Git Bash's
// /c/..., WSL's /mnt/c/..., and the folder name Claude Code makes from a path under .claude/projects
// (every character but letters and digits a dash). Windows paths match in any case.
export function scrub(v, { home = homedir(), platform = process.platform } = {}) {
  const s = redact(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  const h = home.replace(/[\\/]+$/, '');
  // A home of / (HOME=/ in a container) would turn every slash and dash into ~.
  if (h.length < 3) return s;
  const parts = h.split(/[\\/]+/);
  const path = (segs) => segs.map(escapeRe).join(SEP);
  const forms = [path(parts)];
  const drive = parts[0].match(/^([A-Za-z]):$/);
  if (drive) forms.push(path(['', 'mnt', drive[1], ...parts.slice(1)]), path(['', drive[1], ...parts.slice(1)]));
  forms.push(escapeRe(h.replace(/[^A-Za-z0-9]/g, '-')));
  return s.replace(new RegExp(`(?:${forms.join('|')})(?![A-Za-z0-9])`, platform === 'win32' ? 'gi' : 'g'), '~');
}

// Object keys whose values are credentials whatever they look like ({ api_key: "..." }, { authToken: 1234 }).
const SENSITIVE_KEY = /(^|_|-)(password|passwd|pwd|secret|token|api_?key|access_?key|secret_?key|auth|authorization|credentials?|private_?key|cookie|client_?secret)$/i;
export const sensitiveKey = (k) => SENSITIVE_KEY.test(String(k).replace(/([a-z0-9])([A-Z])/g, '$1_$2'));

export function trim(v) {
  if (typeof v === 'string') {
    const r = redact(v);
    return r.length > MAX ? r.slice(0, MAX) + `…[+${r.length - MAX} chars]` : r;
  }
  if (Array.isArray(v)) return v.map(trim);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sensitiveKey(k) && x !== null && typeof x !== 'object' && x !== '' ? '[REDACTED]' : trim(x)]));
  return v;
}

// Not things that went wrong: the review's report leaves them out of its counts.
export const BOOKKEEPING = new Set(['session', 'agent', 'said', 'plan-update', 'background', 'large-output', 'error']);

export const newId = () => 'e' + Date.now().toString(36) + randomBytes(2).toString('hex');
// The shape newId makes, so a note's first word ("everything", "elsewhere") isn't taken for an id.
export const isEventId = (s) => /^e[0-9a-z]{8,}[0-9a-f]{4}$/.test(String(s || ''));

// Runs from a test or by hand (no session id) are not real traffic; they never reach the real log.
export function isRealTraffic(input) {
  return Boolean(input && input.session_id) && !process.env.ANTIBODY_DRY_RUN;
}

// Returns the event as written: redacted and trimmed, so whatever a caller keeps from it is safe too.
export function append(event) {
  const e = trim({ id: newId(), ts: new Date().toISOString(), ...event });
  try {
    ensureDir(paths().home);
    if (!existsSync(paths().events)) try { markInstalled(); } catch {}
    appendFileSync(paths().events, JSON.stringify(e) + '\n');
  } catch {}
  return e;
}

// keep: a test on the raw line, run before it is parsed, for hooks that read a large log every turn.
export function readEvents({ since, kinds, keep } = {}) {
  const file = paths().events;
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line || (keep && !keep(line))) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (since && new Date(e.ts) < since) continue;
    if (kinds && !kinds.includes(e.kind)) continue;
    out.push(e);
  }
  // Oldest first. `rotate` can put older lines after newer ones, so order by time, not by position.
  const sorted = out.map((e, i) => [e, i]).sort((a, b) => (Date.parse(a[0].ts) || 0) - (Date.parse(b[0].ts) || 0) || a[1] - b[1]).map((x) => x[0]);
  // The log is only appended to, so an event is updated by a later line with its id (the hook's settle()).
  const newest = new Map(sorted.map((e) => [e.id, e]));
  return sorted.filter((e) => !e.id || newest.get(e.id) === e);
}

// A note answers an event as one of three types. Only `fix` notes are evidence for the review: `test`
// says the failure was the person's test, lint or typecheck run doing its job, `intended` that it was
// expected. Agents are told to write the plain-text prefixes `test:` and `intended:`, and stall
// prompts used to ask for the bare word "intended", so notes without a stored type are read the same way.
export const NOTE_TYPES = ['fix', 'test', 'intended'];
const NOTE_PREFIX = /^\s*(test|intended)\s*(?::\s*|$)/i;

export function parseNote(text, type) {
  const t = String(text ?? '').trim();
  const m = t.match(NOTE_PREFIX);
  if (type) return { type, text: t };
  if (!m) return { type: 'fix', text: t };
  return { type: m[1].toLowerCase(), text: t.slice(m[0].length).trim() || t };
}

export const noteType = (n) => (NOTE_TYPES.includes(n.type) ? n.type : parseNote(n.text).type);

// Every note in `events`, keyed by the id of the event it answers. A note on a recovery also answers
// the failure the recovery followed.
export function notesByTarget(events) {
  const recoveredFrom = new Map(events.filter((e) => e.kind === 'recovery' && e.after).map((e) => [e.id, e.after]));
  const map = new Map();
  for (const n of events) {
    if (n.kind !== 'note' || !n.after) continue;
    for (const id of new Set([n.after, recoveredFrom.get(n.after)].filter(Boolean))) map.set(id, [...(map.get(id) || []), n]);
  }
  return map;
}

// Was an event not Claude's mistake? A session answered it as test or intended, or the hook classed it
// so itself (`auto`, a runner that reported findings or a probe of a missing path), and no fix note says
// otherwise. `notes` is notesByTarget()'s map.
export const dismissedBy = (notes) => (e) => {
  const on = notes.get(e.id) || [];
  return (on.length > 0 || Boolean(e.auto)) && !on.some((n) => noteType(n) === 'fix');
};

export function errorText(input) {
  const v = input.error ?? input.tool_response ?? '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

export function exitCode(text) {
  const m = String(text).match(/^Exit code (\d+)/m);
  return m ? Number(m[1]) : null;
}

const ERRORISH = /\b(error|fatal|failed|failure|not found|no such|invalid|denied|refused|unknown|cannot|can't|unable|missing|unexpected|expected|usage:|EPERM|ENOENT|EACCES|EADDRINUSE|timed? ?out)\b/i;

// The line of an error that says what went wrong, normalised so repeats group together.
export function keyLine(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^Exit code \d+$/.test(l));
  const hit = lines.find((l) => ERRORISH.test(l)) || lines[lines.length - 1] || '';
  return hit
    .replace(/[A-Za-z]:[\\/][^\s'"]*|(?:~|\.{0,2})\/[^\s'"]+/g, '<path>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<hash>')
    .replace(/\d+/g, 'N')
    .slice(0, 140);
}

// What a command is, for grouping: the command name and its subcommands, from the stage that
// most likely failed (the first stage of the last pipeline, skipping `cd`, `echo` and friends).
const BORING = new Set(['cd', 'echo', 'export', 'set', 'printf', 'true', 'mkdir', 'pwd', 'sleep', 'test', '[', 'ls', 'cat', 'head', 'tail', 'grep', 'wc', 'cut', 'sort', 'uniq']);
export function commandHead(tool, command) {
  if (typeof command !== 'string') return tool;
  const list = stages(command, dialectFor(tool)).filter((s) => s.index === 0);
  const pick = [...list].reverse().find((s) => s.name && !BORING.has(s.name)) || list[list.length - 1];
  if (!pick || !pick.name) return tool;
  return [pick.name, ...subcommands(pick, 3)].join(' ');
}

// What printed a call's output, for grouping large ones. commandHead() can't say: it looks for the
// stage that failed, and skips `cat` and `grep`. The log doesn't tell which of two commands printed
// the text, so a call with two different ones that could have is null. A pipeline goes by its first
// stage, and one that ends in a file printed nothing.
const SILENT = new Set(['cd', 'pushd', 'popd', 'export', 'set', 'true', 'mkdir', 'sleep', 'test', '[', 'echo', 'printf', 'write-host', 'set-location', 'exit', 'rm', 'cp', 'mv', 'touch', 'for', 'done', 'fi', 'break', 'continue']);
const LEADS = new Set(['do', 'then', 'else', 'if', 'elif', 'while', 'until']);
const SUBBED = new Set(['git', 'gh', 'npm', 'pnpm', 'yarn', 'npx', 'docker', 'kubectl', 'aws', 'az', 'gcloud', 'cargo', 'go', 'dotnet', 'terraform']);
export function printedBy(tool, command) {
  if (typeof command !== 'string') return null;
  const toFile = (s) => s.redirects.some((r) => /^&?>>?$/.test(r.op) && ['', '1', '*'].includes(r.fd));
  const names = new Set();
  for (const { stages: line } of parse(command, dialectFor(tool))) {
    if (toFile(line[line.length - 1])) continue;
    const lead = line[0].argv.findIndex((w) => !LEADS.has(w));
    const [first = '', sub = ''] = lead > 0 ? line[0].argv.slice(lead) : [line[0].name, line[0].argv[1]];
    const name = LEADS.has(first) ? '' : first;
    if (!name || SILENT.has(name)) continue;
    names.add(SUBBED.has(name) && /^[a-z][a-z-]*$/.test(sub) ? `${name} ${sub}` : name);
  }
  return names.size === 1 ? [...names][0] : null;
}

// What job a call runs, to tell a retry from another call of the same tool (#97): the command name
// and up to four plain words after it (`push`, `origin`, `a.mjs`), from the stage commandHead() would
// pick past a trailing guard (`|| exit 1`, PowerShell's `if ($?) { "ok" }`, a printed status). A path
// counts by its last part. Flags and other argument-like words (quoted patterns, URLs with a query,
// numbers, assignments) are skipped, not stopped at: `git -C d push` and `git -C d log` differ, and
// so do `sed` on two files, while a retry that rewrites a jq or grep pattern, or raises a timeout,
// is the same job.
const GUARDS = new Set([...BORING, 'exit', 'return', 'if', 'then', 'fi', 'write-host', 'write-output']);
const PLAIN = /^[A-Za-z_][\w.:@+-]*$/;
export function commandWords(tool, command) {
  if (typeof command !== 'string') return [];
  const list = stages(command, dialectFor(tool)).filter((s) => s.index === 0).reverse();
  const pick = list.find((s) => s.name && !GUARDS.has(s.name) && !/^['"]/.test(s.words[0]?.raw ?? '')) || list.find((s) => s.name && !BORING.has(s.name)) || list[0];
  if (!pick || !pick.name) return [];
  const words = pick.argv.slice(1).filter((w) => !w.startsWith('-')).map((w) => w.replace(/^.*[\\/](?=.)/, ''));
  return [pick.name, ...words.filter((w) => PLAIN.test(w)).slice(0, 4)];
}

export function signature(tool, command, text) {
  return `${tool} | ${commandHead(tool, command)} | ${keyLine(text)}`;
}

// A non-zero exit that is not a failure: a chain whose last command is a search or test that
// found nothing, while the output shows the earlier commands did their job.
export function isNoise(tool, command, text) {
  if (tool !== 'Bash' && tool !== 'PowerShell') return false;
  if (typeof command !== 'string') return false;
  const code = exitCode(text);
  if (code !== 1) return false;
  const all = stages(command, dialectFor(tool));
  if (!all.length) return false;
  const body = String(text).replace(/^Exit code \d+\s*/, '');
  if (ERRORISH.test(body)) return false;
  // The status comes from the last command, or from a test just before an `&& echo` that never ran.
  let k = all.length - 1;
  if (/^(echo|printf)$/.test(all[k].name) && k > 0) k--;
  const last = all[k];
  return /^(grep|egrep|fgrep|rg|test|\[|\[\[|diff|cmp|git)$/.test(last.name) && (last.name !== 'git' || /^(grep|diff)$/.test(last.argv[1] || ''));
}

// A failure that needs no answer from the session, as `test` or `intended`, or null. Decided on the
// output, never on the command alone: up to 2026-12-06, 602 of 671 failed test, lint and typecheck
// runs had run and reported findings, but in the other 69 the runner never started (a wrong path, a
// missing script or module), which is Claude's mistake and must still be asked about.
const RUNNER_BIN = /^(vitest|jest|mocha|eslint|tsc|vue-tsc|knip|pytest|playwright)(\.(m?js|cmd))?$/i;
const RUNNER_SCRIPT = /^(test|tests|lint|typecheck|type-check|tsc|test:\S+|lint:\S+)$/;
const FINDINGS = [
  /Test Files\s+\d+ failed/, /\bTests\s+\d+ failed/, // vitest
  /Tests:\s+\d+ failed/, /Test Suites:\s+\d+ failed/, // jest
  /^\s*\d+ failing\b/m, // mocha
  // A warnings-only summary exits 0, so it may sit in front of another command's failure.
  /\b\d+ problems? \([1-9]\d* errors?, \d+ warnings?\)/, // eslint
  // TS5xxx (options, config), TS6053 (a file not found) and TS18003 (no inputs) mean tsc was pointed
  // at the wrong thing and checked nothing: NEVER_RAN.
  /error TS(?!5\d{3}:|6053:|18003:)\d+:/, /Found \d+ errors? in /, // tsc
  /^=+ .*\b\d+ failed\b.* in [\d.]+s/m, // pytest
  /^(Unused|Unlisted|Unresolved|Duplicate) (files|dependencies|devDependencies|exports|types|imports|binaries)\b/m, // knip
  /^(ℹ|#) fail [1-9]/m, // node:test
  /\b\d+ failed\b.*\(\d/, // playwright
];
const NEVER_RAN = /command not found|is not recognized as|Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Missing script|ERR_PNPM_NO_SCRIPT|ERR_PNPM_RECURSIVE_EXEC_NO_PACKAGE|No projects matched|No test files found|No tests found|Unknown (\w+ )?(option|command|argument)|unknown option|ENOENT|EACCES|error TS(5\d{3}|6053|18003):/i;
// A probe's own complaint, by the probe's name: `ls: cannot access 'x': No such file or directory`.
const PROBE_MISS = /^(ls|wc|stat|du): (cannot access|cannot stat|.*: No such file or directory$)/;

// What may come before the runner in one stage: `timeout 120 node .../vitest.mjs`, `npx eslint`.
const LAUNCHER = /^(node|npx|pnpx|bunx|pnpm|npm|yarn|bun|timeout|env|time|nice|cross-env)$/;
const base = (w) => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
function runsRunner(st) {
  const lead = st.argv.findIndex((w) => !LAUNCHER.test(base(w)) && !/^(-|\d+[smh]?$)/.test(w));
  if (lead >= 0 && RUNNER_BIN.test(base(st.argv[lead]))) return true;
  // `pnpm test`, `npm run lint`, `pnpm -r --filter web typecheck`: the first word that isn't a flag
  // (or a flag's value) after an optional `run`.
  const pm = st.argv.findIndex((w) => /^(pnpm|npm|yarn|bun)$/.test(base(w)));
  if (pm < 0) return false;
  const words = st.argv.slice(pm + 1).filter((w) => !w.startsWith('-'));
  const script = words[0] === 'run' || words[0] === 'run-script' ? words[1] : words.find((w) => RUNNER_SCRIPT.test(w));
  return RUNNER_SCRIPT.test(script || '');
}

export function autoClass(tool, command, text) {
  if ((tool !== 'Bash' && tool !== 'PowerShell') || typeof command !== 'string') return null;
  const code = exitCode(text);
  if (!code) return null;
  const all = stages(command, dialectFor(tool));
  if (!all.length) return null;
  const body = String(text).replace(/^Exit code \d+\s*/, '');
  // The status is the last pipeline's (or the one before an `&& echo` that never ran), so the runner
  // must be in it: `pnpm lint && git push` that fails on the push is not a lint run.
  let k = all.length - 1;
  if (/^(echo|printf)$/.test(all[k].name) && k > 0) k--;
  const last = all[k];
  if (all.some((st) => st.pipeline === last.pipeline && runsRunner(st)) && !NEVER_RAN.test(body) && FINDINGS.some((re) => re.test(body))) return 'test';
  // A look for a path that isn't there, as the last command: `ls dir/maybe`, `stat x`. Every error
  // line must be the probe's own, about a path it was given: after `cd wrong && ls`, ls never ran.
  if (!/^(ls|wc|stat|du)$/.test(last.name) || (code !== 1 && code !== 2)) return null;
  const named = last.argv.slice(1).filter((a) => !a.startsWith('-')).map((a) => a.replace(/[\\/]+$/, '').replace(/^.*[\\/]/, '')).filter(Boolean);
  const errs = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && ERRORISH.test(l));
  if (errs.length && errs.every((l) => PROBE_MISS.test(l) && l.startsWith(`${last.name}:`) && named.some((n) => l.includes(n)))) return 'intended';
  return null;
}
