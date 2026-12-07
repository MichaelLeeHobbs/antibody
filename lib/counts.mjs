// Counts that `antibody rules`, the review's report and the field report (`antibody share`) all read
// off the event log, so the three can never disagree about them.
import { noteType } from './events.mjs';
import { findMatches, sightings, status } from './issues.mjs';

// The event kinds a rule logs when it acts. A hint acts once per agent, so its hits are deliveries.
export const RULE_HITS = ['block', 'ask', 'warn', 'rewrite', 'hint', 'shadow'];

// Each rule's hits among `events`, by rule id: the events, the sessions they fell in, and the fix notes
// that dispute them. `notes` is notesByTarget()'s map; only a fix note disputes a hit.
export function ruleHits(events, notes = new Map()) {
  const by = new Map();
  for (const e of events) {
    if (!RULE_HITS.includes(e.kind) || e.rule === undefined) continue;
    if (!by.has(e.rule)) by.set(e.rule, []);
    by.get(e.rule).push(e);
  }
  const get = (id) => {
    const ev = by.get(id) || [];
    return { events: ev, sessions: new Set(ev.map((e) => e.session_id)).size, disputed: ev.flatMap((e) => notes.get(e.id) || []).filter((n) => noteType(n) === 'fix') };
  };
  return { ids: () => [...by.keys()], get };
}

// The failures and timeouts among `events`, and those that matched none of `issues`.
export function failures(events, issues) {
  const all = events.filter((e) => e.kind === 'failure' || e.kind === 'timeout');
  const unmatched = all.filter((e) => !findMatches(e, issues).length);
  return { all, unmatched, matched: all.length - unmatched.length };
}

// Each issue's status, judged on `log`, and its sightings among `window`.
export const issueRows = (issues, log, window) => issues.map((issue) => ({ issue, status: status(issue, log), sightings: sightings(issue, window) }));
