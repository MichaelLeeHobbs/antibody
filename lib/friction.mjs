// What antibody itself costs the sessions it runs in, and whether its wins still hold. Read from the
// event log only; nothing is changed. The T and G labels are the targets and guardrails of the
// friction work (issue #30), so each round of it is scored the same way. The last section is what
// learned.md loads and where the issues its lines name fail (issue #36), read from the log and the file.
import { learnedText } from './config.mjs';
import { BOOKKEEPING, noteType, notesByTarget, readEvents } from './events.mjs';
import { TROUBLE, findMatches, listIssues, matches } from './issues.mjs';
import { verdictOf } from './rules.mjs';

const DAY = 864e5;
// A task-list reminder worked when the list changed this soon after it.
const FOLLOW_MS = 5 * 60000;

export const at = (e) => Date.parse(e.ts) || 0;
export const ids = (xs) => new Set(xs.map((e) => e.session_id).filter(Boolean));
// An agent is a session or one of its subagents.
export const agentOf = (e) => `${e.session_id} ${e.agent_id || ''}`;
// A hint's own traffic: its delivery, its one match per agent in shadow (both carry action "hint")
// and what it said. Its trigger matches normal use, so these land in nearly every session, and a
// count of sessions that includes them grows once a hint exists.
export const ofHint = (e) => e.action === 'hint' || (e.kind === 'said' && e.what === 'hint');
// An issue's failures per 100 sessions from time `a` up to `b`: `failed` holds its failures, and
// `log` the events whose sessions count.
export function rate(failed, log, a, b) {
  const within = (e) => at(e) >= a && at(e) < b;
  const n = failed.filter(within).length;
  const sessions = ids(log.filter(within)).size;
  return { n, sessions, per100: sessions ? (100 * n) / sessions : null };
}
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);

// antibody's own hook crashes among `events` in the last `days` calendar days (UTC, today included,
// so never more days than that): distinct by message and frame, as the hook records each at most once
// a day, the days they fell on, the newest, and the newest of each distinct crash. `antibody doctor`
// prints the same count.
export function crashes(events, { days = 7, now = Date.now() } = {}) {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  const from = today.getTime() - (days - 1) * DAY;
  const errs = events.filter((e) => e.kind === 'error' && at(e) >= from);
  const each = new Map();
  for (const e of errs) each.set(JSON.stringify([e.message ?? null, e.frame ?? null]), e);
  return { distinct: each.size, days: new Set(errs.map((e) => String(e.ts).slice(0, 10))).size, newest: errs.at(-1) ?? null, each: [...each.values()] };
}
export const crashCount = (c) => `${c.distinct} distinct ${c.distinct === 1 ? 'crash' : 'crashes'} on ${c.days} ${c.days === 1 ? 'day' : 'days'}`;
const ISSUE_ID = /\bAB-\d{4,}\b/g;
const NO_TYPE = '(no type)';
// Parts of the session-start message counted on their own: the field report question, the weekly ask
// and what the session is told to do with the notices go out in the one `said` event of the start,
// which lists each part's characters.
const OWN_PARTS = ['share-question', 'share-ask', 'instructions'];

