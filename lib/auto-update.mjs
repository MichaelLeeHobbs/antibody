// Whether Claude Code updates antibody by itself, and the settings that make it. A marketplace can't ask
// for that, so the person turns it on (`antibody auto-update on`).
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { claudeDir, isObject, paths, writeWhole } from './config.mjs';
import { settingsFile } from './settings.mjs';

const NAME = 'antibody';
const objectIn = (file) => { try { const v = JSON.parse(readFileSync(file, 'utf8')); return isObject(v) ? v : {}; } catch { return {}; } };
// What Claude Code knows of the marketplaces it has fetched; the switch under /plugin writes here.
const known = () => objectIn(join(process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR || join(claudeDir(), 'plugins'), 'known_marketplaces.json'))[NAME];

// What the person chose: true, false, or undefined when they never did, which Claude Code takes as no.
export function autoUpdateChoice(settings = objectIn(settingsFile())) {
  return [settings.extraKnownMarketplaces?.[NAME], known()].map((m) => m?.autoUpdate).find((v) => typeof v === 'boolean');
}

// The desktop app sets DISABLE_AUTOUPDATER in every session it runs, for Claude Code's own updates, and
// that stops plugins too. FORCE in the settings lifts it.
const FORCE = 'FORCE_AUTOUPDATE_PLUGINS';
const envIn = (settings) => (isObject(settings.env) ? settings.env : {});
const forced = (settings) => [envIn(settings), process.env].some((e) => String(e[FORCE]) === '1');
const appBlocks = (settings) => process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' && Boolean(process.env.DISABLE_AUTOUPDATER) && !envIn(settings).DISABLE_AUTOUPDATER && !envIn(settings)[FORCE];

// The variable with which the person turned every plugin's auto-update off, or null.
export function updatesBlockedBy(settings = objectIn(settingsFile())) {
  if (forced(settings)) return null;
  // A terminal has no variable that only the settings give to a session.
  const env = (k) => envIn(settings)[k] || process.env[k];
  return ['DISABLE_UPDATES', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].find((k) => env(k) && !(k === 'DISABLE_AUTOUPDATER' && appBlocks(settings))) || null;
}

// 'on'; 'unset', which is off until the person runs `auto-update on` (in the desktop app, also when only
// the switch under /plugin is on); or 'off', which they chose, here or for every update.
export function autoUpdate() {
  const settings = objectIn(settingsFile());
  const choice = autoUpdateChoice(settings);
  if (choice === false || updatesBlockedBy(settings)) return 'off';
  return choice && (forced(settings) || !appBlocks(settings)) ? 'on' : 'unset';
}

export const FORCE_SAID = 'It sets FORCE_AUTOUPDATE_PLUGINS=1 there too, because the desktop app switches plugin updates off in its sessions. Any other marketplace you have on auto-update then updates in the desktop app as well.';

export const NOT_KNOWN = 'Claude Code lists no marketplace named antibody here, so nothing was changed. Use its own switch instead: /plugin, then Marketplaces, antibody.';

// Whether antibody put FORCE in the settings, so that turning auto-update off takes out only its own.
const oursFile = () => join(paths().state, 'auto-update.json');
export function recordForce(before, after) {
  const had = envIn(before)[FORCE];
  const has = envIn(after)[FORCE];
  if (has && !had) writeWhole(oursFile(), JSON.stringify({ force: true }));
  else if (had && !has) rmSync(oursFile(), { force: true });
}

// `settings` with auto-update set for antibody, or null when Claude Code doesn't know the marketplace and
// so its source can't be told. Throws on settings it can't add to.
export function withAutoUpdate(settings, on) {
  const all = settings.extraKnownMarketplaces;
  const entry = isObject(all) ? all[NAME] : undefined;
  if ((all !== undefined && !isObject(all)) || (entry !== undefined && !isObject(entry))) throw new Error('"extraKnownMarketplaces" in settings.json isn\'t in the form Claude Code reads; antibody won\'t rewrite it.');
  const source = entry?.source ?? known()?.source;
  if (!isObject(source)) return null;
  const next = { ...settings, extraKnownMarketplaces: { ...all, [NAME]: { ...entry, source, autoUpdate: on } } };
  if (settings.env !== undefined && !isObject(settings.env)) return next;
  if (on && !forced(settings) && !envIn(settings)[FORCE] && !updatesBlockedBy(settings)) next.env = { ...settings.env, [FORCE]: '1' };
  if (!on && envIn(settings)[FORCE] && objectIn(oursFile()).force === true) {
    const { [FORCE]: _, ...rest } = settings.env;
    if (Object.keys(rest).length) next.env = rest;
    else delete next.env;
  }
  return next;
}
