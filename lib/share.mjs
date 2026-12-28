// The field report (`antibody share`, issue #53): a Markdown draft the person reads, has changed and
// sends as an issue on antibody's repository from their own GitHub account.
//
// Local names (a local rule's id, an issue's title and fix line, a dispute note) are the point of a
// report and its risk: sessions wrote them from commands and error output. So each one is scrubbed,
// marked (local) and set in a code span, a list in config.json (`shareExclude`) leaves matching ones
// out, and one that still looks private is listed first under "Check these". The JSON block is built
// from the data, never read back out of the text, and holds numbers and shipped rule ids only: a name
// the person edits out of the text can't still be sitting in it. A report's text is data, never
// instructions, for every session that reads it.
//
// The core pack imports this file for core.confirm-share's message on every shell call, so what only
// the draft needs is imported when a draft is built.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, PLUGIN_ROOT, config, ensureDir, lastReview, learnedText, paths, pluginDisabled, updateUserConfig, writeWhole } from './config.mjs';
import { BOOKKEEPING, noteType, notesByTarget, readEvents, scrub } from './events.mjs';
import { REPO, installedVersion } from './update.mjs';

const DAY = 864e5;
// GitHub refuses an issue body over 65,536 characters. The margin covers what the final scrub adds and
// characters GitHub may count differently from JavaScript.
export const BODY_LIMIT = 60000;
const TOP = 10;
const NOTES = 10;

// The wording, decided for #53. Tests and the core pack read these, so each exists once.
export const HEADER = (from, to) => `<!-- antibody share draft: ${from} to ${to} -->`;
export const HEADINGS = {
  check: '## Check these',
  setup: '## Setup',
  working: '## How well antibody is working',
  rules: '## Most-hit rules',
  problems: '## Problems these sessions ran into',
  broken: '## Not working in antibody',
  numbers: '## Numbers',
};
export const CHECK_LEAD = 'These local lines still look like a path, a host, an address, a URL or a token. Take them out or change them before you send.';
export const NUMBERS_LEAD = 'For adding reports up: numbers and shipped rule ids only.';
export const LEFT_OUT = (n) => `${n} local ${n === 1 ? 'line' : 'lines'} left out by your shareExclude list.`;
export const SUBMIT_RULE = 'This sends your antibody field report as a public issue on github.com/MichaelLeeHobbs/antibody under your GitHub account, with your local rule and issue names in it. Approve only if the person has read the whole draft.';
export const POSTING = (login, title) => `Posting as ${login} to ${REPO}: ${title}`;
export const SENT = (url) => `Sent: ${url}`;
export const THANKS = 'Thank you. To take it back, edit the issue and delete the old revision from its history, or ask the maintainer to delete it.';
export const CHANGED = (file) => `The draft changed when it was checked again: something in it looked private and was taken out. Nothing was sent. Show the person the whole draft again (${file}) before submitting.`;
export const NOT_DRAFT = (file) => `${file} is not an antibody share draft (make one with: antibody share --out ${file}). Nothing was sent.`;
export const PERSON_DENY = (command) => `This needs the person, and this session can't ask them, so it is refused. Give them this command to run in their own terminal, and don't run it another way: \`${command}\``;
// Not given by the decided wording; drafted in the same voice.
export const CUT = (n) => `and ${n} more, left out to keep the report under GitHub's size limit for an issue`;
export const NOTHING = 'Nothing.';
export const WRITTEN = (file, title) => `Draft written to ${file}. Read all of it before sending: it becomes a public issue under your GitHub account.\nTitle: ${title}`;
export const SPAN_OPEN = (file) => `${file} has a line whose code spans don't close (an odd number of backticks, or two in a row), so a name in it could render, link or mention someone. Nothing was sent. Fix that line and show the person the whole draft again.`;
export const NEEDS_AS = (login, command) => `Nothing was sent: gh is signed in as ${login}; to post, run: ${command}`;
export const WRONG_AS = (login, as) => `gh is signed in as ${login}, not ${as}. Nothing was sent.`;

// The wording, decided for #54: the opt-in question, the weekly ask and the rule on `share --on`.
export const QUESTION = 'antibody can ask you once a week whether to send a field report to its maintainer: how well it worked here, the rules it used most, the problems your sessions ran into, and anything in antibody that isn\'t working. A report names your own local rules and issues, and it becomes a public issue on github.com/MichaelLeeHobbs/antibody under your GitHub account. You read every report first and can have it changed; nothing is sent unless you confirm. Turn the weekly ask on? Yes: `antibody share --on`. No, or no answer: nothing changes and you won\'t be asked again.';
export const WEEKLY_ASK = 'Send this week\'s antibody field report? Run /antibody:share to read the draft first; nothing is sent until you confirm, and a session never starts it on its own. Not this week: ignore this. Stop asking: `antibody share --off`.';
export const ON_RULE = 'This turns on antibody\'s weekly ask to send a field report. Only the person says yes to that.';
// Not given by the decided wording; drafted in the same voice.
export const ON_DONE = `Field reports are on. antibody will ask you about once a week, when there is something to report, starting 7 days from now. You read every report before anything is sent. Stop asking: \`${CLI} share --off\``;
export const OFF_DONE = 'Field reports are off. antibody won\'t ask you to send one.';
export const NOT_SET_UP = 'antibody isn\'t set up yet: run /antibody:setup first. Nothing changed.';
export const NOT_SAVED = (what, e) => `Couldn't save ${what} (${e.code || e.message}). Nothing changed.`;
// What the session is told to do with each, next to the notice itself.
export const QUESTION_HOW = 'If the person says yes, run `antibody share --on` (antibody asks them to approve it); if they say no, run `antibody share --off`. Never answer the question for them.';
export const ASK_HOW = 'Never start /antibody:share yourself: only when the person asks for it. If they say stop asking, run `antibody share --off`.';

