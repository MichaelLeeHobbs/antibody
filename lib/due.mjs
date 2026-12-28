// Whether a review is worth starting now, and starting one: `antibody review --if-due` (#143), for a
// machine whose clock can't be trusted to be running at a set hour.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inside, isObject, newestReview, paths, writeWhole } from './config.mjs';
import { dismissedBy, noteType, notesByTarget, readEvents } from './events.mjs';
import { withLock } from './lock.mjs';
import { REVIEW_COMMAND } from './schedule.mjs';

const HOUR = 36e5;
const DAY = 24 * HOUR;
// Half an hour short of a day, so an hourly check that starts a review a few seconds past the hour
// finds the next one due at the same hour and not an hour later each day.
const GAP = 23.5 * HOUR;
// With nothing new a rule or hint can still have become ready to promote.
const QUIET = 7 * DAY;
const WRONG = new Set(['failure', 'timeout', 'stall', 'interrupt', 'block']);

const runFile = () => join(paths().state, 'review-run.json');

// The last review this command started ({ started, finished, ok }), {} when it only ever found none
// due, or null when this install doesn't use the command.
export function readRun() {
  try {
    const s = JSON.parse(readFileSync(runFile(), 'utf8'));
    return isObject(s) ? s : null;
  } catch {
    return null;
  }
}

const saveRun = (s) => writeWhole(runFile(), JSON.stringify(s));

// A file dated further ahead than a time zone can explain was written while the clock was wrong. Counted,
// it would be the newest review until that date.
const newest = (now) => newestReview(now + DAY);

// When the newest review file was written, or 0. The day in its name bounds the file's own time, which
// a copy or a git checkout of the data folder makes later.
function writtenAt(now) {
  const name = newest(now);
  if (!name) return 0;
  try {
    return Math.min(statSync(join(paths().reviews, name)).mtimeMs, Date.parse(name.slice(0, 10)) + DAY, now);
  } catch {
    return 0;
  }
}

// A time after now (a clock that was set back) counts as none, or nothing would be due until then.
const past = (iso, now) => { const t = Date.parse(iso || ''); return t <= now ? t : 0; };

// The first moment the last finished review can have missed: its start, when this command ran it.
function reviewedAt(run, now) {
  const wrote = writtenAt(now);
  return run?.ok && wrote <= past(run.finished, now) ? past(run.started, now) : wrote;
}

// Why a review is wanted, whenever the last attempt was, or null. What a review session itself did
// doesn't count, or one refused call in it would make the next one due, every day.
export function wanted(now = Date.now(), run = readRun()) {
  const since = reviewedAt(run, now);
  const events = readEvents();
  const own = new Map();
  const inHome = (cwd) => {
    if (typeof cwd !== 'string') return false;
    if (!own.has(cwd)) own.set(cwd, inside(cwd, paths().home));
    return own.get(cwd);
  };
  const reviews = new Set(events.filter((e) => e.kind === 'session' && inHome(e.cwd)).map((e) => e.session_id));
  const dismissed = dismissedBy(notesByTarget(events));
  const fresh = events.filter((e) => Date.parse(e.ts) > since && !reviews.has(e.session_id) && !inHome(e.cwd) && (e.kind === 'note' ? noteType(e) === 'fix' : WRONG.has(e.kind) && !dismissed(e)));
  if (fresh.length) return `${fresh.length} new failure(s), stall(s), block(s) or note(s) since ${since ? 'the last review' : 'antibody was set up'}`;
  const from = since || Date.parse(events[0]?.ts || '');
  return now - from >= QUIET ? `nothing new, but ${since ? 'the last review is' : 'the log is'} over a week old and a rule may be ready to promote` : null;
}

// Whether to start a review now: { due, why }. The wait counts from the last attempt, so a review that
// fails (no login, a usage limit) is tried again a day later and not at every call.
export function reviewDue(now = Date.now()) {
  const run = readRun();
  const last = Math.max(past(run?.started, now), writtenAt(now));
  if (now - last < GAP) return { due: false, why: `the last one ${last === past(run?.started, now) && !run.ok ? 'was started' : 'ran'} ${Math.floor((now - last) / HOUR)} hour(s) ago` };
  const why = wanted(now, run);
  return why ? { due: true, why } : { due: false, why: `nothing new since ${last ? 'the last one' : 'antibody was set up'}` };
}

// Whether a review that hasn't run for days is a problem. With this command, days with nothing new are
// not. An install that never used it is meant to review daily.
export const overdue = () => { const run = readRun(); return !run || wanted(Date.now(), run) !== null; };

// Decides and, when a review is due, records its start in one step, so that of several callers at once
// only one gets `due: true` and must call runReview(started). Any check is recorded, so overdue() knows
// this install reviews when due.
export function claimReview() {
  const claim = withLock('review-run.lock', () => {
    const r = reviewDue();
    const started = new Date().toISOString();
    if (r.due) saveRun({ started });
    else if (!readRun()) saveRun({});
    return { ...r, started };
  });
  return claim || { due: false, why: 'another check is deciding right now' };
}

// Runs the claimed review to its end: whether it wrote its file, and Claude's exit code.
export function runReview(started) {
  const stamp = () => { const f = newest(Date.now()); return f && `${f} ${statSync(join(paths().reviews, f)).mtimeMs}`; };
  const before = stamp();
  // Through a shell: on Windows `claude` can be a .cmd, which spawns no other way. No stdin: `claude -p`
  // adds what it reads there to the prompt, and the caller's input is not the review's.
  const { status } = spawnSync(REVIEW_COMMAND, { shell: true, cwd: paths().home, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  const ok = stamp() !== before;
  saveRun({ started, finished: new Date().toISOString(), ok });
  return { ok, status };
}
