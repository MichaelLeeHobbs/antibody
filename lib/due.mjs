// Whether a review is worth starting now, and starting one: `antibody review --if-due` (#143), run from
// cron, a job, or a session start once the person said yes (`autoReview`). Also what a session start
// says to the person about reviews.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, config, inside, isObject, lastReview, newestReview, paths, updateUserConfig, writeWhole } from './config.mjs';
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

// The last review this command started ({ started, finished, ok, misses }), {} when it only ever found
// none due, or null when this install doesn't use the command. `misses`: how many before and including
// the last finished one ended, in a row, with no review written.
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
// a copy or a git checkout of the data folder changes.
function writtenAt(now) {
  const name = newest(now);
  if (!name) return 0;
  try {
    const day = Date.parse(name.slice(0, 10));
    return Math.min(Math.max(statSync(join(paths().reviews, name)).mtimeMs, day), day + DAY, now);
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

// Attempts in a row that wrote no review, as the next one starts. One with no end recorded (the machine
// went off) counts, and a review written since by any other road starts the count again.
function missesBefore(run, now) {
  const started = past(run?.started, now);
  if (!started || writtenAt(now) > started) return 0;
  return (run.misses || 0) + (run.finished ? 0 : 1);
}

// How many reviews in a row were started and wrote nothing, once that is no longer a one-off; else 0.
export function failingReviews(now = Date.now()) {
  const run = readRun();
  return run?.misses >= 2 && writtenAt(now) <= past(run.started, now) ? run.misses : 0;
}

// Decides and, when a review is due, records its start in one step, so that of several callers at once
// only one gets `due: true` and must call runReview(started). Any check is recorded, so overdue() knows
// this install reviews when due.
export function claimReview() {
  const claim = withLock('review-run.lock', () => {
    const r = reviewDue();
    const started = new Date().toISOString();
    if (r.due) saveRun({ started, misses: missesBefore(readRun(), Date.now()) });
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
  saveRun({ started, finished: new Date().toISOString(), ok, misses: ok ? 0 : (readRun()?.misses || 0) + 1 });
  return { ok, status };
}

export const REVIEW_QUESTION = 'antibody can run its daily review by itself. The review turns the failures it logged into fixes and rules; without it antibody only logs and learns nothing. If you say yes, a session start opens a second Claude session in the background, at most once a day and only when there is something to review. It uses your Claude usage, and it runs unattended, in auto mode, with nobody approving its steps. Its summaries are in the data folder, under reviews/. Yes: `antibody review --auto on`. No: `antibody review --auto off`. No answer means no.';
export const REVIEW_QUESTION_HOW = 'If the person says yes to the review running by itself, run `antibody review --auto on` (antibody asks them to approve it); if they say no, run `antibody review --auto off`. Never answer it for them.';
const FAILING = (n) => `antibody's reviews aren't running: the last ${n} it started ended without writing one, so it isn't learning. The likely cause is the login of the \`claude\` command, which is separate from the desktop app's. To check, run this in your own terminal:\n  claude -p "hi"\nIf that fails, run \`claude\` there and sign in with /login. antibody tries again about once a day; for more detail: ${CLI} doctor`;
const REMINDER = (last) => `antibody's review last ran ${last || 'never'}, so recent failures haven't been turned into fixes yet. Run /antibody:review, or tell Claude to let it run by itself (\`antibody review --auto on\`). To stop this weekly reminder: \`antibody review --auto off\``;

export function setAutoReview(on) {
  updateUserConfig((c) => { c.autoReview = on; });
}

// state/review.json: `firstSeen` (when antibody first looked, for an install that never had a review),
// `asked` (when the question was shown), `toldAt` (the last reminder) and `failingToldAt` (the last
// word on failing reviews, gone when they work again). A file that can't be read might hold `asked`.
const noticeFile = () => join(paths().state, 'review.json');
function noticeState(now) {
  if (!existsSync(noticeFile())) return {};
  try {
    const s = JSON.parse(readFileSync(noticeFile(), 'utf8'));
    if (isObject(s)) return s;
  } catch {}
  return { asked: new Date(now).toISOString() };
}

// Marks `key` as told now, unless that was less than a week ago.
function weekly(s, key, now) {
  if (now - past(s[key], now) < 7 * DAY) return false;
  s[key] = new Date(now).toISOString();
  return true;
}

// Asked once, and never where reviews already run: one in the last two days, or an install whose own
// `review --if-due` finds nothing waiting.
function ask(s, now) {
  if (config().autoReview !== undefined || s.asked || now - writtenAt(now) < 2 * DAY || !overdue()) return null;
  s.asked = new Date(now).toISOString();
  weekly(s, 'toldAt', now);
  return REVIEW_QUESTION;
}

function pick(s, now) {
  const { autoReview } = config();
  const failing = autoReview === true ? failingReviews(now) : 0;
  if (!failing) delete s.failingToldAt;
  else if (weekly(s, 'failingToldAt', now)) return ['review-failing', FAILING(failing)];
  // Two days for someone who has just set up a schedule of their own, too.
  if (autoReview !== undefined || now - (writtenAt(now) || past(s.firstSeen, now)) < 2 * DAY) return null;
  const question = ask(s, now);
  if (question) return ['review-question', question];
  if (!existsSync(paths().events) || !overdue() || !weekly(s, 'toldAt', now)) return null;
  return ['review', REMINDER(lastReview())];
}

// Under a lock, or two sessions started together would both be told. A caller that finds it taken
// says nothing.
const noted = (fn, now, wait = 0) => withLock('review.lock', () => {
  const s = noticeState(now);
  const before = JSON.stringify(s);
  s.firstSeen ||= new Date(now).toISOString();
  const said = fn(s, now);
  if (JSON.stringify(s) !== before) writeWhole(noticeFile(), JSON.stringify(s));
  return said;
}, { wait });

// What this session start says about reviews, as [name, text], or null.
export const reviewNotice = (now = Date.now()) => (config().reviewReminder === false ? null : noted(pick, now));

// The question for setup, or null when it was asked or needs no asking.
export const reviewQuestion = (now = Date.now()) => noted(ask, now, 2000);
