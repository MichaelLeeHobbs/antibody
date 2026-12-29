// Claude Code's own settings.json, changed only by a command the person runs in their terminal.
import { cpSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

// Copies `file` aside and returns the copy's path, or makes the folder for a new one and returns null.
export function backUp(file) {
  if (!existsSync(file)) {
    ensureDir(dirname(file));
    return null;
  }
  const backup = `${file}.antibody-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  cpSync(file, backup);
  return backup;
}

export function saveSettings(file, settings) {
  const backup = backUp(file);
  const tmp = `${file}.antibody-tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  renameSync(tmp, file);
  return backup;
}
