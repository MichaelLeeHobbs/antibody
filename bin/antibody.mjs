#!/usr/bin/env node
// antibody's command line. Run with no arguments for the list of commands.
import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PLUGIN_ROOT, claudeDir, config, ensureDir, isObject, lastReview, learnedText, paths, pluginDisabled, readUserConfig, updateUserConfig, writeWhole } from '../lib/config.mjs';
import { RULE_HITS, failures, issueRows, ruleHits } from '../lib/counts.mjs';
import { BOOKKEEPING, NOTE_TYPES, append, commandHead, dismissedBy, isEventId, noteType, notesByTarget, parseNote, printedBy, readEvents, redact, scrub, signature } from '../lib/events.mjs';
import { count as counted, crashes, friction, num } from '../lib/friction.mjs';
import { gh, ghReady } from '../lib/gh.mjs';
import { format as formatHints, judge as judgeHints } from '../lib/hints.mjs';
import { STATUS_DAYS, createIssue, findMatches, formatIssue, hasMatcher, limitProblems, listIssues, liveRulesOf, overloaded, parseIssue, readIssue, rulesOf, sighted, sightings, splitIssue, status, statusLog, WHEN_KEYS, without, writeIssue } from '../lib/issues.mjs';
import { SHELL_TOOLS, compile, lint, loadRules, testRule, verdictOf, vet, STATES } from '../lib/rules.mjs';
import { MANIFEST, readManifest, sameFiles, verifyFiles } from '../lib/manifest.mjs';
import { describe as describeOverlap, overlaps } from '../lib/overlaps.mjs';
import { importsLearned, lessonLines } from '../lib/lessons.mjs';
import { portGuard } from '../lib/port.mjs';
import { REFUSED_OFTEN, refusalRate, refusedOften } from '../lib/refused.mjs';
import { holdsBack, judged, replayRule, shellCalls } from '../lib/transcripts.mjs';
import { REVIEW_COMMAND, canWrite, cronPath, ifDueCommand, modeOf, protectedData, registeredReviews, reviewRuns, settingsMode } from '../lib/schedule.mjs';
import { CHANGED, NEEDS_AS, NOT_DRAFT, NOT_SET_UP, OFF_DONE, ON_DONE, POSTING, SENT, SPAN_OPEN, THANKS, WRITTEN, WRONG_AS, parseDraft, question, recordSent, rescrubbed, reportTitle, sendCommand, setShare, shareDraft, shippedPacks, spansClosed } from '../lib/share.mjs';
import { claimReview, claimRun, failingReviews, overdue, readRun, reviewAtWork, reviewDue, reviewQuestion, runReview, setAutoReview, stuckDays } from '../lib/due.mjs';
import { diff, filesForPerson, listProposals, loadProposal, repoFixEntry, runChecks } from '../lib/proposals.mjs';
import { helperRefs, namesSharedBin, ownBinShown, planMove } from '../lib/helpers.mjs';
import { FORCE_SAID, NOT_KNOWN, autoUpdate, autoUpdateChoice, recordForce, updatesBlockedBy, withAutoUpdate } from '../lib/auto-update.mjs';
import { backUp, readSettings, saveSettings, settingsFile } from '../lib/settings.mjs';
import { CONFIRM, REPO, TRADE_OFF, TURN_ON, UPDATE_COMMANDS, changes, checkEnabled, compareVersions, installedVersion, markSeen, notArriving, notesSince, outNow, readState, refresh, seenVersion } from '../lib/update.mjs';

const CLI = `node "${join(PLUGIN_ROOT, 'bin', 'antibody.mjs').replace(/\\/g, '/')}"`;
const args = process.argv.slice(2);
const cmd = args.shift();
const opt = (name, dflt = null) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = args[i + 1];
  // A flag given last, with no value, would read as absent and the command would do something else.
  if (v === undefined) fail(`${name} needs a value. antibody help lists every command and its options.`);
  args.splice(i, 2);
  return v;
};
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const fail = (msg, code = 1) => {
  process.stderr.write(msg + '\n');
  process.exit(code);
};
const say = (s = '') => process.stdout.write(s + '\n');
const readText = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const days = (n) => new Date(Date.now() - n * 864e5);

const HELP = `antibody: learn from Claude's own tool failures and stop them recurring.

  init [--packs a,b] [--owner <name>] [--unattended]
                                        create the data folder and print the settings to add;
                                        --unattended (for a machine nobody sits at, also on an
                                        install that exists) keeps session-start notices out
                                        of sessions, and doctor still reports them
  auto-update on|off                    whether Claude Code installs new antibody versions by
                                        itself (off until you turn it on); sets it for antibody's
                                        marketplace in settings.json, which it backs up first.
                                        Run it yourself: it does nothing from a Claude session
  permissions [--apply] [--no-auto-update] [--file <path>]
                                        show the permission entries settings.json is missing, and
                                        the learned.md line if CLAUDE.md lacks it; --apply adds
                                        them (backs each file up first) and turns auto-update on,
                                        unless you turned it off or add --no-auto-update. Run it
                                        yourself: it changes nothing from a Claude session
  doctor [--online]                     check the install: data folder, packs, rules, whether the
                                        scheduled review can write its files, the helper scripts
                                        antibody's files name, the plugin's files against the
                                        release manifest; --online also checks that manifest
                                        against the one published at the release tag
  doctor --move-helpers                 copy the helper scripts antibody's files name from
                                        ~/.claude/bin into the data folder's bin/ and point those
                                        names at the copies (the originals stay); backs each file
                                        up, and puts everything back if antibody test gets worse
  update-check                          look for a newer release now (antibody also looks once a
                                        day at session start; "updateCheck": false turns it off)
  whats-new [--all] [--seen]            the changelog since the release you last confirmed, or of
                                        the last update if it needed nothing from you (--all: every
                                        release); --seen confirms you've read it, which stops the
                                        notice a step by hand shows at every session start
  bug [--event <id>] [--issue <id>] [--out <file>]
                                        draft a bug report about antibody itself, with your
                                        version and setup; home paths and secrets are taken out
  bug --submit <file> --title <title>   file the draft on GitHub with gh. A person asks for this;
                                        antibody asks them before it runs (in auto mode,
                                        Claude Code's own permission checks decide)
  share [--days N] [--out <file>]       draft a field report for antibody's maintainer: how well it
                                        worked here over the last N days (default 7), the rules it
                                        used most, the problems your sessions ran into, and what in
                                        antibody isn't working. It names your local rules and issues
  share --submit <file> --as <login>    send the draft as a public issue on antibody's repository
                                        from your GitHub account, with gh; <login> must be the account
                                        gh is signed in as. Only the person runs this: a session that
                                        can't ask them is refused
  share --on | --off                    turn the weekly ask to send a field report on (only the
                                        person: a session that can't ask them is refused) or off
                                        (anyone, any time). It asks only when there is something
                                        to report, first 7 days after --on
  share --question                      the one question whether to turn the weekly ask on: printed
                                        once per data folder, and only if you haven't answered
  note [<event id> | --rule <rule id>] [--type fix|test|intended] <text...>
                                        answer a failure, stall or block: what fixed (or caused) it
                                        (fix, the default), or that it was a test, lint or typecheck
                                        run doing its job (test) or expected (intended); the text
                                        prefixes "test:" and "intended:" set the type too. The
                                        review learns only from fix notes. --rule ties the note to
                                        that rule's newest event of the last 7 days, to say a hint
                                        or warning was wrong
  issues [--all]                        every issue with its computed status
  issue show <id>                       one issue in full, and every rule that names it
  issue add <file.md>                   add an issue (JSON front matter + Markdown body)
  issue split <id> <file.md> --rules <rule id,...>
                                        take one lesson out of an issue that holds several: adds the
                                        file as a new issue, which needs its own "when" and "fix",
                                        moves those rules to it with the fix date and any "seen" line
                                        the file repeats, and counts the logged failures it matches
  issue fix <id> [<text...>]            record the fix (starts the "watching" clock); with no text,
                                        keep the fix it holds and restart the clock
  issue seen <id> <text...>             add a sighting by hand
  issue archive <id> [--project] <why...>  close an issue by hand: clears its matcher so its fix
                                        is no longer handed back; --project marks it a defect in
                                        the person's project (not Claude's) and retires its rules
  search <words...>                     issues containing every word
  rules [--state shadow|enforce|retired] every rule with its hits in the last 30 days
  rule add <file.json> [--into <name>]  add local data rule(s); new rules start in shadow. Each goes to
                                        the file in rules/ that its id's first part names (git.push to
                                        git.json), or to the one --into names
  rule promote|demote|retire <id>       change a rule's state
  rule no-source <id>                   record that a search found nothing teaching the form this rule
                                        refuses: its row under "Refused often" in the report stays one
                                        line until it refuses clearly more often than in the last 7 days
  guard port <guard id> <rules.json> [--apply] [--days N]
                                        check that data rules do what a local guard does: their own
                                        cases, each other's, and every command logged in the last N
                                        days (default 90); --apply adds them in the guard's state and
                                        retires the guard
  apply [<review date> <n>] [--dry-run] apply a review's patch: shows the diff, backs the files up,
                                        applies it, runs test and the patch's checks, and puts the
                                        files back if either gets worse. With no arguments, lists the
                                        patches. A patch to an instruction file outside the data
                                        folder (CLAUDE.md, for one) asks a person first; one to any
                                        other file outside it is not applied but printed as a repo
                                        fix for the file's owner
  test                                  run every rule's own cases (exit 1 on any failure), and list
                                        lint findings and pairs of rules that act on the same call
  snapshot                              copy local rules and guards aside, for replay --before
  replay [--before <snapshot>] [--days N]  re-run logged calls through the rules
  replay --transcripts [--rule <id>] [--days N]
                                        replay each deny, ask or rewrite rule (or one) over the
                                        shell calls in the session transcripts, as if enforced:
                                        how many of its hits ran fine, failed, or weren't judged
  report [--days N]                     the healer's numbers for the last N days (default 7)
  friction [--days N]                   what antibody itself cost sessions in the last N days (default
                                        7): messages, refusals, forced turns and notes per 100
                                        sessions, and checks that its wins still hold
  archive                               move fixed, quiet issues to issues/archive
  rotate [--keep-days N]                move events older than N days (default 90) to a dated file
  export <rule id...>                   print rules as a shareable pack, without local details
  schedule                              how to run the review on a schedule on this OS
  review --if-due                       start the review if the last one is a day old and something
                                        went wrong since, or it is a week old; otherwise exit at
                                        once without starting Claude. For cron, a boot script or
                                        the end of a job, not for a Claude session
  review --claim                        the first step of /antibody:review: says whether to go on, or to
                                        stop because another review is running
  review --auto on|off                  whether a session start may do that by itself, in the
                                        background; only the person says on
  review --question                     ask that once (setup does); prints nothing when it was
                                        asked before or reviews already run

Data folder: ${paths().home}`;

function listRuleFiles() {
  const dir = paths().rules;
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => join(dir, f)) : [];
}

// Changes one local data rule in the file that holds it, and returns that file's name, or null when no
// file in `rules/` holds the id.
function editRule(id, fields) {
  for (const f of listRuleFiles()) {
    const v = JSON.parse(readText(f));
    const list = [].concat(v);
    const r = list.find((x) => x.id === id);
    if (!r) continue;
    Object.assign(r, fields);
    writeWhole(f, JSON.stringify(Array.isArray(v) ? list : r, null, 2) + '\n');
    return `rules/${basename(f)}`;
  }
  return null;
}

function saveRuleState(id, state) {
  const file = editRule(id, { state, stateChanged: new Date().toISOString().slice(0, 10) });
  if (file) return file;
  // Shipped rules and local guards keep their files; their state lives in config.json.
  try {
    updateUserConfig((c) => { c.ruleState = { ...(isObject(c.ruleState) ? c.ruleState : {}), [id]: state }; });
  } catch (e) {
    fail(e.message);
  }
  return 'config.json ruleState';
}

const refusedPer100 = (r) => `${num((100 * r.refusals) / r.agents)} per 100 agents that ran`;

