// A call named a path that isn't there. These are the tracked files and folders that do have that
// name, for the failure hook to hand back, so the next call is the right one and not a search.
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { norm } from './config.mjs';
import { runFor } from './spawn.mjs';

const LIMIT_MS = 2000;
const MAX = 3;
// How many candidates are looked for on disk. A sparse checkout tracks thousands that aren't there.
const PROBES = 50;

// An error that says the file, path or directory isn't there: Claude Code's "File does not exist.",
// "Path does not exist: x" and "Directory does not exist: x", and the system's own wording.
export const MISSING = /\bdoes not exist\b|\bno such file or directory\b/i;
// Claude Code ends such an error with the working directory. That is not a candidate it suggests.
const CWD_NOTE = /\bNote: your current working directory is .*?(?:\.(?=\s+[A-Z])|\.?\s*$)/gm;

// A folder lookup lists every tracked file under each folder of that name: about 60 bytes a file, so
// `src` in a large repository runs to megabytes. The time limit is what bounds the call; this only
// keeps a runaway listing out of memory.
const BUFFER = 64 << 20;

export const git = (args, timeout, bin = 'git', maxBuffer = BUFFER) => runFor(bin, args, { timeout, maxBuffer });

// git reads *, ? and [ in a glob pathspec as wildcards. Each becomes a class of one, which matches
// only itself, so a name such as [id].js finds that file and not i.js.
const literal = (name) => name.replace(/[*?[]/g, '[$&]');

const segments = (p) => norm(p).split('/').filter(Boolean);
function sharedTail(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}
const under = (path, root) => root.length > 0 && root.length < path.length && root.every((s, i) => s === path[i]);
// A network path on Windows (\\server\share, not the \\?\C:\ form of a local one). Looking at one
// that doesn't answer can block for half a minute, far past any limit here.
const NETWORK = /^[\\/]{2}(?:[^\\/?.]|[?.][\\/]UNC[\\/])/i;
// A name that holds a control character, a line break among them, would put text of its own on a
// line of the message the model reads.
const CONTROL = /[\x00-\x1f\x7f]/;

// Does `text` hold the path `p` itself, and not a longer one that starts with it?
function holds(text, p) {
  for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1)) {
    if (!/^([\w/-]|\.\w)/.test(text.slice(i + p.length, i + p.length + 2))) return true;
  }
  return false;
}

