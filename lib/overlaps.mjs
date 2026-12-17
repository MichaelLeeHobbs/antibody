// Pairs of live rules that act on the same call (#110). Worked out from the rules' own cases and the
// logged calls each time, never stored, so a pair is gone as soon as one of the rules is narrowed,
// merged or retired.
import { RULE_HITS } from './counts.mjs';
import { caseContext, evaluate, eventContext, firesOn, withCommand } from './rules.mjs';
import { compare, shippedFirst } from './specificity.mjs';

// A hint is left out: two hints on one call are two lessons.
const ACTS = ['deny', 'ask', 'warn'];

// The rules that act on one call, in groups that can overlap: the rewrites, and what judges the call
// the enforced rewrites leave. A rewrite with a deny behind it is no overlap: the deny is there for
// what the rewrite can't fix. A shadow rule counts as if enforced, since promoting it would make it so.
function acting(ctx, rules, opts) {
  const command = evaluate(ctx, rules.filter((r) => r.action === 'rewrite' && r.state === 'enforce')).command;
  const after = command ? withCommand(ctx, command) : ctx;
  const hits = (on, keep) => rules.filter(keep).map((rule) => ({ rule, action: firesOn(rule, on, opts)?.action })).filter((h) => h.action);
  return [
    hits(ctx, (r) => r.action === 'rewrite').filter((h) => h.action === 'rewrite'),
    hits(after, (r) => r.action !== 'rewrite').filter((h) => ACTS.includes(h.action)),
  ];
}

// One event per logged call that a rule acted on. Each hit kept only the input fields its own rule
// names, so they are put together; the first hit of a call has the command as it came in.
function callsOf(events) {
  const calls = new Map();
  for (const e of events) {
    if (!RULE_HITS.includes(e.kind) || !e.tool) continue;
    const key = e.call || e.id;
    const had = calls.get(key);
    calls.set(key, had ? { ...had, file: had.file || e.file, ...(had.input || e.input ? { input: { ...e.input, ...had.input } } : {}) } : e);
  }
  return calls.values();
}

// The live pairs among `rules`, the ones that share a case first. `only` keeps pairs with one of those
// rule ids. Two shipped rules are never a finding here: no install can change them, so antibody's own
// tests hold the packs to it.
export function overlaps(rules, { events = [], only } = {}) {
  const live = rules.filter((r) => r.state !== 'retired');
  const pairs = new Map();
  const pair = (x, y) => {
    const [a, b] = live.indexOf(x.rule) < live.indexOf(y.rule) ? [x, y] : [y, x];
    const key = JSON.stringify([a.rule.id, b.rule.id]);
    if (!pairs.has(key)) pairs.set(key, { a, b, cases: new Map(), calls: 0, example: null });
    return pairs.get(key);
  };
  const counted = (x, y) => (x.source !== 'pack' || y.source !== 'pack') && (!only || only.includes(x.id) || only.includes(y.id));

  for (const r of live) {
    for (const c of [].concat(r.cases?.fire || [])) {
      let groups;
      try { groups = acting(caseContext(r, c), live, { anyCwd: true }); } catch { continue; } // a case that is no call: `test` fails it
      for (const group of groups) {
        const self = group.find((h) => h.rule === r);
        if (!self) continue;
        for (const other of group) {
          // A case names no directory, so two rules for different projects only look as if they meet.
          const [p, q] = [r.scope?.cwd, other.rule.scope?.cwd];
          if (other === self || !counted(r, other.rule) || (p && q && p !== q)) continue;
          const found = pair(self, other);
          found.cases.set(r.id, (found.cases.get(r.id) || 0) + 1);
          found.example ??= c;
        }
      }
    }
  }

  for (const e of callsOf(events)) {
    const ctx = eventContext(e);
    for (const group of acting(ctx, live)) {
      for (const [n, x] of group.entries()) for (const y of group.slice(n + 1)) {
        if (!counted(x.rule, y.rule)) continue;
        const found = pair(x, y);
        found.calls++;
        // A hit logs only the fields its rule names, so a call that lacked them all has just its tool.
        found.example ??= e.command ?? (e.input ? { input: e.input } : e.file ?? { tool: e.tool });
      }
    }
  }
  return [...pairs.values()].sort((x, y) => y.cases.size - x.cases.size || y.calls - x.calls);
}

const STRENGTH = ['deny', 'ask', 'warn'];
const total = (r) => [].concat(r.cases?.fire || []).length;

function outcome({ a, b }) {
  if (a.action !== b.action) {
    const [strong, weak] = STRENGTH.indexOf(a.action) < STRENGTH.indexOf(b.action) ? [a, b] : [b, a];
    return weak.action === 'warn' ? `${strong.rule.id} answers, and the warn is added to it` : `${strong.rule.id} answers`;
  }
  if (a.action === 'warn') return 'both messages are shown';
  const order = compare(a.rule, b.rule, a.action);
  const first = order > 0 ? b : a;
  const verb = a.action === 'rewrite' ? 'runs first' : 'answers';
  const why = shippedFirst(a.rule, b.rule, a.action) ? 'it is the shipped one' : order ? 'it ranks as the more specific' : 'a tie, so only the order of their files decides';
  return `${first.rule.id} ${verb}: ${why}`;
}

// A shadow rule does nothing yet, so an outcome that counts on it says when it starts to hold.
function condition({ a, b }) {
  const shadow = [a, b].filter((h) => h.rule.state !== 'enforce').map((h) => h.rule.id);
  return shadow.length ? `Once ${shadow.join(' and ')} ${shadow.length > 1 ? 'are' : 'is'} enforced, ` : '';
}

// One line per pair. Every fire case of a rule caught by the other says the first adds nothing.
export function describe(o) {
  const name = (h) => `${h.rule.id} [${h.rule.state} ${h.action}]`;
  const shared = [o.a, o.b].filter((h) => o.cases.has(h.rule.id)).map((h) => `${o.cases.get(h.rule.id)} of ${total(h.rule)} fire cases of ${h.rule.id}`);
  const seen = [shared.length ? `same shape (${shared.join(', ')})` : 'no shared case', ...(o.calls ? [`${o.calls} logged calls`] : [])].join('; ');
  return `${name(o.a)} + ${name(o.b)}: ${seen}. ${condition(o)}${outcome(o)}.`;
}