// The numbers, from a list of events. `now` and `days` set the window; session starts and `said`
// events exist only from the release that added them, so what needs them is counted from the first one.
// `learned` is the text of learned.md.
export function measure(events, { rules = [], issues = [], days = 7, now = Date.now(), learned = '' } = {}) {
  const from = now - days * DAY;
  const win = events.filter((e) => at(e) >= from && at(e) <= now);
  // An `error` event says nothing about when session starts and what antibody said began to be logged.
  const firstBook = events.find((e) => BOOKKEEPING.has(e.kind) && e.kind !== 'error');
  const covFrom = firstBook ? Math.max(from, at(firstBook)) : null;
  const cov = covFrom === null ? [] : win.filter((e) => at(e) >= covFrom);
  const sessions = ids(win).size;
  const covSessions = ids(cov).size;
  const per100 = (n, of = sessions) => (of ? (100 * n) / of : null);
  const said = cov.filter((e) => e.kind === 'said');
  const saidAs = (what) => said.filter((e) => e.what === what);
  const byTarget = notesByTarget(events);
  const fixNoted = (e) => (byTarget.get(e.id) || []).some((n) => noteType(n) === 'fix');

  const notes = win.filter((e) => e.kind === 'note');
  const soft = notes.filter((n) => noteType(n) !== 'fix');

  const blocks = win.filter((e) => e.kind === 'block');
  const passes = (e) => !/^(deny|ask):/.test(verdictOf(e, rules));
  const passNow = blocks.filter(passes);
  const disputed = blocks.filter(fixNoted);
  const wrong = new Set([...passNow, ...disputed].map((e) => e.id));

  const what = {};
  const addSaid = (w, chars) => { what[w] = { n: (what[w]?.n || 0) + 1, chars: (what[w]?.chars || 0) + chars }; };
  for (const e of said) {
    let rest = e.chars || 0;
    let split = false;
    for (const w of OWN_PARTS) {
      const c = e.parts?.[w];
      if (!Number.isFinite(c) || c <= 0) continue;
      addSaid(w, c);
      rest -= c;
      split = true;
    }
    if (rest > 0 || !split) addSaid(e.what, Math.max(0, rest));
  }

  const hangs = events.filter((e) => e.kind === 'block' && e.rule === 'core.stdin-hang');
  // A rewrite holds only because core.stdin-hang, enforced, then passed the rewritten command: with
  // it in shadow or retired, a rewrite that left a hanging stage would read as held.
  const hangRule = rules.some((r) => r.id === 'core.stdin-hang' && r.state === 'enforce');
  const held = (v) => /^(deny|ask):/.test(v) || (hangRule && v.startsWith('rewrite:'));

  const matched = cov.filter((e) => ['failure', 'timeout', 'interrupt'].includes(e.kind) && findMatches(e, issues).length);
  const recalled = new Set(saidAs('recall').map((e) => e.about));

  // Sessions that logged something other than bookkeeping: the same count before and after session
  // starts were logged, so a rate before a fix and one after it can be compared. A hint is left out
  // (`ofHint`): it lands in nearly every session, and a fix would read better for it.
  const active = events.filter((e) => !BOOKKEEPING.has(e.kind) && !ofHint(e));
  const fixed = [];
  for (const i of issues.filter((x) => x.fixedAt && Object.keys(x.when || {}).length)) {
    const seen = events.filter((e) => TROUBLE.has(e.kind) && at(e) <= now && matches(i, e));
    const cut = Date.parse(i.fixedAt);
    if (seen.length < 10 || !(cut < now - DAY)) continue;
    const start = Math.min(at(seen[0]), cut);
    fixed.push({ id: i.id, title: i.title, fixedAt: i.fixedAt.slice(0, 10), before: rate(seen, active, start, cut), after: rate(seen, active, cut, now + 1) });
  }
  fixed.sort((a, b) => b.before.n + b.after.n - (a.before.n + a.after.n));

  const recovered = new Set(events.filter((e) => e.kind === 'recovery').map((e) => e.after));
  // A failure the hook classed itself (`auto`) was never asked for a note, so it isn't held against G4.
  const failed = win.filter((e) => (e.kind === 'failure' || e.kind === 'timeout') && !e.auto && recovered.has(e.id) && !findMatches(e, issues).length);

  // Failures on a missing path that were handed tracked candidates (issue #40): the `said` event of
  // each carries how many, and `about` is the failure a recovery would name.
  const suggested = said.filter((e) => e.suggested > 0);

  const nudges = cov.filter((e) => e.kind === 'stale-plan' && !e.agent_id);
  const nudgeIds = new Set(nudges.map((e) => e.id));
  const followed = new Set(events.filter((e) => e.kind === 'plan-update' && nudgeIds.has(e.after) && e.afterMs <= FOLLOW_MS).map((e) => e.after));

  // What learned.md loads: its size at each session start, and the subagent starts by type. Which
  // agent types load it is Claude Code's choice, so the two are never multiplied into a total.
  const sized = win.filter((e) => e.kind === 'session' && Number.isFinite(e.learned));
  const firstAgent = events.find((e) => e.kind === 'agent');
  const spawned = win.filter((e) => e.kind === 'agent');
  // A Map, because an agent type is the person's own text and could be `constructor`.
  const tally = new Map();
  for (const e of spawned) tally.set(e.agent_type || NO_TYPE, (tally.get(e.agent_type || NO_TYPE) || 0) + 1);
  const types = Object.fromEntries(tally);

  // Where the issues its lines name fail. A line is a list item. An agent is a session or one of its
  // subagents, and a failure is the agent's first of that issue or a repeat, wherever in the log the
  // first one was. Counted from the first logged session start, like what antibody said.
  const lines = String(learned).split('\n').filter((l) => /^\s*[-*]\s/.test(l));
  const named = [...new Set(lines.flatMap((l) => l.match(ISSUE_ID) || []))];
  const landedOn = new Map();
  for (const l of lines) for (const [, id, day] of l.matchAll(/\b(AB-\d{4,}),\s*(\d{4}-\d{2}-\d{2})\b/g)) landedOn.set(id, day);
  const split = named.map((id) => {
    const i = issues.find((x) => x.id === id);
    if (!i) return { id, cant: 'no such issue' };
    if (!Object.keys(i.when || {}).length) return { id, title: i.title, cant: 'its issue has no "when" matcher' };
    const row = { id, title: i.title, main: 0, sub: 0, first: 0, repeat: 0 };
    const failed = new Set();
    for (const e of events) {
      if (!TROUBLE.has(e.kind) || at(e) > now || !matches(i, e)) continue;
      const agent = agentOf(e);
      const first = !failed.has(agent);
      failed.add(agent);
      if (covFrom === null || at(e) < covFrom) continue;
      row[e.agent_id ? 'sub' : 'main']++;
      row[first ? 'first' : 'repeat']++;
    }
    // Did the line work? Its issue's failures per 100 sessions in the 7 days before the line landed and
    // the 7 days after. The landing date is the one the line carries, `(AB-0012, 2026-12-07)`: an
    // issue's fix date moves with every fix to it (a rule, a hint), so it can't say when the line came.
    // Per session, never per day: sessions doubled in one week of the 2026-12-06 review. The kinds are
    // the issue's own: one about a slow command counts `slow`.
    const landed = landedOn.get(id);
    const cut = Date.parse(landed);
    if (Number.isFinite(cut)) {
      const kinds = new Set([...TROUBLE, ...[].concat(i.when?.kind || [])]);
      const seen = events.filter((e) => kinds.has(e.kind) && e.kind !== 'recovery' && matches(i, e));
      row.since = landed;
      if (now < cut + 7 * DAY) row.pending = true;
      else {
        row.before = rate(seen, active, cut - 7 * DAY, cut);
        row.after = rate(seen, active, cut, cut + 7 * DAY);
        // Knowledge is retired on evidence it doesn't work, never on silence: with fewer than 3 failures
        // on the two sides together (the bar the hint check's ROSE uses), or none before, there is
        // nothing to judge, and the line stays.
        row.falling = row.before.n + row.after.n < 3 || !row.before.n || row.before.per100 === null || row.after.per100 === null ? null : row.after.per100 < row.before.per100;
      }
    }
    return row;
  });

  return {
    days,
    from: new Date(from).toISOString().slice(0, 10),
    sessions,
    started: ids(win.filter((e) => e.kind === 'session')).size,
    covFrom: covFrom === null ? null : new Date(covFrom).toISOString(),
    covPartial: covFrom !== null && covFrom - from > DAY / 24,
    covSessions,
    crashes: crashes(win, { days, now }),
    t1: { toSubagents: saidAs('stale-plan').filter((e) => e.agent_id).length, of: saidAs('stale-plan').length },
    t2: { soft: soft.length, notes: notes.length, per100: per100(soft.length), auto: win.filter((e) => e.auto).length },
    t3: { wrong: wrong.size, of: blocks.length, passNow: passNow.length, disputed: disputed.length },
    t4: { chars: sum(said, (e) => e.chars), perSession: covSessions ? sum(said, (e) => e.chars) / covSessions : null, what },
    t5: { refusals: per100(blocks.length), stopBlocks: per100(saidAs('stop').length, covSessions), notes: per100(notes.length), stopYield: { fixed: saidAs('stop').filter((e) => (e.events || []).some((id) => fixNoted({ id }))).length, of: saidAs('stop').length } },
    t6: { messages: per100(saidAs('rewrite').length, covSessions), rewrites: per100(win.filter((e) => e.kind === 'rewrite').length) },
    g1: { refused: hangs.filter((e) => held(verdictOf(e, rules))).length, of: hangs.length },
    g2: { recalled: matched.filter((e) => recalled.has(e.id)).length, of: matched.length },
    g3: fixed.slice(0, 10),
    g4: { noted: failed.filter((e) => byTarget.has(e.id)).length, fix: failed.filter(fixNoted).length, of: failed.length },
    g5: { followed: followed.size, of: nudges.length },
    suggest: { failures: suggested.length, candidates: sum(suggested, (e) => e.suggested), recovered: suggested.filter((e) => recovered.has(e.about)).length },
    learned: {
      starts: sized.length,
      of: win.filter((e) => e.kind === 'session').length,
      perStart: sized.length ? sum(sized, (e) => e.learned) / sized.length : null,
      last: sized.length ? sized.at(-1).learned : null,
      agents: firstAgent ? { since: at(firstAgent) - from > DAY / 24 ? firstAgent.ts : null, n: spawned.length, types } : null,
      lines: lines.length,
      unnamed: lines.filter((l) => !l.match(ISSUE_ID)).length,
      counted: covFrom !== null,
      issues: split,
    },
  };
}

