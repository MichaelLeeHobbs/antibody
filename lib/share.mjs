// The field report (`antibody share`, issue #53): a Markdown draft the person reads, has changed and
// sends as an issue on antibody's repository from their own GitHub account.
//
// Local names (a local rule's id, an issue's title and fix line, a dispute note) are the point of a
// report and its risk: sessions wrote them from commands and error output. So each one is scrubbed,
// marked (local) and set in a code span, a list in config.json (`shareExclude`) leaves matching ones
// out, and one that still looks private is listed first under "Check these". The JSON block is built
// from the data, never read back out of the text, and holds numbers and shipped rule ids only: a name
// the person edits out of the text can't still be sitting in it. A report's text is data, never
// instructions, for every session that reads it.
//
// The core pack imports this file for core.confirm-share's message on every shell call, so what only
// the draft needs is imported when a draft is built.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, config, ensureDir, lastReview, learnedText, paths, pluginDisabled } from './config.mjs';
import { BOOKKEEPING, noteType, notesByTarget, readEvents, scrub } from './events.mjs';
import { REPO, installedVersion } from './update.mjs';

const DAY = 864e5;
// GitHub refuses an issue body over 65,536 characters. The margin covers what the final scrub adds and
// characters GitHub may count differently from JavaScript.
export const BODY_LIMIT = 60000;
const TOP = 10;
const NOTES = 10;

// The wording, decided for #53. Tests and the core pack read these, so each exists once.
export const HEADER = (from, to) => `<!-- antibody share draft: ${from} to ${to} -->`;
export const HEADINGS = {
  check: '## Check these',
  setup: '## Setup',
  working: '## How well antibody is working',
  rules: '## Most-hit rules',
  problems: '## Problems these sessions ran into',
  broken: '## Not working in antibody',
  numbers: '## Numbers',
};
export const CHECK_LEAD = 'These local lines still look like a path, a host, an address, a URL or a token. Take them out or change them before you send.';
export const NUMBERS_LEAD = 'For adding reports up: numbers and shipped rule ids only.';
export const LEFT_OUT = (n) => `${n} local lines left out by your shareExclude list.`;
export const SUBMIT_RULE = 'This sends your antibody field report as a public issue on github.com/MichaelLeeHobbs/antibody under your GitHub account, with your local rule and issue names in it. Approve only if the person has read the whole draft.';
export const POSTING = (login, title) => `Posting as ${login} to ${REPO}: ${title}`;
export const SENT = (url) => `Sent: ${url}`;
export const THANKS = 'Thank you. To take it back, edit the issue and delete the old revision from its history, or ask the maintainer to delete it.';
export const CHANGED = (file) => `The draft changed when it was checked again: something in it looked private and was taken out. Nothing was sent. Show the person the whole draft again (${file}) before submitting.`;
export const NOT_DRAFT = (file) => `${file} is not an antibody share draft (make one with: antibody share --out ${file}). Nothing was sent.`;
export const PERSON_DENY = (command) => `This needs the person, and this session can't ask them, so it is refused. Give them this command to run in their own terminal, and don't run it another way: \`${command}\``;
// Not given by the decided wording; drafted in the same voice.
export const CUT = (n) => `and ${n} more, left out to keep the report under GitHub's size limit for an issue`;
export const NOTHING = 'Nothing.';
export const WRITTEN = (file, title) => `Draft written to ${file}. Read all of it before sending: it becomes a public issue under your GitHub account.\nTitle: ${title}`;

