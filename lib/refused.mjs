// The rules that keep refusing, for the report's "Refused often". A refusal costs a turn every time, so
// one that refuses the same shape all week has either something teaching sessions the bad form (#65)
// or the model's own habit behind it. Nothing teaches a habit, so once the review has searched and
// found nothing (`antibody rule no-source`), the rule's row stays short until it refuses more (#112).
import { isObject, norm } from './config.mjs';
import { agentOf, ofHint } from './friction.mjs';
import { rose } from './hints.mjs';
import { verdictOf } from './rules.mjs';

// Up to 2026-12-06 the unbounded-wait deny refused 42 times in 13 days and the `cat > /dev/null`
// prefix 58 times in 40: both came from a form something kept teaching. The bar is for the review's
// 7-day window (more than one a day), from more than one session, so a single runaway agent doesn't count.
export const REFUSED_OFTEN = { refusals: 10, sessions: 2 };

// Only what the rule would refuse today: one narrowed or demoted since is settled, and its old refusals
// would send the review searching again until they left the window.
const refusals = (log, id, { rules, dismissed }) => log.filter((e) => e.kind === 'block' && e.rule === id && !dismissed(e) && verdictOf(e, rules) === `deny:${id}`);

// The project a refusal came from: the folder its session started in, since the working folder moves
// with `cd`. A worktree Claude Code made under a project is that project.
const projects = (log, events) => {
  const started = new Map();
  for (const e of log) if (e.kind === 'session' && e.cwd && !started.has(e.session_id)) started.set(e.session_id, e.cwd);
  const folders = events.map((e) => started.get(e.session_id) || e.cwd).filter(Boolean);
  return new Set(folders.map((f) => norm(f).replace(/\/\.claude\/worktrees\/.*$/, '').replace(/\/$/, ''))).size;
};

// How often a rule refuses, per agent that ran: a session with many subagents makes a first-use habit
// look like a repeat. Counted from the first session start in `log`, since a log from before starts
// were recorded shows only the agents that hit an event, and the rate would read high.
export function refusalRate(log, id, judged) {
  const start = log.findIndex((e) => e.kind === 'session');
  const seen = start < 0 ? [] : log.slice(start).filter((e) => e.session_id && !ofHint(e));
  return { refusals: refusals(seen, id, judged).length, agents: new Set(seen.map(agentOf)).size };
}

// One row per rule over the bar, most refusals first. `log` is the window's events, session starts
// included, and `noSource` is config.json's record of the searches that found nothing. A row's `was`
// is that record, `rose` whether the rule refuses clearly more since, and `quiet` that it doesn't.
export function refusedOften(log, { rules, dismissed, noSource = {} }) {
  const judged = { rules, dismissed };
  return rules.map((r) => {
    const events = refusals(log, r.id, judged);
    return { r, events, sessions: new Set(events.map((e) => e.session_id).filter(Boolean)).size };
  }).filter((x) => x.events.length >= REFUSED_OFTEN.refusals && x.sessions >= REFUSED_OFTEN.sessions).sort((a, b) => b.events.length - a.events.length).map((x) => {
    const now = refusalRate(log, x.r.id, judged);
    const mark = noSource[x.r.id];
    const was = isObject(mark) && typeof mark.on === 'string' && mark.agents > 0 && Number.isFinite(mark.refusals) ? mark : null;
    const up = Boolean(was) && rose({ n: was.refusals, sessions: was.agents }, { n: now.refusals, sessions: now.agents });
    return {
      ...x,
      agents: new Set(x.events.filter((e) => e.session_id).map(agentOf)).size,
      projects: projects(log, x.events),
      now,
      was,
      rose: up,
      quiet: Boolean(was) && now.agents > 0 && !up,
    };
  });
}