export const num = (v, digits = 1) => (v === null || v === undefined ? 'n/a' : v.toLocaleString('en-US', { maximumFractionDigits: digits }));
const share = (a, b) => (b ? `${a} of ${b} (${num((100 * a) / b)}%)` : `${a} of ${b}`);
export const count = (n, one) => `${num(n, 0)} ${one}${n === 1 ? '' : 's'}`;
export const stamp = (iso) => iso.slice(0, 16).replace('T', ' ');

export function format(m) {
  const out = [];
  const p = (s = '') => out.push(s);
  const none = 'not in this log yet (logged from the release that added `antibody friction`)';
  const later = 'not in this log yet (logged from the release that added the `agent` event)';
  const book = m.covFrom !== null;
  p(`# antibody friction, last ${m.days} days (since ${m.from})`);
  p();
  p(`Sessions: ${m.sessions}${book ? `, ${m.started} with a logged start` : ''}. Rates are per 100 sessions.`);
  if (!book) p('No session starts are logged in this window, so only sessions that hit an event are counted and every rate reads high.');
  else if (m.covPartial) p(`What antibody said and session starts are logged only since ${stamp(m.covFrom)}; T1, T4, T6, G2, G5, the Stop blocks, the missing-path failures and the failures of learned.md's issues cover that part of the window (${m.covSessions} sessions). The other rates still miss the quiet sessions before it.`);
  p(`antibody's own hook crashes: ${m.crashes.distinct ? `${crashCount(m.crashes)} (antibody doctor shows the newest)` : 'none logged'}`);
  p();
  p('## What it cost');
  p(`- T1 task-list reminders sent to subagents: ${book ? share(m.t1.toSubagents, m.t1.of) : none}`);
  p(`- T2 test and intended notes: ${num(m.t2.per100)} per 100 sessions; ${share(m.t2.soft, m.t2.notes)} notes. Classed by the hook without asking: ${m.t2.auto}`);
  p(`- T3 refusals that look wrong: ${share(m.t3.wrong, m.t3.of)}: ${m.t3.passNow} pass today's rules, ${m.t3.disputed} disputed by a note. A hand-labelled sample isn't counted here.`);
  const parts = Object.entries(m.t4.what).sort((a, b) => b[1].chars - a[1].chars).map(([k, v]) => `${k} ${v.n}x ${num(v.chars, 0)}`);
  p(`- T4 characters said to the model: ${book ? `${num(m.t4.perSession, 0)} per session${parts.length ? ` (${parts.join(', ')})` : ''}` : none}`);
  p(`- T5 forced extra turns: refusals ${num(m.t5.refusals)}, Stop blocks ${book ? num(m.t5.stopBlocks) : 'n/a'}, notes ${num(m.t5.notes)} (a note sent on its own is a turn; the log can't tell which were)`);
  if (book) p(`  Stop blocks that got a fix note for a call they listed: ${share(m.t5.stopYield.fixed, m.t5.stopYield.of)}`);
  p(`- T6 rewrite messages: ${book ? num(m.t6.messages) : 'n/a'} (rewrites applied: ${num(m.t6.rewrites)})`);
  p();
  p('## What must hold');
  p(`- G1 logged stdin-hang refusals still refused, or rewritten to a form that reads no stdin: ${share(m.g1.refused, m.g1.of)}. Rule cases: run antibody test.`);
  p(`- G2 failures matching a known issue that got its fix handed back: ${book ? `${share(m.g2.recalled, m.g2.of)}; one logged before its issue had a matcher counts as missed` : none}`);
  p('- G3 failures per 100 sessions before and after each fix (blocks and warns are the rule working and aren\'t counted):');
  if (!m.g3.length) p('  none with 10 or more sightings and a fix older than a day');
  for (const i of m.g3) {
    const worse = i.before.per100 !== null && i.after.per100 !== null && i.after.per100 > i.before.per100;
    p(`  ${worse ? 'WORSE ' : ''}${i.id} (fixed ${i.fixedAt}): ${num(i.before.per100)} -> ${num(i.after.per100)} (${i.before.n} in ${i.before.sessions} sessions, then ${i.after.n} in ${i.after.sessions})  ${String(i.title).slice(0, 70)}`);
  }
  p(`- G4 recovered failures with a note: ${share(m.g4.noted, m.g4.of)}; with a fix note: ${share(m.g4.fix, m.g4.of)}`);
  p(`- G5 task-list reminders followed by a list update within ${FOLLOW_MS / 60000} minutes: ${book ? share(m.g5.followed, m.g5.of) : none}`);
  const s = m.suggest;
  // A recovery is a later shell call that runs the failed one's job again (commandWords()), and a failed Read,
  // Grep or Glob has no command, so a real log holds none for these failures. The line says so
  // whenever there is anything to count.
  const given = !s.failures ? '0' : `${s.failures} (${count(s.candidates, 'candidate')})${s.recovered ? `; followed by a recovery: ${share(s.recovered, s.failures)}` : ''}. A recovery is logged only for shell calls, so whether one followed can't be measured for Read, Grep and Glob yet.`;
  p(`- Missing-path failures given the tracked files of that name: ${book ? given : 'not in this log yet (counted from the release that hands them back)'}`);
  p();
  p('## What learned.md loads, and where its issues fail');
  const l = m.learned;
  const unsized = l.of - l.starts;
  p(`- learned.md at a session start: ${l.starts ? `${num(l.perStart, 0)} characters on average over ${count(l.starts, 'start')}, ${num(l.last, 0)} at the latest${unsized ? ` (${count(unsized, 'more start')} didn't log it)` : ''}` : later}`);
  const types = l.agents ? Object.entries(l.agents.types).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') : '';
  p(`- Subagent starts${l.agents?.since ? ` (logged since ${stamp(l.agents.since)})` : ''}: ${l.agents ? `${l.agents.n}${types ? ` (${types})` : ''}. Which agent types load learned.md is Claude Code's choice and isn't in the log, so no total is worked out.` : later}`);
  const head = '- Failures of the issues its lines name';
  if (!l.lines) p(`${head}: learned.md has no lines`);
  else if (!l.counted) p(`${head}: not counted in this log (they are counted from the first logged session start)`);
  else p(`${head}, in the main session or a subagent, and the first of that issue in its session or subagent or a repeat:`);
  for (const i of l.lines && l.counted ? l.issues : []) {
    p(i.cant ? `  ${i.id}: can't be counted: ${i.cant}` : `  ${i.id}: ${count(i.main + i.sub, 'failure')}: ${i.main} main session, ${i.sub} subagent; ${i.first} first, ${i.repeat} repeat  ${String(i.title ?? '').slice(0, 70)}`);
    if (i.cant) continue;
    if (!i.since) p('    its line has no landing date (`(AB-0000, YYYY-MM-DD)`), so it is not judged');
    else if (i.pending) p(`    line landed ${i.since}: less than 7 days ago, not judged yet`);
    else p(`    ${i.falling === false ? 'NOT FALLING ' : ''}per 100 sessions, 7 days before and after the line landed on ${i.since}: ${num(i.before.per100)} -> ${num(i.after.per100)} (${i.before.n} in ${i.before.sessions} sessions, then ${i.after.n} in ${i.after.sessions})${i.falling === null ? (!i.before.n ? '; none before, so nothing to fall from' : i.before.n + i.after.n < 3 ? '; too few to compare' : '; no sessions on one side, so not compared') : ''}`);
  }
  if (l.lines) p(`  no issue named: ${l.unnamed} of ${count(l.lines, 'line')}`);
  return out.join('\n');
}

export function friction(days, { rules }) {
  return format(measure(readEvents(), { rules, issues: listIssues({ archived: true }), days, learned: learnedText() }));
}