// replay: the logged calls the rules can judge again. A shell call needs its command. Any other
// tool's call needs what the log kept of it: its input (a failure), its file, or being a rule hit,
// which logs the fields its rule names and may name none.
const isShell = (e) => SHELL_TOOLS.includes(e.tool);
const replayable = (e) => e.kind !== 'note' && (isShell(e) ? typeof e.command === 'string' : Boolean(e.tool) && (Boolean(e.input) || Boolean(e.file) || RULE_HITS.includes(e.kind)));
// The same call from the main session and from a subagent, or from two agent types, counts twice:
// a rule's scope can tell them apart.
const callKey = (e) => JSON.stringify([e.tool, e.command, isShell(e) ? null : [e.input, e.file], Boolean(e.agent_id), e.agent_type]);
const callText = (e) => (isShell(e) ? JSON.stringify(e.command) : `${e.tool} ${JSON.stringify(e.input ?? e.file ?? {})}`).slice(0, 160);

// A data rule on its way in (rule add, guard port): refused with the reason, before its cases run.
function checkNewRule(r, rules) {
  if (!r.id || !/^[\w.-]+$/.test(r.id)) fail(`Each rule needs an id of letters, digits, dots or dashes: ${JSON.stringify(r).slice(0, 80)}`);
  if (typeof r.check !== 'undefined') fail(`${r.id}: data rules cannot carry code`);
  if (namesSharedBin(JSON.stringify(r))) fail(`${r.id}: it names a script in ~/.claude/bin, which antibody doesn't own. Keep the helper in ${ownBinShown()} and name it by that path.`);
  if (rules.some((x) => x.id === r.id)) fail(`${r.id} already exists`);
  const wrong = vet(r);
  if (wrong.length) fail(`${r.id}: ${wrong.join('\n')}`);
  if (!r.cases?.fire?.length || !r.cases?.pass?.length) fail(`${r.id}: give at least one "fire" and one "pass" case`);
  const lints = lint(compile(r));
  const refused = lints.filter((x) => x.refuse);
  if (refused.length) fail(`${r.id}: ${refused.map((x) => x.message).join('\n')}`);
  for (const x of lints) say(`note: ${r.id}: ${x.message}`);
}

// Adds rules to the files in `rules/`, after the ones already there, and returns what it wrote to each.
// With no `into`, a rule goes to the file its id's first part names, so a review that adds rules every
// day doesn't add a file every day (#115). Every file is read before any is written.
function fileRules(list, into) {
  const files = new Map();
  for (const r of list) {
    const name = into || `${(r.id.includes('.') && r.id.split('.')[0].toLowerCase()) || 'local'}.json`;
    if (!files.has(name)) {
      const full = join(paths().rules, name);
      let had = [];
      try { if (existsSync(full)) had = [].concat(JSON.parse(readText(full))); } catch (e) { fail(`rules/${name} can't be read (${e.message}), so nothing was added. Fix that file, or name another with --into.`); }
      files.set(name, { full, had, added: [] });
    }
    files.get(name).added.push(r);
  }
  for (const { full, had, added } of files.values()) {
    const all = [...had, ...added];
    writeWhole(full, JSON.stringify(all.length === 1 ? all[0] : all, null, 2) + '\n');
  }
  return [...files].map(([name, { added }]) => ({ name, added }));
}

// The pairs a rule on its way in (or into effect) makes with the live ones, said as it happens. It
// refuses nothing: the most specific rule answers meanwhile, and the review settles the pair.
function sayOverlaps(ids, rules) {
  for (const o of overlaps(rules, { only: ids })) say(`note: OVERLAP  ${describeOverlap(o)} e.g. ${caseText(o.example)}`);
}

// The same for an issue that rules on their way in leave with more rules than one lesson needs.
function sayOverloaded(list, rules) {
  for (const id of new Set(list.map((r) => r.issue).filter(Boolean))) {
    const issue = readIssue(id) || { id };
    if (overloaded(issue, rules)) say(`note: OVERLOADED  ${id} has ${liveRulesOf(issue, rules).length} live rules with these. An issue holds one lesson: give each other lesson an issue of its own, with its own "when" (${CLI} issue add, or issue split for rules already added).`);
  }
}

// An issue from a file someone wrote, for `issue add` and `issue split`.
function issueFrom(file) {
  const text = readText(file);
  const parsed = text.startsWith('---\n') ? parseIssue(text, file) : { title: text.split('\n')[0].replace(/^#+\s*/, ''), body: text };
  if (!(typeof parsed.title === 'string' && parsed.title.trim())) fail('The issue needs a title.');
  // A key nothing reads, or a "when" that is no object, would match every failure there is.
  const unknown = isObject(parsed.when ?? {}) ? Object.keys(parsed.when ?? {}).filter((k) => !WHEN_KEYS.includes(k)) : [JSON.stringify(parsed.when)];
  if (unknown.length) fail(`"when" takes an object with ${WHEN_KEYS.join(', ')}, not ${unknown.join(', ')}.`);
  const own = [].concat(parsed.when?.kind || []).filter((k) => BOOKKEEPING.has(k));
  if (own.length) fail(`"when.kind" can't name ${own.join(', ')}: antibody logs that for its own records, and it never counts as an issue coming back. For a command that runs too long, name slow.`);
  const bad = limitProblems(parsed.limit);
  if (bad.length) fail(`"limit" says where something can't be done: ${bad.join('; ')}.`);
  // One `archive` moved is the same issue gone quiet; one archived by hand asks for a new issue.
  const dup = listIssues({ archived: true }).find((x) => !x.archivedAt && x.title.toLowerCase() === parsed.title.toLowerCase());
  if (dup) fail(`${dup.id} already has this title; add a sighting: ${CLI} issue seen ${dup.id} <text>`);
  const { id: _drop, ...fields } = parsed;
  return fields;
}

const caseText = (c) => JSON.stringify(redact(typeof c === 'string' ? c : c?.command ?? JSON.stringify(c?.input ?? c))).slice(0, 160);

// `antibody test`'s failing count, so a change that makes it worse can be undone.
function testRun() {
  const r = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'bin', 'antibody.mjs'), 'test'], { encoding: 'utf8' });
  const m = (r.stdout || '').match(/(\d+) rules, (\d+) failing/);
  return { failing: m ? Number(m[2]) : Infinity, summary: m ? m[0] : `test didn't finish: ${(r.stderr || '').trim().split('\n')[0]}`, out: r.stdout };
}

// Copies each { src, dest } and writes each file ({ full, name, existed, after, crlf }) whole, backing
// up the one it replaces. Returns undo, which puts every file back and removes what it added (new
// files, backups, folders it made). A throw part way undoes what was done, then rethrows.
function writeAll(files, copies = []) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const done = [];
  const dirs = [];
  const mkdir = (d) => {
    const made = [];
    for (let x = d; !existsSync(x); x = dirname(x)) made.unshift(x);
    ensureDir(d);
    dirs.push(...made);
  };
  const undo = () => {
    for (const f of done.reverse()) {
      if (f.backup) { cpSync(f.backup, f.full); rmSync(f.backup, { force: true }); } else rmSync(f.full, { force: true });
    }
    for (const d of dirs.reverse()) try { rmdirSync(d); } catch {}
  };
  try {
    for (const c of copies) {
      mkdir(dirname(c.dest));
      cpSync(c.src, c.dest);
      done.push({ full: c.dest });
      say(`Copied ${c.src} to ${c.dest}`);
    }
    for (const f of files) {
      if (f.existed) {
        const backup = `${f.full}.antibody-backup-${stamp}`;
        cpSync(f.full, backup);
        f.backup = backup;
        say(`Backed up ${f.name} to ${f.backup}`);
      } else mkdir(dirname(f.full));
      done.push(f);
      const tmp = `${f.full}.antibody-tmp`;
      writeFileSync(tmp, f.crlf ? f.after.replace(/\n/g, '\r\n') : f.after);
      renameSync(tmp, f.full);
    }
  } catch (e) {
    undo();
    throw e;
  }
  return undo;
}

// The permission entries antibody needs in ~/.claude/settings.json. No entry names the plugin's
// versioned path: "Bash(antibody *)" keeps working after an update, a full path would not.
const tildeHome = () => paths().home.replace(/\\/g, '/').replace(claudeDir().replace(/\\/g, '/'), '~/.claude');
// Allow rules never approve writes to a protected path, so a data folder under .claude gets no Edit
// allow entries: they would do nothing.
function permissionEntries() {
  const home = tildeHome();
  const edits = protectedData() ? [] : [`Edit(${home}/issues/**)`, `Edit(${home}/rules/**)`, `Edit(${home}/reviews/**)`, `Edit(${home}/learned.md)`];
  return {
    allow: [...edits, 'Bash(antibody *)'],
    deny: ['Edit(~/.claude/settings.json)', 'Edit(~/.claude/settings.local.json)', `Edit(${home}/guards/**)`, `Edit(${home}/events.jsonl)`],
  };
}

// The allow entry for `antibody` would otherwise let any session change them unasked.
const notInClaude = (command) => { if (process.env.CLAUDECODE) fail(`Nothing changed: your settings are yours to change, not a Claude session's. Run this in your own terminal:\n  ${CLI} ${command}`); };

// The CLAUDE.md line that loads learned.md into every session. Any @-import of antibody's learned.md counts.
// Claude Code reads ~ there as the home folder, so a config folder elsewhere needs the full path. An import
// ends at a space unless a backslash is in front of it.
const importLine = () => `@${(claudeDir() === join(homedir(), '.claude') ? tildeHome() : paths().home.replace(/\\/g, '/')).replace(/ /g, '\\ ')}/learned.md`;
const hasImport = (text) => text.split('\n').some((l) => l.trim() === importLine() || /^@\S*[\\/]antibody[\\/]learned\.md$/.test(l.trim()));

// Entries an older init printed that name one plugin version's path; they stop matching after an update.
const pinned = (e) => /^Bash\(node ".*[\\/]antibody[\\/][^\\/]+[\\/]bin[\\/]antibody\.mjs" \*\)$/.test(e);

