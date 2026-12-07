// Where antibody keeps its data and how it is configured. Everything else asks this module.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || dirname(dirname(fileURLToPath(import.meta.url)));

// The CLI as the person runs it in their own terminal, where the bare `antibody` isn't on PATH.
export const CLI = `node "${join(PLUGIN_ROOT, 'bin', 'antibody.mjs').replace(/\\/g, '/')}"`;

export function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

export function dataHome() {
  return process.env.ANTIBODY_HOME || join(claudeDir(), 'antibody');
}

export const paths = () => {
  const home = dataHome();
  return {
    home,
    config: join(home, 'config.json'),
    events: join(home, 'events.jsonl'),
    issues: join(home, 'issues'),
    archive: join(home, 'issues', 'archive'),
    rules: join(home, 'rules'),
    guards: join(home, 'guards'),
    reviews: join(home, 'reviews'),
    learned: join(home, 'learned.md'),
    state: join(home, 'state'),
    snapshots: join(home, 'state', 'snapshots'),
  };
};

export const DEFAULTS = {
  // Shipped packs to load. `core` is always loaded.
  packs: [],
  // Per-rule overrides of the shipped state: { "<rule id>": "shadow" | "enforce" | "retired" }.
  ruleState: {},
  // How a protected path is guarded: "ask" puts a person in the loop, "deny" refuses outright.
  // `settings` applies only when the opt-in protect-settings pack is loaded.
  protect: { settings: 'ask', plugin: 'deny', events: 'deny', localGuards: 'ask' },
  // A Bash/PowerShell call that runs longer than this is logged as `slow` (milliseconds).
  slowMs: 120000,
  // A commit, push, PR or card move while the session's task list has gone this long unchanged gets
  // a reminder to update it (milliseconds; 0 turns it off).
  stalePlanMs: 900000,
  // After a failure, watch this many later calls in the same session for the one that worked.
  recoveryWindow: 6,
  // At the end of a turn, list once the failures this session left without a note (false turns it off).
  noteCheck: true,
  // Promotion gate for shadow rules.
  promote: { minHits: 3, minSessions: 2 },
  // An issue with a fix is `fixed` once quiet this long; a sighting after that makes it `recurring`.
  quietDays: 14,
  // Extra secret patterns to redact from logged text, as regex sources.
  redact: [],
  // Look for a newer antibody release once a day at session start (one GET from GitHub).
  updateCheck: true,
  // Remind the person at session start when the daily review hasn't run for two days.
  reviewReminder: true,
  // Who reads the reviews and where repo fixes go.
  owner: '',
  repoFixes: { mode: 'list', max: 3 },
};

export const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export const STATES = ['enforce', 'shadow', 'retired'];
const PROTECT = ['ask', 'deny', 'warn'];

// config.json as written, with every part that can't be used left out, and what was wrong with each.
// config() must not throw: the hook's catch-all would let every call through with no rule checked,
// core's protect rules among them. A file that can't be read or parsed is the same as no file.
export function readUserConfig(file = paths().config) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { user: {}, problems: existsSync(file) ? [`config.json: ${e.message}`] : [] };
  }
  if (!isObject(raw)) return { user: {}, problems: [`config.json holds ${JSON.stringify(raw)}, not an object, so every setting in it is ignored`] };
  const user = { ...raw };
  const problems = [];
  const drop = (k, wants) => {
    problems.push(`config.json "${k}" takes ${wants}, not ${JSON.stringify(user[k])}, so it is ignored`);
    delete user[k];
  };
  // A list keeps its strings: one bad entry must not cost the patterns or packs the person asked for.
  for (const k of ['packs', 'redact']) {
    if (!(k in user)) continue;
    if (!Array.isArray(user[k])) { drop(k, 'a list of strings'); continue; }
    const bad = user[k].filter((x) => typeof x !== 'string');
    if (bad.length) problems.push(`config.json "${k}" holds ${bad.map((x) => JSON.stringify(x)).join(', ')}, which ${bad.length === 1 ? 'is not a string, so it is' : 'are not strings, so they are'} ignored`);
    user[k] = user[k].filter((x) => typeof x === 'string');
  }
  for (const k of ['protect', 'promote', 'ruleState', 'repoFixes']) if (k in user && !isObject(user[k])) drop(k, 'an object');
  // A value outside these lists would reach a rule as its action or state, and a rule with a state
  // that isn't one of these never runs.
  const keep = (k, allowed, then) => {
    if (!user[k]) return;
    const o = { ...user[k] };
    for (const [key, v] of Object.entries(o)) {
      if (allowed.includes(v)) continue;
      problems.push(`config.json "${k}.${key}" takes ${allowed.map((x) => `"${x}"`).join(', ')}, not ${JSON.stringify(v)}, so ${then(key)}`);
      delete o[key];
    }
    user[k] = o;
  };
  keep('protect', PROTECT, (key) => `it stays "${DEFAULTS.protect[key] ?? 'unset'}"`);
  keep('ruleState', STATES, () => 'the rule keeps the state its file gives it');
  return { user, problems };
}

let cached;
export function config() {
  if (cached) return cached;
  const { user } = readUserConfig();
  cached = { ...DEFAULTS, ...user, protect: { ...DEFAULTS.protect, ...(user.protect || {}) }, promote: { ...DEFAULTS.promote, ...(user.promote || {}) } };
  if (!cached.packs.includes('core')) cached.packs = ['core', ...cached.packs];
  return cached;
}

export function resetConfigCache() {
  cached = undefined;
}

// The date (YYYY-MM-DD) of the newest review file, or null if the review has never run.
export function lastReview() {
  try {
    return readdirSync(paths().reviews).filter((f) => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f)).sort().at(-1)?.slice(0, 10) || null;
  } catch {
    return null;
  }
}

// The text of learned.md, or '' when there is none.
export function learnedText() {
  try {
    return readFileSync(paths().learned, 'utf8');
  } catch {
    return '';
  }
}

// A path in one form for comparing, whichever way it was written (C:\x, C:/x, /c/x): forward slashes,
// a drive letter, lower case.
export const norm = (p) => {
  const s = String(p || '').replace(/\\/g, '/').replace(/^\/([a-z])\//i, '$1:/').toLowerCase();
  return s ? posix.normalize(s) : s; // folds a/../b and ./x so a protected path can't hide behind them
};

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}
