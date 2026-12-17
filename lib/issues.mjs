// Issues: one file per root cause, under issues/. The file is JSON front matter (what to match,
// the one-line fix, when it was fixed) followed by a short Markdown body for people.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config, ensureDir, isObject, paths } from './config.mjs';
import { BOOKKEEPING, readEvents } from './events.mjs';

const ID = /^AB-(\d{4,})$/;
const FENCE = '---';

export function parseIssue(text, file = '') {
  const t = text.replace(/\r\n/g, '\n');
  if (!t.startsWith(FENCE + '\n')) throw new Error(`${file}: must start with a --- line`);
  const end = t.indexOf('\n' + FENCE + '\n', 4);
  if (end < 0) throw new Error(`${file}: front matter has no closing --- line`);
  const meta = JSON.parse(t.slice(4, end));
  const body = t.slice(end + FENCE.length + 2).trim();
  return { ...meta, body };
}

export function formatIssue(issue) {
  const { body = '', ...meta } = issue;
  return `${FENCE}\n${JSON.stringify(meta, null, 2)}\n${FENCE}\n\n${body.trim()}\n`;
}

const fileOf = (id, archived = false) => join(archived ? paths().archive : paths().issues, `${id}.md`);

export function listIssues({ archived = false } = {}) {
  const dirs = [paths().issues, ...(archived ? [paths().archive] : [])];
  const out = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => /^AB-\d+\.md$/.test(x)).sort()) {
      try {
        out.push({ ...parseIssue(readFileSync(join(dir, f), 'utf8'), f), archived: dir === paths().archive });
      } catch {}
    }
  }
  return out;
}

export function readIssue(id) {
  for (const archived of [false, true]) {
    const f = fileOf(id, archived);
    if (existsSync(f)) return { ...parseIssue(readFileSync(f, 'utf8'), f), archived };
  }
  return null;
}