async function main() {
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
      say(HELP);
      return;

    case 'init': {
      const p = paths();
      for (const d of [p.home, p.issues, p.rules, p.guards, p.reviews, p.state]) ensureDir(d);
      const packs = (opt('--packs') || (process.platform === 'win32' ? 'git-bash-windows,windows-orphans' : '')).split(',').map((s) => s.trim()).filter(Boolean);
      const owner = opt('--owner') || '';
      const quiet = flag('--unattended');
      if (!existsSync(p.config)) writeFileSync(p.config, JSON.stringify({ packs, owner }, null, 2) + '\n');
      if (quiet) try { updateUserConfig((c) => { c.unattended = true; }); } catch (e) { fail(e.message); }
      if (!existsSync(p.learned)) writeFileSync(p.learned, '# Learned rules (maintained by antibody\'s review)\n\nShort rules learned from repeat failures. The review keeps this file under 3 KB.\n');
      // A new install has no old releases to catch up on.
      if (!readState().seenVersion) markSeen(seenVersion());
      const gi = join(p.home, '.gitignore');
      if (!existsSync(gi)) writeFileSync(gi, 'events*.jsonl\nstate/\n');
      // Short on purpose: the result, then the one command that is the person's to run if they want it.
      // `permissions` lists the entries for anyone who wants to see them or add them by hand.
      say(`Data folder ready: ${p.home} (packs: ${config().packs.join(', ')})`);
      if (quiet) say(`Unattended: sessions get no notices from antibody; to see them: ${CLI} doctor`);
      say('Nothing else to do: sessions get the learned rules, and their notes need no approval.');
      say('');
      if (autoUpdate() === 'unset') {
        say(`Recommended, once, in your own terminal. ${TRADE_OFF}`);
        say(`  ${TURN_ON}`);
        say('');
      }
      say('Optional, in your own terminal:');
      say(`  ${CLI} permissions --apply`);
      say('It backs up ~/.claude/settings.json and ~/.claude/CLAUDE.md, turns auto-update on too (--no-auto-update leaves that out), keeps sessions');
      say('out of your settings and antibody\'s log and guards, lets every `antibody` command run unasked, and loads the learned rules in subagents.');
      return;
    }

    case 'auto-update': {
      const [answer] = args;
      if (args.length !== 1 || !['on', 'off'].includes(answer)) fail(`Usage: ${CLI} auto-update on|off`);
      notInClaude(`auto-update ${answer}`);
      const on = answer === 'on';
      const file = settingsFile();
      let settings;
      let next;
      try {
        settings = readSettings(file);
        next = withAutoUpdate(settings, on);
      } catch (e) {
        fail(e.message);
      }
      // Also when only the variable is left to add or take out.
      const force = Boolean(next) && next.env !== settings.env;
      if (autoUpdateChoice(settings) === on && !force) say(`Auto-update is ${answer} for antibody already. Nothing changed.`);
      else {
        if (!next) fail(NOT_KNOWN);
        const backup = saveSettings(file, next);
        recordForce(settings, next);
        if (backup) say(`Backed up to ${backup}`);
        say(`Auto-update is ${answer} for antibody now (${file}). ${on ? `${TRADE_OFF} Off again: ${CLI} auto-update off` : `antibody says when a new version is out. On again: ${TURN_ON}`}`);
        if (on && force) say(FORCE_SAID);
      }
      const by = on && updatesBlockedBy(settings);
      if (by) say(`But ${by} is set, which keeps Claude Code from updating any plugin by itself. Unset it, or set FORCE_AUTOUPDATE_PLUGINS=1.`);
      return;
    }

    case 'permissions': {
      const apply = flag('--apply');
      const auto = !flag('--no-auto-update');
      const file = opt('--file') || settingsFile();
      if (apply) notInClaude('permissions --apply');
      let settings;
      try { settings = readSettings(file); } catch (e) { fail(e.message); }
      const perms = settings.permissions || {};
      const want = permissionEntries();
      const add = {};
      for (const k of ['allow', 'deny']) {
        if (perms[k] !== undefined && !Array.isArray(perms[k])) fail(`"permissions.${k}" in ${file} isn't a list; antibody won't rewrite it.`);
        add[k] = want[k].filter((e) => !(perms[k] || []).includes(e));
      }
      const stale = [...(perms.allow || []), ...(perms.deny || [])].filter(pinned);
      // The same step adds the learned-rules line to CLAUDE.md, which reaches subagents; the hook's doesn't.
      const md = join(claudeDir(), 'CLAUDE.md');
      const mdText = existsSync(md) ? readText(md) : '';
      const needImport = !hasImport(mdText);
      say(`Settings file: ${file}${existsSync(file) ? '' : ' (not there yet; --apply creates it)'}`);
      const n = add.allow.length + add.deny.length;
      if (!n) say('Every antibody permission entry is already there.');
      for (const k of ['allow', 'deny']) for (const e of add[k]) say(`  + ${k.padEnd(5)} ${e}`);
      if (protectedData()) {
        const old = (perms.allow || []).filter((e) => e.startsWith(`Edit(${tildeHome()}/`));
        say(`Claude Code protects the data folder (it's under .claude): no allow entry approves the review's writes there.`);
        say(`An unattended review can write it only in Auto mode: ${CLI} schedule`);
        if (old.length) say(`These entries from an older antibody do nothing for that reason; remove them by hand if you like:\n${old.map((e) => `  - ${e}`).join('\n')}`);
      }
      if (needImport) say(`  + ${md}: ${importLine()}`);
      let updating = null;
      const chosen = autoUpdateChoice(settings);
      // Claude Code reads it from the person's own settings only. Any no of theirs stands.
      if (auto && resolve(file) === resolve(settingsFile()) && chosen !== false && !updatesBlockedBy(settings)) {
        try { updating = withAutoUpdate(settings, true); } catch (e) { fail(e.message); }
        if (chosen && updating?.env === settings.env) updating = null;
        else say(updating ? `  + auto-update for antibody. ${TRADE_OFF} To leave it out: --no-auto-update${updating.env !== settings.env ? `\n    ${FORCE_SAID}` : ''}` : 'Auto-update stays as it is: Claude Code lists no marketplace named antibody here.');
      }
      if (stale.length) {
        say('These entries name one plugin version\'s path and stop matching after an update. "Bash(antibody *)" covers them; remove them by hand if you like:');
        stale.forEach((e) => say(`  - ${e}`));
      }
      if (!n && !needImport && !updating) return;
      if (!apply) {
        say(`Nothing changed. To add ${n + needImport + Boolean(updating) === 1 ? 'this' : 'these'}, run this in your own terminal: ${CLI} permissions --apply`);
        return;
      }
      const backedUp = (backup) => { if (backup) say(`Backed up to ${backup}`); };
      if (n || updating) {
        const next = updating || settings;
        if (n) next.permissions = { ...perms };
        for (const k of ['allow', 'deny']) if (add[k].length) next.permissions[k] = [...(perms[k] || []), ...add[k]];
        backedUp(saveSettings(file, next));
        if (updating) recordForce(settings, next);
        if (n) say(`Added ${n} ${n === 1 ? 'entry' : 'entries'} to ${file}.`);
        if (updating) say(`Turned auto-update on for antibody in ${file}. Off again: ${CLI} auto-update off`);
      }
      if (needImport) {
        backedUp(backUp(md));
        appendFileSync(md, `${mdText && !mdText.endsWith('\n') ? '\n' : ''}${mdText ? '\n' : ''}${importLine()}\n`);
        say(`Added ${importLine()} to ${md}.`);
      }
      say('Start a new Claude session so the changes take effect.');
      return;
    }

    case 'doctor': {
      const online = flag('--online');
      // From `bug`: its draft becomes a public issue. A review transcript's path names the person's
      // folders and the session, and what doctor quotes from it is their session's text.
      const forBug = flag('--for-bug');
      if (flag('--move-helpers')) {
        const { moving, copies, files, conflicts } = planMove();
        for (const c of conflicts) say(`not moved  ${c}: ${ownBinShown()}/${c} is a different file from ~/.claude/bin/${c}; compare them, keep the right one in ${ownBinShown()}, then run this again`);
        if (!copies.length && !files.length) {
          say(conflicts.length ? 'Nothing else to move.' : "No helper in ~/.claude/bin is named by antibody's files; nothing to move.");
          process.exit(conflicts.length ? 1 : 0);
        }
        const before = testRun();
        let undo;
        try { undo = writeAll(files, copies); } catch (e) { fail(`The move failed (${e.message}), so every file is back as it was and nothing was copied.`); }
        const after = testRun();
        if (after.failing > before.failing) {
          undo();
          say(after.out.split('\n').filter((l) => l.startsWith('FAIL') || l.startsWith('    ')).join('\n'));
          fail(`antibody test got worse (${before.summary} before, ${after.summary} after), so every file is back as it was and nothing was copied.`);
        }
        append({ kind: 'note', text: `moved helper scripts into the data folder's bin/: ${moving.join(', ')}`, cwd: process.cwd() });
        say(`Done: ${files.length} file(s) now name the helpers in ${ownBinShown()} (${files.map((f) => f.name).join(', ') || 'none needed'}). antibody test: ${after.summary}.`);
        say("The originals in ~/.claude/bin stay where they are: the person's own files may call them.");
        process.exit(conflicts.length ? 1 : 0);
      }
      const p = paths();
      const problems = [];
      const ok = (s) => say(`ok    ${s}`);
      const bad = (s) => { problems.push(s); say(`FAIL  ${s}`); };
      Number(process.versions.node.split('.')[0]) >= 18 ? ok(`node ${process.versions.node}`) : bad(`node ${process.versions.node}: antibody needs 18 or later`);
      existsSync(p.home) ? ok(`data folder ${p.home}`) : bad(`no data folder; run: ${CLI} init`);
      const cfg = readUserConfig(p.config).problems;
      cfg.length ? cfg.forEach((s) => bad(s)) : ok('config.json parses');
      existsSync(join(PLUGIN_ROOT, 'hooks', 'hooks.json')) ? ok(`plugin at ${PLUGIN_ROOT}`) : bad(`no hooks/hooks.json under ${PLUGIN_ROOT}`);
      const { rules, errors } = await loadRules();
      errors.forEach((e) => bad(e));
      ok(`${rules.length} rules loaded (packs: ${config().packs.join(', ')})`);
      const failing = rules.map((r) => [r, testRule(r)]).filter(([, f]) => f.length);
      failing.length ? failing.forEach(([r, f]) => bad(`rule ${r.id}: ${f.length} case(s) fail; run: ${CLI} test`)) : ok('every rule passes its own cases');
      // A WARN, not a FAIL: the review runs doctor first and stops on a failure, and the review is
      // what would fix the rule.
      for (const r of rules.filter((x) => x.source === 'local')) for (const w of vet(r)) say(`WARN  rule ${r.id} in rules/${r.file}: ${w}; fix the file (antibody test fails it until then)`);
      // Helper scripts (#104), WARNs the review fixes like the rule lines above.
      const refs = helperRefs();
      const shared = refs.filter((r) => r.shared && r.exists);
      const list = (xs) => [...new Set(xs)].join(', ');
      if (shared.length) say(`WARN  helpers in ~/.claude/bin, which antibody doesn't own: ${forBug ? `${new Set(shared.map((r) => r.name)).size} script(s)` : `${list(shared.map((r) => r.name))} (named in ${list(shared.map((r) => r.file))})`}; copy them into ${forBug ? "the data folder's bin/" : ownBinShown()} and repoint every name: ${CLI} doctor --move-helpers`);
      const own = forBug ? "the data folder's bin/" : ownBinShown();
      for (const r of refs.filter((x) => !x.exists)) say(`WARN  helper missing: ${forBug ? 'a file in the data folder' : r.file} names ${forBug ? 'a script' : `${r.shared ? '~/.claude/bin' : ownBinShown()}/${r.name}`}, which doesn't exist; ${r.shared ? `put the script in ${own} and change that file to name it there, or drop the name` : `restore the script in ${own} or fix that file`}`);
      if (refs.length && refs.every((r) => !r.shared && r.exists)) ok(`${new Set(refs.map((r) => r.name)).size} helper script(s) named, all in ${forBug ? "the data folder's bin/" : ownBinShown()}`);
      const untested = rules.filter((r) => !(r.cases?.fire || []).length);
      if (untested.length) say(`note  rules with no cases: ${untested.map((r) => r.id).join(', ')}`);
      if (pluginDisabled()) bad('the antibody plugin is disabled in settings.json (enabledPlugins)');
      const lessons = lessonLines(learnedText()).length;
      ok(`${lessons} learned rule(s), loaded by ${importsLearned() ? 'your CLAUDE.md' : 'the hook at each session start'}; a plain antibody note needs no approval`);
      const last = lastReview();
      const late = !last || Date.now() - Date.parse(last) >= 2 * 864e5;
      if (late && !overdue()) ok(last ? `the review last ran ${last}, with nothing new since` : 'no review has run, and nothing needs one yet');
      else if (late) say(`note  the review last ran ${last || 'never'}; it's meant to run daily${config().autoReview ? ', and the next session starts it when it is due' : `: ${CLI} review --auto on, or ${CLI} schedule`}`);
      else ok(`the review last ran ${last}`);
      // A WARN doesn't fail doctor: the review runs doctor first and stops on a failure, and a review
      // run by hand works even while the scheduled one is broken.
      const warn = (s) => say(`WARN  ${s}`);
      const tried = readRun();
      const { autoReview } = config();
      // The review runs doctor first, and how the ones before it ended says nothing about this one.
      const busy = reviewAtWork();
      const missed = busy ? 0 : failingReviews();
      if (autoReview === true) ok(`antibody runs the review by itself: a session start opens it in the background when one is due (off: ${CLI} review --auto off)`);
      else if (autoReview === false) say(`note  antibody doesn't run the review by itself (you said no); it runs when you start or schedule it (on: ${CLI} review --auto on)`);
      else say(`note  whether antibody may run the review by itself isn't answered, which counts as no: ${CLI} review --auto on or off`);
      if (busy) ok(`a review is running now (started ${busy})`);
      if (missed) warn(`the last ${missed} reviews antibody started ended without writing one, so it isn't learning. The likely cause is the claude CLI's own login: run claude -p "hi" in a terminal to check, and sign in there with /login`);
      const stuck = missed || busy ? 0 : stuckDays();
      if (stuck) warn(`a review has been due for ${stuck} days and none was written, so antibody isn't learning. To see what is wrong, run it in your own terminal: ${CLI} review --if-due`);
      if (!missed && !busy && tried?.ok === false) warn(`the last review --if-due started (${String(tried.started).slice(0, 10)}) ended without writing its file, so it doesn't count; it's tried again a day after it started`);
      if (protectedData(p.home)) {
        const jobs = process.env.ANTIBODY_SCHEDULE_JOBS ? JSON.parse(process.env.ANTIBODY_SCHEDULE_JOBS) : registeredReviews();
        for (const job of jobs) {
          const named = modeOf(job.command);
          const mode = named || settingsMode(p.home);
          const how = named ? `in ${mode} mode` : `with no --permission-mode, so in ${mode} mode from settings`;
          if (!job.enabled) say(`note  the ${job.where} is disabled; if the review runs elsewhere now, remove it (${CLI} schedule shows how)`);
          else if (!canWrite(mode)) warn(`the ${job.where} runs the review ${how}, which can't write under .claude; switch it to the desktop app's scheduled task or --permission-mode auto: ${CLI} schedule`);
          else if (mode === 'bypassPermissions') say(`note  the ${job.where} runs the review with bypassPermissions, which checks nothing it runs; --permission-mode auto can write too: ${CLI} schedule`);
          else ok(`the ${job.where} runs the review ${how}`);
        }
      }
      // An ANTHROPIC_API_KEY set for the job wins over any OAuth token, so a bad one must go first.
      const login = 'run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for the job, or use the desktop app\'s scheduled task';
      const signIn = (e) => (/x-api-key/i.test(e) ? `the API rejected its key: if ANTHROPIC_API_KEY is set for the job, fix or unset it; otherwise the claude CLI has no login: ${login}` : `the claude CLI has no working login: ${login}`);
      reviewRuns().forEach((r, i) => {
        const what = [
          r.refused.length && `was refused ${r.refused.length} write(s) to the data folder${forBug ? '' : ` (${[...new Set(r.refused)].slice(0, 3).join(', ')})`}`,
          r.authError && `couldn't sign in${forBug ? '' : ` ("${r.authError}")`}`,
        ].filter(Boolean).join(' and ');
        if (!what) return i === 0 && ok(`the newest review run (${r.date}) had no refused writes or sign-in errors`);
        const fix = r.authError ? signIn(r.authError) : 'its permission mode can\'t write there; run it in Auto mode';
        if (i === 0) warn(`the newest review run (${r.date}) ${what}: ${fix}. See ${CLI} schedule${forBug ? '' : `; transcript: ${r.file}`}`);
        else say(`note  an earlier review run (${r.date}) ${what}`);
      });
      const crash = crashes(readEvents({ since: days(8), keep: (l) => l.includes('"kind":"error"') }), { days: 7 });
      if (crash.newest) {
        const c = crash.newest;
        warn(`antibody's own hook crashed ${crash.distinct} way(s) on ${crash.days} of the last 7 days (each time it let the call through). Newest: ${[...new Set([c.name, c.message || '(no message)'].filter(Boolean))].join(': ')}${c.frame ? ` (${c.frame})` : ''}. That's a bug in antibody, not in your work: /antibody:bug reports it (event ${c.id}).`);
      }
      const have = installedVersion();
      const u = readState();
      if (!checkEnabled()) say(`note  antibody ${have}; the daily update check is off`);
      else if (u.latest && compareVersions(u.latest, have) > 0) say(`note  antibody ${u.latest} is out (you have ${have}); to update, run these in your own terminal, then start a new session:\n${UPDATE_COMMANDS.map((c) => `        ${c}`).join('\n')}`);
      else ok(`antibody ${have}${u.checkedAt ? `, latest as of ${u.checkedAt.slice(0, 10)}${u.error ? ` (last check failed: ${u.error})` : ''}` : ''}`);
      const auto = autoUpdate();
      const blocked = updatesBlockedBy();
      const behind = notArriving();
      if (behind) warn(`auto-update is on for antibody, but nothing newer has arrived in ${behind} days, so it doesn't seem to be working. To update by hand, run the two commands above`);
      else if (auto === 'on') ok(`auto-update is on for antibody: new versions arrive by themselves (off: ${CLI} auto-update off)`);
      else if (auto === 'unset') say(`note  auto-update is off for antibody, as it is until you turn it on. ${TRADE_OFF} In your own terminal: ${TURN_ON}`);
      else say(`note  auto-update is off for antibody (${blocked ? `${blocked} is set` : 'you turned it off'})${blocked ? '' : `; on: ${TURN_ON}`}`);
      const todo = changes(seenVersion(), have).filter((c) => c.byHand);
      if (todo.length) say(`note  a step by hand from ${todo.map((c) => c.version).join(', ')} isn't confirmed yet; to see it: ${CLI} whats-new`);
      if (config().unattended) {
        const { share } = config();
        say(`note  "unattended" is on in config.json: sessions get no session-start notices, so this is where they show`);
        if (share === undefined) say(`note  whether antibody may ask weekly for a field report isn't answered, which counts as no: ${CLI} share --on or --off`);
        else if (share === true) say('note  field reports are on, but no session asks for one here; /antibody:share drafts one');
      }
      const local = readManifest(PLUGIN_ROOT);
      const v = verifyFiles(PLUGIN_ROOT, local);
      if (!v) say(`note  no release file manifest (${MANIFEST}), so the plugin's files can't be checked; normal in a development copy`);
      else if (v.version !== have) say(`note  the file manifest is for ${v.version}, not ${have}; files not checked`);
      else if (v.changed.length || v.missing.length) {
        // Not a FAIL on its own: a copy installed from a commit after the release differs too.
        say(`note  ${v.changed.length + v.missing.length} plugin file(s) differ from the ${v.version} release: ${[...v.changed, ...v.missing.map((f) => `${f} (missing)`)].slice(0, 8).join(', ')}`);
        say(`      a later commit, or a local change; reinstall to be sure: claude plugin uninstall antibody@antibody, then claude plugin install antibody@antibody`);
      } else ok(`plugin files match the ${v.version} release manifest`);
      if (online && local) {
        try {
          const res = await fetch(`https://raw.githubusercontent.com/${REPO}/v${local.version}/${MANIFEST}`, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'antibody-doctor' } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          sameFiles(await res.json(), local) ? ok(`the manifest matches the one published at tag v${local.version}`) : bad(`the manifest differs from the one published at tag v${local.version}: this copy isn't that release`);
        } catch (e) { say(`note  couldn't fetch the v${local.version} manifest from GitHub: ${e.message}`); }
      }
      process.exit(problems.length ? 1 : 0);
    }

    case 'update-check': {
      const quiet = flag('--quiet');
      const have = installedVersion();
      const s = await refresh();
      if (quiet) return;
      if (s.error) fail(`Couldn't check for updates: ${s.error}`);
      if (compareVersions(s.latest, have) > 0) say(outNow(s.latest, have));
      else say(`antibody ${have} is the latest.`);
      return;
    }

    case 'whats-new': {
      const have = installedVersion();
      if (flag('--seen')) {
        markSeen(have);
        say(`Marked antibody ${have}'s notes as read; the what's-new notice stops showing.`);
        return;
      }
      const since = flag('--all') ? '0.0.0' : notesSince(have);
      const list = changes(since, have);
      if (!list.length) { say(`Nothing new since ${since}. antibody whats-new --all shows every release.`); return; }
      say(list.map((c) => c.text).join('\n\n'));
      if (list.some((c) => c.byHand) && compareVersions(have, seenVersion()) > 0) say(`\nThe "By hand" steps above are yours. ${CONFIRM}`);
      return;
    }

    case 'bug': {
      const submit = opt('--submit');
      if (submit) {
        const title = opt('--title') || fail('Give the issue a title: --title "<title>"');
        if (!existsSync(submit)) fail(`No file ${submit}`);
        const { manual, problem } = ghReady(submit);
        if (problem) fail(problem);
        const r = gh('issue', 'create', '--repo', REPO, '--title', title, '--body-file', submit);
        if (r.status !== 0) fail(`gh issue create failed: ${(r.stderr || r.stdout).trim()}\n${manual}`);
        say(`Filed: ${r.stdout.trim()}`);
        return;
      }
      say(bugDraft(opt('--event'), opt('--issue'), opt('--out')));
      return;
    }

    case 'share': {
      const forms = ['--on', '--off', '--question'].filter((f) => args.includes(f));
      if (forms.length) {
        // `share --on` alone is what core.confirm-share-on relies on: with any other argument it fails here.
        if (args.length > 1) fail('share --on, --off and --question each go on their own.');
        // Before setup they create nothing: a data folder is what tells the hook antibody is set up.
        if (!existsSync(paths().home)) {
          if (forms[0] === '--on') fail(NOT_SET_UP);
          say(NOT_SET_UP);
          return;
        }
        try {
          if (forms[0] === '--question') {
            const q = question({ wait: 2000 });
            if (q) say(q);
            return;
          }
          setShare(forms[0] === '--on');
        } catch (e) {
          fail(e.message);
        }
        say(forms[0] === '--on' ? ON_DONE : OFF_DONE);
        return;
      }
      if (args.includes('--submit')) {
        const file = opt('--submit');
        const as = opt('--as');
        let raw;
        try { raw = readFileSync(file, 'utf8'); } catch { fail(NOT_DRAFT(file)); }
        const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
        const { rules } = await loadRules();
        const d = parseDraft(text, { shipped: new Set(rules.filter((r) => r.source === 'pack').map((r) => r.id)), packs: shippedPacks() }) || fail(NOT_DRAFT(file));
        if (!spansClosed(d.before) || !spansClosed(d.after)) fail(SPAN_OPEN(file));
        // What the person read is what posts: a draft the scrub would change is written back and not sent.
        const clean = rescrubbed(d);
        if (clean !== text) {
          writeFileSync(file, clean);
          fail(CHANGED(file));
        }
        const { manual, problem } = ghReady(file);
        if (problem) fail(problem);
        const who = gh('api', 'user', '--jq', '.login');
        const login = (who.stdout || '').trim();
        if (who.status !== 0 || !login) fail(`gh couldn't say which GitHub account would post: ${(who.stderr || who.stdout || '').trim()}\n${manual}`);
        // The account is in the command the person approves, so the prompt shows who will post.
        if (!as) fail(NEEDS_AS(login, sendCommand(file, login)));
        if (as.toLowerCase() !== login.toLowerCase()) fail(WRONG_AS(login, as));
        const title = reportTitle(d.from, d.to, d.version);
        say(POSTING(login, title));
        // The bytes checked above are the bytes posted, from a copy the file's later edits can't reach.
        const tmp = mkdtempSync(join(tmpdir(), 'antibody-share-'));
        let r;
        try {
          const body = join(tmp, 'report.md');
          writeFileSync(body, text);
          r = gh('issue', 'create', '--repo', REPO, '--title', title, '--body-file', body);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
        if (r.status !== 0) fail(`gh issue create failed: ${(r.stderr || r.stdout).trim()}\n${manual}`);
        const url = r.stdout.trim();
        recordSent(url);
        say(SENT(url));
        say(THANKS);
        return;
      }
      const n = Number(opt('--days', '7'));
      if (!Number.isInteger(n) || n < 1 || n > 90) fail('--days takes a whole number of days, from 1 to 90.');
      const out = opt('--out');
      let d;
      try { d = await shareDraft({ days: n, ...(await loadRules()) }); } catch (e) { fail(e.message); }
      if (!out) { say(d.text); return; }
      writeFileSync(out, d.text);
      say(`${WRITTEN(out, d.title)}\n\n${d.text}`);
      return;
    }

    case 'note': {
      const usage = `Usage: ${CLI} note [<event id> | --rule <rule id>] [--type ${NOTE_TYPES.join('|')}] <what fixed it, or why it hung>`;
      const given = opt('--type');
      if (args.includes('--type') || (given !== null && !NOTE_TYPES.includes(given))) fail(`--type is one of ${NOTE_TYPES.join(', ')}.\n${usage}`);
      const rule = opt('--rule');
      if (args.includes('--rule') || (rule !== null && !rule)) fail(`--rule takes the id a hint, warning or refusal names in its brackets.\n${usage}`);
      const id = !rule && isEventId(args[0]) ? args.shift() : null;
      const { type, text } = parseNote(args.join(' '), given);
      if (!text) fail(usage);
      // The report lists only fix notes as a rule's disputes.
      if (rule && type !== 'fix') fail(`A note with --rule says the rule was wrong here, so it is a fix note; leave out --type ${type} and the "${type}:" prefix.\n${usage}`);
      let target = id;
      if (!target) {
        // No hint, warn or rewrite shows an event id, but a hint, warn or ask names its rule. A note on
        // a rule lands on that rule's own newest event, which may be another session's in the same
        // folder: the report counts disputes per rule, not per event. A hint comes once per session,
        // so the search spans the report's 7 days, not the day a note with no id is given.
        const recent = rule
          ? readEvents({ since: days(7), kinds: RULE_HITS }).filter((e) => e.rule === rule)
          // A failure the hook classed itself was never shown with an id, so a note with none isn't about it.
          : readEvents({ since: days(1), kinds: ['failure', 'timeout', 'stall', 'interrupt', 'block', 'slow'] }).filter((e) => !e.auto);
        if (rule && !recent.length) fail(`${rule} has no event in the last 7 days, so a note can't be tied to it. Check the id in the brackets.`);
        const cwd = process.cwd().replace(/\\/g, '/').toLowerCase();
        const here = recent.filter((e) => String(e.cwd || '').replace(/\\/g, '/').toLowerCase() === cwd);
        target = (here.length ? here : recent).at(-1)?.id || null;
      }
      const ev = append({ kind: 'note', type, after: target, text, cwd: process.cwd() });
      say(`noted${target ? ` on ${target}` : ''} as ${type} (${ev.id}). ${type === 'fix' ? 'The review turns notes into fixes and rules.' : 'The review leaves this event out.'}`);
      return;
    }

    case 'issues': {
      const all = flag('--all');
      const events = statusLog();
      const list = listIssues({ archived: all });
      for (const i of list) say(`${status(i, events).padEnd(9)} ${String(sightings(i, events)).padStart(3)}x  ${i.id}  ${i.title}${hasMatcher(i) ? '' : '  (no matcher)'}`);
      say(`${list.length} issues`);
      return;
    }

    case 'issue': {
      const sub = args.shift();
      if (sub === 'show') {
        const i = readIssue(args[0]) || fail(`No issue ${args[0]}`);
        say(readText(join(i.archived ? paths().archive : paths().issues, `${i.id}.md`)));
        const { rules } = await loadRules();
        const on = rulesOf(i, rules);
        say(on.length ? `Rules that name it (${liveRulesOf(i, rules).length} live, ${on.length} in all):` : 'No rule names it.');
        for (const r of on) say(`- ${r.id} [${r.state} ${r.action}] (${r.pack ? `pack ${r.pack}` : `${r.source === 'guard' ? 'guards' : 'rules'}/${r.file}`})${r.message ? `: ${String(r.message).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
        return;
      }
      if (sub === 'add') {
        const i = createIssue(issueFrom(args[0] || fail('Usage: issue add <file.md>')));
        say(`added ${i.id}: ${i.title}`);
        return;
      }
      if (sub === 'split') {
        const usage = 'Usage: issue split <id> <file.md> --rules <rule id,...>';
        const ids = [...new Set((opt('--rules') || fail(usage)).split(',').map((s) => s.trim()).filter(Boolean))];
        const [id, file] = args;
        // `--rules a, b` leaves b behind as an argument: refuse it rather than move only a.
        if (!id || !file || !ids.length || args.length > 2) fail(usage);
        const from = readIssue(id) || fail(`No issue ${id}`);
        const fields = issueFrom(file);
        if (!hasMatcher(fields)) fail('The new issue needs a "when" matcher of its own: without one its failures aren\'t counted and its fix is never handed back.');
        if (!(typeof fields.fix === 'string' && fields.fix.trim())) fail('The new issue needs a "fix" of its own: the one line a failure of this lesson hands back.');
        const { rules, errors } = await loadRules();
        // A rule file that can't be read would stop the split half way.
        const unread = errors.filter((e) => e.startsWith('rules/'));
        if (unread.length) fail(`Nothing was split: ${unread.join('; ')}`);
        const on = rulesOf(from, rules);
        const moved = ids.map((x) => on.find((r) => r.id === x) || fail(`${x} is not a rule of ${id}. Its rules: ${on.map((r) => r.id).join(', ') || 'none'}`));
        const coded = moved.filter((r) => r.source === 'guard' && r.issue);
        if (coded.length) fail(`${coded.map((r) => r.id).join(', ')}: a guard names its issue in its own code, so port it to data rules first (${CLI} guard port).`);
        const stray = without(fields.seen ?? [], from.seen);
        if (stray.length) fail(`"seen" lines move from ${id} only as it has them, word for word. It has no: ${stray.join(' | ')}`);
        const { child, parent } = splitIssue(from, fields, moved);
        const i = createIssue(child);
        for (const r of moved) if (r.issue) editRule(r.id, { issue: i.id });
        writeIssue(parent);
        say(`added ${i.id}: ${i.title} (split from ${id})`);
        say(`moved to it: ${[ids.join(', '), i.seen.length ? `${i.seen.length} "seen" line(s)` : ''].filter(Boolean).join(', and ')}`);
        say(i.fixedAt ? `its watch starts at ${i.fixedAt.slice(0, 16)}` : `${id} has no fix date, so ${i.id} is open until: ${CLI} issue fix ${i.id}`);
        const its = statusLog().filter((e) => sighted(i, e));
        say(its.length ? `${its.length} logged sighting(s) in the last ${STATUS_DAYS} days match its "when"` : `No logged sighting in the last ${STATUS_DAYS} days matches its "when". Check it against a failed call these rules are about, unless none is logged.`);
        const both = its.filter((e) => sighted(parent, e)).length;
        if (both) say(`${both} of them still match ${id} too, so they count for both: narrow the "when" of ${id}`);
        const left = liveRulesOf(parent, rules).filter((r) => !ids.includes(r.id)).length;
        say(left ? `${id} keeps ${left} live rule(s)` : `${id} has no live rule left. If every lesson in it has moved: ${CLI} issue archive ${id} "split into issues of one lesson each"`);
        return;
      }
      if (sub === 'fix' || sub === 'seen') {
        const i = readIssue(args.shift()) || fail('No such issue');
        // `issue fix <id>` with no text keeps the fix the issue holds and only restarts its watch: the
        // text is what a failure hands back, and copying it through a shell can cost it its quotes.
        const kept = sub === 'fix' && !args.length && typeof i.fix === 'string' && i.fix.trim() !== '';
        const text = kept ? i.fix : args.join(' ').trim() || fail('Give the text.');
        // A hand-archived issue has no matcher, so a fix on it could never be watched for recurrence.
        if (sub === 'fix' && i.archivedAt) fail(`${i.id} was archived by hand (${i.cause === 'project' ? 'a project defect' : 'closed'}); write a new issue for Claude's part instead.`);
        if (sub === 'fix') Object.assign(i, { fix: text, fixedAt: new Date().toISOString() });
        else i.seen = [...(i.seen || []), `${new Date().toISOString().slice(0, 10)}, ${text}`];
        writeIssue(i);
        say(`${i.id} ${sub === 'fix' ? `fix ${kept ? 'kept' : 'recorded'}; now watching for recurrence` : 'sighting added'}`);
        return;
      }
      if (sub === 'archive') {
        const project = flag('--project');
        const i = readIssue(args.shift()) || fail('No such issue');
        const why = args.join(' ').trim() || fail('Give the reason.');
        // Archived issues still match events, so the matcher has to go or the fix keeps coming back.
        if (hasMatcher(i)) i.whenWas = i.when;
        i.when = {};
        Object.assign(i, { archivedAt: new Date().toISOString(), archivedWhy: why }, project ? { cause: 'project' } : {});
        const wasActive = !i.archived;
        i.archived = true;
        writeIssue(i);
        if (wasActive) rmSync(join(paths().issues, `${i.id}.md`), { force: true });
        // Local data rules and local guards both can name an issue; shipped packs never do.
        const { rules: local } = await loadRules({ packs: [] });
        const named = local.filter((r) => r.issue === i.id && r.state !== 'retired' && !r.person).map((r) => r.id);
        if (project) for (const id of named) saveRuleState(id, 'retired');
        say(`${i.id} archived${project ? ' as a project defect' : ''}; its matcher is cleared`);
        if (named.length) say(project ? `retired its rules: ${named.join(', ')}` : `rules still naming it: ${named.join(', ')} (retire them if they no longer apply)`);
        return;
      }
      fail('Usage: issue show|add|split|fix|seen|archive ...');
      return;
    }

    case 'search': {
      const ws = args.map((w) => w.toLowerCase());
      const hits = listIssues({ archived: true }).filter((i) => ws.every((w) => JSON.stringify(i).toLowerCase().includes(w)));
      for (const i of hits) say(`${i.id}  ${i.title}\n  fix: ${i.fix || '(none yet)'}\n`);
      say(`${hits.length} issues match`);
      return;
    }

    case 'rules': {
      const want = opt('--state');
      const { rules } = await loadRules();
      const hits = ruleHits(readEvents({ since: days(30), kinds: RULE_HITS }));
      for (const r of rules.filter((x) => !want || x.state === want)) {
        say(`${r.state.padEnd(8)} ${r.action.padEnd(7)} ${String(hits.get(r.id).events.length).padStart(4)} hits  ${r.id}  (${r.source}${r.pack ? ':' + r.pack : ''})`);
      }
      return;
    }

    case 'rule': {
      const sub = args.shift();
      if (sub === 'add') {
        const named = opt('--into');
        if (named !== null && !/^[\w-][\w.-]*$/.test(named)) fail(`--into takes the name of a file in rules/, such as git.json, not ${JSON.stringify(named)}`);
        const into = named && `${named.replace(/\.json$/i, '')}.json`;
        const file = args[0] || fail('Usage: rule add <file.json> [--into <name>]');
        const list = [].concat(JSON.parse(readText(file)));
        const { rules } = await loadRules();
        for (const [n, r] of list.entries()) {
          checkNewRule(r, [...rules, ...list.slice(0, n)]);
          r.state = r.state || 'shadow';
          const f = testRule(compile(r));
          if (f.length) fail(`${r.id}: its own cases fail:\n${JSON.stringify(f, null, 2)}`);
        }
        for (const { name, added } of fileRules(list, into)) say(`added ${added.map((r) => `${r.id} (${r.state})`).join(', ')} to rules/${name}`);
        const after = (await loadRules()).rules;
        sayOverlaps(list.map((r) => r.id), after);
        sayOverloaded(list, after);
        return;
      }
      const state = { promote: 'enforce', demote: 'shadow', retire: 'retired' }[sub];
      if (!state && sub !== 'no-source') fail('Usage: rule add <file> [--into <name>] | rule promote|demote|retire|no-source <id>');
      const id = args[0] || fail('Name the rule.');
      const { rules } = await loadRules();
      const r = rules.find((x) => x.id === id) || fail(`No rule ${id}`);
      if (!state) {
        const log = readEvents({ since: days(7) });
        const rate = refusalRate(log, id, { rules, dismissed: dismissedBy(notesByTarget(log)) });
        if (rate.refusals < REFUSED_OFTEN.refusals) fail(`${id}: ${counted(rate.refusals, 'refusal')} in the last 7 days that still stand, counted from the first session start in the log. It takes ${REFUSED_OFTEN.refusals} to give a rate later ones can be compared with.`);
        try {
          updateUserConfig((c) => { c.noSource = { ...(isObject(c.noSource) ? c.noSource : {}), [id]: { on: new Date().toISOString().slice(0, 10), ...rate } }; });
        } catch (e) {
          fail(e.message);
        }
        say(`${id}: recorded that nothing teaches the form it refuses. Its row under "Refused often" stays one line until it refuses clearly more often than now (${refusedPer100(rate)}).`);
        return;
      }
      if (r.source === 'pack' && r.locked) fail(`${id} asks before something only the person says yes to, so it stays as it is: a session that could switch it off could say yes for them.`);
      // A local person rule starts in shadow like any other, so it may still be promoted into effect.
      if (r.person && (r.source === 'pack' || state !== 'enforce')) fail(`${id} is a rule only the person answers ("person": true), so it stays as it is: a session that could switch it off could act for them.`);
      if (state === 'enforce') {
        const f = testRule(r);
        if (f.length) fail(`${id} fails its own cases; fix them before promoting:\n${JSON.stringify(f, null, 2)}`);
      }
      say(`${id}: ${r.state} -> ${state} (saved in ${saveRuleState(id, state)})`);
      if (state === 'enforce') sayOverlaps([id], (await loadRules()).rules);
      return;
    }

    case 'guard': {
      const usage = 'Usage: guard port <guard id> <rules.json> [--apply] [--days N]';
      if (args.shift() !== 'port') fail(usage);
      const apply = flag('--apply');
      const n = Number(opt('--days', '90'));
      const [id, file] = args;
      if (!id || !file) fail(usage);
      const { rules } = await loadRules();
      const guards = rules.filter((x) => x.source === 'guard');
      const g = guards.find((x) => x.id === id || x.file === id || x.file === `${id}.mjs`) || fail(`No local guard ${id}. Guards: ${guards.map((x) => `${x.id} (${x.file})`).join(', ') || 'none'}`);
      if (g.state === 'retired') fail(`${g.id} is retired already.`);
      let list;
      try { list = [].concat(JSON.parse(readText(file))); } catch (e) { fail(`${file}: ${e.message}`); }
      for (const r of list) checkNewRule(r, rules);
      const res = portGuard(g, list, readEvents({ since: days(n) }));
      say(`Porting ${g.id} (guards/${g.file}, ${g.state}) into ${list.length} data rules from ${basename(file)}`);
      for (const o of res.own) {
        say(`${o.fails.length ? 'FAIL' : 'ok  '}  ${o.id}  (${o.fire} fire, ${o.pass} pass)`);
        for (const x of o.fails) say(`        ${JSON.stringify(x)}`);
      }
      if (res.conflicts.length) say('\nCaught by another rule in the set:');
      for (const c of res.conflicts) say(`  FAIL  ${JSON.stringify(c.command).slice(0, 160)}: ${c.why}`);
      if (res.changed.length) say('\nChanged from the guard on purpose (a case asks for it):');
      for (const c of res.changed) say(`  guard ${c.guard} -> rules ${c.rules}  ${JSON.stringify(c.command).slice(0, 160)}  (${c.cases.join(', ')})`);
      say(`\nReplay: ${res.replayed} other commands logged in the last ${n} days, ${res.unintended.length} verdicts differ from the guard`);
      for (const u of res.unintended) say(`  FAIL  guard ${u.guard} -> rules ${u.rules}  ${String(u.ts || '').slice(0, 16)} ${JSON.stringify(u.command).slice(0, 160)}`);
      if (!res.ok) fail('\nNot ported. Fix the rules above (or add a case that asks for the change), then run this again.');
      sayOverloaded(list, [...rules.filter((x) => x !== g), ...list]);
      if (!apply) {
        say(`\nDry run: nothing changed. To switch over (the rules start ${g.state}, as the guard is; the guard is retired, its file kept): ${CLI} guard port ${g.id} ${file} --apply`);
        return;
      }
      const out = join(paths().rules, `ported-${g.file.replace(/\.mjs$/, '')}.json`);
      if (existsSync(out)) fail(`rules/${basename(out)} exists already`);
      ensureDir(paths().rules);
      const today = new Date().toISOString().slice(0, 10);
      writeFileSync(out, JSON.stringify(list.map((r) => ({ ...r, state: g.state, ported: g.id, stateChanged: today })), null, 2) + '\n');
      say(`\nadded ${list.length} rules (${g.state}) to rules/${basename(out)}`);
      say(`${g.id}: ${g.state} -> retired (saved in ${saveRuleState(g.id, 'retired')}). To undo: ${CLI} rule promote ${g.id}, and remove rules/${basename(out)}`);
      sayOverlaps(list.map((r) => r.id), (await loadRules()).rules);
      return;
    }

    case 'apply': {
      const dry = flag('--dry-run');
      const [date, n] = args;
      if (!date) {
        const list = listProposals();
        for (const p of list) say(`${(p.applied ? `applied ${p.applied.slice(0, 10)}` : p.repoFix ? 'repo fix' : 'open').padEnd(18)}  ${p.date} ${p.n}  ${p.title}`);
        say(list.length ? `To apply one: ${CLI} apply <date> <n>` : 'No proposals.');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d+$/.test(n || '')) fail('Usage: apply <review date> <n>, for example: apply 2026-11-05 2');
      let lp;
      try { lp = loadProposal(date, n); } catch (e) { fail(e.message); }
      const { file, proposal, plan, files, repoFix } = lp;
      if (repoFix) {
        say(repoFixEntry(date, n, proposal, repoFix));
        if (!dry && !proposal.repoFix) {
          const p = JSON.parse(readText(file));
          p.repoFix = new Date().toISOString();
          writeFileSync(file, JSON.stringify(p, null, 2) + '\n');
        }
        fail(`\nNot applied: antibody patches only its own data folder (helper scripts go in ${ownBinShown()}). List the entry above under "Repo fixes"; write any edits to antibody's own files as a proposal of their own.`);
      }
      say(`Proposal ${date} #${n}: ${proposal.title}${proposal.issue ? ` (${proposal.issue})` : ''}`);
      if (proposal.why) say(proposal.why);
      say('');
      say(diff(plan));
      say('');
      if (!files.length) { say('Already applied; nothing to change.'); return; }
      if (dry) {
        const person = filesForPerson(date, n);
        say(`Dry run: nothing changed. To apply it: ${CLI} apply ${date} ${n}${person.length ? ` (it changes ${person.join(', ')}, so a person runs it or approves it)` : ''}`);
        return;
      }
      const before = testRun();
      let undo;
      try { undo = writeAll(files); } catch (e) { fail(`Writing the patch failed (${e.message}), so the files are back as they were. Nothing changed.`); }
      const after = testRun();
      if (after.failing > before.failing) {
        undo();
        say(after.out.split('\n').filter((l) => l.startsWith('FAIL') || l.startsWith('    ')).join('\n'));
        fail(`antibody test got worse (${before.summary} before, ${after.summary} after), so the files are back as they were. Nothing changed; tell the next review.`);
      }
      const failed = runChecks(proposal, spawnSync);
      if (failed.length) {
        undo();
        say(failed.map((x) => `FAIL  ${x}`).join('\n'));
        fail(`${failed.length} check(s) failed, so the files are back as they were. Nothing changed.`);
      }
      if (proposal.checks?.length) say(`${proposal.checks.length} check(s) passed.`);
      const p = JSON.parse(readText(file));
      p.applied = new Date().toISOString();
      writeFileSync(file, JSON.stringify(p, null, 2) + '\n');
      append({ kind: 'note', text: `applied review proposal ${date} #${n}: ${proposal.title}`, cwd: process.cwd() });
      say(`Applied ${files.length} file(s). antibody test: ${after.summary}. Start a new Claude session to pick up a changed CLAUDE.md; guards and rules apply from the next call.`);
      return;
    }

    case 'test': {
      const { rules, errors } = await loadRules();
      let bad = errors.length;
      let linted = 0;
      errors.forEach((e) => say(`FAIL  load: ${e}`));
      for (const r of rules) {
        // A rule file written by hand or by `apply` never went through `rule add`'s check, and a key
        // compile() ignores leaves the rule matching more than its author meant. It fails here, so
        // `apply` rolls back a proposal that brings one in (decided on #47); doctor only warns.
        const wrong = r.source === 'local' ? vet(r) : [];
        if (wrong.length) {
          bad++;
          for (const w of wrong) say(`FAIL  ${r.id}  ${w}`);
          continue;
        }
        const f = testRule(r);
        if (f.length) bad++;
        say(`${f.length ? 'FAIL' : 'ok  '}  ${r.id}  (${(r.cases?.fire || []).length} fire, ${(r.cases?.pass || []).length} pass)`);
        for (const x of f) say(`        ${JSON.stringify(x)}`);
        // Listed, not failed: a rule already installed keeps working until the review narrows it.
        for (const m of r.state === 'retired' ? [] : lint(r)) { linted++; say(`LINT  ${r.id}: ${m.message}`); }
      }
      // Listed like a lint finding, and never failed: `apply` undoes a patch that raises the failing count.
      const pairs = overlaps(rules);
      for (const o of pairs) say(`OVERLAP  ${describeOverlap(o)} e.g. ${caseText(o.example)}`);
      if (pairs.length) say(`${pairs.length} overlapping pairs above: they don't fail this run; the review narrows, merges or retires one rule of each.`);
      if (linted) say(`${linted} lint findings above: they don't fail this run; rule add refuses the regex ones in a new rule.`);
      say(`${rules.length} rules, ${bad} failing`);
      process.exit(bad ? 1 : 0);
    }

    case 'snapshot': {
      const dir = join(paths().snapshots, new Date().toISOString().replace(/[:.]/g, '-'));
      ensureDir(dir);
      for (const sub of ['rules', 'guards']) if (existsSync(paths()[sub])) cpSync(paths()[sub], join(dir, sub), { recursive: true });
      if (existsSync(paths().config)) cpSync(paths().config, join(dir, 'config.json'));
      say(dir);
      return;
    }

    case 'replay': {
      const before = opt('--before');
      const n = Number(opt('--days', '30'));
      if (flag('--transcripts')) {
        // Every rule here, a pack rule too: a maintainer replays a pack rule before a release.
        const only = opt('--rule');
        const { rules } = await loadRules();
        const pick = rules.filter((r) => (only ? r.id === only : judged(r) && r.state !== 'retired'));
        if (only && !pick.length) fail(`No rule ${only}. antibody rules lists them.`);
        const c = shellCalls({ days: n });
        say(`transcripts, last ${n} days: ${c.files} files, ${c.calls.length} shell calls`);
        for (const r of pick) {
          const h = replayRule(r, c.calls);
          const held = holdsBack(h, config().promote);
          // A transcript keeps the command as Claude wrote it next to the result of what ran, so while a
          // rewrite was enforced its hits show how the rewritten command did.
          const rewritten = r.state === 'enforce' && r.action === 'rewrite';
          say(`- ${r.id} [${r.state} ${r.action}] ${h.ok.length + h.failed.length + h.unjudged.length} hits: ${h.ok.length} ran fine, ${h.failed.length} failed, ${h.unjudged.length} not judged${rewritten ? ' (enforced: these ran as rewritten)' : held ? '  MOSTLY RAN FINE' : ''}`);
          for (const k of h.ok.slice(-3)) say(`  ran fine: ${JSON.stringify(redact(k.command)).slice(0, 160)}`);
        }
        return;
      }
      const events = readEvents({ since: days(n) }).filter(replayable);
      const seen = new Set();
      const uniq = events.filter((e) => (seen.has(callKey(e)) ? false : seen.add(callKey(e))));
      const now = (await loadRules()).rules;
      if (before) {
        // The snapshot's own config.json says which rules were retired or demoted then, not today's.
        const then = readUserConfig(join(before, 'config.json')).user;
        const old = (await loadRules({ packs: then.packs || config().packs, rulesDir: join(before, 'rules'), guardsDir: join(before, 'guards'), ruleState: then.ruleState || {} })).rules;
        let changed = 0;
        for (const e of uniq) {
          const a = verdictOf(e, old);
          const b = verdictOf(e, now);
          if (a !== b) { changed++; say(`CHANGED ${a} -> ${b}  ${e.ts.slice(0, 16)} ${callText(e)}`); }
        }
        say(`replay: ${uniq.length} distinct calls from the last ${n} days, ${changed} verdicts changed`);
        process.exit(0);
      }
      const blocks = uniq.filter((e) => e.kind === 'block');
      const nowAllowed = blocks.filter((e) => verdictOf(e, now) === 'allow');
      const counts = {};
      for (const e of uniq) { const v = verdictOf(e, now); if (v !== 'allow') counts[v] = (counts[v] || 0) + 1; }
      say(`replay: ${uniq.length} distinct calls from the last ${n} days`);
      for (const [v, c] of Object.entries(counts).sort((a, b) => b[1] - a[1])) say(`  ${String(c).padStart(4)}  ${v}`);
      say(`blocked when logged but allowed now (false positives since fixed): ${nowAllowed.length}`);
      for (const e of nowAllowed) say(`  ${e.ts.slice(0, 16)} ${e.rule}: ${callText(e)}`);
      return;
    }

    case 'report': {
      const n = Number(opt('--days', '7'));
      say(report(n, await loadRules()));
      return;
    }

    case 'friction': {
      const n = Number(opt('--days', '7'));
      say(friction(n, await loadRules()));
      return;
    }

    case 'archive': {
      const events = statusLog();
      let moved = 0;
      let back = 0;
      for (const i of listIssues({ archived: true })) {
        const quiet = status(i, events) === 'fixed';
        if (!i.archived && quiet) {
          ensureDir(paths().archive);
          renameSync(join(paths().issues, `${i.id}.md`), join(paths().archive, `${i.id}.md`));
          moved++;
        } else if (i.archived && !i.archivedAt && !quiet) {
          // It failed again since its fix (or the fix was recorded anew): active again, until quiet.
          renameSync(join(paths().archive, `${i.id}.md`), join(paths().issues, `${i.id}.md`));
          back++;
        }
      }
      say(`archived ${moved} fixed, quiet issues (search still reads them)${back ? `; moved ${back} back out of the archive, since each failed again after its fix` : ''}`);
      return;
    }

    case 'rotate': {
      const keep = Number(opt('--keep-days', '90'));
      const file = paths().events;
      if (!existsSync(file)) return say('no events yet');
      const cut = days(keep);
      // Move the log aside first, in one rename. Hooks that append from now on start a fresh
      // events.jsonl, so no line written during the rotation is lost; the recent lines from the
      // old file are then appended back (readEvents orders by time, so their position is fine).
      const work = file + `.rotating-${process.pid}`;
      let moved = false;
      for (let t = 0; t < 20 && !moved; t++) {
        try { renameSync(file, work); moved = true; } catch (err) {
          if (!['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
          const until = Date.now() + 50; while (Date.now() < until); // a hook has the file open on Windows; retry
        }
      }
      if (!moved) return fail('events.jsonl is busy; try again');
      const lines = readText(work).split('\n').filter(Boolean);
      const old = [];
      const fresh = [];
      for (const l of lines) { let t; try { t = new Date(JSON.parse(l).ts); } catch { t = new Date(); } (t < cut ? old : fresh).push(l); }
      const dest = join(paths().home, `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
      if (old.length) writeFileSync(dest, old.join('\n') + '\n', { flag: 'a' });
      if (fresh.length) appendFileSync(file, fresh.join('\n') + '\n');
      rmSync(work, { force: true });
      if (!old.length) return say('nothing to rotate');
      say(`moved ${old.length} events older than ${keep} days to ${basename(dest)}`);
      return;
    }

    case 'export': {
      const { rules } = await loadRules();
      const out = [];
      for (const id of args) {
        const r = rules.find((x) => x.id === id) || fail(`No rule ${id}`);
        if (r.source !== 'local') fail(`${id} is ${r.source === 'pack' ? 'already shipped' : 'code (a local guard)'}; only data rules export`);
        const { source, file, issue, stateChanged, check, ...rest } = r;
        if (rest.scope) delete rest.scope.cwd;
        out.push({ ...rest, state: 'shadow' });
      }
      say(JSON.stringify(out, null, 2));
      return;
    }

    case 'review': {
      if (args[0] === '--auto' || args[0] === '--question') {
        const [form, answer] = args;
        if (args.length > (form === '--auto' ? 2 : 1) || (form === '--auto' && !['on', 'off'].includes(answer))) fail(`Usage: ${CLI} review --auto on|off, or review --question`);
        // Before setup it creates nothing: a data folder is what tells the hook antibody is set up.
        if (!existsSync(paths().home)) fail(NOT_SET_UP);
        try {
          if (form === '--question') {
            const q = reviewQuestion();
            if (q) say(q);
            return;
          }
          setAutoReview(answer === 'on');
        } catch (e) {
          fail(`Nothing changed: ${e.message}`);
        }
        say(answer === 'on'
          ? `The review now runs by itself: a new session starts it in the background, at most once a day and only when there is something to review. It uses the login of the claude command in your terminal, not the desktop app's, so check that \`claude -p "hi"\` works there. An API key, token or gateway from your own environment or settings is used too; one that a project's .claude settings set is not. If you scheduled the review yourself, you can remove that. Off again: ${CLI} review --auto off`
          : 'antibody won\'t start the review by itself or remind you about it. /antibody:review still runs one, and so does a schedule of your own.');
        return;
      }
      if (args[0] === '--claim' && args.length === 1) {
        // Before setup it creates nothing; the review's next step says what is missing.
        const busy = existsSync(paths().home) ? claimRun() : null;
        // Not a failure either way: a failed call would be logged as one, for the next review.
        say(busy ? `Stop: ${busy}` : 'Go on: no other review is running.');
        return;
      }
      if (!flag('--if-due') || args.length) fail(`Usage: ${CLI} review --if-due, --auto on|off, --claim or --question\nTo review now whether it is due or not, run /antibody:review in Claude.`);
      if (!existsSync(paths().home)) fail(`No data folder; run: ${CLI} init`);
      // The allow entry for `antibody` would otherwise let any session start another Claude unasked.
      if (process.env.CLAUDECODE) {
        const { due, why } = reviewDue();
        say(due ? `A review is due: ${why}.` : `No review due: ${why}.`);
        if (due) fail('Not started from inside a Claude session. Run /antibody:review here instead.');
        return;
      }
      const { due, why, started } = claimReview();
      if (!due) { say(`No review due: ${why}.`); return; }
      say(`Starting the review: ${why}.`);
      const { ok, status } = runReview(started);
      if (!ok) say(`The review ended without writing its file in ${paths().reviews}, so it doesn't count as done; the next try is in a day. ${CLI} doctor may say why.`);
      process.exit(status || (ok ? 0 : 1));
    }

    case 'schedule': {
      const home = paths().home;
      const run = REVIEW_COMMAND;
      if (protectedData(home)) {
        say(`The review writes to ${home}, under .claude, which Claude Code protects: allow rules don't approve`);
        say('writes there, and in default or acceptEdits mode an unattended run has every write refused. It needs Auto mode.\n');
      }
      // The desktop app's own scheduled task runs under the app's login. A task the OS starts runs the
      // `claude` CLI, which keeps a login of its own; when that has expired the run fails with
      // "OAuth session expired" in a window that closes before anyone reads it.
      say(`Simplest: ${CLI} review --auto on, and a session start runs the review when one is due. To schedule it yourself instead:\n`);
      say('A scheduled task in the Claude desktop app (Code tab, Scheduled, New task):');
      say(`  prompt "/antibody:review", Daily, folder ${home}, permission mode Auto.`);
      say('It runs under the app\'s own login while the app is open (a run missed while it was closed catches up when it starts).\n');
      say(`Without the app, let the OS run: ${run}`);
      say('from the data folder. It uses the claude CLI\'s own login, not the app\'s, so check that `claude -p "hi"` works');
      say('in a terminal first; for a login that lasts, run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN to it.');
      say('Auto mode needs a model that supports it, and an organization can turn it off. Without it, nothing unattended');
      say('can write under .claude: set ANTIBODY_HOME to a folder outside it, for Claude Code and for the job.');
      say('Never use bypassPermissions for it: it approves everything no deny rule names, so nothing checks what the review runs.\n');
      // PowerShell, not schtasks: \" inside a PowerShell string isn't an escape, so the old schtasks line
      // broke there. Single quotes take everything literally; a ' in the path doubles. -Force replaces a
      // job registered by an older antibody, which ran in acceptEdits mode.
      const ps = (s) => `'${s.replace(/'/g, "''")}'`;
      const command = ifDueCommand();
      const cron = [
        `  0 * * * * ${cronPath()}${command} >> "${home}/reviews/cron.log" 2>&1`,
        'It checks every hour and starts the review only when one is due: a day after the last if something went wrong',
        'since, or after a week. Otherwise it exits without starting Claude, so it costs no usage.',
        "If the machine is on only while it has work, also run it at the end of each job, before the machine goes off:",
        `  ${command}`,
      ].join('\n');
      if (process.platform === 'win32') say(`Windows (Task Scheduler, daily 09:00; paste into PowerShell; it replaces an older antibody-review task):\n  Register-ScheduledTask -Force -TaskName antibody-review -Trigger (New-ScheduledTaskTrigger -Daily -At 9am) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) -Action (New-ScheduledTaskAction -Execute cmd.exe -Argument ${ps(`/c ${run}`)} -WorkingDirectory ${ps(home)})\n  Try it now: Start-ScheduledTask antibody-review; then Get-ScheduledTaskInfo antibody-review shows LastTaskResult (0 is success).\n  Using the desktop app's task instead? Remove the OS one: Unregister-ScheduledTask antibody-review -Confirm:$false`);
      else if (process.platform === 'darwin') say(`macOS: add a launchd agent, or cron (crontab -e; replace any older antibody line):\n${cron}`);
      else say(`Linux (cron; crontab -e; replace any older antibody line):\n${cron}`);
      say(`\nAfter the first run, ${CLI} doctor says whether the review was refused any writes or couldn't sign in.`);
      return;
    }

    default:
      fail(`Unknown command: ${cmd}\n\n${HELP}`);
  }
}

// ---------------------------------------------------------------------------------------------

// A bug report about antibody itself, for the person to read before anything leaves the machine.
// Logged events were redacted with the patterns of their day; scrub runs today's again.
function bugDraft(eventId, issueId, outFile) {
  const out = [];
  const p = (s = '') => out.push(s);
  p('## What happened');
  p('');
  p('<!-- In your own words: what antibody did, what you expected instead, and how to make it happen again. -->');
  p('');
  p('## Setup');
  p('');
  const doc = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'bin', 'antibody.mjs'), 'doctor', '--for-bug'], { encoding: 'utf8' });
  p(`- antibody ${installedVersion()}, Node ${process.versions.node}, ${process.platform} ${process.arch}`);
  p(`- packs: ${config().packs.join(', ')}`);
  p('');
  p('```');
  p(scrub(doc.stdout.trim()));
  p('```');
  if (eventId) {
    const e = readEvents().find((x) => x.id === eventId) || fail(`No event ${eventId}`);
    // An agent type can be a custom agent's name, which is the person's own text like the folder is.
    const { session_id, cwd, agent_type, ...keep } = e;
    p('');
    p(`## Event ${e.id}`);
    p('');
    p('```json');
    p(scrub(keep));
    p('```');
  }
  if (issueId) {
    const i = readIssue(issueId) || fail(`No issue ${issueId}`);
    p('');
    p(`## Issue ${i.id}: ${scrub(i.title)}`);
    p('');
    // Its `limit` names the person's own projects and hosts, as the event's folder above does.
    const { archived, limit, ...keep } = i;
    p(scrub(formatIssue(keep)));
  }
  const text = out.join('\n') + '\n';
  if (!outFile) return text;
  writeFileSync(outFile, text);
  return `Draft written to ${outFile}. Read all of it before filing: it goes to a public GitHub issue.\n\n${text}`;
}

function report(n, { rules, errors }) {
  const since = days(n);
  // antibody's own bookkeeping (session starts, what it said) is `friction`'s to count, not the review's.
  const work = (e) => !BOOKKEEPING.has(e.kind);
  const events = readEvents({ since }).filter(work);
  const log90 = statusLog();
  const all90 = log90.filter(work);
  // An archived issue is still known: the hook hands back its fix (a hand-archived one has no matcher
  // left). One `archive` moved there that has failed again since its fix is listed with the active
  // ones, so the review strengthens it instead of writing a second issue, and `archive` moves it back.
  const everyIssue = listIssues({ archived: true });
  const issues = everyIssue.filter((i) => !i.archived || (!i.archivedAt && status(i, all90) !== 'fixed'));
  const out = [];
  const p = (s = '') => out.push(s);
  const count = (xs, key) => Object.entries(xs.reduce((m, x) => ((m[key(x)] = (m[key(x)] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]);
  const kinds = count(events, (e) => e.kind);
  const sessions = new Set(events.map((e) => e.session_id).filter(Boolean)).size;
  p(`# antibody report, last ${n} days (since ${since.toISOString().slice(0, 10)})`);
  p();
  p(`Events: ${kinds.map(([k, c]) => `${k} ${c}`).join(', ') || 'none'}; ${sessions} sessions.`);
  if (errors.length) p(`Rule load errors: ${errors.join('; ')}`);

  // Only fix notes are evidence. An event a session answered as test or intended (and never as a fix)
  // was not Claude's mistake, so it leaves the review's input altogether.
  const byTarget = notesByTarget(all90);
  const notesOn = (id) => byTarget.get(id) || [];
  const isFix = (n) => noteType(n) === 'fix';
  const dismissed = dismissedBy(byTarget);
  const allNotes = events.filter((e) => e.kind === 'note');
  const notes = allNotes.filter(isFix);
  const recov = all90.filter((e) => e.kind === 'recovery');
  const recoveryOf = new Map(recov.map((r) => [r.after, r]));

  p();
  p('## Note rate');
  const rate = (label, xs) => {
    const k = xs.filter((e) => notesOn(e.id).length).length;
    p(`- ${label}: ${k} of ${xs.length} noted${xs.length ? ` (${Math.round((100 * k) / xs.length)}%)` : ''}`);
  };
  // A failure that matched a known issue was asked for a note only if the known fix failed, and the
  // hooks never chase it, so it would count against the rate by design.
  const { all: allFailed } = failures(events, everyIssue);
  const asked = allFailed.filter((e) => !e.auto);
  const { unmatched: failed } = failures(asked, everyIssue);
  rate('failures', failed);
  rate('failures with a recovery', failed.filter((e) => recoveryOf.has(e.id)));
  rate('stalls', events.filter((e) => e.kind === 'stall' && !e.auto));
  if (asked.length > failed.length) p(`(${asked.length - failed.length} more failures matched a known issue and aren't counted.)`);
  if (allFailed.length > asked.length) p(`(${allFailed.length - asked.length} more were classed by the hook as a test, lint or typecheck run doing its job, or a probe of a missing path, and weren't asked about.)`);
  const types = count(allNotes, noteType);
  p(`Answers: ${types.map(([k, c]) => `${k} ${c}`).join(', ') || 'none'}. Events answered only as test or intended are left out of everything below.`);

  const troubles = events.filter((e) => ['failure', 'timeout', 'stall', 'interrupt', 'slow'].includes(e.kind) && !dismissed(e));
  const unexplained = troubles.filter((e) => !findMatches(e, everyIssue).length);
  p();
  p(`## Not covered by any issue (${unexplained.length} events), most common first`);
  for (const [sig, c] of count(unexplained, (e) => e.signature || `${e.tool} | ${e.kind}`).slice(0, 30)) {
    const ex = unexplained.filter((e) => (e.signature || `${e.tool} | ${e.kind}`) === sig);
    const sess = new Set(ex.map((e) => e.session_id)).size;
    p(`- ${c}x in ${sess} session(s) [${ex[0].kind}] ${sig}`);
    p(`  e.g. ${ex[0].id}: ${JSON.stringify(ex[0].command ?? ex[0].input ?? '').slice(0, 200)}`);
    for (const nt of ex.flatMap((e) => notesOn(e.id)).filter(isFix).slice(0, 3)) p(`  note: ${nt.text}`);
    const r = ex.map((e) => recoveryOf.get(e.id)).find(Boolean);
    if (r) p(`  worked next: ${JSON.stringify(r.command).slice(0, 200)}`);
  }

  const silent = failed.filter((e) => recoveryOf.has(e.id) && !notesOn(e.id).length);
  p();
  p(`## Recovered but not noted (${silent.length} events): the call that worked next is the likely fix`);
  if (!silent.length) p('None.');
  for (const [sig, c] of count(silent, (e) => e.signature || `${e.tool} | ${e.kind}`).slice(0, 20)) {
    const ex = silent.find((e) => (e.signature || `${e.tool} | ${e.kind}`) === sig);
    p(`- ${c}x ${sig}`);
    p(`  failed (${ex.id}): ${JSON.stringify(ex.command ?? ex.input ?? '').slice(0, 200)}`);
    p(`  worked: ${JSON.stringify(recoveryOf.get(ex.id).command ?? '').slice(0, 200)}`);
  }

  p();
  p('## Stalls and interrupts');
  const stalls = events.filter((e) => ['stall', 'interrupt', 'timeout', 'slow'].includes(e.kind) && !dismissed(e));
  if (!stalls.length) p('None.');
  for (const e of stalls.slice(-20)) {
    const nt = notesOn(e.id).find(isFix);
    p(`- ${e.ts.slice(0, 16)} ${e.kind}${e.ranMs ? ` after ${Math.round(e.ranMs / 1000)}s` : ''}: ${JSON.stringify(e.command ?? e.task ?? '').slice(0, 160)}${nt ? `\n  note: ${nt.text}` : ''}`);
  }

  // Most large results are fine, so they are bookkeeping and no trouble; this says which calls cost the most.
  const large = readEvents({ since, kinds: ['large-output'] });
  if (large.length) {
    const total = (xs) => xs.reduce((a, e) => a + e.chars, 0);
    const shape = (e) => {
      if (e.tool === 'Read') return e.input?.offset !== undefined || e.input?.limit !== undefined ? 'Read, a range' : 'Read, the whole file';
      return `${e.tool} ${printedBy(e.tool, e.command) || '(which command printed it is not known)'}`;
    };
    p();
    p('## Large outputs');
    p(`${large.length} Read and shell results at or over the threshold (largeOutputChars, now ${num(config().largeOutputChars)}) put ${num(total(large))} characters in the context of ${new Set(large.map((e) => e.session_id)).size} sessions. ${large.filter((e) => e.hint === 'given').length} came with the hint; ${large.filter((e) => e.hint === 'had').length} came later in an agent that had it.`);
    const by = [...large.reduce((m, e) => m.set(shape(e), [...(m.get(shape(e)) || []), e]), new Map())].sort((a, b) => total(b[1]) - total(a[1]));
    for (const [name, xs] of by.slice(0, 10)) {
      const top = xs.reduce((a, e) => (e.chars > a.chars ? e : a));
      p(`- ${name}: ${xs.length}x, ${num(total(xs))} characters`);
      p(`  largest (${num(top.chars)}): ${JSON.stringify(top.command ?? top.input?.file_path ?? '').slice(0, 200)}`);
    }
  }

  p();
  p('## Issues');
  const st = issueRows(issues, all90, events).map((r) => [r.issue, r.status, r.sightings]);
  p(`${issues.length} issues: ${count(st, ([, s]) => s).map(([k, c]) => `${k} ${c}`).join(', ') || 'none'}.`);
  for (const [i, s, c] of st.filter(([, s]) => s === 'recurring')) p(`- RECURRING ${i.id} ${i.title} (${c}x this period${i.archived ? ', archived' : ''}): the fix did not hold; strengthen it`);
  for (const [i, , c] of st.filter(([, s]) => s === 'open')) p(`- open ${i.id} ${i.title}${c ? ` (${c}x this period)` : ''}`);
  // An issue with no matcher is never seen to fail, so `archive` takes it for a quiet one: these two
  // look at the issues it moved as well. One archived by hand was closed on purpose.
  const judgedIssues = everyIssue.filter((i) => !i.archivedAt && liveRulesOf(i, rules).length);
  const heavy = judgedIssues.filter((i) => overloaded(i, rules));
  for (const i of heavy) p(`- OVERLOADED ${i.id} ${i.title}: ${liveRulesOf(i, rules).length} live rules${hasMatcher(i) ? '' : ' and no "when" matcher'}, so its numbers mix several lessons; split it (step 4)${i.archived ? ' (archived)' : ''}`);
  const unmatched = judgedIssues.filter((i) => !hasMatcher(i) && !heavy.includes(i));
  for (const i of unmatched) p(`- NO MATCHER ${i.id} ${i.title}: live rules (${liveRulesOf(i, rules).map((r) => r.id).join(', ')}) but no "when", so its failures aren't counted and its fix is never handed back; give it one (step 4)${i.archived ? ' (archived)' : ''}`);
  for (const i of everyIssue.filter((x) => !x.archivedAt)) {
    const bad = limitProblems(i.limit);
    if (bad.length) p(`- BAD LIMIT ${i.id} ${i.title}: ${bad.join('; ')}; sessions aren't told where this lesson holds until it is right (step 4)${i.archived ? ' (archived)' : ''}`);
  }
  const blind = issues.filter((i) => !hasMatcher(i) && !heavy.includes(i) && !unmatched.includes(i));
  if (blind.length) p(`- ${blind.length} issues have no "when" matcher, so their fix cannot be handed back at the moment of failure: ${blind.slice(0, 15).map((i) => i.id).join(', ')}${blind.length > 15 ? ', ...' : ''}`);

  p();
  p('## Rules');
  const hits = ruleHits(events, byTarget);
  const gate = config().promote;
  // A shadow hit is never shown to a session, so no note disputes it and hit counts alone said
  // nothing about whether the rule is right. A rule that would stop or change a call is replayed
  // over the transcripts too; read only when there is such a rule, since it reads every session.
  let corpus;
  const transcripts = () => (corpus ??= shellCalls({ days: gate.replayDays }));
  for (const r of rules) {
    const { events: ev, sessions: sess, disputed } = hits.get(r.id);
    if (!ev.length && r.state !== 'shadow') continue;
    let line = `- ${r.id} [${r.state} ${r.action}] ${ev.length} hits in ${sess} sessions`;
    const counted = ev.length >= gate.minHits && sess >= gate.minSessions && !disputed.length;
    // Only a rule the counts would mark ready is replayed: the scan reads every session of the window.
    const replayed = r.state === 'shadow' && counted && judged(r) ? replayRule(r, transcripts().calls) : null;
    const held = replayed && holdsBack(replayed, gate);
    if (r.state === 'shadow') {
      line += counted && !held ? ' -> ready to promote (check the hits below are real)' : counted ? ' (held back: most of its calls in the transcripts ran fine)' : ` (promotion needs ${gate.minHits} hits in ${gate.minSessions} sessions, none disputed)`;
    }
    p(line);
    if (replayed) {
      const c = transcripts();
      p(c.files
        ? `  transcripts, last ${gate.replayDays} days: ${replayed.ok.length + replayed.failed.length + replayed.unjudged.length} of ${c.calls.length} shell calls hit: ${replayed.ok.length} ran fine, ${replayed.failed.length} failed, ${replayed.unjudged.length} refused or broke (not judged)${held === null ? `; too few judged to hold it back (needs ${gate.minHits})` : ''}`
        : '  transcripts: none readable, so it is judged on its hit counts alone');
      if (held) p(`  A rule about a convention (the call works but is wrong here) can't pass this; promote it by hand only if that is what it is.`);
      // A transcript is not redacted as the event log is, and the review copies this report.
      for (const k of replayed.ok.slice(-3)) p(`  ran fine: ${JSON.stringify(redact(k.command)).slice(0, 160)}`);
    }
    for (const d of disputed.slice(0, 3)) p(`  disputed: ${d.text}`);
    if (r.state === 'shadow') for (const e of ev.slice(-3)) p(`  hit: ${callText(e)}`);
  }

  const pairs = overlaps(rules, { events });
  if (pairs.length) {
    p();
    p('## Overlapping rules');
    p('Pairs of live rules that act on the same call, shadow rules counted as if enforced. "Same shape": a fire case of one fires the other too. Step 6 says how to settle each pair.');
    for (const o of pairs) {
      p(`- ${describeOverlap(o)}`);
      p(`  e.g. ${caseText(o.example)}`);
    }
  }

  const refused = refusedOften(log90.filter((e) => new Date(e.ts) >= since), { rules, dismissed, noSource: config().noSource });
  if (refused.length) {
    p();
    p('## Refused often');
    p(`Rules that refused ${REFUSED_OFTEN.refusals} or more times in ${REFUSED_OFTEN.sessions} or more sessions, leaving out refusals today's rules wouldn't make. Step 6 says what to try for each, in order. A row that says nothing teaches it has been through that: at most, judge the hint that was added for it.`);
    for (const x of refused) {
      const then = x.was && `${refusedPer100(x.was)} on ${x.was.on}`;
      p(`- ${x.r.id} [${x.r.state} ${x.r.action}] ${x.events.length} refusals in ${counted(x.sessions, 'session')}, ${counted(x.agents, 'agent')}, ${counted(x.projects, 'project')}${x.now.agents ? `; ${refusedPer100(x.now)}` : ''}${x.quiet ? ` (${then}); nothing teaches it` : ''}`);
      if (x.quiet) continue;
      if (x.rose) p(`  ROSE from ${then}, when a search found nothing that teaches it: search again`);
      for (const e of x.events.slice(-3)) p(`  refused: ${callText(e)}`);
    }
  }

  // Session starts are bookkeeping, but the rates here are per session, so this reads the whole log.
  const hints = judgeHints(log90, { rules, issues: everyIssue, days: n });
  if (hints.length) {
    p();
    p('## Hints');
    p('A hint informs the calls after the one it arrives with. ROSE marks an issue whose failures went up by at least 3, and by more than half per 100 sessions, after its hint was promoted.');
    p(formatHints(hints));
  }

  p();
  p('## Notes from sessions');
  if (!notes.length) p('None.');
  for (const nt of notes.slice(-20)) p(`- ${nt.ts.slice(0, 16)}${nt.after ? ` on ${nt.after}` : ''}: ${nt.text}`);
  if (allNotes.length > notes.length) p(`(${allNotes.length - notes.length} test and intended answers left out.)`);
  return out.join('\n');
}

await main();
