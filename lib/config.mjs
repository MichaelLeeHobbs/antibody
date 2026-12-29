// Where antibody keeps its data and how it is configured. Everything else asks this module.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  // Rules whose refused form the review searched for and found nothing teaching, with how often each
  // refused then: { "<rule id>": { on, refusals, agents } }. Written by `antibody rule no-source`.
  noSource: {},
  // How a protected path is guarded: "ask" puts a person in the loop, "deny" refuses outright.
  // `settings` applies only when the opt-in protect-settings pack is loaded.
  protect: { settings: 'ask', plugin: 'deny', events: 'deny', localGuards: 'ask' },
  // A Bash/PowerShell call that runs longer than this is logged as `slow` (milliseconds).
  slowMs: 120000,
  // A Read or shell result that puts at least this many characters in the context is logged as
  // `large-output`, and its agent is told the cheaper form once (0 turns both off). Claude Code
  // replaces shell output over 30,000 characters with a short preview, so above that only Read counts.
  largeOutputChars: 20000,
  // A commit, push, PR or card move while the session's task list has gone this long unchanged gets
  // a reminder to update it (milliseconds; 0 turns it off).
  stalePlanMs: 900000,
  // After a failure, watch this many later calls in the same session for the one that worked.
  recoveryWindow: 6,
  // At the end of a turn, list once the failures this session left without a note (false turns it off).
  noteCheck: true,
  // Promotion gate for shadow rules.
  // maxRanFine: the share of a deny, ask or rewrite rule's judged transcript hits (last replayDays)
  // that may have run fine before the report stops marking it ready to promote.
  promote: { minHits: 3, minSessions: 2, maxRanFine: 0.34, replayDays: 30 },
  // An issue with a fix is `fixed` once quiet this long; a sighting after that makes it `recurring`.
  quietDays: 14,
  // Extra secret patterns to redact from logged text, as regex sources.
  redact: [],
  // Regex sources for local names a field report (`antibody share`) never shows: a local rule id, an
  // issue's title or fix, or a note that matches one (in any case) is left out of the draft and counted.
  shareExclude: [],
  // Look for a newer antibody release once a day at session start (one GET from GitHub).
  updateCheck: true,
  // `autoReview` isn't here on purpose: absent means the person was never asked or never answered, and
  // only `true` lets a session start run the review by itself.
  // What a session start says about the review: the one question, the reminder that it hasn't run for
  // two days (weekly at most) and that reviews keep failing. False turns all three off.
  reviewReminder: true,
  // Nobody sits at this machine: no session-start notice goes into a session, and `antibody doctor` has them all.
  unattended: false,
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
  for (const k of ['protect', 'promote', 'ruleState', 'noSource', 'repoFixes']) if (k in user && !isObject(user[k])) drop(k, 'an object');
  for (const k of ['unattended', 'autoReview']) if (k in user && typeof user[k] !== 'boolean') drop(k, 'true or false');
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

// Change config.json as the person wrote it, never with DEFAULTS merged in: a key they never set stays
// absent, which `share` needs (absent is unanswered, not no). A file holding anything but an object
// is read as {}. One that isn't JSON is left alone and this throws: rewriting it would lose the rest.
export function updateUserConfig(change) {
  const file = paths().config;
  let user = {};
  if (existsSync(file)) {
    let v;
    try { v = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} isn't valid JSON (${e.message}). Fix it first; antibody won't rewrite it.`); }
    if (isObject(v)) user = v;
  }
  change(user);
  writeWhole(file, JSON.stringify(user, null, 2) + '\n');
  cached = undefined;
  return user;
}

// The newest review file's name, which starts with its date, or null if the review has never run.
// `until`: leave out files dated later (milliseconds).
export function newestReview(until = Infinity) {
  try {
    return readdirSync(paths().reviews).filter((f) => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f) && !(Date.parse(f.slice(0, 10)) > until)).sort().at(-1) || null;
  } catch {
    return null;
  }
}

// That review's date (YYYY-MM-DD), or null.
export const lastReview = () => newestReview()?.slice(0, 10) || null;

// The text of learned.md, or '' when there is none.
export function learnedText() {
  try {
    return readFileSync(paths().learned, 'utf8');
  } catch {
    return '';
  }
}

// Whether ~/.claude/settings.json turns the antibody plugin off. A file that can't be read says it isn't.
export function pluginDisabled() {
  try {
    const en = Object.entries(JSON.parse(readFileSync(join(claudeDir(), 'settings.json'), 'utf8')).enabledPlugins || {}).find(([k]) => k.startsWith('antibody@'));
    return Boolean(en && en[1] === false);
  } catch {
    return false;
  }
}

// A path in one form for comparing, whichever way it was written (C:\x, C:/x, /c/x, \\?\C:\x):
// forward slashes, a drive letter, lower case.
export const norm = (p) => {
  const s = String(p || '').replace(/\\/g, '/').replace(/^\/([a-z])\//i, '$1:/').toLowerCase().replace(/^\/\/\?\/(?:unc\/)?/, (m) => (m.endsWith('unc/') ? '//' : ''));
  return s ? posix.normalize(s) : s; // folds a/../b and ./x so a protected path can't hide behind them
};

// Whether path `p` is folder `dir` or inside it, as written: in any spelling norm() folds.
export const under = (p, dir) => {
  const a = norm(p).replace(/\/$/, '');
  const b = norm(dir).replace(/\/$/, '');
  return Boolean(b) && (a === b || a.startsWith(b + '/'));
};

// Whether path `p` is folder `dir` or inside it on disk: as written, through symbolic links and
// junctions (both resolved), or by another road to the same folder that a string can't tell, such as
// an administrative share (\\localhost\C$\...): `p` or one of its parents is the very folder `dir` is.
// A path that can't be read is compared as written.
export function inside(p, dir) {
  if (under(p, dir)) return true;
  const real = (x) => { try { return realpathSync.native(x); } catch { return null; } };
  const rp = real(p);
  const rd = real(dir);
  if (rp && rd && under(rp, rd)) return true;
  const id = (x) => { try { const s = statSync(x, { bigint: true }); return s.ino ? `${s.dev}:${s.ino}` : null; } catch { return null; } };
  const want = id(dir);
  if (!want) return false;
  let at = String(p);
  for (let i = 0; i < 64; i++) {
    if (id(at) === want) return true;
    const up = dirname(at);
    if (up === at) break;
    at = up;
  }
  return false;
}

// Writes `file` whole: a temporary file next to it, then a rename, so a reader sees the old file or
// the new one, never half of one. A temporary file whose rename failed is removed.
export function writeWhole(file, text) {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, text);
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}
