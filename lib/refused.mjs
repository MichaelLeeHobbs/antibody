// The rules that keep refusing, for the report's "Refused often". A refusal costs a turn every time, so
// one that refuses the same shape all week has either something teaching sessions the bad form (#65)
// or the model's own habit behind it. Nothing teaches a habit, so once the review has searched and
// found nothing (`antibody rule no-source`), the rule's row stays short until it refuses more (#112).
import { isObject } from './config.mjs';
import { agentOf, ofHint } from './friction.mjs';
import { rose } from './hints.mjs';

// Up to 2026-12-06 the unbounded-wait deny refused 42 times in 13 days and the `cat > /dev/null`
// prefix 58 times in 40: both came from a form something kept teaching. The bar is for the review's
// 7-day window (more than one a day), from more than one session, so a single runaway agent doesn't count.
export const REFUSED_OFTEN = { refusals: 10, sessions: 2 };

const refusals = (log, id, dismissed) => log.filter((e) => e.kind === 'block' && e.rule === id && !dismissed(e));

// A worktree is a checkout of its project, and Claude Code makes one per session under the project.
const projectOf = (cwd) => cwd.replace(/\\/g, '/').replace(/\/\.claude\/worktrees\/.*$/, '').replace(/\/+$/, '').toLowerCase();

// How often a rule refuses, per agent that ran: a session with many subagents makes a first-use habit
// look like a repeat. Counted from the first session start in `log`, since a log from before starts
// were recorded shows only the agents that hit an event, and the rate would read high.
export function refusalRate(log, id, dismissed) {
  const start = log.findIndex((e) => e.kind === 'session');
  const seen = start < 0 ? [] : log.slice(start).filter((e) => e.session_id && !ofHint(e));
  return { refusals: refusals(seen, id, dismissed).length, agents: new Set(seen.map(agentOf)).size };
}

// One row per rule over the bar, most refusals first. `log` is the window's events, session starts
// included, and `noSource` is config.json's record of the searches that found nothing. A row's `was`
// is that record, `rose` whether the rule refuses clearly more since, and `quiet` that it doesn't.
export function refusedOften(log, { rules, dismissed, noSource = {} }) {
  return rules.map((r) => {
    const events = refusals(log, r.id, dismissed);
    return { r, events, sessions: new Set(events.map((e) => e.session_id).filter(Boolean)).size };
  }).filter((x) => x.events.length >= REFUSED_OFTEN.refusals && x.sessions >= REFUSED_OFTEN.sessions).sort((a, b) => b.events.length - a.events.length).map((x) => {
    const now = refusalRate(log, x.r.id, dismissed);
    const mark = noSource[x.r.id];
    const was = isObject(mark) && mark.agents > 0 && Number.isFinite(mark.refusals) ? mark : null;
    const up = Boolean(was) && rose({ n: was.refusals, sessions: was.agents }, { n: now.refusals, sessions: now.agents });
    return {
      ...x,
      agents: new Set(x.events.filter((e) => e.session_id).map(agentOf)).size,
      projects: new Set(x.events.filter((e) => e.cwd).map((e) => projectOf(e.cwd))).size,
      now,
      was,
      rose: up,
      quiet: Boolean(was) && now.agents > 0 && !up,
    };
  });
}
