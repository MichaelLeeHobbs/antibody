// Whether the scheduled review can do its job: which permission mode a registered OS job runs it in,
// and what the newest review runs' transcripts say happened.
//
// Claude Code protects every path under `.claude` (code.claude.com/docs/en/permission-modes, "Protected
// paths"): writes there are prompted in default and acceptEdits mode, decided by the classifier in auto,
// and allowed only in bypassPermissions. Allow rules don't pre-approve them. A `claude -p` run has no
// one to answer a prompt, so in default or acceptEdits mode every write the review makes to its data
// folder is refused.
import { existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { runFor } from './spawn.mjs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, isAbsolute } from 'node:path';
import { PLUGIN_ROOT, claudeDir, paths } from './config.mjs';

// acceptEdits can't write under .claude (see above); auto is the one mode that can and still checks
// each action. bypassPermissions approves everything no deny rule names.
export const REVIEW_COMMAND = 'claude -p "/antibody:review" --permission-mode auto';

const IF_DUE = /\breview\s+--if-due\b/;
const REVIEW = new RegExp(`/antibody:review\\b|${IF_DUE.source}`);

const slashes = (p) => String(p).replace(/\\+/g, '/').replace(/\/+$/, '');
const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

export function protectedData(home = paths().home, claude = claudeDir()) {
  const rel = relative(claude, home);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true;
  return home.split(/[\\/]/).includes('.claude');
}

export function modeOf(cmd) {
  if (IF_DUE.test(cmd)) return modeOf(REVIEW_COMMAND);
  if (/--dangerously-skip-permissions\b/.test(cmd)) return 'bypassPermissions';
  return cmd.match(/--permission-mode[= ]+["']?([A-Za-z]+)/)?.[1] || null;
}

// A run that names no mode starts in permissions.defaultMode: the job's folder's local settings win
// over its project settings, which win over the user's.
export function settingsMode(home = paths().home, claude = claudeDir()) {
  for (const f of [join(home, '.claude', 'settings.local.json'), join(home, '.claude', 'settings.json'), join(claude, 'settings.json')]) {
    try {
      const m = JSON.parse(readFileSync(f, 'utf8')).permissions?.defaultMode;
      if (m) return m;
    } catch {}
  }
  return 'default';
}

export const canWrite = (mode) => mode === 'auto' || mode === 'bypassPermissions';

// `antibody review --if-due` for sh, outside Claude. The plugin's folder is named for its version and an
// update leaves the old one behind until it is cleaned up, so the command looks for the newest.
export function ifDueCommand({ root = PLUGIN_ROOT, env = process.env } = {}) {
  const at = root.replace(/\\/g, '/');
  const cli = /^\d+\.\d+\.\d+$/.test(basename(at)) ? `$(ls -d "${dirname(at)}"/*/bin/antibody.mjs | sort -V | tail -1)` : `${at}/bin/antibody.mjs`;
  // Cron starts with neither, and without them it would look in the default folders.
  const set = ['ANTIBODY_HOME', 'CLAUDE_CONFIG_DIR'].filter((k) => env[k]).map((k) => `${k}="${env[k]}" `).join('');
  return `${set}node "${cli}" review --if-due`;
}

// What a cron line needs in front to find `node` and `claude`, or '': cron looks only in /usr/bin and /bin.
// Not a PATH= line of its own, which would change every job below it in the crontab.
export function cronPath(path = process.env.PATH || '', exists = existsSync) {
  const dirs = ['node', 'claude'].map((bin) => path.split(delimiter).find((d) => d && exists(join(d, bin))));
  const extra = [...new Set(dirs)].filter((d) => d && d !== '/usr/bin' && d !== '/bin');
  return extra.length ? `PATH="${extra.join(':')}:$PATH"; export PATH; ` : '';
}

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
  const command = [...text.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(([, s]) => unxml(s)).join(' ');
  if (!REVIEW.test(command)) return [];
  const disabled = /<key>Disabled<\/key>\s*<true\s*\/>/.test(text);
  return [{ where: `launchd agent ${file}`, command, enabled: !disabled }];
}

const run = (cmd, args) => runFor(cmd, args, { timeout: 10000 }) ?? '';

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

// What one review transcript records: writes refused under the data folder, and the API's reason
// when the run couldn't sign in. Only Claude Code's protected-path wording counts as a refusal
// ("Claude requested permissions to edit <path> which is a sensitive file", as quoted in #25): a
// locked file or a deny rule also says "permission", and Auto mode wouldn't fix those.
export function scanTranscript(text, home = paths().home) {
  const homes = [...new Set([home, home.replace(claudeDir(), '~/.claude'), home.replace(homedir(), '~')].map((h) => `${fold(slashes(h))}/`))];
  const refused = [];
  let apiError = null;
  let loginError = null;
  for (const line of text.split('\n')) {
    if (!/requested permissions|authentication_|\b401\b/.test(line)) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    // Two shapes seen in real runs: an api_error system line ("invalid x-api-key", also logged when
    // the CLI has no login at all) and the synthetic assistant message Claude Code shows for it ("Not
    // logged in · Please run /login"), which names the cause better.
    if (j.type === 'system' && j.subtype === 'api_error') {
      const e = JSON.stringify(j.error || '');
      if (/authentication_error|\b401\b|OAuth/i.test(e)) apiError = e.match(/\\"message\\":\\"(.*?)\\"/)?.[1] || 'authentication_error';
    }
    if (j.type === 'assistant' && j.isApiErrorMessage && /auth/i.test(String(j.error))) loginError = textOf(j.message?.content) || String(j.error);
    if (j.type !== 'user' || !Array.isArray(j.message?.content)) continue;
    for (const c of j.message.content) {
      if (c.type !== 'tool_result' || !c.is_error) continue;
      const m = textOf(c.content).match(/requested permissions to \w+ (?:to )?(.+?) which is a sensitive file/);
      if (!m) continue;
      const target = slashes(m[1].trim());
      const hit = homes.find((h) => fold(target).startsWith(h));
      if (hit) refused.push(target.slice(hit.length));
    }
  }
  return { refused, authError: loginError || apiError };
}

// The first prompt, not a mention: a session briefed to work on the review isn't a review run.
const REVIEW_PROMPT = /^\s*(?:\/antibody:review\b|<command-message>[^<]*<\/command-message>\s*<command-name>\/antibody:review<\/command-name>|<command-name>\/antibody:review<\/command-name>)/;

// A desktop-app scheduled task's first message is `<scheduled-task name=… file=…>` with the app's
// preamble and then the task's prompt, sometimes after a <system-reminder>.
const SCHEDULED_REVIEW = /^<scheduled-task\b[^>]*>[\s\S]*\/antibody:review\b/;

// Only the first user message counts (the queued prompt of a -p run is ignored: the desktop app
// queues its wrapped prompt too), and the CLAUDE.md attachment near the top can mention the command.
export function isReviewRun(opening) {
  for (const line of opening.split('\n').slice(0, 12)) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type !== 'user') continue;
    const t = textOf(j.message?.content).replace(/^\s*(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/, '');
    return REVIEW_PROMPT.test(t) || SCHEDULED_REVIEW.test(t);
  }
  return false;
}

// The newest review runs, newest first: { file, date, refused, authError }. Only transcripts changed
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