// The command a person runs in their own terminal to turn the weekly ask on.
export const ON_COMMAND = `${CLI} share --on`;

// state/share.json: `question` (when the opt-in question was shown), `asked` (what the 7-day gate
// counts from: `share --on`, or the last showing of a finished round), `round` (the showings of the
// weekly ask since then, at most one a day and three in all) and `sent` (each report sent). Null when
// the file is there but can't be read (not JSON, or not a file): what it said is unknown, so nothing
// is asked on it. Only a file that isn't there at all reads as {}.
const stateFile = () => join(paths().state, 'share.json');
export function shareState() {
  let raw;
  try {
    raw = readFileSync(stateFile(), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? {} : null;
  }
  try {
    const s = JSON.parse(raw);
    return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
  } catch {
    return null;
  }
}
// Written whole through a rename, so a crash mid-write can't leave a file that reads as unknown.
const saveShareState = (s) => writeWhole(stateFile(), JSON.stringify(s, null, 2) + '\n');

// One process at a time decides the question and the weekly ask: two sessions started together would
// both read "not shown yet". The lock holds its owner's pid and when it was taken; one older than a
// minute was left by a process that died, and is taken over (takeStaleLock). `wait`: how long to keep
// trying (milliseconds); the hook doesn't wait, it asks at a later start instead.
const LOCK_STALE = 60000;
const lockAge = (f, text) => {
  const t = Date.parse(String(text).split(' ')[1]);
  if (Number.isFinite(t)) return Date.now() - t;
  try { return Date.now() - statSync(f).mtimeMs; } catch { return 0; }
};
// Takes over the lock at `f` if it still holds `seen`, the stale text read from it. The rename is the
// one atomic step: of two processes that both saw it stale, only one moves it. If what was moved isn't
// what was seen, another process took the stale lock over and holds it now, so it goes back.
export function takeStaleLock(f, seen) {
  const aside = `${f}.${process.pid}.${Date.now().toString(36)}.stale`;
  try { renameSync(f, aside); } catch { return false; }
  let moved = null;
  try { moved = readFileSync(aside, 'utf8'); } catch {}
  if (moved === seen) {
    rmSync(aside, { force: true });
    return true;
  }
  try { renameSync(aside, f); } catch { rmSync(aside, { force: true }); }
  return false;
}
function locked(fn, { wait = 0 } = {}) {
  const f = join(paths().state, 'share.lock');
  ensureDir(paths().state);
  const until = Date.now() + wait;
  for (let tries = 0; ; tries++) {
    try {
      const fd = openSync(f, 'wx');
      try { writeFileSync(fd, `${process.pid} ${new Date().toISOString()}`); } finally { closeSync(fd); }
      break;
    } catch {
      if (tries >= 100) return null;
      let seen = null;
      try { seen = readFileSync(f, 'utf8'); } catch {}
      if (seen !== null && lockAge(f, seen) > LOCK_STALE && takeStaleLock(f, seen)) continue;
      if (Date.now() >= until) {
        if (tries) return null;
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(f, { force: true });
  }
}

const answered = () => typeof config().share === 'boolean';

// The opt-in question, once per data folder: only while `share` is unanswered and it has never been
// shown here. Returns the text and records that it was shown, or null.
export function question({ now = Date.now(), wait = 0 } = {}) {
  if (answered()) return null;
  return locked(() => {
    const s = shareState();
    if (!s || s.question) return null;
    saveShareState({ ...s, question: new Date(now).toISOString() });
    return QUESTION;
  }, { wait });
}

// `share --on` and `--off`. On starts the 7-day gate now, so the first ask comes a week later: the
// state is written first and taken back if config.json then can't be, so `share: true` is never left
// with no gate. Throws one line that says nothing changed.
export function setShare(on, now = Date.now()) {
  if (!on) {
    try { updateUserConfig((c) => { c.share = false; }); } catch (e) { throw new Error(e.code ? NOT_SAVED('config.json', e) : e.message); }
    return;
  }
  let before;
  try { before = readFileSync(stateFile(), 'utf8'); } catch (e) { before = e.code === 'ENOENT' ? undefined : null; }
  const start = () => {
    const s = shareState();
    // An unreadable state might hold the question's date: it stays counted as shown.
    saveShareState({ ...(s || { question: new Date(now).toISOString() }), asked: new Date(now).toISOString(), round: [] });
    return true;
  };
  try {
    if (!locked(start, { wait: 2000 })) start();
  } catch (e) {
    throw new Error(NOT_SAVED('state/share.json', e));
  }
  try {
    updateUserConfig((c) => { c.share = true; });
  } catch (e) {
    try {
      if (before === undefined) rmSync(stateFile(), { force: true });
      else if (before !== null) writeWhole(stateFile(), before);
    } catch {}
    throw new Error(e.code ? NOT_SAVED('config.json', e) : e.message);
  }
}

// Whether the event log holds something to report from `from` to `now`: a logged session start, and a
// failure, a rule hit that is not a hint, or a crash of antibody's own. The hook has seconds, so a
// raw-line test picks the lines of those kinds and dates before any is parsed (a line's first "ts" is
// its own: append() writes id, then ts).
const REPORTABLE = new Set(['failure', 'timeout', 'error', 'block', 'ask', 'warn', 'rewrite', 'shadow']);
const KIND = /"kind":"(?:session|failure|timeout|error|block|ask|warn|rewrite|shadow)"/;
const TS = /"ts":"([^"]{1,40})"/;
export function somethingToReport(from, now = Date.now()) {
  const fromIso = new Date(from).toISOString();
  const win = readEvents({ keep: (l) => KIND.test(l) && (TS.exec(l)?.[1] ?? '') >= fromIso }).filter((e) => Date.parse(e.ts) >= from && Date.parse(e.ts) <= now);
  return win.some((e) => e.kind === 'session') && win.some((e) => REPORTABLE.has(e.kind) && e.action !== 'hint');
}

// A calendar day where the person is, so "once a day" means a day on their clock.
const dayOf = (t) => new Date(t).toDateString();
const time = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

// The weekly ask, for someone who said yes: when 7 days have passed since the last ask or the last
// report sent and the window has something to report. A round shows it once a day on up to three
// days, so a session nobody watches uses up a day, not the week; the next round starts 7 days after
// the round's last showing, or after a report sent meanwhile. Returns the text and records the
// showing, or null.
export function weeklyAsk({ now = Date.now() } = {}) {
  if (config().share !== true) return null;
  return locked(() => {
    const s = shareState();
    // A state file that can't be read: start the gate again rather than guess where it stood, and
    // keep the question counted as shown.
    if (!s) {
      const at = new Date(now).toISOString();
      saveShareState({ question: at, asked: at, round: [] });
      return null;
    }
    // A date later than now (a clock set back, a folder synced from a machine ahead) counts as now.
    const at = (iso) => { const t = time(iso); return t === null ? null : Math.min(t, now); };
    const sent = Math.max(0, ...(Array.isArray(s.sent) ? s.sent.map((x) => at(x?.date)).filter((t) => t !== null) : []));
    let anchor = Math.max(at(s.asked) ?? 0, sent);
    let round = (Array.isArray(s.round) ? s.round.map(at).filter((t) => t !== null) : []).sort((a, b) => a - b);
    if (round.length && sent >= round[0]) round = [];
    const last = round.at(-1);
    if (last !== undefined && (round.length >= 3 || now - last >= 7 * DAY)) {
      anchor = Math.max(anchor, last);
      round = [];
    }
    if (round.length ? dayOf(round.at(-1)) === dayOf(now) : now - anchor < 7 * DAY) return null;
    if (!somethingToReport(now - 7 * DAY, now)) return null;
    round.push(now);
    saveShareState({ ...s, asked: anchor ? new Date(anchor).toISOString() : undefined, round: round.map((t) => new Date(t).toISOString()) });
    return WEEKLY_ASK;
  });
}

// The command a person runs in their own terminal to send `file` (a placeholder when it isn't known,
// or can't be quoted the same way in every shell) as `login`. Never the command a session wrote: that
// could carry an environment prefix or another command after it.
export function sendCommand(file, login) {
  // A shell expands ~ only outside quotes, and $ or a backtick inside double quotes. A ~ further in is
  // literal either way, as in a Windows short name (C:\Users\RUNNER~1\...).
  const f = typeof file !== 'string' ? '<file>' : /^~\/[\w./-]{1,500}$/.test(file) ? file : /^[\w.:\\/ ()+,@-][\w.:\\/ ()+,@~-]{0,499}$/.test(file) && !file.startsWith('-') ? `"${file}"` : '<file>';
  const as = typeof login === 'string' && LOGIN.test(login) ? login : '<login>';
  return `${CLI} share --submit ${f} --as ${as}`;
}

export const reportTitle = (from, to, version = installedVersion()) => `Field report: ${from} to ${to} (antibody ${version})`;

export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const ISSUE_ID = /^AB-\d{4,}$/;
const FRAME = /^(?:hooks|lib|bin|packs\/[\w.-]+)\/[\w.-]+:\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEADER_LINE = /^<!-- antibody share draft: (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2}) -->$/;
const OS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const round1 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// What still looks private in a local line after the scrub: a path, an email address or user@host, a
// URL, an IP address, a host, an AWS ARN, a long token. Every repeat is bounded, so a long title costs
// linear time. A host on a suffix not listed here, with one dot (`office.acme`), is not found.
const LOOKS = [
  /\b[A-Za-z]:[\\/]|(?:^|[\s"'(=])(?:~|\.{1,2})?[\\/][\w.-]{1,100}|\\\\[\w.-]{1,100}|[\w.-]{1,100}[\\/][\w.-]{1,100}[\\/]|[\w-]{1,100}[\\/][\w.-]{0,100}\.[A-Za-z0-9]{1,8}\b/,
  /[\w.+-]{1,64}@[A-Za-z][A-Za-z0-9-]{0,62}\b/,
  /\b[a-z][a-z0-9+.-]{1,31}:\/\/\S/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{1,4}:){5,7}[0-9a-f]{1,4}\b|::(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4}\b/i,
  /\blocalhost\b|\b[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.(?:com|net|org|io|dev|app|cloud|ai|co|us|uk|de|edu|gov|info|biz|me|xyz|local|lan|internal|intranet|corp|home|localdomain|test|example|prod|production|staging|stage|qa|uat|lab|priv|private|svc|cluster)\b|\b[A-Za-z][\w-]{0,62}:\d{2,5}\b/i,
  /\barn:aws[a-z-]{0,20}:/i,
];
// Two dots or more and a last part that is no file extension: `build-agent-07.eu.prod`, not `x.min.js`.
const DOTTED = /\b[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,7}\.([a-z][a-z0-9-]{0,62})\b/gi;
const FILE_EXT = new Set('js mjs cjs ts mts cts tsx jsx json jsonl md markdown txt yml yaml toml lock log sh bash ps1 psm1 py rb go rs java kt c h cc cpp hpp cs html htm css scss less xml csv tsv sql png jpg jpeg gif svg ico webp pdf gz tgz zip tar exe dll so dylib cmd bat ini conf cfg env map wasm vue svelte php pl swift'.split(' '));
const TOKEN = /[A-Za-z0-9+/=_]{24,400}/g;
export const looksPrivate = (s) => {
  const t = String(s);
  return LOOKS.some((re) => re.test(t)) || [...t.matchAll(DOTTED)].some((m) => !FILE_EXT.has(m[1].toLowerCase())) || (t.match(TOKEN) || []).some((x) => /\d/.test(x) && /[A-Za-z]/.test(x));
};

// The scrub, until it changes nothing more: `--submit` scrubs the draft once more and posts only if
// that leaves it byte for byte the same, so a draft must come out of here already at that point.
export function scrubText(text) {
  let t = scrub(text);
  for (let i = 0; i < 3; i++) {
    const again = scrub(t);
    if (again === t) break;
    t = again;
  }
  return t;
}

// Characters that change how text shows without showing themselves: terminal escapes, control
// characters, zero-width characters and bidirectional overrides. Built from char codes, since the
// characters themselves are invisible in this file.
const range = (a, b) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`;
const INVISIBLE = new RegExp(`\\x1b\\[[0-9;?]{0,32}[ -/]{0,8}[@-~]|[\\x00-\\x08\\x0e-\\x1f\\x7f-\\x9f${range(0x200b, 0x200f)}${range(0x202a, 0x202e)}${range(0x2060, 0x2064)}${range(0x2066, 0x2069)}${String.fromCharCode(0xfeff)}]`, 'g');
// A backtick becomes a space before the scrub, not after it: taken out afterwards it could join two
// halves of a token the scrub saw apart.
const plain = (s) => String(s ?? '').replace(INVISIBLE, '').replace(/[`\s]+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const showable = (s, n) => cut(plain(scrubText(plain(s))), n) || '-';

// Every code span on every line closes, so nothing in one can render, link or mention: an even number
// of backticks per line and never two together.
export const spansClosed = (text) => String(text).split('\n').every((l) => !l.includes('``') && (l.split('`').length - 1) % 2 === 0);

function excludes() {
  const list = config().shareExclude ?? [];
  if (!Array.isArray(list)) throw new Error('"shareExclude" in config.json is a list of regular expressions, like ["acme", "build-\\\\d+"]. Fix it first: until then nothing would be left out.');
  return list.map((src) => {
    try {
      return new RegExp(String(src), 'i');
    } catch (e) {
      throw new Error(`"shareExclude" in config.json holds ${JSON.stringify(src)}, which isn't a regular expression (${e.message}). Fix it first: until then nothing would be left out.`);
    }
  });
}

// Each local name once: scrubbed, cut, as a code span, and whether it still looks private; or null
// when shareExclude names it, which is then counted. The list is tested on the name as it was written
// and as it will be shown.
function locals(patterns) {
  const memo = new Map();
  const left = new Set();
  const of = (raw, max = 300) => {
    const s = String(raw ?? '');
    const key = `${max} ${s}`;
    if (memo.has(key)) return memo.get(key);
    const text = showable(s, max);
    const out = patterns.some((re) => re.test(s.slice(0, 1000)) || re.test(text)) ? null : { span: `\`${text}\``, flag: looksPrivate(text) };
    if (!out) left.add(s);
    memo.set(key, out);
    return out;
  };
  return { of, left: () => left.size };
}

function frictionNumbers(m) {
  const f = {};
  if (m.t1.of) f.t1 = { n: m.t1.toSubagents, of: m.t1.of };
  if (m.t2.notes) f.t2 = { per100: round1(m.t2.per100) };
  if (m.t3.of) f.t3 = { n: m.t3.wrong, of: m.t3.of };
  if (m.sessions) f.t5 = { refusals: round1(m.t5.refusals), stopBlocks: round1(m.t5.stopBlocks) };
  if (m.covSessions) f.t6 = { per100: round1(m.t6.messages) };
  if (m.g1.of) f.g1 = { n: m.g1.refused, of: m.g1.of };
  if (m.g2.of) f.g2 = { n: m.g2.recalled, of: m.g2.of };
  if (m.g3.length) f.g3 = { fixes: m.g3.length, worse: m.g3.filter((i) => i.before.per100 !== null && i.after.per100 !== null && i.after.per100 > i.before.per100).length };
  if (m.g4.of) f.g4 = { n: m.g4.noted, of: m.g4.of };
  if (m.g5.of) f.g5 = { n: m.g5.followed, of: m.g5.of };
  return f;
}

// The targets and guardrails of `antibody friction`, worded as it words them. T4 is the characters
// line above them.
const FRICTION = {
  t1: (x) => `T1 task-list reminders sent to subagents: ${x.n} of ${x.of}`,
  t2: (x) => `T2 test and intended notes per 100 sessions: ${x.per100}`,
  t3: (x) => `T3 refusals that look wrong: ${x.n} of ${x.of}`,
  t5: (x) => `T5 refusals per 100 sessions: ${x.refusals}${x.stopBlocks === null ? '' : `; Stop blocks per 100 sessions: ${x.stopBlocks}`}`,
  t6: (x) => `T6 rewrite messages per 100 sessions: ${x.per100}`,
  g1: (x) => `G1 logged stdin-hang refusals still refused: ${x.n} of ${x.of}`,
  g2: (x) => `G2 failures matching a known issue that got its fix handed back: ${x.n} of ${x.of}`,
  g3: (x) => `G3 fixes measured before and after: ${x.fixes}, worse after: ${x.worse}`,
  g4: (x) => `G4 recovered failures with a note: ${x.n} of ${x.of}`,
  g5: (x) => `G5 task-list reminders followed by a list update: ${x.n} of ${x.of}`,
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The draft, from the event log and the data folder: { text, title, block }. `rules` and `errors` are
// loadRules()'s. Throws when shareExclude can't be read, since a draft then could show what it names.
export async function shareDraft({ rules = [], errors = [], days = 7, now = Date.now(), events = readEvents() } = {}) {
  const [{ failures, issueRows, ruleHits }, { at, measure }, { STATUS_DAYS, listIssues }, { ACTIONS, testRule }, { reviewRuns }, { overdue }] = await Promise.all([
    import('./counts.mjs'),
    import('./friction.mjs'),
    import('./issues.mjs'),
    import('./rules.mjs'),
    import('./schedule.mjs'),
    import('./due.mjs'),
  ]);
  const L = locals(excludes());
  const issuesAll = listIssues({ archived: true });
  const m = measure(events, { rules, issues: issuesAll, days, now, learned: learnedText() });
  const from = m.from;
  const to = new Date(now).toISOString().slice(0, 10);
  const win = events.filter((e) => at(e) >= now - days * DAY && at(e) <= now);
  const work = win.filter((e) => !BOOKKEEPING.has(e.kind));
  const log90 = events.filter((e) => at(e) >= now - STATUS_DAYS * DAY && at(e) <= now && !BOOKKEEPING.has(e.kind));
  const notes = notesByTarget(events);
  const kind = (k) => work.filter((e) => e.kind === k).length;
  const version = installedVersion();

  const packs = config().packs.filter((p) => existsSync(join(PLUGIN_ROOT, 'packs', p)));
  const setup = { antibody: version, node: Number(process.versions.node.split('.')[0]), os: process.platform, packs };

  const failed = failures(work, issuesAll);
  const statuses = { fixed: 0, watching: 0, recurring: 0, open: 0 };
  for (const r of issueRows(listIssues(), log90, work)) if (r.status in statuses) statuses[r.status]++;
  const working = {
    sessions: m.sessions,
    failures: failed.all.length,
    failuresPer100: m.sessions ? round1((100 * failed.all.length) / m.sessions) : null,
    matchedKnown: failed.matched,
    recoveries: kind('recovery'),
    issues: statuses,
    refusals: kind('block'),
    rewrites: kind('rewrite'),
    warns: kind('warn'),
    hints: kind('hint'),
    saidPerSession: m.t4.perSession === null ? null : Math.round(m.t4.perSession),
    friction: frictionNumbers(m),
  };

  // Shipped means among the loaded pack rules; any other id, loaded or only in the log, is local.
  const packIds = new Set(rules.filter((r) => r.source === 'pack').map((r) => r.id));
  const hits = ruleHits(win, notes);
  const ruleRows = hits.ids().map((id) => {
    const h = hits.get(id);
    const action = rules.find((x) => x.id === id)?.action ?? h.events.at(-1)?.action;
    return {
      id: String(id),
      shipped: packIds.has(id),
      action: ACTIONS.includes(action) ? action : 'unknown',
      hits: h.events.filter((e) => e.kind !== 'shadow').length,
      shadow: h.events.filter((e) => e.kind === 'shadow').length,
      disputed: h.events.filter((e) => (notes.get(e.id) || []).some((n) => noteType(n) === 'fix')).length,
      notes: h.disputed.map((n) => n.text),
    };
  }).sort((a, b) => b.hits + b.shadow - (a.hits + a.shadow) || byId(a.id, b.id));
  const shippedRows = ruleRows.filter((r) => r.shipped);
  const localRows = ruleRows.filter((r) => !r.shipped);

  const problems = issueRows(issuesAll, log90, work).filter((r) => r.sightings > 0).sort((a, b) => b.sightings - a.sightings || byId(a.issue.id, b.issue.id));

  const crash = m.crashes;
  const failing = rules.filter((r) => testRule(r).length).map((r) => ({ id: String(r.id), shipped: r.source === 'pack' }));
  const last = lastReview();
  const reviewDays = last ? Math.max(0, Math.floor((now - Date.parse(last)) / DAY)) : null;
  const run = reviewRuns({ limit: 1 })[0];
  const disputedRows = ruleRows.filter((r) => r.disputed);
  const broken = {};
  if (crash.distinct) broken['hook-crash'] = crash.distinct;
  if (errors.length) broken['rule-file-unreadable'] = errors.length;
  if (failing.length) broken['rule-cases-failing'] = { shipped: failing.filter((r) => r.shipped).map((r) => r.id), local: failing.filter((r) => !r.shipped).length };
  if ((reviewDays === null || reviewDays >= 2) && overdue()) broken['review-not-run-days'] = reviewDays;
  if (run?.refused.length) broken['review-writes-refused'] = run.refused.length;
  if (run?.authError) broken['review-sign-in-failed'] = 1;
  if (pluginDisabled()) broken['plugin-disabled'] = 1;
  if (disputedRows.length) broken['rule-disputed'] = { shipped: Object.fromEntries(disputedRows.filter((r) => r.shipped).map((r) => [r.id, r.disputed])), local: sum(disputedRows.filter((r) => !r.shipped), (r) => r.disputed) };

  const block = {
    schema: 1,
    from,
    to,
    days,
    setup,
    working,
    rules: {
      shipped: shippedRows.map(({ id, action, hits: n, shadow, disputed }) => ({ id, action, hits: n, shadow, disputed })),
      local: { rules: localRows.length, hits: sum(localRows, (r) => r.hits), shadow: sum(localRows, (r) => r.shadow), disputed: sum(localRows, (r) => r.disputed) },
    },
    problems: { issues: problems.length, failures: sum(problems, (r) => r.sightings) },
    notWorking: broken,
  };

  // The text's lists, each item with the local spans it shows that still look private.
  const rule = (r) => {
    if (r.shipped) return { label: `\`${r.id}\` (shipped)`, flags: [] };
    const l = L.of(r.id);
    return l && { label: `${l.span} (local)`, flags: l.flag ? [l.span] : [] };
  };
  const lists = {
    rules: ruleRows.map((r) => {
      const l = rule(r);
      return l && { text: `- ${l.label} ${r.action}: ${plural(r.hits, 'hit')}, ${r.shadow} shadow, ${r.disputed} disputed`, flags: l.flags };
    }).filter(Boolean).slice(0, TOP),
    problems: problems.map(({ issue: i, status, sightings: n }) => {
      const t = L.of(i.title);
      const f = i.fix ? L.of(i.fix) : undefined;
      if (!t || f === null) return null;
      // An id comes from the file's front matter, which anyone can edit: only antibody's own shape shows.
      const id = ISSUE_ID.test(String(i.id)) ? `${i.id}, ` : '';
      return { text: `- ${id}${status}, ${plural(n, 'failure')}: ${t.span} (local). Fix: ${f ? `${f.span} (local)` : 'none yet'}`, flags: [t, f].filter((x) => x?.flag).map((x) => x.span) };
    }).filter(Boolean).slice(0, TOP),
    crashes: crash.each.map((e) => {
      const message = showable(`${e.name || 'Error'}: ${e.message || '(no message)'}`, 300);
      const frame = FRAME.test(String(e.frame)) ? ` at \`${e.frame}\`` : '';
      return { text: `  - \`${message}\`${frame}`, flags: looksPrivate(message) ? [`\`${message}\``] : [] };
    }),
    failing: failing.map((r) => {
      const l = rule(r);
      return l && { text: `  - ${l.label}`, flags: l.flags };
    }).filter(Boolean),
    disputes: [],
  };
  let budget = NOTES;
  for (const r of disputedRows) {
    const l = rule(r);
    if (!l) continue;
    const lines = [`  - ${l.label}: ${r.disputed} disputed`];
    const flags = [...l.flags];
    for (const text of r.notes) {
      if (budget <= 0) break;
      const n = L.of(text, 200);
      if (!n) continue;
      budget--;
      lines.push(`    - ${n.span} (local)`);
      if (n.flag) flags.push(n.span);
    }
    lists.disputes.push({ text: lines.join('\n'), flags });
  }

  const render = (keep) => {
    const shown = Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.slice(0, keep[k])]));
    const more = (k, indent = '') => (keep[k] < lists[k].length ? [`${indent}- ${CUT(lists[k].length - keep[k])}`] : []);
    const flagged = [...new Set(Object.values(shown).flat().flatMap((x) => x.flags))];
    const left = L.left();
    const p = [HEADER(from, to), ''];
    if (flagged.length) p.push(HEADINGS.check, '', CHECK_LEAD, '', ...flagged.map((s) => `- ${s}`), '', ...(left ? [LEFT_OUT(left), ''] : []));
    else if (left) p.push(LEFT_OUT(left), '');
    p.push(HEADINGS.setup, '', `- antibody ${version}, Node ${setup.node}, ${OS[setup.os] || setup.os}`, `- packs: ${packs.join(', ')}`, '');
    const w = working;
    p.push(HEADINGS.working, '');
    p.push(`- sessions: ${w.sessions}`);
    p.push(`- failures: ${w.failures} (${w.failuresPer100 ?? 'n/a'} per 100 sessions)`);
    p.push(`- failures that matched a known issue (its fix handed back): ${w.matchedKnown} of ${w.failures}`);
    p.push(`- recoveries: ${w.recoveries}`);
    p.push(`- issues: ${w.issues.fixed} fixed and holding, ${w.issues.watching} watching, ${w.issues.recurring} recurring, ${w.issues.open} open`);
    p.push(`- refusals: ${w.refusals}, rewrites: ${w.rewrites}, warns: ${w.warns}, hints delivered: ${w.hints}`);
    p.push(`- characters antibody said per session: ${w.saidPerSession ?? 'not logged yet'}`);
    for (const [k, x] of Object.entries(w.friction)) p.push(`- ${FRICTION[k](x)}`);
    p.push('', HEADINGS.rules, '', ...(shown.rules.length ? shown.rules.map((x) => x.text) : [NOTHING]), ...more('rules'), '');
    p.push(HEADINGS.problems, '', ...(shown.problems.length ? shown.problems.map((x) => x.text) : [NOTHING]), ...more('problems'), '');
    p.push(HEADINGS.broken, '');
    const b = broken;
    if (!Object.keys(b).length) p.push(NOTHING);
    if (b['hook-crash']) p.push(`- hook-crash: ${b['hook-crash']}`, ...shown.crashes.map((x) => x.text), ...more('crashes', '  '));
    if (b['rule-file-unreadable']) p.push(`- rule-file-unreadable: ${b['rule-file-unreadable']}`);
    if (b['rule-cases-failing']) p.push(`- rule-cases-failing: ${failing.length}`, ...shown.failing.map((x) => x.text), ...more('failing', '  '));
    if ('review-not-run-days' in b) p.push(`- review-not-run-days: ${b['review-not-run-days'] ?? 'never'}`);
    if (b['review-writes-refused']) p.push(`- review-writes-refused: ${b['review-writes-refused']}`);
    if (b['review-sign-in-failed']) p.push('- review-sign-in-failed: 1');
    if (b['plugin-disabled']) p.push('- plugin-disabled: 1');
    if (b['rule-disputed']) p.push(`- rule-disputed: ${sum(disputedRows, (r) => r.disputed)}`, ...shown.disputes.map((x) => x.text), ...more('disputes', '  '));
    p.push('', HEADINGS.numbers, '', NUMBERS_LEAD, '', '');
    return p.join('\n');
  };
  const json = ['```json', JSON.stringify(block, null, 2), '```', ''].join('\n');
  // The longest list loses an item at a time until the body fits. The block never shrinks: it is a
  // few hundred characters and holds the numbers, so it always goes whole.
  const keep = Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length]));
  let text = render(keep);
  while (text.length + json.length > BODY_LIMIT) {
    const k = Object.keys(keep).filter((x) => keep[x] > 0).sort((a, b) => keep[b] - keep[a])[0];
    if (!k) break;
    keep[k]--;
    text = render(keep);
  }
  text = scrubText(text);
  if (!spansClosed(text)) throw new Error('antibody built a draft with a code span that does not close. Nothing was written; please report it with /antibody:bug.');
  return { text: text + json, title: reportTitle(from, to, version), block };
}