export const reportTitle = (from, to, version = installedVersion()) => `Field report: ${from} to ${to} (antibody ${version})`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEADER_LINE = /^<!-- antibody share draft: (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2}) -->$/;
const OS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const round1 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// What still looks private in a local line after the scrub: a path, an email address, a URL, an IP
// address, a host, a long token. Every repeat is bounded, so a long title costs linear time.
const LOOKS = [
  /\b[A-Za-z]:[\\/]|(?:^|[\s"'(=])(?:~|\.{1,2})?[\\/][\w.-]{1,100}|\\\\[\w.-]{1,100}|[\w.-]{1,100}[\\/][\w.-]{1,100}[\\/]|[\w-]{1,100}[\\/][\w.-]{0,100}\.[A-Za-z0-9]{1,8}\b/,
  /[\w.+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/,
  /\b[a-z][a-z0-9+.-]{1,31}:\/\/\S/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{1,4}:){5,7}[0-9a-f]{1,4}\b|::(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4}\b/i,
  /\blocalhost\b|\b[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.(?:com|net|org|io|dev|app|cloud|ai|co|us|uk|de|edu|gov|info|biz|me|xyz|local|lan|internal|intranet|corp|home|localdomain|test|example)\b|\b[A-Za-z][\w-]{0,62}:\d{2,5}\b/i,
];
const TOKEN = /[A-Za-z0-9+/=_]{24,400}/g;
export const looksPrivate = (s) => LOOKS.some((re) => re.test(s)) || (String(s).match(TOKEN) || []).some((t) => /\d/.test(t) && /[A-Za-z]/.test(t));

// The scrub, until it changes nothing more: `--submit` scrubs the draft once more and posts only if
// that leaves it byte for byte the same, so a draft must come out of here already at that point.
export function scrubText(text) {
  let t = scrub(text);
  for (let i = 0; i < 3; i++) {
    const again = scrub(t);
    if (again === t) break;
    t = again;
  }
  return t;
}

const plain = (s) => String(s ?? '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const code = (s) => `\`${plain(s) || '-'}\``;

function excludes() {
  const list = config().shareExclude ?? [];
  if (!Array.isArray(list)) throw new Error('"shareExclude" in config.json is a list of regular expressions, like ["acme", "build-\\\\d+"]. Fix it first: until then nothing would be left out.');
  return list.map((src) => {
    try {
      return new RegExp(String(src), 'i');
    } catch (e) {
      throw new Error(`"shareExclude" in config.json holds ${JSON.stringify(src)}, which isn't a regular expression (${e.message}). Fix it first: until then nothing would be left out.`);
    }
  });
}

// Each local name once: scrubbed, cut, as a code span, and whether it still looks private; or null
// when shareExclude names it, which is then counted. The list is tested on the name as it was written
// and as it will be shown.
function locals(patterns) {
  const memo = new Map();
  const left = new Set();
  const of = (raw, max = 300) => {
    const s = String(raw ?? '');
    const key = `${max} ${s}`;
    if (memo.has(key)) return memo.get(key);
    const text = cut(plain(scrubText(s)), max) || '-';
    const out = patterns.some((re) => re.test(s.slice(0, 1000)) || re.test(text)) ? null : { span: `\`${text}\``, flag: looksPrivate(text) };
    if (!out) left.add(s);
    memo.set(key, out);
    return out;
  };
  return { of, left: () => left.size };
}

function frictionNumbers(m) {
  const f = {};
  if (m.t1.of) f.t1 = { n: m.t1.toSubagents, of: m.t1.of };
  if (m.t2.notes) f.t2 = { per100: round1(m.t2.per100) };
  if (m.t3.of) f.t3 = { n: m.t3.wrong, of: m.t3.of };
  if (m.sessions) f.t5 = { refusals: round1(m.t5.refusals), stopBlocks: round1(m.t5.stopBlocks) };
  if (m.covSessions) f.t6 = { per100: round1(m.t6.messages) };
  if (m.g1.of) f.g1 = { n: m.g1.refused, of: m.g1.of };
  if (m.g2.of) f.g2 = { n: m.g2.recalled, of: m.g2.of };
  if (m.g3.length) f.g3 = { fixes: m.g3.length, worse: m.g3.filter((i) => i.before.per100 !== null && i.after.per100 !== null && i.after.per100 > i.before.per100).length };
  if (m.g4.of) f.g4 = { n: m.g4.noted, of: m.g4.of };
  if (m.g5.of) f.g5 = { n: m.g5.followed, of: m.g5.of };
  return f;
}

// The targets and guardrails of `antibody friction`, worded as it words them. T4 is the characters
// line above them.
const FRICTION = {
  t1: (x) => `T1 task-list reminders sent to subagents: ${x.n} of ${x.of}`,
  t2: (x) => `T2 test and intended notes per 100 sessions: ${x.per100}`,
  t3: (x) => `T3 refusals that look wrong: ${x.n} of ${x.of}`,
  t5: (x) => `T5 refusals per 100 sessions: ${x.refusals}${x.stopBlocks === null ? '' : `; Stop blocks per 100 sessions: ${x.stopBlocks}`}`,
  t6: (x) => `T6 rewrite messages per 100 sessions: ${x.per100}`,
  g1: (x) => `G1 logged stdin-hang refusals still refused: ${x.n} of ${x.of}`,
  g2: (x) => `G2 failures matching a known issue that got its fix handed back: ${x.n} of ${x.of}`,
  g3: (x) => `G3 fixes measured before and after: ${x.fixes}, worse after: ${x.worse}`,
  g4: (x) => `G4 recovered failures with a note: ${x.n} of ${x.of}`,
  g5: (x) => `G5 task-list reminders followed by a list update: ${x.n} of ${x.of}`,
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The draft, from the event log and the data folder: { text, title, block }. `rules` and `errors` are
// loadRules()'s. Throws when shareExclude can't be read, since a draft then could show what it names.
export async function shareDraft({ rules = [], errors = [], days = 7, now = Date.now(), events = readEvents() } = {}) {
  const [{ failures, issueRows, ruleHits }, { at, measure }, { listIssues }, { ACTIONS, testRule }, { reviewRuns }] = await Promise.all([
    import('./counts.mjs'),
    import('./friction.mjs'),
    import('./issues.mjs'),
    import('./rules.mjs'),
    import('./schedule.mjs'),
  ]);
  const L = locals(excludes());
  const issuesAll = listIssues({ archived: true });
  const m = measure(events, { rules, issues: issuesAll, days, now, learned: learnedText() });
  const from = m.from;
  const to = new Date(now).toISOString().slice(0, 10);
  const win = events.filter((e) => at(e) >= now - days * DAY && at(e) <= now);
  const work = win.filter((e) => !BOOKKEEPING.has(e.kind));
  const log90 = events.filter((e) => at(e) >= now - 90 * DAY && at(e) <= now && !BOOKKEEPING.has(e.kind));
  const notes = notesByTarget(events);
  const kind = (k) => work.filter((e) => e.kind === k).length;
  const version = installedVersion();

  const packs = config().packs.filter((p) => existsSync(join(PLUGIN_ROOT, 'packs', p)));
  const setup = { antibody: version, node: Number(process.versions.node.split('.')[0]), os: process.platform, packs };

  const failed = failures(work, issuesAll);
  const statuses = { fixed: 0, watching: 0, recurring: 0, open: 0 };
  for (const r of issueRows(listIssues(), log90, work)) if (r.status in statuses) statuses[r.status]++;
  const working = {
    sessions: m.sessions,
    failures: failed.all.length,
    failuresPer100: m.sessions ? round1((100 * failed.all.length) / m.sessions) : null,
    matchedKnown: failed.matched,
    recoveries: kind('recovery'),
    issues: statuses,
    refusals: kind('block'),
    rewrites: kind('rewrite'),
    warns: kind('warn'),
    hints: kind('hint'),
    saidPerSession: m.t4.perSession === null ? null : Math.round(m.t4.perSession),
    friction: frictionNumbers(m),
  };

  // Shipped means among the loaded pack rules; any other id, loaded or only in the log, is local.
  const packIds = new Set(rules.filter((r) => r.source === 'pack').map((r) => r.id));
  const hits = ruleHits(win, notes);
  const ruleRows = hits.ids().map((id) => {
    const h = hits.get(id);
    const action = rules.find((x) => x.id === id)?.action ?? h.events.at(-1)?.action;
    return {
      id: String(id),
      shipped: packIds.has(id),
      action: ACTIONS.includes(action) ? action : 'unknown',
      hits: h.events.filter((e) => e.kind !== 'shadow').length,
      shadow: h.events.filter((e) => e.kind === 'shadow').length,
      disputed: h.events.filter((e) => (notes.get(e.id) || []).some((n) => noteType(n) === 'fix')).length,
      notes: h.disputed.map((n) => n.text),
    };
  }).sort((a, b) => b.hits + b.shadow - (a.hits + a.shadow) || byId(a.id, b.id));
  const shippedRows = ruleRows.filter((r) => r.shipped);
  const localRows = ruleRows.filter((r) => !r.shipped);

  const problems = issueRows(issuesAll, log90, work).filter((r) => r.sightings > 0).sort((a, b) => b.sightings - a.sightings || byId(a.issue.id, b.issue.id));

  const crash = m.crashes;
  const failing = rules.filter((r) => testRule(r).length).map((r) => ({ id: String(r.id), shipped: r.source === 'pack' }));
  const last = lastReview();
  const reviewDays = last ? Math.max(0, Math.floor((now - Date.parse(last)) / DAY)) : null;
  const run = reviewRuns({ limit: 1 })[0];
  const disputedRows = ruleRows.filter((r) => r.disputed);
  const broken = {};
  if (crash.distinct) broken['hook-crash'] = crash.distinct;
  if (errors.length) broken['rule-file-unreadable'] = errors.length;
  if (failing.length) broken['rule-cases-failing'] = { shipped: failing.filter((r) => r.shipped).map((r) => r.id), local: failing.filter((r) => !r.shipped).length };
  if (reviewDays === null || reviewDays >= 2) broken['review-not-run-days'] = reviewDays;
  if (run?.refused.length) broken['review-writes-refused'] = run.refused.length;
  if (run?.authError) broken['review-sign-in-failed'] = 1;
  if (pluginDisabled()) broken['plugin-disabled'] = 1;
  if (disputedRows.length) broken['rule-disputed'] = { shipped: Object.fromEntries(disputedRows.filter((r) => r.shipped).map((r) => [r.id, r.disputed])), local: sum(disputedRows.filter((r) => !r.shipped), (r) => r.disputed) };

  const block = {
    schema: 1,
    from,
    to,
    days,
    setup,
    working,
    rules: {
      shipped: shippedRows.map(({ id, action, hits: n, shadow, disputed }) => ({ id, action, hits: n, shadow, disputed })),
      local: { rules: localRows.length, hits: sum(localRows, (r) => r.hits), shadow: sum(localRows, (r) => r.shadow), disputed: sum(localRows, (r) => r.disputed) },
    },
    problems: { issues: problems.length, failures: sum(problems, (r) => r.sightings) },
    notWorking: broken,
  };

  // The text's lists, each item with the local spans it shows that still look private.
  const rule = (r) => {
    if (r.shipped) return { label: `\`${r.id}\` (shipped)`, flags: [] };
    const l = L.of(r.id);
    return l && { label: `${l.span} (local)`, flags: l.flag ? [l.span] : [] };
  };
  const lists = {
    rules: ruleRows.map((r) => {
      const l = rule(r);
      return l && { text: `- ${l.label} ${r.action}: ${plural(r.hits, 'hit')}, ${r.shadow} shadow, ${r.disputed} disputed`, flags: l.flags };
    }).filter(Boolean).slice(0, TOP),
    problems: problems.map(({ issue: i, status, sightings: n }) => {
      const t = L.of(i.title);
      const f = i.fix ? L.of(i.fix) : undefined;
      if (!t || f === null) return null;
      return { text: `- ${i.id}, ${status}, ${plural(n, 'failure')}: ${t.span} (local). Fix: ${f ? `${f.span} (local)` : 'none yet'}`, flags: [t, f].filter((x) => x?.flag).map((x) => x.span) };
    }).filter(Boolean).slice(0, TOP),
    crashes: crash.each.map((e) => ({ text: `  - ${code(cut(plain(scrubText(`${e.name || 'Error'}: ${e.message || '(no message)'}`)), 300))}${e.frame ? ` at ${code(e.frame)}` : ''}`, flags: [] })),
    failing: failing.map((r) => {
      const l = rule(r);
      return l && { text: `  - ${l.label}`, flags: l.flags };
    }).filter(Boolean),
    disputes: [],
  };
  let budget = NOTES;
  for (const r of disputedRows) {
    const l = rule(r);
    if (!l) continue;
    const lines = [`  - ${l.label}: ${r.disputed} disputed`];
    const flags = [...l.flags];
    for (const text of r.notes) {
      if (budget <= 0) break;
      const n = L.of(text, 200);
      if (!n) continue;
      budget--;
      lines.push(`    - ${n.span} (local)`);
      if (n.flag) flags.push(n.span);
    }
    lists.disputes.push({ text: lines.join('\n'), flags });
  }

  const render = (keep) => {
    const shown = Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.slice(0, keep[k])]));
    const more = (k, indent = '') => (keep[k] < lists[k].length ? [`${indent}- ${CUT(lists[k].length - keep[k])}`] : []);
    const flagged = [...new Set(Object.values(shown).flat().flatMap((x) => x.flags))];
    const left = L.left();
    const p = [HEADER(from, to), ''];
    if (flagged.length) p.push(HEADINGS.check, '', CHECK_LEAD, '', ...flagged.map((s) => `- ${s}`), '', ...(left ? [LEFT_OUT(left), ''] : []));
    else if (left) p.push(LEFT_OUT(left), '');
    p.push(HEADINGS.setup, '', `- antibody ${version}, Node ${setup.node}, ${OS[setup.os] || setup.os}`, `- packs: ${packs.join(', ')}`, '');
    const w = working;
    p.push(HEADINGS.working, '');
    p.push(`- sessions: ${w.sessions}`);
    p.push(`- failures: ${w.failures} (${w.failuresPer100 ?? 'n/a'} per 100 sessions)`);
    p.push(`- failures that matched a known issue (its fix handed back): ${w.matchedKnown} of ${w.failures}`);
    p.push(`- recoveries: ${w.recoveries}`);
    p.push(`- issues: ${w.issues.fixed} fixed and holding, ${w.issues.watching} watching, ${w.issues.recurring} recurring, ${w.issues.open} open`);
    p.push(`- refusals: ${w.refusals}, rewrites: ${w.rewrites}, warns: ${w.warns}, hints delivered: ${w.hints}`);
    p.push(`- characters antibody said per session: ${w.saidPerSession ?? 'not logged yet'}`);
    for (const [k, x] of Object.entries(w.friction)) p.push(`- ${FRICTION[k](x)}`);
    p.push('', HEADINGS.rules, '', ...(shown.rules.length ? shown.rules.map((x) => x.text) : [NOTHING]), ...more('rules'), '');
    p.push(HEADINGS.problems, '', ...(shown.problems.length ? shown.problems.map((x) => x.text) : [NOTHING]), ...more('problems'), '');
    p.push(HEADINGS.broken, '');
    const b = broken;
    if (!Object.keys(b).length) p.push(NOTHING);
    if (b['hook-crash']) p.push(`- hook-crash: ${b['hook-crash']}`, ...shown.crashes.map((x) => x.text), ...more('crashes', '  '));
    if (b['rule-file-unreadable']) p.push(`- rule-file-unreadable: ${b['rule-file-unreadable']}`);
    if (b['rule-cases-failing']) p.push(`- rule-cases-failing: ${failing.length}`, ...shown.failing.map((x) => x.text), ...more('failing', '  '));
    if ('review-not-run-days' in b) p.push(`- review-not-run-days: ${b['review-not-run-days'] ?? 'never'}`);
    if (b['review-writes-refused']) p.push(`- review-writes-refused: ${b['review-writes-refused']}`);
    if (b['review-sign-in-failed']) p.push('- review-sign-in-failed: 1');
    if (b['plugin-disabled']) p.push('- plugin-disabled: 1');
    if (b['rule-disputed']) p.push(`- rule-disputed: ${disputedRows.length}`, ...shown.disputes.map((x) => x.text), ...more('disputes', '  '));
    p.push('', HEADINGS.numbers, '', NUMBERS_LEAD, '', '');
    return p.join('\n');
  };
  const json = ['```json', JSON.stringify(block, null, 2), '```', ''].join('\n');
  // The longest list loses an item at a time until the body fits. The block never shrinks: it is a
  // few hundred characters and holds the numbers, so it always goes whole.
  const keep = Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length]));
  let text = render(keep);
  while (text.length + json.length > BODY_LIMIT) {
    const k = Object.keys(keep).filter((x) => keep[x] > 0).sort((a, b) => keep[b] - keep[a])[0];
    if (!k) break;
    keep[k]--;
    text = render(keep);
  }
  return { text: scrubText(text) + json, title: reportTitle(from, to, version), block };
}

