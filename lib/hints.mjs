// What each hint did for the issue it names, read from the event log; `antibody report` prints it.
// A hint is a rule with action `hint`. It informs the calls after the one it arrives with, so a
// failure on that first call is one no hint can stop.
import { at, count, ids, num } from './friction.mjs';
import { TROUBLE, matches } from './issues.mjs';

const DAY = 864e5;
// An issue's failures are compared over this many days before and after its hint was promoted.
export const SPAN_DAYS = 7;

// An agent is a session or one of its subagents.
const agentOf = (e) => `${e.session_id} ${e.agent_id || ''}`;

// Whether an issue's failures rose from one span to the next: by at least 3, and by more than half
// per 100 sessions. Most issues see under 10 failures a week, so anything smaller is noise.
export const rose = (before, after) => after.n - before.n >= 3 && before.per100 !== null && after.per100 !== null && after.per100 > 1.5 * before.per100;

// One row per hint in effect. `events` is the whole log, session starts included: the rates count
// every session, and an agent's first match may be older than the window. For a hint that names an
// issue with a matcher, the row holds:
//   reached   agents in the window it was delivered to (in shadow: where it would have been)
//   failures  the issue's failures in the window, each in one of three groups:
//     after   in an agent, after the trigger first matched there: a hint could have helped
//     first   on that first matching call itself (the same call id): only a deny can stop these
//     never   in an agent where the trigger had not matched: the trigger is too narrow
//   change    for an enforced hint, the issue's failures per 100 sessions in the 7 days before and
//             after its `stateChanged` (a date, so the day of the change counts as after)
export function judge(events, { rules = [], issues = [], days = 7, now = Date.now() } = {}) {
  const from = now - days * DAY;
  const log = events.filter((e) => at(e) <= now);
  return rules.filter((r) => r.action === 'hint' && r.state !== 'retired').map((r) => {
    const row = { id: r.id, state: r.state, issue: r.issue || null };
    const issue = issues.find((i) => i.id === r.issue);
    const cant = !r.issue ? 'it names no issue' : !issue ? 'no such issue' : !Object.keys(issue.when || {}).length ? 'its issue has no "when" matcher' : null;
    if (cant) return { ...row, cant };
    // The trigger's first match in each agent: a delivery, or a shadow hit where one would have been.
    const first = new Map();
    const reached = new Set();
    for (const e of log) {
      if (e.rule !== r.id || (e.kind !== 'hint' && e.kind !== 'shadow')) continue;
      const a = agentOf(e);
      if (!first.has(a) || at(e) < at(first.get(a))) first.set(a, e);
      if (at(e) >= from && e.kind === (r.state === 'shadow' ? 'shadow' : 'hint')) reached.add(a);
    }
    const failed = log.filter((e) => TROUBLE.has(e.kind) && matches(issue, e));
    const groups = { after: 0, first: 0, never: 0 };
    const inWindow = failed.filter((e) => at(e) >= from);
    for (const e of inWindow) {
      const f = first.get(agentOf(e));
      groups[f?.call && f.call === e.call ? 'first' : f && at(e) >= at(f) ? 'after' : 'never']++;
    }
    const cut = Date.parse(r.stateChanged);
    let change = null;
    if (r.state === 'enforce' && Number.isFinite(cut) && cut <= now) {
      const rate = (a, b) => {
        const n = failed.filter((e) => at(e) >= a && at(e) < b).length;
        const sessions = ids(log.filter((e) => at(e) >= a && at(e) < b)).size;
        return { n, sessions, per100: sessions ? (100 * n) / sessions : null };
      };
      const before = rate(cut - SPAN_DAYS * DAY, cut);
      const after = rate(cut, cut + SPAN_DAYS * DAY);
      change = { at: r.stateChanged, before, after, days: Math.min(SPAN_DAYS, (now - cut) / DAY), rose: rose(before, after) };
    }
    return { ...row, reached: reached.size, failures: inWindow.length, ...groups, change };
  });
}

export function format(rows) {
  const out = [];
  for (const r of rows) {
    const head = `- ${r.id} [${r.state}]${r.issue ? ` for ${r.issue}` : ''}`;
    if (r.cant) { out.push(`${head}: can't be judged: ${r.cant}`); continue; }
    out.push(`${head}: ${r.state === 'shadow' ? 'would have reached' : 'reached'} ${count(r.reached, 'agent')}`);
    out.push(`  ${count(r.failures, 'failure')} of ${r.issue}: ${r.after} in an agent after the hint's first match there (a hint could have helped), ${r.first} on the first matching call itself (only a deny can stop these), ${r.never} where the trigger had not matched in that agent (the trigger is too narrow)`);
    const c = r.change;
    if (c) out.push(`  ${c.rose ? 'ROSE ' : ''}per 100 sessions, ${SPAN_DAYS} days before and after ${c.at}: ${num(c.before.per100)} -> ${num(c.after.per100)} (${count(c.before.n, 'failure')} in ${count(c.before.sessions, 'session')}, then ${c.after.n} in ${c.after.sessions}${c.days < SPAN_DAYS ? `; ${num(c.days)} of the ${SPAN_DAYS} days after so far` : ''})`);
    else if (r.state === 'enforce') out.push('  no rates before and after: the rule has no stateChanged date');
  }
  return out.join('\n');
}