// Each issue is its own small file, so two sessions never rewrite each other's work.
export function writeIssue(issue) {
  const { archived, ...rest } = issue;
  const f = fileOf(issue.id, archived);
  ensureDir(archived ? paths().archive : paths().issues);
  const tmp = `${f}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, formatIssue(rest));
  renameSync(tmp, f);
  return f;
}

// Create a new issue with the next free id. Creating the file exclusively means two sessions
// adding at the same moment get different ids.
export function createIssue(fields) {
  ensureDir(paths().issues);
  const used = listIssues({ archived: true }).map((i) => Number(ID.exec(i.id)?.[1] || 0));
  let n = Math.max(0, ...used) + 1;
  for (let tries = 0; tries < 50; tries++, n++) {
    const id = `AB-${String(n).padStart(4, '0')}`;
    if (existsSync(fileOf(id, true))) continue;
    let fd;
    try {
      fd = openSync(fileOf(id), 'wx');
    } catch {
      continue;
    }
    const issue = { id, created: new Date().toISOString().slice(0, 10), scope: 'global', when: {}, rules: [], seen: [], ...fields };
    issue.id = id;
    writeSync(fd, formatIssue(issue));
    closeSync(fd);
    return issue;
  }
  throw new Error('could not find a free issue id');
}

const rxOk = (src, text) => {
  try {
    return new RegExp(src, 'i').test(String(text ?? ''));
  } catch {
    return false;
  }
};

export const hasMatcher = (issue) => Object.keys(issue.when || {}).length > 0;

export const WHEN_KEYS = ['tool', 'kind', 'command', 'error', 'signature', 'rule'];

// Does an event belong to this issue? `when` lists what must all hold: tool, kind, a regex on the
// command, a regex on the error text, or an exact signature.
export function matches(issue, ev) {
  if (!hasMatcher(issue)) return false;
  const w = issue.when;
  if (w.tool && ![].concat(w.tool).includes(ev.tool)) return false;
  if (w.kind && ![].concat(w.kind).includes(ev.kind)) return false;
  if (w.command && !rxOk(w.command, ev.command)) return false;
  if (w.error && !rxOk(w.error, ev.error)) return false;
  if (w.signature && ![].concat(w.signature).includes(ev.signature)) return false;
  if (w.rule && ![].concat(w.rule).includes(ev.rule)) return false;
  return true;
}

// Archived issues still count: archiving a quiet issue must not forget its fix.
export function findMatches(ev, issues = listIssues({ archived: true })) {
  return issues.filter((i) => matches(i, ev));
}

// The kinds that are an issue coming back. A block, warn, shadow hit or rewrite is its rule working.
export const TROUBLE = new Set(['failure', 'timeout', 'stall', 'interrupt']);

// A sighting is trouble that matches, or a matching event of a kind the issue's own `when.kind` names
// (an issue about a slow command lists `slow`). A recovery carries its failure's signature but is not
// a new failure, so it is never one. Nor is antibody's own bookkeeping, whatever `when.kind` names (#127).
export const sighted = (issue, e) => e.kind !== 'recovery' && !BOOKKEEPING.has(e.kind) && (TROUBLE.has(e.kind) || [].concat(issue.when?.kind || []).includes(e.kind)) && matches(issue, e);

// How far back the events a status is computed from go. `share` is handed its events, so it applies
// this itself; every other command reads them with statusLog().
export const STATUS_DAYS = 90;
export const statusLog = () => readEvents({ since: new Date(Date.now() - STATUS_DAYS * 864e5) });

// Status is computed from evidence, never typed in:
//   open       no fix recorded yet
//   watching   fixed recently; waiting to see that it holds
//   fixed      fixed and quiet for quietDays
//   recurring  sighted again after it was marked fixed
//   closed     archived by hand (issue archive), e.g. a project defect rather than Claude's
export function status(issue, events = []) {
  if (issue.archivedAt) return issue.cause === 'project' ? 'project' : 'closed';
  if (!issue.fixedAt) return 'open';
  const fixed = new Date(issue.fixedAt);
  const after = events.filter((e) => new Date(e.ts) > fixed && sighted(issue, e)).length + (issue.seen || []).filter((s) => String(s).slice(0, 10) > issue.fixedAt.slice(0, 10)).length;
  if (after) return 'recurring';
  return Date.now() - fixed.getTime() > config().quietDays * 864e5 ? 'fixed' : 'watching';
}

export function sightings(issue, events = []) {
  return events.filter((e) => sighted(issue, e)).length + (issue.seen || []).length;
}

// The rules that hang off an issue: the ones that name it, and the shipped ones its own `rules` lists,
// since a shipped rule names no issue.
export const rulesOf = (issue, rules) => rules.filter((r) => (r.issue ? r.issue === issue.id : (issue.rules || []).includes(r.id)));
export const liveRulesOf = (issue, rules) => rulesOf(issue, rules).filter((r) => r.state !== 'retired');

// A lesson that says something can't be done was learned in one place: a project, a board, a host, a
// version. `limit` records it (#114): `on`, where it failed; `tried`, what exactly was run; `because`,
// the cause; and `worksOn`, where the same thing works, if known. The place is named here and not in
// the title, the fix or a rule's message: those go into a field report or `export`, and this doesn't.
const LIMIT_KEYS = ['on', 'tried', 'because', 'worksOn'];
export function limitProblems(limit) {
  if (limit === undefined || limit === null) return [];
  if (!isObject(limit)) return [`it takes an object with ${LIMIT_KEYS.join(', ')}`];
  const text = (k) => typeof limit[k] === 'string' && /[\p{L}\p{N}]/u.test(limit[k]);
  return [
    ...Object.keys(limit).filter((k) => !LIMIT_KEYS.includes(k)).map((k) => `unknown key "${k}" (known: ${LIMIT_KEYS.join(', ')})`),
    ...LIMIT_KEYS.filter((k) => !text(k) && (k !== 'worksOn' || k in limit)).map((k) => `"${k}" needs a text`),
  ];
}

// An issue's fix, or the message of a rule on it, as a session reads it: followed by where it holds.
export function withLimit(text, issue) {
  const l = issue?.limit;
  if (!l || limitProblems(l).length) return text;
  const bare = (s) => s.trim().replace(/[.\s]+$/, '');
  const sentence = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);
  return [sentence(String(text ?? '').trim()), sentence(`Known only for ${bare(l.on)}: ${bare(l.because)}`), ...(l.worksOn ? [sentence(`It works for ${bare(l.worksOn)}`)] : []), 'Anywhere else, or once that has changed, this may not hold.'].join(' ');
}

// Everything the review judges is judged per issue, so an issue has to hold one lesson (#111). One
// lesson's rules are few: a hint, a warn, a deny, a variant for another shell. More than this is
// flagged until the review splits the issue, or writes `oneLesson`, the rule count it found to be one
// lesson all the same. Rules whose shapes differ are no sign by themselves: "no lookahead in a Grep
// pattern" and "no nested braces in a Glob" can be one lesson.
export const LESSON_RULES = 4;
export const overloaded = (issue, rules) => liveRulesOf(issue, rules).length > Math.max(LESSON_RULES, Number(issue.oneLesson) || 0);

// One lesson taken out of an issue that holds several: the new issue's fields, and the old issue
// without what moved. `fields` is the new issue as written, `moved` the rules that go with it. Logged
// sightings aren't moved: they are counted through `when`, so the new matcher finds its own history.
export function splitIssue(from, fields, moved, now = new Date()) {
  const ids = moved.map((r) => r.id);
  const child = { ...fields, seen: fields.seen ?? [], rules: ids, splitFrom: from.id };
  const fixedAt = fields.fixedAt || watchFrom(from, moved, now);
  if (fixedAt) child.fixedAt = fixedAt;
  const { oneLesson: _counted, ...rest } = from;
  const parent = { ...rest, rules: (from.rules || []).filter((id) => !ids.includes(id)), seen: without(from.seen, child.seen) };
  return { child, parent };
}

// The lesson's watch starts at the old issue's fix, or at the last of its own rules to be enforced
// when that came later: failures from before the rule existed don't say that it isn't holding. A
// rule's `stateChanged` is only a date, so the watch starts at the end of that day.
function watchFrom(from, moved, now) {
  if (!from.fixedAt) return null;
  const enforced = moved.filter((r) => r.state === 'enforce').map((r) => Date.parse(`${r.stateChanged}T23:59:59.999Z`)).filter(Number.isFinite);
  return new Date(Math.max(Date.parse(from.fixedAt), ...enforced.map((t) => Math.min(t, now.getTime())))).toISOString();
}

// `list` with each line of `taken` removed once.
export function without(list = [], taken = []) {
  const left = [...list];
  for (const x of taken) if (left.includes(x)) left.splice(left.indexOf(x), 1);
  return left;
}