// The block's shape, which `--submit` checks before anything is sent: known keys only, counts that
// are numbers or null, and as strings only the dates, the version, the OS, shipped pack names, rule
// actions and the ids of shipped rules (`shipped`, a Set). A name a hand edit put in the block fails.
function blockShape(shipped, packs) {
  const n = (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e12);
  const obj = (shape, required = []) => (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => Object.hasOwn(shape, k) && shape[k](v[k])) && required.every((k) => Object.hasOwn(v, k));
  const counts = (...keys) => obj(Object.fromEntries(keys.map((k) => [k, n])));
  const list = (f) => (v) => Array.isArray(v) && v.length <= 500 && v.every(f);
  const id = (v) => typeof v === 'string' && shipped.has(v);
  const pair = counts('n', 'of');
  return obj({
    schema: (v) => v === 1,
    from: (v) => typeof v === 'string' && DATE.test(v),
    to: (v) => typeof v === 'string' && DATE.test(v),
    days: n,
    setup: obj({ antibody: (v) => typeof v === 'string' && SEMVER.test(v), node: n, os: (v) => typeof v === 'string' && /^[a-z0-9]{1,16}$/.test(v), packs: list((v) => typeof v === 'string' && packs.has(v)) }, ['antibody']),
    working: obj({
      ...Object.fromEntries(['sessions', 'failures', 'failuresPer100', 'matchedKnown', 'recoveries', 'refusals', 'rewrites', 'warns', 'hints', 'saidPerSession'].map((k) => [k, n])),
      issues: counts('fixed', 'watching', 'recurring', 'open'),
      friction: obj({ t1: pair, t2: counts('per100'), t3: pair, t5: counts('refusals', 'stopBlocks'), t6: counts('per100'), g1: pair, g2: pair, g3: counts('fixes', 'worse'), g4: pair, g5: pair }),
    }),
    rules: obj({ shipped: list(obj({ id, action: (v) => ['deny', 'ask', 'warn', 'rewrite', 'hint', 'unknown'].includes(v), hits: n, shadow: n, disputed: n }, ['id'])), local: counts('rules', 'hits', 'shadow', 'disputed') }),
    problems: counts('issues', 'failures'),
    notWorking: obj({
      'hook-crash': n,
      'rule-file-unreadable': n,
      'rule-cases-failing': obj({ shipped: list(id), local: n }),
      'review-not-run-days': n,
      'review-writes-refused': n,
      'review-sign-in-failed': n,
      'plugin-disabled': n,
      'rule-disputed': obj({ shipped: (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k, x]) => shipped.has(k) && n(x)), local: n }),
    }),
  }, ['schema', 'from', 'to', 'setup']);
}

