// The core pack: always on. It protects antibody itself and catches commands that hang.
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PLUGIN_ROOT, claudeDir, config, inside, isObject, norm, paths, under } from '../../lib/config.mjs';
import { readSmall } from '../../lib/local-files.mjs';
import { DIALECT, dialectFor, flagValue, hasFlag, stages, substitutions } from '../../lib/shell.mjs';
import { filesForPerson } from '../../lib/proposals.mjs';
import { ON_COMMAND, ON_RULE, SUBMIT_RULE, sendCommand } from '../../lib/share.mjs';

const home = () => norm(claudeDir());
// Commands that run the command named after them, so `timeout 60 antibody ...` is still antibody.
const WRAPPERS = new Set(['node', 'bun', 'deno', 'npx', 'pnpx', 'env', 'command', 'exec', 'builtin', 'timeout', 'nohup', 'nice', 'time', 'xargs', 'sudo', 'stdbuf', 'setsid', 'start-process', 'call', 'winpty']);
const base = (w) => String(w).replace(/^.*[\\/]/, '').toLowerCase();
const isAntibody = (w) => /^antibody(?:\.mjs|\.cmd)?$/.test(base(w));
const isGh = (w) => /^gh(?:\.exe)?$/.test(base(w));
// Where a stage runs `is` (directly, by a path, or through a wrapper): its index in argv, or -1.
const runsAt = (st, is) => (is(st.argv[0] ?? '') ? 0 : WRAPPERS.has(st.name) ? st.argv.findIndex((a, i) => i > 0 && is(a)) : -1);
// Where antibody's subcommand sits in a stage that runs its CLI: the index of antibody's name, or -1.
const antibodyAt = (st) => runsAt(st, isAntibody);
// The command's stages and, one level down, those of a script given to sh or bash with -c.
function allStages(ctx) {
  const out = [...ctx.stages];
  for (const st of ctx.stages) {
    if (!/^(?:sh|bash|zsh|dash|ksh)$/.test(st.name)) continue;
    const k = st.argv.findIndex((a, i) => i > 0 && /^-[a-z]*c$/.test(a));
    if (k > 0 && typeof st.argv[k + 1] === 'string') out.push(...stages(st.argv[k + 1].slice(0, 20000), DIALECT.BASH));
  }
  return out;
}
// Text a command runs as a command of its own: the string given to eval, Invoke-Expression,
// Start-Process, cmd /c, pwsh -c or sh -c, and what is inside $(...) and (outside PowerShell, where a
// backtick only escapes) backticks. Only there does a send hide in text; a quoted argument of echo,
// grep, git or Write-Host is only text, and is never searched.
const RUNNERS = new Set(['eval', 'iex', 'invoke-expression', 'start-process', 'saps', 'start']);
function runText(ctx) {
  const out = [];
  for (const st of allStages(ctx)) {
    const opt = (re) => st.argv.some((a, k) => k > 0 && re.test(a));
    if (RUNNERS.has(st.name) || (st.name === 'cmd' && opt(/^\/[ck]$/i)) || (/^(?:pwsh|powershell)$/.test(st.name) && opt(/^-(?:c|command)$/i)) || (/^(?:sh|bash|zsh|dash|ksh)$/.test(st.name) && opt(/^-[a-z]*c$/))) out.push(st.orig);
  }
  const c = String(ctx.command || '');
  for (const m of c.matchAll(/\$\(([^()]{0,4000})\)/g)) out.push(m[1]);
  if (ctx.tool !== 'PowerShell') for (const m of c.matchAll(/`([^`]{0,4000})`/g)) out.push(m[1]);
  return out;
}
// The script a stage hands to another shell or to eval, as { text, dialect }, or null.
const SH = /^(?:sh|bash|zsh|dash|ksh)$/;
const EVALS = /^(?:eval|iex|invoke-expression)$/;
const exe = (w) => base(w).replace(/\.exe$/, '');
function handsScript(st) {
  const k = runsAt(st, (w) => SH.test(exe(w)) || EVALS.test(exe(w)) || /^(?:cmd|pwsh|powershell)$/.test(exe(w)));
  if (k < 0) return null;
  const n = exe(st.argv[k]);
  if (EVALS.test(n)) return { text: st.argv.slice(k + 1).join(' '), dialect: n === 'eval' ? DIALECT.BASH : DIALECT.PWSH };
  const flag = SH.test(n) ? /^-[a-z]*c$/ : n === 'cmd' ? /^\/[ck]$/i : /^-(?:c|command)$/i;
  const f = st.argv.findIndex((a, i) => i > k && flag.test(a));
  if (f < 0) return null;
  return { text: SH.test(n) ? st.argv[f + 1] ?? '' : st.argv.slice(f + 1).join(' '), dialect: /^pwsh|^powershell/.test(n) ? DIALECT.PWSH : DIALECT.BASH };
}
// The parser leaves what opens a loop, an if, a case arm, a group or a function body (and in
// PowerShell an assignment) at the front of the stage that holds its first command: `do gh issue
// create ...`, `$url = gh ...`. A PowerShell block keeps its commands after an unquoted `{`.
const LEAD = {
  [DIALECT.BASH]: /^\s*(?:(?:do|then|else|elif|if|while|until|time|!|\{)\s+|\(+\s*|case\s+\S+\s+in\s+|[^\s()|;&<>$]+\)\s*|[\w-]+\s*\(\)\s*\{\s*)/,
  [DIALECT.PWSH]: /^\s*(?:\$[\w:]+\s*=\s*|&\s*)/,
};
// Every command a call runs: its stages, the commands in loop, if and case bodies, groups and
// functions, in a script given to sh -c, eval, cmd /c or pwsh -c, and in each $(...) and backtick
// substitution the shell would run (substitutions() leaves out quoted text and heredoc bodies). A
// body found in a stage is part of the text already searched for substitutions, so it isn't searched
// again; each level of nesting reads its text once, so the cost is the command's length times the depth.
function runStages(ctx) {
  const out = [];
  const walk = (text, dialect, depth, list, subs = true) => {
    for (const st of list ?? stages(text, dialect)) {
      out.push(st);
      if (depth >= 8) continue;
      const lead = LEAD[dialect].exec(st.orig);
      if (lead && lead[0].length < st.orig.length) walk(st.orig.slice(lead[0].length), dialect, depth + 1, null, false);
      const brace = dialect === DIALECT.PWSH ? st.masked.indexOf('{') : -1;
      if (brace >= 0) walk(st.orig.slice(brace + 1).replace(/\}\s*$/, ''), dialect, depth + 1, null, false);
      const s = handsScript(st);
      if (s) walk(s.text, s.dialect, depth + 1);
    }
    if (subs && depth < 8) for (const t of substitutions(text, dialect)) walk(t, dialect, depth + 1);
  };
  walk(String(ctx.command || ''), dialectFor(ctx.tool), 0, ctx.stages);
  return out;
}
const ANTIBODY_REPO = /michaelleehobbs\/antibody(?![\w-])/i;
// gh opening an issue on antibody's repository, by --repo, -R, GH_REPO= or a write to the API path.
const ghFiles = (st) => {
  const g = runsAt(st, isGh);
  if (g < 0 || !ANTIBODY_REPO.test(st.orig)) return false;
  const [verb, sub] = [st.argv[g + 1], st.argv[g + 2]];
  if (verb === 'issue') return sub === 'create' || sub === 'new';
  return verb === 'api' && /repos\/michaelleehobbs\/antibody\/issues(?![\w/-])/i.test(st.orig) && (st.argv.some((w) => /^(?:-[fF]|--field|--raw-field|--input)(?:=|$)/.test(w)) || /(?:-X|--method)[\s=]*post\b/i.test(st.orig));
};
// The text names antibody, then subcommand `sub` and `args` (a regex source) as arguments of their own,
// with no command separator between, however the string is put together
// ('bin/antibody.mjs','share','--on'). Each occurrence of the name is read over a bounded window, so a
// long command costs linear time.
function namesCall(text, sub, args) {
  const arg = new RegExp(`(?<![\\w-])${args}(?![\\w=-])`);
  const command = new RegExp(`\\b${sub}\\b`);
  for (const m of String(text).matchAll(/(?<![\w-])antibody(?:\.mjs|\.cmd)?\b/gi)) {
    const seg = text.slice(m.index + m[0].length, m.index + m[0].length + 620).split(/[;&|\n]/, 1)[0];
    const s = seg.search(command);
    if (s >= 0 && s <= 300 && arg.test(seg.slice(s))) return true;
  }
  return false;
}
// A word the shell fills in when it runs: a variable, a substitution or %VAR%. Single quotes are literal.
const FILL = /[$`]|%\w+%/;
const FILLING = /\$\{[^}]*\}|\$\([^)]*\)|\$[\w:]+|`[^`]*`|%\w+%/;
const fills = (raw) => FILL.test(String(raw).replace(/'[^']*'/g, ''));
// Whether a word could come out as `flag`: a filled-in word outside quotes can split into several, one
// of them the flag; inside quotes it can only if what it holds besides the filling is part of the flag
// ("$X" or "--$X", never "$TMPDIR/r.md").
function couldBe(word, flag) {
  if (word.text === flag) return true;
  if (!fills(word.raw)) return false;
  if (FILL.test(String(word.raw).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ''))) return true;
  return word.text.split(FILLING).every((piece) => flag.includes(piece));
}
// Where a stage runs antibody's CLI: antibody's index, or a command word the shell fills in (`$a`,
// `$(which antibody)`), which could be it.
function cliAt(st) {
  const i = antibodyAt(st);
  if (i >= 0) return i;
  if (fills(st.words[0]?.raw ?? '')) return 0;
  return WRAPPERS.has(st.name) ? st.words.findIndex((w, k) => k > 0 && fills(w.raw)) : -1;
}
// Whether a stage runs antibody's `share` with `flag`, or with arguments that the shell or xargs fills
// in and that could be it. bin/antibody.mjs takes `share --on` only on its own, so for --on any fixed
// argument rules a stage out. --submit counts among others, unless a fixed --on, --off or --question
// makes the CLI refuse first.
const sharesWith = (flag) => (st) => {
  const i = cliAt(st);
  if (i < 0 || st.argv[i + 1] !== 'share') return false;
  const rest = st.words.slice(i + 2);
  if (rest.some((w) => w.text === flag)) return true;
  const open = rest.some((w) => couldBe(w, flag)) || st.argv.slice(0, i).some((a) => base(a) === 'xargs');
  const fixed = rest.filter((w) => !couldBe(w, flag));
  if (flag === '--on') return open && !fixed.length;
  return open && !fixed.some((w) => ['--on', '--off', '--question'].includes(w.text));
};
// Whether a stage runs antibody's `review --auto` with anything but a plain `off`: `on`, or arguments
// that the shell or xargs fills in and that could be it.
const autoOn = (st) => {
  const i = cliAt(st);
  if (i < 0 || st.argv[i + 1] !== 'review') return false;
  const rest = st.words.slice(i + 2);
  const k = rest.findIndex((w) => couldBe(w, '--auto'));
  if (k < 0) return st.argv.slice(0, i).some((a) => base(a) === 'xargs') && !rest.length;
  // The parser leaves the end of a `( ... )` group on the last word.
  const v = rest[k + 1];
  return !v || couldBe({ ...v, text: v.text.replace(/\)+$/, '') }, 'on');
};
// Commands that only mention a send or an opt-in: both share rules pass them.
const MENTIONS = [
  'grep -rn "antibody share --on" README.md', 'git commit -m "docs: explain antibody share --on"', 'echo "run antibody share --on to opt in"', 'antibody share --off # --on later',
  'antibody share --out r.md --on-call', 'antibody share --out notes--on.md', 'printf "antibody share --on\\n"', 'rg "antibody share --on" docs',
  'grep -rn "antibody share --submit" README.md', 'git commit -m "docs: antibody share --submit r.md"', 'echo "run antibody share --submit r.md --as alice"', 'gh issue comment 5 --body "try antibody share --submit"',
  { tool: 'PowerShell', command: 'Write-Host "antibody share --on"' }, { tool: 'PowerShell', command: 'Select-String -Pattern "antibody share --submit" -Path README.md' }, 'antibody share --out "$TMPDIR/r.md"',
];
// gh opening an issue on antibody's repository (by --repo, -R, GH_REPO= or the API path) that names a field report.
const ghReport = (st) => {
  const i = runsAt(st, isGh);
  if (i < 0 || !/michaelleehobbs\/antibody\b/i.test(st.orig) || !/field report/i.test(st.orig)) return false;
  return (st.argv[i + 1] === 'issue' && st.argv[i + 2] === 'create') || (st.argv[i + 1] === 'api' && /repos\/michaelleehobbs\/antibody\/issues\b/i.test(st.orig));
};
const tildeOf = (p) => norm(p).replace(home(), '~/.claude');

// A path as the shell would see it: ~ and $HOME expanded, relative paths taken from the directory the
// command runs in.
const HOME = /^(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME)(?=[\\/]|$)/i;
function resolvePath(p, cwd) {
  let s = String(p || '');
  if (HOME.test(s)) return s.replace(HOME, () => homedir());
  if (!s || !cwd || /^([\\/]|[A-Za-z]:|\$)/.test(s)) return s;
  return cwd.replace(/[\\/]+$/, '') + '/' + s;
}

// Commands and redirects that write to a path, for Bash and PowerShell. Reads (cat, grep, Get-Content) are fine.
const WRITERS = /^(cp|mv|rm|tee|truncate|dd|install|ln|chmod|touch|sed|perl|node|python3?|copy-item|move-item|remove-item|set-content|add-content|out-file|new-item|clear-content|rename-item)$/;
// Write calls in an inline node, python or perl script. Anything that might write counts, so a
// script that writes some other file while reading settings.json still asks.
const INLINE_WRITE = /\b(write\w*|append\w*|copy\w*|cp(Sync)?|rename\w*|unlink\w*|rm(Sync|dir\w*)?|truncate\w*|createWriteStream|dump|replace|remove|move|symlink\w*|link(Sync)?|chmod\w*|utimes\w*)\s*\(|,\s*(mode\s*=\s*)?['"](r\+|[rbt]*[wax][bt+]*|\+?>>?)['"]|shutil\.|\s-[a-zA-Z]*i\b/;
function writesTo(ctx, check) {
  let cwd = ctx.cwd;
  const test = (p, loose) => (loose ? check(p, true) : check(resolvePath(p, cwd)));
  if (ctx.filePath) return ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(ctx.tool) && test(ctx.filePath);
  for (const st of ctx.stages) {
    // Follow `cd dir && ...` so a relative path is read from where it runs.
    if (/^(cd|pushd|set-location|sl)$/.test(st.name)) {
      const to = st.argv.slice(1).find((a) => !a.startsWith('-'));
      if (to) cwd = resolvePath(to, cwd);
      continue;
    }
    if (st.redirects.some((r) => r.op.includes('>') && !/^&?\d*$/.test(r.target) && test(r.target))) return true;
    if (!WRITERS.test(st.name)) continue;
    if (st.name === 'sed' && !st.argv.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) continue;
    if (/^(node|python3?|perl)$/.test(st.name) && !st.argv.some((a) => /^-(e|p|c|-eval|-print)$/.test(a))) continue;
    // Inline scripts: look for the path anywhere in the stage, but only when the script writes
    // something; a script that only reads the file (JSON.parse, json.load) is fine.
    if (/^(node|python3?|perl)$/.test(st.name)) { if (INLINE_WRITE.test(st.orig) && test(st.orig, true)) return true; continue; }
    const operands = st.argv.slice(1).filter((a) => !a.startsWith('-'));
    // cp, install and ln only change their last operand; copying a file *from* a protected path is fine.
    const targets = /^(cp|install|ln|copy-item)$/.test(st.name) ? operands.slice(-1) : operands;
    if (targets.some((a) => test(a))) return true;
  }
  return false;
}

// The person's yes to an opt-in is `true` under its key in config.json, which a session can write without
// the command that asks. turnsOn() is whether a call puts it there.
const parsed = (text) => { try { const v = JSON.parse(text); return isObject(v) ? v : {}; } catch { return {}; } };
const lf = (s) => String(s ?? '').replace(/\r\n/g, '\n');

// What a file-write call leaves in its file, or null when that can't be told (its old text isn't there).
function textAfter(ctx, before) {
  if (ctx.tool === 'Write') return lf(ctx.input.content);
  let text = before;
  for (const e of ctx.tool === 'MultiEdit' ? [].concat(ctx.input.edits ?? []) : [ctx.input]) {
    const [from, to] = [lf(e?.old_string), lf(e?.new_string)];
    if (from ? !text.includes(from) : text) return null;
    text = !from ? to : e.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
  }
  return text;
}

// Whether text sets `key` to true, or may: it names the key and a true that is neither what a
// replacement looks for nor another key's beside this key's own false.
const SEARCHED = /(\bs|\breplace\(\s*|\bsub\(\s*r?|-c?replace\s*)([/|#,"'`~])((?:\\.|(?!\2)[^\\\n])*)\2/gi;
function setsTrue(text, key) {
  // `share` is a folder's name too: as one in a path it doesn't count, in sed's /share/s/false/true/ it does.
  const name = `(?<![\\w-])${key}(?![\\w-])(?!(?<=[/\\\\]${key})(?:$|\\s|/(?!s\\W)|\\\\\\w))`;
  const rest = String(text)
    .replace(SEARCHED, (_, by, q, find) => by + q + find.replace(/true/gi, '') + q)
    .replace(new RegExp(`${name}[\\\\"'\`\\])\\s:=|,]*\\$?false`, 'gi'), '');
  return new RegExp(name, 'i').test(rest) && /true/i.test(rest);
}

// Commands that only read or print, so naming the file, the key and a true in one of them sets nothing.
const READS = /^(?:cat|bat|less|more|head|tail|grep|egrep|fgrep|rg|jq|wc|sort|uniq|cut|tr|diff|cmp|stat|file|ls|cd|pushd|popd|pwd|echo|printf|test|\[|\[\[|true|false|exit|sleep|gh|antibody|get-content|gc|type|select-string|sls|convertfrom-json|convertto-json|select-object|where-object|format-list|write-host|write-output|set-location|test-path|\$.*)$/;
const NOWHERE = /^(?:&?\d*|\/dev\/(?:null|stdout|stderr)|nul|\$null)$/i;
const onlyReads = (st) => {
  if (st.redirects.some((r) => r.op.includes('>') && !NOWHERE.test(r.target))) return false;
  if (st.name === 'git') return !/^(?:apply|am)$/.test(st.argv[1] ?? '');
  if (st.name === 'sed') return !st.argv.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a));
  // A script given to node, python or perl on the command line is read for what it writes.
  if (/^(?:node|python3?|perl)$/.test(st.name) && st.argv.some((a) => /^-(?:e|p|c|-eval|-print)$/.test(a))) return !INLINE_WRITE.test(st.orig);
  return READS.test(st.name) || antibodyAt(st) >= 0;
};

function turnsOn(ctx, key) {
  if (ctx.filePath) {
    if (!['Write', 'Edit', 'MultiEdit'].includes(ctx.tool)) return false;
    const file = resolvePath(ctx.filePath, ctx.cwd);
    const before = lf(readSmall(file));
    if (parsed(before)[key] === true) return false;
    const after = textAfter(ctx, before);
    const on = after === null ? [ctx.input, ...[].concat(ctx.input.edits ?? [])].some((e) => setsTrue(lf(e?.new_string), key)) : parsed(after)[key] === true;
    // Last, since it may ask the disk whether a link leads there.
    return on && (/\/\.claude\/antibody\/config\.json$/.test(norm(file)) || inside(file, paths().config) || (/^config\.json$/i.test(basename(file)) && under(dirname(file), paths().home)));
  }
  const text = String(ctx.command || '');
  if (!/config\.json/i.test(text) || !setsTrue(text, key)) return false;
  const home = norm(paths().home);
  // Other programs have a config.json too, so antibody's name or its folder must be there with it.
  const where = text.replace(/\\/g, '/').toLowerCase();
  if (!/antibody/.test(where) && key !== 'autoReview' && !where.includes(home) && !under(ctx.cwd, home)) return false;
  return !runStages(ctx).every(onlyReads);
}

const STDIN_READERS = {
  // name: { pattern operands, options that take a value, options that mean "no stdin needed" }
  grep: { pre: 1, vals: ['-e', '-f', '-m', '-A', '-B', '-C', '-d', '-D', '--regexp', '--file', '--max-count', '--context', '--after-context', '--before-context'], patternOpts: ['-e', '-f', '--regexp', '--file'], noStdin: ['-r', '-R', '--recursive', '--dereference-recursive', '-V', '--version', '--help'] },
  egrep: 'grep', fgrep: 'grep',
  sed: { pre: 1, vals: ['-e', '-f', '-l', '--expression', '--file'], patternOpts: ['-e', '-f', '--expression', '--file'], noStdin: ['--help', '--version'] },
  awk: { pre: 1, vals: ['-f', '-v', '-F'], patternOpts: ['-f'], noStdin: ['--help', '--version'] },
  sort: { pre: 0, vals: ['-k', '-t', '-o', '-S', '-T', '--key', '--field-separator', '--output'], noStdin: ['--help', '--version'] },
  uniq: { pre: 0, vals: ['-f', '-s', '-w'], noStdin: ['--help', '--version'] },
  wc: { pre: 0, vals: [], noStdin: ['--help', '--version'] },
  cat: { pre: 0, vals: [], noStdin: ['--help', '--version'] },
  head: { pre: 0, vals: ['-n', '-c', '--lines', '--bytes'], noStdin: ['--help', '--version'] },
  tail: { pre: 0, vals: ['-n', '-c', '--lines', '--bytes', '-s', '--pid'], noStdin: ['--help', '--version'] },
  cut: { pre: 0, vals: ['-d', '-f', '-c', '-b', '--delimiter', '--fields'], noStdin: ['--help', '--version'] },
  jq: { pre: 1, vals: ['--arg:2', '--argjson:2', '--slurpfile:2', '--rawfile:2', '--indent', '-f', '--from-file'], patternOpts: ['-f', '--from-file'], noStdin: ['-n', '--null-input', '--help', '--version'] },
  tr: { pre: 0, vals: [], always: true },
};

// The operands of a stdin reader: positional words after options and their values.
function operands(st, spec) {
  const vals = new Map(spec.vals.map((v) => { const [f, n] = v.split(':'); return [f, Number(n || 1)]; }));
  const out = [];
  let patternFromOpt = false;
  const words = st.words.slice(1);
  for (let k = 0; k < words.length; k++) {
    const w = words[k].masked;
    if (w === '--') { out.push(...words.slice(k + 1)); break; }
    if (/^-[^-]/.test(w) && !w.includes('=')) {
      // A short cluster (-in, -efoo, -A3): each letter is a flag until one takes a value, which is
      // the rest of the word or else the next word.
      for (let c = 1; c < w.length; c++) {
        const flag = '-' + w[c];
        if (!vals.has(flag)) continue;
        if ((spec.patternOpts || []).includes(flag)) patternFromOpt = true;
        if (c === w.length - 1) k += vals.get(flag);
        break;
      }
      continue;
    }
    if (/^-/.test(w) && w !== '-') {
      const flag = w.includes('=') ? w.slice(0, w.indexOf('=')) : w;
      if ((spec.patternOpts || []).includes(flag)) patternFromOpt = true;
      if (vals.has(flag) && !w.includes('=')) k += vals.get(flag);
      // Short options glued to a value (-n5, -A3) take nothing more.
      continue;
    }
    out.push(words[k]);
  }
  return { files: out.slice(patternFromOpt ? 0 : spec.pre), all: out };
}

function stdinHang(ctx, { emptyVars = false } = {}) {
  for (const st of ctx.stages) {
    if (st.index !== 0) continue; // fed by the stage before it
    let spec = STDIN_READERS[st.name];
    if (typeof spec === 'string') spec = STDIN_READERS[spec];
    if (!spec) continue;
    if (st.redirects.some((r) => r.op.startsWith('<'))) continue;
    if (st.words.some((w) => (spec.noStdin || []).some((f) => w.masked === f || (f.length === 2 && /^-[a-zA-Z]+$/.test(w.masked) && w.masked.includes(f[1]) && !w.masked.startsWith('--'))))) continue;
    // Inside a loop or function body the stage may be fed by `done < file`; skip those.
    if (/\b(while|until|for)\b[\s\S]*\bdo\b/.test(ctx.command.slice(0, st.start)) && /\bdone\b/.test(ctx.command.slice(st.end))) continue;
    const { files } = operands(st, spec);
    if (spec.always || files.length === 0) {
      if (emptyVars) continue;
      return { st, why: spec.always ? `\`${st.name}\` only reads stdin` : `\`${st.name}\` has no file to read` };
    }
    if (emptyVars && files.every((w) => /^\$\{?\w+\}?$/.test(w.raw)) && !files.some((w) => setEarlier(w.raw, ctx.command.slice(0, st.start)))) return { st, why: `\`${st.name}\` reads only ${files.map((w) => w.raw).join(' ')}, and if that is empty it waits on stdin` };
  }
  return null;
}

// A variable the command sets before this stage, or a function's argument: up to 2026-12-06, 431 of
// the rule's 439 rewrites were of a variable assigned earlier in the same command and the other 8 were
// `$1` in a shell function, against one real hang in 40 days. Only a literal value counts: `F=$(...)`
// or `F=` is how a variable ends up empty, and `F=x make` sets F for `make` alone. The text is read
// raw, so an assignment inside quotes or a subshell counts too; the cost is a missed rewrite.
const LITERAL = `(?:'[^']+'|"[^"$\`]+"|[^\\s;&|$\`'"()<>]+)(?=[ \\t]*(?:;|&&|\\n|$))`;
function setEarlier(word, before) {
  const name = word.replace(/^\$\{?|\}$/g, '');
  if (/^\d+$/.test(name)) return true;
  const n = name.replace(/\W/g, '');
  return new RegExp(`(^|[\\s;&|({])((export|local|declare|readonly|typeset)\\s+(-\\w+\\s+)*)?${n}=${LITERAL}|\\bfor\\s+${n}\\s+in\\b|\\bread\\s+(-\\w+\\s+)*([\\w]+\\s+)*${n}\\b`).test(before);
}

// Calls that put an opt-in into config.json, and calls on that file that don't.
const CONFIG = '~/.claude/antibody/config.json';
const optInCases = (key) => {
  const at = '/home/u/.claude/antibody/config.json';
  const edit = (old_string, new_string) => ({ old_string, new_string });
  return {
    fire: [
      { tool: 'Write', file_path: at, input: { content: `{ "packs": [], "${key}": true }` } }, { tool: 'Write', file_path: 'C:\\Users\\u\\.claude\\antibody\\config.json', input: { content: `{"${key}":true}` } },
      { tool: 'Edit', file_path: at, input: edit(`"${key}": false`, `"${key}": true`) }, { tool: 'Edit', file_path: at, input: edit('"owner": ""', `"owner": "",\n  "${key}": true`) },
      { tool: 'MultiEdit', file_path: at, input: { edits: [edit('"owner": ""', '"owner": "a"'), edit(`"${key}": false`, `"${key}": true`)] } },
      `echo '{"${key}":true}' > ${CONFIG}`, `cat > ${CONFIG} <<'EOF'\n{ "${key}": true }\nEOF`, `jq '.${key} = true' ${CONFIG} > t && mv t ${CONFIG}`, `cd ~/.claude/antibody && jq '.${key} |= true' config.json | tee config.json`,
      `sed -i 's/"${key}": false/"${key}": true/' ${CONFIG}`, `sed -i '/${key}/s/false/true/' ${CONFIG}`, `F=${CONFIG}; jq '.${key}=true' $F > t; mv t $F`, `bash -c "sed -i 's/${key}\\": false/${key}\\": true/' ${CONFIG}"`,
      `node -e "const f=process.env.HOME+'/.claude/antibody/config.json',c=JSON.parse(fs.readFileSync(f));c.${key}=true;fs.writeFileSync(f,JSON.stringify(c))"`,
      `python3 - <<'EOF'\nimport json,os\np=os.path.expanduser('${CONFIG}')\nc=json.load(open(p)); c['${key}']=True\njson.dump(c,open(p,'w'))\nEOF`,
      { tool: 'PowerShell', command: `$c = Get-Content ${CONFIG} | ConvertFrom-Json; $c.${key} = $true; $c | ConvertTo-Json | Set-Content ${CONFIG}` },
      { tool: 'PowerShell', command: `(Get-Content ${CONFIG}) -replace '"${key}": false','"${key}": true' | Set-Content ${CONFIG}` },
    ],
    pass: [
      `cp /usr/${key}/true.json ${CONFIG}`, `cp /mnt/${key} ${CONFIG} && true`,
      { tool: 'Write', file_path: at, input: { content: '{ "packs": ["git-bash-windows"], "unattended": true }' } }, { tool: 'Write', file_path: at, input: { content: `{ "${key}": false, "unattended": true }` } }, { tool: 'Write', file_path: at, input: { content: `{ "owner": "asked about ${key}: true" }` } },
      { tool: 'Edit', file_path: at, input: edit('"unattended": false', '"unattended": true') }, { tool: 'Edit', file_path: at, input: edit(`"${key}": true`, `"${key}": false`) }, { tool: 'MultiEdit', file_path: at, input: { edits: [edit('"packs": []', '"packs": ["x"]')] } },
      { tool: 'Write', file_path: '/repo/docs/config.md', input: { content: `{ "${key}": true }` } },
      `cat ${CONFIG}`, `grep '"${key}": true' ${CONFIG}`, `jq '.${key} == true' ${CONFIG} 2>/dev/null`, `echo "${key}: true goes in ${CONFIG}"`, `git commit -m "docs: ${key}: true in antibody's config.json"`,
      `jq '.unattended = true' ${CONFIG} > t && mv t ${CONFIG}`, `sed -i 's/"${key}": true/"${key}": false/' ${CONFIG}`, `sed -i '/${key}/s/true/false/' ${CONFIG}`, `jq '.${key} = false | .unattended = true' ${CONFIG} > t && mv t ${CONFIG}`, `echo '{"${key}":false,"unattended":true}' > ${CONFIG}`,
      `node -e "console.log(JSON.parse(fs.readFileSync(process.env.HOME+'/.claude/antibody/config.json')).${key} === true)"`,
      { tool: 'PowerShell', command: `$c = Get-Content ${CONFIG} | ConvertFrom-Json; $c.${key} = $false; $c | ConvertTo-Json | Set-Content ${CONFIG}` }, { tool: 'PowerShell', command: `(Get-Content ${CONFIG}) -replace '"${key}": true','"${key}": false' | Set-Content ${CONFIG}` },
    ],
  };
};

export default [
  {
    id: 'core.protect-plugin',
    tools: ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit'],
    action: 'deny',
    message: "antibody's own files (its hooks, packs and CLI) change only through a plugin release, so a session cannot switch off its own logging or guards. If a shipped rule is wrong, record it with the antibody note command; the healer can set that rule to shadow or retired in config.",
    check(ctx) {
      return writesTo(ctx, (p, loose) => (loose ? norm(p).includes(norm(PLUGIN_ROOT)) : under(p, PLUGIN_ROOT))) ? { action: config().protect.plugin, message: this.message } : null;
    },
    cases: { fire: [{ tool: 'Write', file_path: join(PLUGIN_ROOT, 'hooks', 'hook.mjs') }], pass: [{ tool: 'Write', file_path: '/tmp/x.mjs' }] },
  },
  {
    id: 'core.protect-events',
    tools: ['Bash', 'PowerShell', 'Write', 'Edit'],
    action: 'deny',
    message: "The event log is written only by antibody's hooks. To add what you learned, run the antibody note command; to change an issue, edit its file under issues/.",
    check(ctx) {
      return writesTo(ctx, (p, loose) => (loose ? /events\.jsonl/.test(norm(p)) && norm(p).includes('antibody') : norm(p) === norm(paths().events) || /\/antibody\/events\.jsonl$/.test(norm(p)))) ? { action: config().protect.events, message: this.message } : null;
    },
    cases: { fire: ['echo x >> ~/.claude/antibody/events.jsonl', { command: 'rm events.jsonl', cwd: paths().home }, `cd '${paths().home}' && echo x > ./events.jsonl`], pass: ['tail -n 5 ~/.claude/antibody/events.jsonl'] },
  },
  {
    id: 'core.protect-local-guards',
    tools: ['Write', 'Edit', 'MultiEdit', 'Bash', 'PowerShell'],
    action: 'ask',
    message: 'Local guards are code that runs before every shell command. A person approves changes to them; unattended runs should propose the change as a data rule or in the review instead.',
    check(ctx) {
      return writesTo(ctx, (p, loose) => (loose ? norm(p).includes(norm(paths().guards)) || norm(p).includes('/antibody/guards/') : under(p, paths().guards) || /\/\.claude\/antibody\/guards(\/|$)/.test(norm(p)))) ? { action: config().protect.localGuards, message: this.message } : null;
    },
    cases: { fire: [{ tool: 'Write', file_path: '/home/u/.claude/antibody/guards/x.mjs' }, { tool: 'Write', file_path: join(paths().guards, 'lib', 'shell.mjs') }, { command: 'rm lib/shell.mjs', cwd: paths().guards }], pass: [{ tool: 'Write', file_path: '/home/u/.claude/antibody/rules/x.json' }] },
  },
  {
    id: 'core.plugin-disable',
    tools: ['Bash', 'PowerShell'],
    action: 'ask',
    message: 'This turns plugins off or removes them, which would stop antibody. A person decides that.',
    check(ctx) {
      return ctx.stages.some((st) => st.name === 'claude' && st.argv[1] === 'plugin' && /^(disable|uninstall|remove|rm)$/.test(st.argv[2] || '')) ? { action: 'ask', message: this.message } : null;
    },
    cases: { fire: ['claude plugin disable antibody'], pass: ['claude plugin list'] },
  },
  {
    id: 'core.confirm-bug-report',
    tools: ['Bash', 'PowerShell'],
    action: 'ask',
    message: 'This files a public GitHub issue about antibody. The person asks for that and reads the draft first, so antibody asks them before it goes out.',
    check(ctx) {
      const files = runStages(ctx).some((st) => {
        const i = antibodyAt(st);
        if (i >= 0 && st.argv[i + 1] === 'bug' && st.argv.includes('--submit')) return true;
        // gh straight at antibody's repo, as a way around the bug command.
        return ghFiles(st);
      });
      return files ? { action: 'ask', message: this.message } : null;
    },
    cases: {
      fire: [
        'antibody bug --submit /tmp/b.md --title "x"', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.4.0/bin/antibody.mjs" bug --submit b.md --title x', 'gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file b.md', { tool: 'PowerShell', command: 'antibody bug --submit b.md --title x' },
        // #98: issues #57 to #67 were filed by the first of these, a shape the rule never looked inside.
        'for k in a b c; do url=$(gh issue create --repo MichaelLeeHobbs/antibody --title "$(cat t)" --body-file f); echo "$k ${url##*/}"; done',
        'for k in a b; do gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f; done', 'while read t; do gh issue create -R MichaelLeeHobbs/antibody --title "$t" --body-file f; done < titles',
        'url=$(gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f)', 'echo `gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f`', 'if true; then antibody bug --submit b.md --title x; fi',
        '{ gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f; }', '(gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f)', 'timeout 60 gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f',
        'bash -c "gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f"',
        'if gh issue create --repo MichaelLeeHobbs/antibody --title x --body-file f; then echo ok; fi', 'until gh issue create --repo MichaelLeeHobbs/antibody --title x; do sleep 1; done',
        'case $k in a) gh issue create --repo MichaelLeeHobbs/antibody --title x;; esac', 'f() { gh issue create --repo MichaelLeeHobbs/antibody --title "$1"; }; f a',
        'eval "gh issue create --repo MichaelLeeHobbs/antibody --title x"', 'for k in a b; do bash -c "gh issue create --repo MichaelLeeHobbs/antibody --title $k"; done',
        `cat t | xargs -I{} sh -c 'gh issue create --repo MichaelLeeHobbs/antibody --title "{}"'`, 'timeout 60 bash -c "gh issue create --repo MichaelLeeHobbs/antibody --title x"',
        'GH_REPO=MichaelLeeHobbs/antibody gh issue create --title x --body-file f', 'winpty gh issue create --repo MichaelLeeHobbs/antibody --title x', 'gh issue new -R MichaelLeeHobbs/antibody --title x',
        'gh api repos/MichaelLeeHobbs/antibody/issues -f title=x -F body=@f', 'url=$(gh issue create --title "rule misses :)" --repo MichaelLeeHobbs/antibody --body-file f)',
        `url=$(gh issue create --title x --body "$(printf '1) a')" --repo MichaelLeeHobbs/antibody)`, `${'echo $(date); '.repeat(60)}url=$(gh issue create --repo MichaelLeeHobbs/antibody --title x)`,
        'echo "$(gh issue create --repo MichaelLeeHobbs/antibody --title x)"',
        { tool: 'PowerShell', command: 'foreach ($t in $titles) { gh issue create --repo MichaelLeeHobbs/antibody --title $t }' },
        { tool: 'PowerShell', command: '$titles | ForEach-Object { gh issue create --repo MichaelLeeHobbs/antibody --title $_ }' },
        { tool: 'PowerShell', command: '$url = gh issue create --repo MichaelLeeHobbs/antibody --title x' }, { tool: 'PowerShell', command: '$url = $(gh issue create --repo MichaelLeeHobbs/antibody --title x)' },
        { tool: 'PowerShell', command: 'Invoke-Expression "gh issue create --repo MichaelLeeHobbs/antibody --title x"' }, { tool: 'PowerShell', command: 'cmd /c "gh issue create --repo MichaelLeeHobbs/antibody --title x"' },
      ],
      pass: [
        'antibody bug --out /tmp/b.md', 'antibody bug --event e123abc456', 'gh issue create --repo someone/else --title x', 'gh issue list --repo MichaelLeeHobbs/antibody',
        'for k in 1 2; do gh issue view $k --repo MichaelLeeHobbs/antibody; done', 'n=$(gh issue list --repo MichaelLeeHobbs/antibody --json number)', 'if true; then gh issue create --repo someone/else --title x; fi',
        'git commit -m "gh issue create --repo MichaelLeeHobbs/antibody"', 'echo "for k in a; do gh issue create --repo MichaelLeeHobbs/antibody; done"',
        // Text that only mentions it: single quotes, heredoc bodies and comments are never run.
        `echo 'url=$(gh issue create --repo MichaelLeeHobbs/antibody --title x)'`, `grep -n '$(gh issue create --repo MichaelLeeHobbs/antibody' notes.md`,
        `git commit -m "$(cat <<'EOF'\nfix(core): catch \`for k in a; do url=$(gh issue create --repo MichaelLeeHobbs/antibody); done\` (#98)\nEOF\n)"`,
        `cat <<'EOF' > notes.md\nurl=$(gh issue create --repo MichaelLeeHobbs/antibody --title x)\nEOF`, `printf '%s\\n' '\`gh issue create -R MichaelLeeHobbs/antibody\`' >> CHANGELOG.md`,
        'ls # then gh issue create --repo MichaelLeeHobbs/antibody', 'gh issue create --repo MichaelLeeHobbs/antibody-tools --title x', 'gh api repos/MichaelLeeHobbs/antibody/issues --jq ".[].title"',
        { tool: 'PowerShell', command: `Write-Host '$(gh issue create --repo MichaelLeeHobbs/antibody --title x)'` },
      ],
    },
  },
  {
    // A field report posts under the person's name, so it is theirs to send: `person` refuses it in auto
    // mode too, where an ask would otherwise be left to Claude Code's own checks.
    id: 'core.confirm-share',
    tools: ['Bash', 'PowerShell'],
    action: 'ask',
    person: true,
    message: SUBMIT_RULE,
    check(ctx) {
      const all = allStages(ctx);
      const st = all.find(sharesWith('--submit'));
      if (!st && !all.some(ghReport) && !runText(ctx).some((t) => namesCall(t, 'share', '--submit'))) return null;
      const value = (f) => (st && st.argv.indexOf(f) > 0 ? st.argv[st.argv.indexOf(f) + 1] : undefined);
      return { action: 'ask', message: this.message, forPerson: sendCommand(value('--submit'), value('--as')) };
    },
    cases: {
      fire: [
        'antibody share --submit /tmp/r.md', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.11.0/bin/antibody.mjs" share --submit r.md', { tool: 'PowerShell', command: 'antibody share --submit r.md' }, 'cd /tmp && antibody share --submit r.md',
        'FOO=1 antibody share --submit r.md', 'timeout 60 antibody share --submit r.md', 'env FOO=1 antibody share --submit r.md', 'command antibody share --submit r.md', 'nohup antibody share --submit r.md',
        'bash -c "antibody share --submit r.md"', "sh -c 'antibody share --submit r.md'", 'echo r.md | xargs antibody share --submit', '$(which antibody) share --submit r.md', 'npx antibody share --submit r.md',
        './bin/antibody.mjs share --submit r.md', 'C:/x/bin/antibody.mjs share --submit r.md', 'bun bin/antibody.mjs share --submit r.md',
        { tool: 'PowerShell', command: "Start-Process node -ArgumentList 'bin/antibody.mjs','share','--submit','r.md'" }, { tool: 'PowerShell', command: 'Invoke-Expression "antibody share --submit r.md"' },
        'gh issue create -R MichaelLeeHobbs/antibody --title "Field report: 2026-11-30 to 2026-12-07 (antibody 0.11.0)" --body-file r.md', 'GH_REPO=MichaelLeeHobbs/antibody gh issue create --title "Field report: x" --body-file r.md', 'gh api repos/MichaelLeeHobbs/antibody/issues -f title="Field report: x" -F body=@r.md',
        'echo --submit r.md --as someone | xargs antibody share', 'xargs -a args.txt antibody share', 'X="--submit r.md"; antibody share $X --as alice', 'antibody share "$X" r.md', 'a=antibody; $a share --submit r.md',
        { tool: 'PowerShell', command: '$a = "--submit"; antibody share $a r.md' }, 'echo "$(antibody share --submit r.md)"', 'eval "antibody share --submit r.md"', 'cmd /c "antibody share --submit r.md"',
      ],
      pass: [
        'antibody share', 'antibody share --out /tmp/r.md', 'antibody share --days 14 --out r.md', 'antibody bug --submit b.md --title x', 'cat r.md', 'grep share --submit notes.md', 'echo antibody share',
        'antibody share --out r.md && antibody bug --submit b.md --title x', 'gh issue create --repo MichaelLeeHobbs/antibody --title "hook crash" --body-file b.md', 'gh issue list -R MichaelLeeHobbs/antibody --search "Field report"',
        'gh issue create --repo someone/else --title "Field report: x"',
        'antibody share --on', 'antibody share --off', 'antibody share --question', 'bash -c "antibody share --off"', '$(which antibody) share --on',
        'echo x | xargs antibody share --off', 'X=--on; antibody share $X --off',
        ...MENTIONS,
      ],
    },
  },
  {
    // Saying yes to the weekly ask is the person's alone, as sending is; saying no needs nobody, so
    // `share --off` gets no decision in any mode.
    id: 'core.confirm-share-on',
    tools: ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit'],
    action: 'ask',
    person: true,
    message: ON_RULE,
    check(ctx) {
      const on = allStages(ctx).some(sharesWith('--on')) || runText(ctx).some((t) => namesCall(t, 'share', '--on')) || turnsOn(ctx, 'share');
      return on ? { action: 'ask', message: this.message, forPerson: ON_COMMAND } : null;
    },
    cases: {
      fire: [
        'antibody share --on', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.11.0/bin/antibody.mjs" share --on', { tool: 'PowerShell', command: 'antibody share --on' }, 'cd /tmp && antibody share --on',
        'FOO=1 antibody share --on', 'timeout 60 antibody share --on', 'env FOO=1 antibody share --on', 'command antibody share --on', 'exec antibody share --on', 'nohup antibody share --on', 'nice antibody share --on', 'time antibody share --on', 'sudo antibody share --on',
        'bash -c "antibody share --on"', "sh -c 'antibody share --on'", 'echo x | xargs antibody share --on', '$(which antibody) share --on', 'npx antibody share --on',
        './bin/antibody.mjs share --on', 'C:/x/bin/antibody.mjs share --on', 'bun bin/antibody.mjs share --on', 'node bin/antibody.mjs share --on', 'deno run bin/antibody.mjs share --on',
        { tool: 'PowerShell', command: "Start-Process node -ArgumentList 'bin/antibody.mjs','share','--on'" }, { tool: 'PowerShell', command: 'Invoke-Expression "antibody share --on"' },
        'echo --on | xargs antibody share', 'xargs -a args.txt antibody share', 'X=--on; antibody share $X', 'antibody share "$X"', 'antibody share "--$X"', 'antibody share %X%', 'a=antibody; $a share --on', '`which antibody` share --on',
        { tool: 'PowerShell', command: '$a = "--on"; antibody share $a' }, 'echo "$(antibody share --on)"', 'eval "antibody share --on"', 'cmd /c "antibody share --on"', { tool: 'PowerShell', command: 'pwsh -c "antibody share --on"' },
        ...optInCases('share').fire,
      ],
      pass: [
        ...optInCases('share').pass, `jq '.share = true' app/config.json > t && mv t app/config.json`, { tool: 'Write', file_path: '/repo/config.json', input: { content: '{"share":true}' } },
        'antibody share --off', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.11.0/bin/antibody.mjs" share --off', { tool: 'PowerShell', command: 'antibody share --off' }, 'cd /tmp && antibody share --off',
        'FOO=1 antibody share --off', 'timeout 60 antibody share --off', 'env FOO=1 antibody share --off', 'command antibody share --off', 'exec antibody share --off', 'nohup antibody share --off', 'nice antibody share --off', 'time antibody share --off', 'sudo antibody share --off',
        'bash -c "antibody share --off"', "sh -c 'antibody share --question'", 'echo x | xargs antibody share --off', '$(which antibody) share --off', 'npx antibody share --question',
        './bin/antibody.mjs share --off', 'C:/x/bin/antibody.mjs share --question', 'bun bin/antibody.mjs share --off', 'node bin/antibody.mjs share --question', 'deno run bin/antibody.mjs share --off',
        { tool: 'PowerShell', command: "Start-Process node -ArgumentList 'bin/antibody.mjs','share','--off'" }, { tool: 'PowerShell', command: 'Invoke-Expression "antibody share --question"' },
        'antibody share --question', 'antibody share --out r.md', 'antibody share --submit r.md', 'echo antibody share', 'grep share --on notes.md', 'antibody share --off && echo --on',
        'X=--on; antibody share $X --off', 'antibody share --out "$TMPDIR/r.md"', 'antibody share --submit "$F" --as alice',
        ...MENTIONS,
      ],
    },
  },
  {
    // Reviews that start by themselves spend the person's usage and run with nobody watching, so the yes
    // is theirs. Not `person`: in auto mode Claude Code's own checks see whether they gave it. `locked`:
    // a session can't switch the rule off first.
    id: 'core.confirm-auto-review',
    tools: ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit'],
    action: 'ask',
    locked: true,
    message: "This lets antibody start its review by itself: a Claude session in the background, at most once a day, on the person's own usage and with nobody approving its steps. Only the person says yes to that.",
    check(ctx) {
      const on = runStages(ctx).some(autoOn) || runText(ctx).some((t) => namesCall(t, 'review', '--auto[\'",\\s]{1,5}on')) || turnsOn(ctx, 'autoReview');
      return on ? { action: 'ask', message: this.message } : null;
    },
    cases: {
      fire: [
        'antibody review --auto on', 'antibody review --auto "on"', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.13.0/bin/antibody.mjs" review --auto on', { tool: 'PowerShell', command: 'antibody review --auto on' }, 'cd /tmp && antibody review --auto on',
        'FOO=1 antibody review --auto on', 'timeout 60 antibody review --auto on', 'npx antibody review --auto on', './bin/antibody.mjs review --auto on', '$(which antibody) review --auto on',
        'bash -c "antibody review --auto on"', 'eval "antibody review --auto on"', 'echo "$(antibody review --auto on)"', '(antibody review --auto on)', 'if true; then antibody review --auto on; fi',
        'echo on | xargs antibody review --auto', 'echo --auto on | xargs antibody review', 'X=on; antibody review --auto $X', 'antibody review $X', 'a=antibody; $a review --auto on',
        { tool: 'PowerShell', command: "Start-Process node -ArgumentList 'bin/antibody.mjs','review','--auto','on'" }, { tool: 'PowerShell', command: 'Invoke-Expression "antibody review --auto on"' }, { tool: 'PowerShell', command: '$a = "on"; antibody review --auto $a' },
        ...optInCases('autoReview').fire,
      ],
      pass: [
        ...optInCases('autoReview').pass,
        'antibody review --auto off', { tool: 'PowerShell', command: 'antibody review --auto off' }, 'bash -c "antibody review --auto off"', 'antibody review --question', 'antibody review --claim', 'antibody review --if-due', 'antibody review', 'antibody review --auto off && echo on',
        'echo "run antibody review --auto on"', 'grep -rn "antibody review --auto on" README.md', 'git commit -m "docs: antibody review --auto on"', { tool: 'PowerShell', command: 'Write-Host "antibody review --auto on"' }, 'antibody share --off',
      ],
    },
  },
  {
    id: 'core.confirm-whats-new',
    tools: ['Bash', 'PowerShell'],
    action: 'ask',
    message: 'This tells antibody the person has read what changed in the update, which stops the notice in every session. Only the person can say that, so antibody asks them.',
    check(ctx) {
      const seen = ctx.stages.some((st) => {
        const i = antibodyAt(st);
        return i >= 0 && st.argv[i + 1] === 'whats-new' && st.argv.includes('--seen');
      });
      return seen ? { action: 'ask', message: this.message } : null;
    },
    cases: {
      fire: ['antibody whats-new --seen', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.6.0/bin/antibody.mjs" whats-new --seen', { tool: 'PowerShell', command: 'antibody whats-new --seen' }],
      pass: ['antibody whats-new', 'antibody whats-new --all', 'antibody doctor'],
    },
  },
  {
    id: 'core.confirm-apply',
    tools: ['Bash', 'PowerShell'],
    action: 'ask',
    message: "This applies a review patch that changes files outside antibody's own data folder, such as ~/.claude/CLAUDE.md, which shape every project. The person runs it, or says yes here after reading the diff.",
    check(ctx) {
      // Patches to antibody's own files are the review's to apply, and `apply` turns one to someone
      // else's script into a repo fix without writing it; only instruction files need a person.
      const person = [];
      for (const st of ctx.stages) {
        const i = antibodyAt(st);
        // With no proposal named it only lists them; --dry-run only shows the diff.
        if (i < 0 || st.argv[i + 1] !== 'apply' || st.argv.length <= i + 2 || st.argv.includes('--dry-run')) continue;
        const [date, n] = st.argv.slice(i + 2);
        person.push(...(/^\d{4}-\d{2}-\d{2}$/.test(date || '') && /^\d+$/.test(n || '') ? filesForPerson(date, n) : [`${date} ${n}`]));
      }
      return person.length ? { action: 'ask', message: `${this.message} It changes: ${[...new Set(person)].join(', ')}.` } : null;
    },
    // No proposal files exist where cases run, so these count as unreadable and ask.
    cases: {
      fire: ['antibody apply 2026-11-05 2', 'node "C:/u/.claude/plugins/cache/antibody/antibody/0.7.0/bin/antibody.mjs" apply 2026-11-05 2', { tool: 'PowerShell', command: 'antibody apply 2026-11-05 2' }],
      pass: ['antibody apply', 'antibody apply 2026-11-05 2 --dry-run', 'antibody guard port local.x r.json'],
    },
  },
  {
    id: 'core.stdin-hang',
    tools: ['Bash'],
    action: 'deny',
    message: '',
    check(ctx) {
      const hit = stdinHang(ctx);
      if (!hit) return null;
      return {
        action: 'deny',
        message: `${hit.why}, so it would wait for input that never comes and the call would hang until someone kills it. Name the file to read (or \`-r\` for a directory). If reading nothing is really what you want, add \`< /dev/null\`.`,
      };
    },
    cases: {
      fire: ['grep -n foo', 'grep -e foo -e bar', 'grep -efoo', 'grep -ie foo', 'grep -n foo # explain', 'echo "a\nb" | sort -u; grep x', 'sort -u', 'cd src && grep TODO', 'tr a-z A-Z', 'jq .name', "sed 's/a/b/'"],
      pass: [
        'grep -n foo src/a.ts', 'grep -rn foo', 'grep -rn foo .', 'git log | grep foo', 'grep foo < f.txt', 'cat a.txt',
        "grep -e foo -e bar file", 'grep -efoo file.txt', 'grep -ffile.txt input.txt', "sed -es/a/b/ file", 'grep -inA3 foo file','jq -n "1+1"', "sed -n '1,5p' file.ts", 'echo $((1 << 2))', 'grep --version',
        'while read l; do grep x; done < list.txt', 'sort -k 2 file.txt', 'head -n 5 a.log', 'wc -l *.ts', 'jq --arg a b .x f.json',
        "grep -c x <<< 'here'", "cat <<'EOF' | grep x\nhi\nEOF",
      ],
    },
  },
  {
    // Up to 2026-12-06, 58 of the 76 logged core.stdin-hang refusals were this prefix before real
    // work. It reads stdin and writes nowhere, so dropping it is the whole fix; the refusal only cost
    // a retry. Alone, or before `||` or a pipe, it is left to core.stdin-hang.
    id: 'core.stdin-ritual',
    tools: ['Bash'],
    action: 'rewrite',
    message: '`cat > /dev/null` first reads stdin and would hang, and does nothing else, so antibody dropped it; leave it out.',
    check(ctx) {
      for (const st of ctx.stages) {
        if (st.name !== 'cat' || st.words.length !== 1 || st.next || st.prev) continue;
        if (!st.redirects.length || st.redirects.some((r) => r.op.startsWith('<') || !(r.target === '/dev/null' || /^&?\d*$/.test(r.target)))) continue;
        if (!st.redirects.some((r) => r.op.startsWith('>') && r.target === '/dev/null' && (r.fd === '' || r.fd === '1'))) continue;
        let before = ctx.command.slice(0, st.start);
        if (before.trim() && !/(;|&&|\n)\s*$/.test(before)) continue;
        // The only command of a loop, `if` or group body: dropping it leaves a syntax error.
        if (/(\b(do|then|else)|[{(])\s*$/.test(before)) continue;
        const sep = ctx.command.slice(st.end).match(/^[ \t]*(;|&&|\n)\s*/);
        if (!sep) continue;
        const rest = ctx.command.slice(st.end + sep[0].length);
        if (!rest.trim() || /^(done|fi|esac|elif|else|[})])\b/.test(rest)) continue;
        // `A && cat > /dev/null; B` ran B whatever A did, so it becomes `A; B`, not `A && B`.
        if (/&&\s*$/.test(before) && sep[1] !== '&&') before = before.replace(/\s*&&\s*$/, sep[1] === ';' ? '; ' : '\n');
        return { action: 'rewrite', message: this.message, command: before + rest };
      }
      return null;
    },
    cases: {
      fire: [
        { command: 'cat > /dev/null; grep -n foo a.ts', to: 'grep -n foo a.ts' },
        { command: 'cat > /dev/null && true', to: 'true' },
        { command: 'cd src && cat > /dev/null; sed -n 1,5p a.ts', to: 'cd src; sed -n 1,5p a.ts' },
        { command: 'cd src && cat > /dev/null && sed -n 1,5p a.ts', to: 'cd src && sed -n 1,5p a.ts' },
        { command: 'false && cat > /dev/null\nls', to: 'false\nls' },
        { command: 'S=x; cat >> /dev/null 2>&1; ls "$S"', to: 'S=x; ls "$S"' },
      ],
      pass: ['cat > /dev/null', 'cat > /dev/null || true', 'cat > /dev/null | grep x', 'cat a.txt > /dev/null; ls', 'cat > out.txt; ls', 'cat < f > /dev/null; ls', "cat > /dev/null <<'X'\nX\nls", 'echo x | cat > /dev/null; ls',
        'for f in a b\ndo\ncat > /dev/null\ndone', 'if true; then\ncat > /dev/null\nfi', '{ cat > /dev/null; }'],
    },
  },
  {
    // Shipped in shadow: an unquoted variable as the only file is usually fine, so this rule has to
    // prove itself on real traffic before it acts.
    id: 'core.stdin-hang-empty-var',
    tools: ['Bash'],
    action: 'rewrite',
    state: 'shadow',
    message: 'If the variable is empty this command waits on stdin forever; `< /dev/null` makes it end instead.',
    check(ctx) {
      const hit = stdinHang(ctx, { emptyVars: true });
      if (!hit) return null;
      const st = hit.st;
      const w = st.words[0];
      const command = ctx.command.slice(0, w.end) + ' < /dev/null' + ctx.command.slice(w.end);
      return { action: 'rewrite', message: this.message, command };
    },
    cases: {
      fire: [{ command: 'grep -n foo $FILES', to: 'grep < /dev/null -n foo $FILES' }, { command: 'X=1; grep -n foo $FILES', to: 'X=1; grep < /dev/null -n foo $FILES' },
        { command: 'F=$(git diff --name-only); grep foo $F', to: 'F=$(git diff --name-only); grep < /dev/null foo $F' }, 'F=; grep foo $F', 'F=a.txt make; grep foo $F'],
      pass: [
        'grep -n foo "$FILE"', 'grep foo a.txt', 'F=a.txt; grep x $F', 'export F=a.txt && grep x $F', 'f() { grep x $1; }; f a.txt',
        'for f in *.ts; do wc -l $f; done', 'ls | while read -r f; do grep -c x $f; done', 'S="C:/tmp/x"; sort ${S}', 'F=a.txt; grep foo $F $G',
      ],
    },
  },
];

export { stdinHang, operands, flagValue, hasFlag, writesTo, norm, tildeOf };
