// Whether Claude Code updates antibody by itself, and the settings that make it. A marketplace can't ask
// for that, so the person turns it on (`antibody auto-update on`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeDir, isObject } from './config.mjs';
import { settingsFile } from './settings.mjs';

const NAME = 'antibody';
const objectIn = (file) => { try { const v = JSON.parse(readFileSync(file, 'utf8')); return isObject(v) ? v : {}; } catch { return {}; } };
// What Claude Code knows of the marketplaces it has fetched; the switch under /plugin writes here.
const known = () => objectIn(join(process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR || join(claudeDir(), 'plugins'), 'known_marketplaces.json'))[NAME];

// What the person chose: true, false, or undefined when they never did, which Claude Code takes as no.
export function autoUpdateChoice(settings = objectIn(settingsFile())) {
  return [settings.extraKnownMarketplaces?.[NAME], known()].map((m) => m?.autoUpdate).find((v) => typeof v === 'boolean');
}

// The variable that turns every plugin's auto-update off, or null.
export function updatesBlockedBy(settings = objectIn(settingsFile())) {
  // A terminal has no variable that only the settings give to a session.
  const env = { ...(isObject(settings.env) ? settings.env : {}), ...process.env };
  if (String(env.FORCE_AUTOUPDATE_PLUGINS) === '1') return null;
  return ['DISABLE_UPDATES', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].find((k) => env[k]) || null;
}

// 'on'; 'unset', which is off until the person turns it on; or 'off', which they chose, here or for
// every update.
export function autoUpdate() {
  const settings = objectIn(settingsFile());
  const choice = autoUpdateChoice(settings);
  if (choice === false || updatesBlockedBy(settings)) return 'off';
  return choice ? 'on' : 'unset';
}

export const NOT_KNOWN = 'Claude Code lists no marketplace named antibody here, so nothing was changed. Use its own switch instead: /plugin, then Marketplaces, antibody.';

// `settings` with auto-update set for antibody, or null when Claude Code doesn't know the marketplace and
// so its source can't be told. Throws on settings it can't add to.
export function withAutoUpdate(settings, on) {
  const all = settings.extraKnownMarketplaces;
  const entry = isObject(all) ? all[NAME] : undefined;
  if ((all !== undefined && !isObject(all)) || (entry !== undefined && !isObject(entry))) throw new Error('"extraKnownMarketplaces" in settings.json isn\'t in the form Claude Code reads; antibody won\'t rewrite it.');
  const source = entry?.source ?? known()?.source;
  if (!isObject(source)) return null;
  return { ...settings, extraKnownMarketplaces: { ...all, [NAME]: { ...entry, source, autoUpdate: on } } };
}
