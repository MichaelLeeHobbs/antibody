// Helper scripts: the small programs antibody's rules, hints, issues and learned.md lines send
// sessions to. They live in the data folder's bin/, which antibody owns. ~/.claude/bin, where earlier
// reviews put them, is shared with the person and other plugins, so a cleanup or a script of the same
// name there broke antibody's fixes without a trace (#104).
//
// `doctor` lists every reference to a helper in antibody's own files, and `doctor --move-helpers`
// copies the ones in ~/.claude/bin into the data folder and points the references at the copies. The
// originals stay, since the person's own files may call them too.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { claudeDir, paths } from './config.mjs';

// A separator as a path, a JSON string or a regex writes it: `/`, `\`, `\\`, `\/`, `[\\/]`.
const SEP = String.raw`(?:[\\/]|\[[\\/]+\])+`;
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A dot may be escaped (`\.`, or `\\.` inside JSON), as it is in a rule's regex.
const segment = (s) => s.split('.').map(escRe).join(String.raw`\\*\.`);
const segments = (p) => p.replace(/\\/g, '/').split('/').filter(Boolean).map(segment).join(SEP);
const HOME_WORD = String.raw`\\*["']?(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)\\*["']?`;
const NAME = String.raw`(?:[\w-]|\\*\.)+`;
const fwd = (p) => p.replace(/\\/g, '/');
const isRel = (rel) => !rel.startsWith('..') && !posix.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel);

// Every way a folder can be written in antibody's files: absolute (and Git Bash's /c/... for a
// drive), and, under ~/.claude, from ~.
function dirPattern(dir) {
  const abs = fwd(dir);
  const alts = [`${abs.startsWith('/') ? SEP : ''}${segments(abs)}`];
  const drive = abs.match(/^([A-Za-z]):\/(.*)$/);
  if (drive) alts.push(`${SEP}[${drive[1].toLowerCase()}${drive[1].toUpperCase()}]${SEP}${segments(drive[2])}`);
  const rel = fwd(relative(claudeDir(), dir));
  if (isRel(rel)) alts.push(`${HOME_WORD}${SEP}\\\\*\\.claude${rel ? SEP + segments(rel) : ''}`);
  return `(?:${alts.join('|')})`;
}

// `<dir>/bin/<name>`, the name maybe in a subfolder; groups: the text before bin, the separator
// before bin, the one after, the name. A subfolder's separator must be the one after bin, so the `/`
// that closes a regex literal (`/~\/\.claude\/bin\/x\.sh/.test(...)`) ends the name.
const binRefs = (dir) => new RegExp(`(${dirPattern(dir)})(${SEP})bin(${SEP})(${NAME}(?:\\3${NAME})*)`, process.platform === 'win32' ? 'gi' : 'g');
// The name as a path below bin/, or '' for one that climbs out of it.
const cleanName = (n) => {
  const s = n.replace(/\\*\./g, '.').replace(new RegExp(SEP, 'g'), '/').replace(/\.+$/, '');
  return s.split('/').some((x) => !x || x === '.' || x === '..') ? '' : s;
};
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

export const sharedBin = () => join(claudeDir(), 'bin');
export const ownBin = () => join(paths().home, 'bin');
export const ownBinShown = () => `${fwd(paths().home).replace(fwd(claudeDir()), '~/.claude')}/bin`;

// antibody's files that can name a helper, relative to the data folder, as the loaders read them.
export function referringFiles() {
  const p = paths();
  const list = (dir, re, prefix) => (existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => `${prefix}${f}`) : []);
  return [
    ...(existsSync(p.learned) ? ['learned.md'] : []),
    ...list(p.rules, /\.json$/, 'rules/'),
    ...list(p.guards, /\.mjs$/, 'guards/'),
    ...list(p.issues, /^AB-\d+\.md$/, 'issues/'),
    ...list(p.archive, /^AB-\d+\.md$/, 'issues/archive/'),
  ];
}

const read = (rel) => { try { return readFileSync(join(paths().home, rel), 'utf8'); } catch { return ''; } };

// Each helper a file names: { file, name, shared (in ~/.claude/bin), path, exists }.
export function helperRefs() {
  const out = [];
  const seen = new Set();
  for (const file of referringFiles()) {
    const text = read(file);
    for (const [shared, dir] of [[true, claudeDir()], [false, paths().home]]) {
      for (const m of text.matchAll(binRefs(dir))) {
        const name = cleanName(m[4]);
        const key = `${file}\0${shared}\0${name}`;
        if (!name || seen.has(key)) continue;
        seen.add(key);
        const path = join(shared ? sharedBin() : ownBin(), name);
        // A folder named there is no script: nothing to copy, and not missing.
        if (existsSync(path) && !isFile(path)) continue;
        out.push({ file, name, shared, path, exists: existsSync(path) });
      }
    }
  }
  return out;
}

// What --move-helpers would do: the helpers to copy, the files whose references change (with their
// text before and after), and the helpers it can't move because the data folder holds a different
// file of that name.
export function planMove() {
  const refs = helperRefs().filter((r) => r.shared && r.exists);
  const names = [...new Set(refs.map((r) => r.name))];
  const copies = [];
  const conflicts = [];
  for (const name of names) {
    const src = join(sharedBin(), name);
    const dest = join(ownBin(), name);
    if (!existsSync(dest)) copies.push({ name, src, dest });
    else if (!isFile(dest) || !readFileSync(src).equals(readFileSync(dest))) conflicts.push(name);
  }
  const moving = new Set(names.filter((n) => !conflicts.includes(n)));
  // The reference keeps its own spelling (separators, the escapes on its dots) so a path inside a
  // regex or a string literal stays one: antibody's folder goes in before bin, from ~ when the data
  // folder is under ~/.claude, otherwise as its full path.
  const rel = fwd(relative(claudeDir(), paths().home));
  const under = rel && isRel(rel);
  const files = [];
  for (const file of [...new Set(refs.filter((r) => moving.has(r.name)).map((r) => r.file))]) {
    const before = read(file);
    const after = before.replace(binRefs(claudeDir()), (m, pre, s1, s2, name) => {
      if (!moving.has(cleanName(name))) return m;
      // Backslashes before .claude escape its dot, less the separator when that is backslashes too.
      const run = (pre.match(/(\\*)\.claude/i) || ['', ''])[1];
      const dot = /^\\+$/.test(s1) ? run.slice(s1.length) : run;
      const spell = (p) => p.split('/').map((s) => s.replace(/\./g, `${dot}.`)).join(s1);
      return `${under ? `${pre}${s1}${spell(rel)}` : spell(fwd(paths().home))}${s1}bin${s2}${name}`;
    });
    if (after !== before) files.push({ name: file, full: join(paths().home, file), existed: true, before, after });
  }
  return { moving: [...moving], copies, files, conflicts };
}

// Whether a rule's text sends sessions to ~/.claude/bin; `rule add` refuses one that does.
export const namesSharedBin = (text) => binRefs(claudeDir()).test(String(text));