// A share draft's parts, or null for any other file: the header line first, and as the last fence in
// the file a json block under "## Numbers", whose dates are the header's. With `shipped` (the loaded
// pack rules' ids) and `packs` (the shipped pack names) the block's shape is checked too.
export function parseDraft(raw, { shipped, packs } = {}) {
  const nl = raw.indexOf('\n');
  const head = HEADER_LINE.exec((nl < 0 ? raw : raw.slice(0, nl)).replace(/\r$/, ''));
  if (!head) return null;
  const at = raw.lastIndexOf('\n```json');
  if (at < 0) return null;
  const opening = /^```json[ \t]*\r?\n/.exec(raw.slice(at + 1, at + 1 + 64));
  if (!opening) return null;
  const start = at + 1 + opening[0].length;
  const close = /^```[ \t]*\r?$/m.exec(raw.slice(start));
  if (!close) return null;
  const end = start + close.index + close[0].length;
  const before = raw.slice(0, at + 1);
  const after = raw.slice(end);
  if (after.includes('```')) return null;
  const heading = before.lastIndexOf('\n## ');
  if (heading < 0 || before.slice(heading + 1).split('\n')[0].replace(/\r$/, '').trimEnd() !== HEADINGS.numbers) return null;
  let block;
  try { block = JSON.parse(raw.slice(start, start + close.index)); } catch { return null; }
  if (!block || typeof block !== 'object' || block.schema !== 1 || !DATE.test(block.from) || !DATE.test(block.to) || block.from !== head[1] || block.to !== head[2]) return null;
  if (shipped && !blockShape(shipped, packs || new Set())(block)) return null;
  return { from: block.from, to: block.to, version: block.setup?.antibody, before, block: raw.slice(at + 1, end), after };
}

// The names of the packs that ship with the plugin.
export function shippedPacks() {
  try {
    return new Set(readdirSync(join(PLUGIN_ROOT, 'packs')));
  } catch {
    return new Set();
  }
}

// The draft as `--submit` checks it: the text outside the block scrubbed again, the block as it is.
export const rescrubbed = (d) => scrubText(d.before) + d.block + scrubText(d.after);

// What `--submit` keeps: when a report went out, and where.
// A state that can't be read is replaced, keeping the question counted as shown.
export function recordSent(url, now = new Date()) {
  const record = () => {
    const s = shareState() || { question: now.toISOString() };
    saveShareState({ ...s, sent: [...(Array.isArray(s.sent) ? s.sent : []), { date: now.toISOString(), url }] });
    return true;
  };
  if (!locked(record, { wait: 2000 })) record();
}
