// What each hint did for the issue it names, read from the event log; `antibody report` prints it.
// A hint is a rule with action `hint`. It informs the calls after the one it arrives with, so a
// failure on that first call is one no hint can stop.
import { agentOf, at, count, num, ofHint, rate, stamp } from './friction.mjs';
import { TROUBLE, matches } from './issues.mjs';

const DAY = 864e5;
// An issue's failures are compared over this many days before and after its hint was promoted.
export const SPAN_DAYS = 7;

// Whether an issue's failures rose from one span to the next: by at least 3, and by more than half
// per 100 sessions. Most issues see under 10 failures a week, so anything smaller is noise. The two
// rates are compared as whole numbers: as fractions, exactly half again can come out a hair over.
export const rose = (before, after) => after.n - before.n >= 3 && before.sessions > 0 && after.sessions > 0 && 2 * after.n * before.sessions > 3 * before.n * after.sessions;

// One row per hint in effect. `events` is the whole log, session starts included: the rates count
// every session, and an agent's first match may be older than the window. For a hint that names an
// issue with a matcher, the row holds:
//   reached   agents in the window it was delivered to (in shadow: where it would have been)
//   failures  the issue's failures in the window, each counted once:
//     early   before the hint's first hit in any agent: it wasn't there to be judged
//     after   in an agent, after the trigger first matched there: a hint could have helped
//     first   on that first matching call itself (the same call id): only a deny can stop these
//     never   in an agent where the trigger had not matched: the trigger is too narrow
//   change    for an enforced hint, the issue's failures per 100 sessions in the 7 days before its
//             `stateChanged` and the 7 days after. `stateChanged` is a date, and a failure that
//             morning may be from before the change, so that day is in neither span. `cant` says why
//             the two rates can't be compared, when they can't, and then no rise is flagged.
export function judge(events, { rules = [], issues = [], days = 7, now = Date.now() } = {}) {
  const from = now - days * DAY;
  const log = events.filter((e) => at(e) <= now);
  // Session starts are logged only from the release that added them. Before the first one, only
  // sessions that hit an event are seen, and a rate per 100 sessions reads high.
  const started = log.filter((e) => e.kind === 'session').reduce((min, e) => (min && at(min) <= at(e) ? min : e), null);
  // The sessions a rate counts leave out every hint's own events. A session with no logged start (a
  // resumed one, or one from before the span) is seen only if something else logged in it; counted
  // through its hint, it would be seen after the promotion and not before, and hide a rise.
  const seen = log.filter((e) => !ofHint(e));
  return rules.filter((r) => r.action === 'hint' && r.state !== 'retired').map((r) => {
    const row = { id: r.id, state: r.state, issue: r.issue || null };
    const issue = issues.find((i) => i.id === r.issue);
    const cant = !r.issue ? 'it names no issue' : !issue ? 'no such issue' : !Object.keys(issue.when || {}).length ? 'its issue has no "when" matcher' : null;
    if (cant) return { ...row, cant };
    // The trigger's first match in each agent: a delivery, or a shadow hit where one would have been.
    const first = new Map();
    const reached = new Set();
    let born = Infinity;
    for (const e of log) {
      if (e.rule !== r.id || (e.kind !== 'hint' && e.kind !== 'shadow')) continue;
      const a = agentOf(e);
      if (!first.has(a) || at(e) < at(first.get(a))) first.set(a, e);
      if (at(e) >= from && e.kind === (r.state === 'shadow' ? 'shadow' : 'hint')) reached.add(a);
      born = Math.min(born, at(e));
    }
    const failed = log.filter((e) => TROUBLE.has(e.kind) && matches(issue, e));
    const groups = { after: 0, first: 0, never: 0, early: 0 };
    const inWindow = failed.filter((e) => at(e) >= from);
    for (const e of inWindow) {
      const f = first.get(agentOf(e));
      groups[at(e) < born ? 'early' : f?.call && f.call === e.call ? 'first' : f && at(e) >= at(f) ? 'after' : 'never']++;
    }
    const day = Date.parse(r.stateChanged);
    let change = null;
    if (r.state === 'enforce' && Number.isFinite(day) && day <= now) {
      const span = SPAN_DAYS * DAY;
      const before = rate(failed, seen, day - span, day);
      const after = rate(failed, seen, day + DAY, day + DAY + span);
      const blind = !started
        ? 'no session start is logged, so both rates would read high'
        : at(started) > day - span
          ? `session starts are logged only since ${stamp(started.ts)}, later than the ${SPAN_DAYS} days before began, so the rate before would read high`
          : null;
      change = { at: r.stateChanged, before, after, days: Math.min(SPAN_DAYS, Math.max(0, (now - day - DAY) / DAY)), cant: blind, rose: !blind && rose(before, after) };
    }
    const noRates = r.state !== 'enforce' || change ? undefined : r.stateChanged === undefined ? 'the rule has no stateChanged date' : !Number.isFinite(day) ? `its stateChanged ${JSON.stringify(r.stateChanged)} is not a date` : `its stateChanged ${r.stateChanged} is in the future`;
    return { ...row, reached: reached.size, failures: inWindow.length, ...groups, change, ...(noRates && { noRates }) };
  });
}

export function format(rows) {
  const out = [];
  for (const r of rows) {
    const head = `- ${r.id} [${r.state}]${r.issue ? ` for ${r.issue}` : ''}`;
    if (r.cant) { out.push(`${head}: can't be judged: ${r.cant}`); continue; }
    out.push(`${head}: ${r.state === 'shadow' ? 'would have reached' : 'reached'} ${count(r.reached, 'agent')}`);
    out.push(`  ${count(r.failures, 'failure')} of ${r.issue}: ${r.after} in an agent after the hint's first match there (a hint could have helped), ${r.first} on the first matching call itself (only a deny can stop these), ${r.never} where the trigger had not matched in that agent (the trigger is too narrow), ${r.early} before the hint's first hit (not judged)`);
    const c = r.change;
    const spans = c && `per 100 sessions, ${SPAN_DAYS} days before and ${SPAN_DAYS} days after ${c.at} (the day itself left out)`;
    if (c?.cant) out.push(`  ${spans}: can't be compared: ${c.cant} (${count(c.before.n, 'failure')} before, ${c.after.n} after)`);
    else if (c) out.push(`  ${c.rose ? 'ROSE ' : ''}${spans}: ${num(c.before.per100)} -> ${num(c.after.per100)} (${count(c.before.n, 'failure')} in ${count(c.before.sessions, 'session')}, then ${c.after.n} in ${c.after.sessions}${c.days < SPAN_DAYS ? `; ${num(c.days)} of the ${SPAN_DAYS} days after so far` : ''})`);
    else if (r.noRates) out.push(`  no rates before and after: ${r.noRates}`);
  }
  return out.join('\n');
}
