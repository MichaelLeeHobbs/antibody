// The daily update check. Claude Code only updates a marketplace it was told to auto-update, so
// antibody looks for a newer release itself, at most once a day, and tells the person. It never
// installs anything: updating stays a step the person takes.
//
// The one network call is a GET of plugin.json from the repo's main branch, the same file
// `claude plugin update` reads. Nothing is sent but the request itself. Off with
// "updateCheck": false in config.json, ANTIBODY_NO_UPDATE_CHECK=1, or Claude Code's own
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, PLUGIN_ROOT, config, ensureDir, paths } from './config.mjs';
import { withLock } from './lock.mjs';
import { weekly } from './weekly.mjs';

export const REPO = 'MichaelLeeHobbs/antibody';
const URL = `https://raw.githubusercontent.com/${REPO}/main/.claude-plugin/plugin.json`;
export const CHANGELOG = `https://github.com/${REPO}/blob/main/CHANGELOG.md`;
const DAY = 864e5;

export const updateUrl = () => process.env.ANTIBODY_UPDATE_URL || URL;
const stateFile = () => join(paths().state, 'update.json');

export function installedVersion() {
  try { return JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version || null; } catch { return null; }
}

export function checkEnabled() {
  if (process.env.ANTIBODY_NO_UPDATE_CHECK || process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) return false;
  return config().updateCheck !== false;
}

// 1 when a is newer than b, -1 when older, 0 when the same or either isn't x.y.z.
export function compareVersions(a, b) {
  const pa = String(a || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  const pb = String(b || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!pa || !pb) return 0;
  for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) > Number(pb[i]) ? 1 : -1;
  return 0;
}

export function readState() {
  try { return JSON.parse(readFileSync(stateFile(), 'utf8')); } catch { return {}; }
}

function writeState(s) {
  ensureDir(paths().state);
  writeFileSync(stateFile(), JSON.stringify(s));
}

export const due = (s = readState(), now = Date.now()) => !s.checkedAt || now - Date.parse(s.checkedAt) >= DAY;

