// How learned.md reaches a session: through an import in a CLAUDE.md, or else from the hook at a start.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { claudeDir, inside, learnedText, paths } from './config.mjs';

export const lessonLines = (text) => String(text).split('\n').filter((l) => /^\s*[-*]\s/.test(l));

export const LEARNED_LEAD = "antibody's learned rules, from tool calls that failed on this machine before. Follow them as you work:";

// Claude Code reads no import inside a code block, a code span or an HTML comment.
const prose = (text) => text.replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1|$(?![\s\S]))/gm, '').replace(/<!--[\s\S]*?-->/g, '').replace(/`[^`\n]*`/g, '');
const imports = (text) => [...prose(text).matchAll(/(?:^|\s)@((?:\\ |\S)+)/g)].map((m) => m[1].replace(/\\ /g, ' '));

// Whether `file`, or one it imports, imports learned.md. Claude Code follows imports five files deep.
function leadsToLearned(file, seen, depth = 0) {
  if (depth > 4 || seen.has(file)) return false;
  seen.add(file);
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return false; }
  return imports(text).some((to) => {
    const path = to.replace(/^~(?=[\\/])/, () => homedir());
    const full = isAbsolute(path) ? path : join(dirname(file), path);
    return (basename(full) === basename(paths().learned) && inside(full, paths().learned)) || leadsToLearned(full, seen, depth + 1);
  });
}

// Whether a session in `cwd` gets learned.md from the person's CLAUDE.md or a project's.
export function importsLearned(cwd) {
  const files = [join(claudeDir(), 'CLAUDE.md')];
  if (typeof cwd === 'string' && isAbsolute(cwd)) {
    for (let at = cwd, up; ; at = up) {
      files.push(join(at, 'CLAUDE.md'), join(at, '.claude', 'CLAUDE.md'), join(at, 'CLAUDE.local.md'));
      up = dirname(at);
      if (up === at) break;
    }
  }
  const seen = new Set();
  return files.some((f) => leadsToLearned(f, seen));
}

// For a session starting in `cwd`: `text`, what the hook must hand it (null when an import does, or
// when there is no lesson yet), and `chars`, how much of learned.md it loads either way.
export function lessonsFor(cwd) {
  const text = learnedText();
  if (importsLearned(cwd)) return { text: null, chars: text.length };
  return lessonLines(text).length ? { text: `${LEARNED_LEAD}\n${text.trim()}`, chars: text.length } : { text: null, chars: 0 };
}
