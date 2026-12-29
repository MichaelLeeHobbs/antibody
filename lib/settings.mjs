// Claude Code's own settings.json, changed only by a command the person runs in their terminal.
import { chmodSync, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeDir, ensureDir, isObject } from './config.mjs';

export const settingsFile = () => join(claudeDir(), 'settings.json');

// The settings in `file`, {} when there is none. Throws on a file that rewriting would spoil.
export function readSettings(file) {
  if (!existsSync(file)) return {};
  let settings;
  try { settings = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} isn't valid JSON (${e.message}). Fix it first; antibody won't rewrite it.`); }
  if (!isObject(settings)) throw new Error(`${file} doesn't hold a JSON object; antibody won't rewrite it.`);
  return settings;
}

// The file itself where `file` is a link, as people who keep their dotfiles in one place have it: a
// rename over the link would leave their real file unused.
function target(file) {
  let link = false;
  try { link = lstatSync(file).isSymbolicLink(); } catch {}
  if (!link) return file;
  try { return realpathSync(file); } catch { throw new Error(`${file} links to a file that isn't there; antibody won't replace the link.`); }
}

// Copies `file` aside and returns the copy's path, or makes the folder for a new one and returns null.
export function backUp(file) {
  if (!existsSync(file)) {
    ensureDir(dirname(file));
    return null;
  }
  const backup = `${file}.antibody-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(target(file), backup);
  return backup;
}

export function saveSettings(file, settings) {
  const real = target(file);
  const backup = backUp(file);
  // The settings can hold keys, so the new file is never open to more people than the old one was.
  const mode = backup ? statSync(real).mode & 0o777 : 0o600;
  const tmp = `${real}.antibody-tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, mode);
  renameSync(tmp, real);
  return backup;
}
