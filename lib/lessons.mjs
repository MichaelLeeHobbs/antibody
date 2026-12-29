// How learned.md reaches a session: through an import in a CLAUDE.md, or else from the hook at a start.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { claudeDir, inside, learnedText, paths, under } from './config.mjs';
import { foldersUp, offLimits, placeFinder, readSmall } from './local-files.mjs';

export const lessonLines = (text) => String(text).split('\n').filter((l) => /^\s*[-*]\s/.test(l));

export const LEARNED_LEAD = "antibody's learned rules, from tool calls that failed on this machine before. Follow them as you work:";

// Claude Code reads no import inside a code block, a code span or an HTML comment. Each scan is linear:
// this runs on a project's text while a session waits.
const prose = (text) => text.replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1|$(?![\s\S]))/gm, '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/`[^`\n]*`/g, '');
const imports = (text) => [...prose(text).matchAll(/(?:^|\s)@((?:\\ |\S)+)/g)].map((m) => m[1].replace(/\\ /g, ' '));

// How many files one session start looks at, the ones that aren't there included.
const MAX_FILES = 200;

// Whether a session in `cwd` gets learned.md from the person's CLAUDE.md or a project's. Only a sure yes
// counts: on a wrong no the rules load twice, on a wrong yes not at all.
export function importsLearned(cwd) {
  const { learned } = paths();
  const place = placeFinder();
  const seen = new Set();
  let left = MAX_FILES;
  const isLearned = (path) => basename(path) === basename(learned);
  // Whether `text`, from a file in `dir`, imports learned.md, or a file that does. Claude Code follows
  // imports five files deep.
  const leads = (text, dir, depth) => imports(text).some((to) => {
    const path = to.replace(/^~(?=[\\/])/, () => homedir());
    const full = resolve(dir, path);
    if (isLearned(full) && under(full, learned)) return true;
    if (offLimits(path) || offLimits(full) || left-- <= 0) return false;
    const at = place(full);
    if (!at) return false;
    return (isLearned(full) && inside(at, learned)) || (depth < 4 && follow(at, dirname(full), depth + 1));
  });
  const follow = (at, dir, depth) => {
    if (seen.has(at)) return false;
    seen.add(at);
    const text = readSmall(at);
    return text !== null && leads(text, dir, depth);
  };
  // The person's own file is read wherever they keep it, on a share too.
  if (follow(join(claudeDir(), 'CLAUDE.md'), claudeDir(), 0)) return true;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || onShare(cwd)) return false;
  return foldersUp(cwd).some((dir) => [join(dir, 'CLAUDE.md'), join(dir, '.claude', 'CLAUDE.md'), join(dir, 'CLAUDE.local.md')].some((file) => {
    const at = left-- > 0 ? place(file) : null;
    return at !== null && follow(at, dirname(file), 0);
  }));
}

// A drive letter can stand for a share, which only its real path tells.
function onShare(cwd) {
  if (offLimits(cwd)) return true;
  if (process.platform !== 'win32') return false;
  try { return offLimits(realpathSync.native(cwd)); } catch { return true; }
}

// For a session starting in `cwd`: `text`, what the hook must hand it (null when an import does, or
// when there is no lesson yet), and `chars`, how much of learned.md it loads either way.
export function lessonsFor(cwd) {
  const text = learnedText();
  if (importsLearned(cwd)) return { text: null, chars: text.length };
  return lessonLines(text).length ? { text: `${LEARNED_LEAD}\n${text.trim()}`, chars: text.length } : { text: null, chars: 0 };
}