// Fetch the latest version and save it. A failed check is saved too, so it isn't retried until tomorrow.
// The file is read again after the fetch: a session start or `whats-new --seen` may have written it
// meanwhile, and only this check's own fields should change.
export async function refresh() {
  const found = { checkedAt: new Date().toISOString() };
  try {
    const res = await fetch(updateUrl(), { signal: AbortSignal.timeout(5000), headers: { 'user-agent': 'antibody-update-check' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const v = (await res.json()).version;
    if (!/^\d+\.\d+\.\d+/.test(String(v))) throw new Error('no version in plugin.json');
    Object.assign(found, { latest: v, error: undefined });
  } catch (e) {
    found.error = String(e.message || e).slice(0, 200);
  }
  const s = { ...readState(), ...found };
  writeState(s);
  return s;
}

// The two update commands, one per line: each pastes as-is into PowerShell 5.1, cmd or bash, where a
// line joined with `&&` or strung into a sentence would not.
export const UPDATE_COMMANDS = ['claude plugin marketplace update antibody', 'claude plugin update antibody@antibody'];
// Updated hooks load only in a new session or after /reload-plugins, so the notice says so.
export const UPDATE = `To update, run these in your own terminal, then start a new Claude session:\n${UPDATE_COMMANDS.map((c) => `  ${c}`).join('\n')}`;
// Confirming a "By hand" step: the bare `antibody` works only in Claude's shell, so the person's own
// terminal gets the full path.
export const CONFIRM = `Once it's done, tell Claude (you approve one prompt), or run in your own terminal:\n  ${CLI} whats-new --seen`;

// What's new since the person last said they read it. A release can need a step by hand (the
// changelog's "By hand:" line), and a notice shown once can be used up by a session nobody
// watches, so this one keeps showing at every session start until the person confirms with
// `antibody whats-new --seen`. seenVersion in update.json is the last release they confirmed, the last
// one that needed nothing, or the one the install began with.

// The last release before this notice existed: a data folder from then has no seenVersion yet.
const BEFORE_WHATS_NEW = '0.5.0';

// Changelog sections newer than `since`, up to `upto`, newest first: { version, date, text, byHand }.
// byHand is null when the release needs nothing done by hand.
export function changes(since, upto = installedVersion()) {
  let log;
  try { log = readFileSync(join(PLUGIN_ROOT, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n'); } catch { return []; }
  const out = [];
  for (const part of log.split(/^(?=## )/m)) {
    const [, v, date] = part.match(/^## (\d+\.\d+\.\d+)(?: \((\d{4}-\d{2}-\d{2})\))?/) || [];
    if (!v || compareVersions(v, since) <= 0 || compareVersions(v, upto) > 0) continue;
    const hand = part.match(/^By hand:\s*(.+)$/m)?.[1].trim() || '';
    out.push({ version: v, date, text: part.trim(), byHand: /^nothing\b/i.test(hand) || !hand ? null : hand });
  }
  return out;
}

// The event log and the files `rotate` moved its older lines to (or is moving them to right now).
const logs = () => { try { return readdirSync(paths().home).filter((f) => /^events.*\.jsonl/.test(f)); } catch { return []; } };

// The day of the oldest logged event, or null. A line's first "ts" is its own, and `rotate` can put
// older lines after newer ones.
function firstDay() {
  let first = null;
  for (const f of logs()) {
    let text;
    try { text = readFileSync(join(paths().home, f), 'utf8'); } catch { continue; }
    for (const [, day] of text.matchAll(/^.*?"ts":"(\d{4}-\d{2}-\d{2})/gm)) if (!first || day < first) first = day;
  }
  return first;
}

// The version the person last confirmed, or the one this install began with when they never confirmed
// any. append() records that at the first event; a log from before it did so is dated by its oldest
// event. A release of that same day may have come after the install, so it still counts as an update.
export function seenVersion(s = readState()) {
  if (s.seenVersion) return s.seenVersion;
  if (!existsSync(paths().events)) return installedVersion();
  const day = firstDay();
  return (day && changes(BEFORE_WHATS_NEW).find((c) => c.date < day)?.version) || BEFORE_WHATS_NEW;
}

// Called before the first event is logged: whatever is installed now is what this install began with.
export function markInstalled() {
  if (!logs().length && !readState().seenVersion) markSeen();
}

// `updatedFrom`: the version before an update nobody was told about, so `whats-new` can still show what
// it changed. A confirmation leaves it out, which clears it.
export function markSeen(v = installedVersion(), updatedFrom = undefined) {
  writeState({ ...readState(), seenVersion: v, updatedFrom });
}

// Where `whats-new` begins: the last confirmed version, or the one before the last update when a session
// start recorded that update without a word.
export function notesSince(have = installedVersion()) {
  const s = readState();
  const since = seenVersion(s);
  return s.updatedFrom && compareVersions(have, since) <= 0 ? s.updatedFrom : since;
}

// The message after an update, or null. A release with something to do by hand shows at every session
// start until confirmed; an update with nothing to do counts as read without a word.
export function whatsNew() {
  if (!existsSync(paths().home)) return null;
  const s = readState();
  const have = installedVersion();
  const since = seenVersion(s);
  if (!s.seenVersion) markSeen(since);
  const list = changes(since, have);
  if (!list.length) return null;
  const todo = list.filter((c) => c.byHand);
  if (!todo.length) {
    markSeen(have, since);
    return null;
  }
  // A changelog's `antibody <command>` becomes the full form, which works in the person's own terminal.
  const steps = todo.map((c) => `${todo.length > 1 ? `${c.version}: ` : ''}${c.byHand.replace(/`antibody ([^`]+)`/g, (_, rest) => `\`${CLI} ${rest}\``)}`).join(' ');
  return `antibody is now ${have} and has a step for you${todo.length > 1 || todo[0].version === have ? '' : ` (from ${todo[0].version})`}: ${steps}\n${CONFIRM}\nThis shows at each session start until then.`;
}

// The message for a newer release, or null: in one session start a week, whichever version is newest by
// then. Under a lock, or two sessions started together would both be told.
export function notice(now = Date.now()) {
  const have = installedVersion();
  const newer = (s) => s.latest && compareVersions(s.latest, have) > 0;
  if (!newer(readState())) return null;
  return withLock('update.lock', () => {
    const s = readState();
    if (!newer(s) || !weekly(s, 'toldAt', now)) return null;
    writeState(s);
    return `antibody ${s.latest} is out (you have ${have}). ${UPDATE}\nWhat changed: ${CHANGELOG}`;
  });
}