// Whether a path is on disk, and if not the nearest folder above it that is (a file on the way, as
// in file.js/x, is passed over), found by a child process under the time limit: on a drive that
// doesn't answer it is the child that blocks, not the hook. Null when the child failed or ran out of
// time.
const WALK = "const fs=require('fs'),p=require('path');const dir=(x)=>{try{return fs.statSync(x).isDirectory()}catch{return false}};let d=process.argv[1];const there=fs.existsSync(d);while(!there){const u=p.dirname(d);if(u===d){d='';break}d=u;if(dir(d))break}process.stdout.write(JSON.stringify({there,parent:there?'':d}))";
const isDir = (d) => {
  try {
    return statSync(d).isDirectory();
  } catch {
    return false;
  }
};
export function look(path, timeout) {
  try {
    const out = runFor(process.execPath, ['-e', WALK, path], { timeout });
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

// Up to three absolute paths, the longest trailing match with what was asked first, from the
// repository the asked path is in: the working directory's, or for a path outside it (a second
// worktree, another repository) that path's own, found from the nearest folder above it that exists.
// Empty when the path exists, it is in no repository, git fails, the time runs out, or nothing
// tracked has the name. It never throws. `error` is the failure's text: a candidate it already names
// is left out. `limit` covers everything here, the checks on disk included. `run`, `exists`, `walk`
// and `platform` stand in for git, the disk, look() and the OS in tests.
export function suggest(missing, cwd, options) {
  try {
    const { run = git, exists = existsSync, walk = look, error = '', files = true, folders = true, limit = LIMIT_MS, platform = process.platform } = options || {};
    const name = String(missing ?? '').split(/[\\/]+/).filter(Boolean).pop();
    if (!cwd || !name || name === '.' || name === '..' || !(files || folders)) return [];
    const until = Date.now() + limit;
    const full = /^([\\/]|[A-Za-z]:)/.test(missing) ? missing : `${cwd}/${missing}`;
    if (platform === 'win32' && NETWORK.test(full)) return [];
    // Once the time is spent no call starts. The clock is read once: a limit of 0 means none to spawnSync.
    const within = (fn) => {
      const left = until - Date.now();
      return left > 0 ? fn(left) : null;
    };
    const ask = (dir, ...args) => within((ms) => run(['-C', dir, ...args], ms));
    const asked = segments(full);
    // The repository a folder is in, and whether the asked path is inside it. git names the top level
    // by its real path, and the folder may reach it through a link or a short name, so the top level
    // as the folder spells it (the folder less its path below the top) counts too.
    const repoAt = (dir) => {
      const where = ask(dir, 'rev-parse', '--show-toplevel', '--show-prefix');
      if (!where) return null;
      const [root, prefix = ''] = where.split(/\r?\n/);
      const top = root.replace(/\/+$/, '');
      if (!top) return null;
      const segs = segments(dir);
      const spelled = segs.slice(0, segs.length - prefix.split('/').filter(Boolean).length);
      return { dir, top, roots: [segments(top), spelled], inside: under(asked, segments(top)) || under(asked, spelled) };
    };
    // Git Bash's /c/x is C:/x to Node on Windows.
    const disk = platform === 'win32' ? full.replace(/^\/([a-z])\//i, '$1:/') : full;
    let repo = repoAt(cwd);
    if (repo?.inside) {
      // Inside a repository git just answered from, the disk is looked at in-process.
      if (exists(full)) return [];
      // A worktree, submodule or other repository can sit inside this one (Claude Code puts worktrees
      // under the main checkout's .claude/worktrees), and then that one holds the right copy.
      let dir = disk;
      for (let up = dirname(dir); up !== dir; up = dirname(dir)) {
        dir = up;
        if (isDir(dir)) break;
      }
      const below = repo.roots.some((root) => under(segments(dir), root));
      if (below && isDir(dir) && norm(dir) !== norm(cwd)) {
        const own = repoAt(dir);
        if (own?.inside && norm(own.top) !== norm(repo.top)) repo = own;
      }
    } else {
      // The working directory's repository would hand back its own files of that name: the wrong copy.
      // So the path is looked up in its own repository, if it is in one.
      const at = within((ms) => walk(disk, ms));
      if (!at || at.there || !at.parent) return [];
      repo = repoAt(at.parent);
      if (!repo?.inside) return [];
    }
    const { top } = repo;
    // git does the filtering by name, so what comes back is the matches and not everything tracked.
    const magic = ':(top,glob,icase)';
    const n = literal(name);
    const listed = ask(repo.dir, 'ls-files', '-z', '--full-name', '--', ...(files ? [`${magic}**/${n}`, `${magic}${n}`] : []), ...(folders ? [`${magic}**/${n}/**`, `${magic}${n}/**`] : []));
    if (!listed) return [];
    // A listed path is a file of that name, a file inside a folder of that name, or both.
    const lower = name.toLowerCase();
    const hits = new Set();
    for (const rel of listed.split('\0')) {
      if (CONTROL.test(rel)) continue;
      const segs = rel.split('/');
      segs.forEach((s, i) => {
        if (s.toLowerCase() === lower && (i === segs.length - 1 ? files : folders)) hits.add(`${top}/${segs.slice(0, i + 1).join('/')}`);
      });
    }
    const ranked = [...hits].map((p) => [p, sharedTail(asked, segments(p))]).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
    // Claude Code sometimes names a path itself ("Did you mean ...?"). Case is ignored in that
    // comparison, except against the asked path's own sibling on a file system that tells case apart.
    // The asked path is taken out first: it is in the text too, and a candidate it starts with
    // (/repo/docs in "/repo/docs old/docs") would read as named.
    const slashed = (s) => String(s).replace(/\\+/g, '/');
    const text = slashed(error).replace(CWD_NOTE, '').split(slashed(full)).join('\n');
    const folded = text.toLowerCase();
    const same = norm(full);
    const named = (p) => (norm(p) === same ? holds(text, p) : holds(folded, p.toLowerCase()));
    const found = [];
    let probes = 0;
    for (const p of ranked) {
      if (found.length === MAX || probes === PROBES || Date.now() >= until) break;
      if (named(p)) continue;
      probes++;
      // Tracked isn't on disk: a deleted file, or one a sparse checkout leaves out.
      if (exists(p)) found.push(p);
    }
    return found;
  } catch {
    return [];
  }
}
