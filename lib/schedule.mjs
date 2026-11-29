// Whether the scheduled review can do its job: which permission mode a registered OS job runs it in,
// and what the newest review runs' transcripts say happened.
//
// Claude Code protects every path under `.claude` (code.claude.com/docs/en/permission-modes, "Protected
// paths"): writes there are prompted in default and acceptEdits mode, decided by the classifier in auto,
// and allowed only in bypassPermissions. Allow rules don't pre-approve them. A `claude -p` run has no
// one to answer a prompt, so in default or acceptEdits mode every write the review makes to its data
// folder is refused.
import { existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { claudeDir, paths } from './config.mjs';

const REVIEW = /\/antibody:review\b/;

const slashes = (p) => String(p).replace(/\\+/g, '/').replace(/\/+$/, '');
const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

export function protectedData(home = paths().home, claude = claudeDir()) {
  const rel = relative(claude, home);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true;
  return home.split(/[\\/]/).includes('.claude');
}

// The permission mode a `claude` command line asks for: 'default' when it names none.
export function modeOf(cmd) {
  if (/--dangerously-skip-permissions\b/.test(cmd)) return 'bypassPermissions';
  return cmd.match(/--permission-mode[= ]+["']?([A-Za-z]+)/)?.[1] || 'default';
}

export const canWrite = (mode) => mode === 'auto' || mode === 'bypassPermissions';

const unxml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// `schtasks /query /xml` prints every task as `<!-- \name -->` followed by its XML.
export function parseSchtasks(xml) {
  const out = [];
  for (const part of xml.split(/<!--\s*/).slice(1)) {
    const name = part.match(/^(.*?)\s*-->/)?.[1];
    const actions = [...part.matchAll(/<Exec>([\s\S]*?)<\/Exec>/g)].map(([, e]) => unxml(`${e.match(/<Command>([\s\S]*?)<\/Command>/)?.[1] || ''} ${e.match(/<Arguments>([\s\S]*?)<\/Arguments>/)?.[1] || ''}`.trim()));
    const command = actions.find((a) => REVIEW.test(a));
    if (!command) continue;
    const enabled = !/<Settings>[\s\S]*?<Enabled>false<\/Enabled>[\s\S]*?<\/Settings>/.test(part);
    out.push({ where: `Task Scheduler task ${name}`, name, command, enabled });
  }
  return out;
}

export function parseCrontab(text) {
  return text.split('\n').map((l) => l.trim()).filter((l) => REVIEW.test(l)).map((l) => ({ where: 'crontab entry', command: l.replace(/^#\s*/, ''), enabled: !l.startsWith('#') }));
}

// launchd agents: the plist's strings, joined, stand in for its command line.
export function parseLaunchd(file, text) {
  if (!REVIEW.test(text)) return [];
  const strings = [...text.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(([, s]) => unxml(s));
  const disabled = /<key>Disabled<\/key>\s*<true\s*\/>/.test(text);
  return [{ where: `launchd agent ${file}`, command: strings.join(' '), enabled: !disabled }];
}

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000, windowsHide: true });
  return r.status === 0 ? r.stdout : '';
};

// The review jobs the OS has registered. A desktop-app scheduled task keeps its permission mode in the
// app's own settings, out of reach here; reviewRuns() covers it.
export function registeredReviews(platform = process.platform) {
  if (platform === 'win32') return parseSchtasks(run('schtasks', ['/query', '/xml']));
  const found = parseCrontab(run('crontab', ['-l']));
  if (platform === 'darwin') {
    const dir = join(homedir(), 'Library', 'LaunchAgents');
    try {
      for (const f of readdirSync(dir).filter((f) => f.endsWith('.plist'))) found.push(...parseLaunchd(join(dir, f), readFileSync(join(dir, f), 'utf8')));
    } catch {}
  }
  return found;
}

const head = (file, bytes = 16384) => {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
};

const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => c.text || '').join('\n') : '');

// What one review transcript records: writes refused under the data folder, and whether the run
// failed to sign in. Claude Code words a protected-path refusal as "Claude requested permissions to
// edit <path> which is a sensitive file".
export function scanTranscript(text, home = paths().home) {
  const homes = [...new Set([home, home.replace(claudeDir(), '~/.claude'), home.replace(homedir(), '~')].map((h) => fold(slashes(h))))];
  const refused = [];
  let authFailed = false;
  for (const line of text.split('\n')) {
    if (!/permission|authentication_error|\b401\b/.test(line)) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'system' && j.subtype === 'api_error' && /authentication_error|\b401\b|OAuth/i.test(JSON.stringify(j.error || ''))) authFailed = true;
    if (j.type !== 'user' || !Array.isArray(j.message?.content)) continue;
    for (const c of j.message.content) {
      if (c.type !== 'tool_result' || !c.is_error) continue;
      const t = textOf(c.content);
      const m = t.match(/requested permissions to \w+ (?:to )?(.+?)(?: which is a sensitive file|,|\.\s|$)/m);
      if (!m && !/permission/i.test(t)) continue;
      const target = slashes(m ? m[1].trim() : t);
      const hit = homes.find((h) => fold(target).includes(h));
      if (hit) refused.push(m ? target.slice(fold(target).indexOf(hit) + hit.length + 1) : '(path not named)');
    }
  }
  return { refused, authFailed };
}

// A transcript is a review run when its first prompt is /antibody:review. Only the queued prompt and
// user messages count: the CLAUDE.md attachment near the top can mention the command too.
export function isReviewRun(opening) {
  for (const line of opening.split('\n').slice(0, 12)) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'queue-operation' && typeof j.content === 'string') return REVIEW.test(j.content);
    if (j.type === 'user') return REVIEW.test(textOf(j.message?.content));
  }
  return false;
}

// The newest review runs, newest first: { file, date, refused, authFailed }. Only transcripts changed
// in the last `days` days are opened.
export function reviewRuns({ limit = 3, days = 8, home = paths().home, projects = join(claudeDir(), 'projects') } = {}) {
  if (!existsSync(projects)) return [];
  const since = Date.now() - days * 864e5;
  const files = [];
  for (const d of readdirSync(projects, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = join(projects, d.name);
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const f of names) {
      if (!f.endsWith('.jsonl')) continue;
      const file = join(dir, f);
      try {
        const m = statSync(file).mtimeMs;
        if (m >= since) files.push([file, m]);
      } catch {}
    }
  }
  const runs = [];
  for (const [file, m] of files.sort((a, b) => b[1] - a[1])) {
    let opening;
    try { opening = head(file); } catch { continue; }
    if (!isReviewRun(opening)) continue;
    runs.push({ file, date: new Date(m).toISOString().slice(0, 10), ...scanTranscript(readFileSync(file, 'utf8'), home) });
    if (runs.length >= limit) break;
  }
  return runs;
}
