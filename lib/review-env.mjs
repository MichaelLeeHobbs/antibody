// The environment of a review that a session start opens.
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { claudeDir, inside, isObject } from './config.mjs';
import { foldersUp, readSmall } from './local-files.mjs';

// What ties a process to the session it was started in. The review is a session of its own: with
// CLAUDECODE set `review --if-due` refuses to start one.
const SESSION_ENV = /^(?:CLAUDECODE|CLAUDE_(?:PID|PROJECT_DIR|ENV_FILE)|CLAUDE_CODE_(?:ENTRYPOINT|SSE_PORT|CHILD_\w+|SESSION_\w+|MESSAGING_\w+))$/i;

// What says where the person's data folder and `claude` are. A review without these would run somewhere
// they never said yes, or not at all.
const NEEDED = /^(?:ANTIBODY_HOME|CLAUDE_CONFIG_DIR|CLAUDE_PLUGIN_ROOT|PATH|HOME|USERPROFILE)$/i;

// The variables that the settings of the project around `dir` set, or null when a settings file there
// can't be read, so what it sets isn't known. The person's own settings are no project's.
function projectSets(dir) {
  const own = claudeDir();
  const names = [];
  for (const at of foldersUp(dir)) {
    const folder = join(at, '.claude');
    const files = ['settings.json', 'settings.local.json'].map((f) => join(folder, f)).filter((f) => existsSync(f));
    if (!files.length || (inside(folder, own) && inside(own, folder))) continue;
    for (const f of files) {
      let settings;
      try { settings = JSON.parse(readSmall(f).replace(/^\uFEFF/, '') || '{}'); } catch { return null; }
      if (isObject(settings?.env)) names.push(...Object.keys(settings.env));
    }
  }
  return names;
}

// Everything the session has, the person's login and proxy among it, less what ties it to the session
// and what the session's project set: the review reads every project's failures, so no one project's key
// may pay for it and no one project's gateway may carry it. Null: don't start one from this session.
export function reviewEnv(cwd, env = process.env) {
  const drop = new Set();
  for (const dir of new Set([cwd, env.CLAUDE_PROJECT_DIR])) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) continue;
    const names = projectSets(dir);
    if (!names || names.some((n) => NEEDED.test(n))) return null;
    // Windows takes a variable's name in any case.
    for (const n of names) drop.add(process.platform === 'win32' ? n.toUpperCase() : n);
  }
  return Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION_ENV.test(k) && !drop.has(process.platform === 'win32' ? k.toUpperCase() : k)));
}