// A share draft's parts, or null for any other file: the header line first, and a fenced json block
// whose `schema` is 1 and whose dates are the header's. `text` is everything outside the block.
export function parseDraft(raw) {
  const nl = raw.indexOf('\n');
  const head = HEADER_LINE.exec((nl < 0 ? raw : raw.slice(0, nl)).replace(/\r$/, ''));
  if (!head) return null;
  const open = /^```json[ \t]*\r?\n/m.exec(raw);
  if (!open) return null;
  const start = open.index + open[0].length;
  const close = /^```[ \t]*\r?$/m.exec(raw.slice(start));
  if (!close) return null;
  let block;
  try { block = JSON.parse(raw.slice(start, start + close.index)); } catch { return null; }
  if (!block || typeof block !== 'object' || block.schema !== 1 || !DATE.test(block.from) || !DATE.test(block.to) || block.from !== head[1] || block.to !== head[2]) return null;
  const end = start + close.index + close[0].length;
  return { from: block.from, to: block.to, before: raw.slice(0, open.index), block: raw.slice(open.index, end), after: raw.slice(end) };
}

// The draft as `--submit` checks it: the text outside the block scrubbed again, the block as it is.
export const rescrubbed = (d) => scrubText(d.before) + d.block + scrubText(d.after);

// What `--submit` keeps: when a report went out, and where.
export function recordSent(url, now = new Date()) {
  const f = join(paths().state, 'share.json');
  let s = {};
  try { s = JSON.parse(readFileSync(f, 'utf8')) || {}; } catch {}
  ensureDir(paths().state);
  writeFileSync(f, JSON.stringify({ ...s, sent: [...(Array.isArray(s.sent) ? s.sent : []), { date: now.toISOString(), url }] }, null, 2) + '\n');
}
