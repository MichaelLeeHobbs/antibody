// The shell calls in the session transcripts Claude Code keeps (projects/<project>/<session>.jsonl and
// each subagent's under <session>/subagents/), read only, with how each ended. This is the corpus a
// rule's shadow hits are judged on before it may refuse anything (issue #63): the event log keeps only
// calls that tripped something, and an enforced rule erases its own counter-evidence, but a call a
// hook refused stays in its transcript as an error result.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claudeDir } from './config.mjs';
import { evaluate, makeContext } from './rules.mjs';

const DAY = 864e5;
const SHELLS = new Set(['Bash', 'PowerShell']);

function files(dir, since, depth = 0, out = []) {
  let list;
  try { list = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    const p = join(dir, d.name);
    if (d.isDirectory()) { if (depth < 3) files(p, since, depth + 1, out); continue; }
    if (!d.name.endsWith('.jsonl')) continue;
    try { if (statSync(p).mtimeMs >= since) out.push(p); } catch {}
  }
  return out;
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('\n') : '');

// outcome: `ok` (the call ran and returned no error), `failed` (it ran and exited non-zero), or
// `unjudged` (an error with no exit code: a hook or the person refused it, or the tool itself broke,
// so it says nothing about whether the command works).
export function shellCalls({ dir = join(claudeDir(), 'projects'), days = 30, now = Date.now() } = {}) {
  const list = files(dir, now - days * DAY);
  const calls = [];
  for (const f of list) {
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    const pending = new Map();
    for (const line of text.split('\n')) {
      // Most lines are neither; skip them before parsing.
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
      let l;
      try { l = JSON.parse(line); } catch { continue; }
      const content = Array.isArray(l?.message?.content) ? l.message.content : [];
      for (const c of content) {
        if (c?.type === 'tool_use' && SHELLS.has(c.name) && typeof c.input?.command === 'string') {
          pending.set(c.id, { tool: c.name, command: c.input.command, cwd: typeof l.cwd === 'string' ? l.cwd : '' });
        } else if (c?.type === 'tool_result' && pending.has(c.tool_use_id)) {
          const call = pending.get(c.tool_use_id);
          pending.delete(c.tool_use_id);
          const out = textOf(c.content);
          calls.push({ ...call, outcome: !c.is_error ? 'ok' : /^Exit code \d+/.test(out.trim()) ? 'failed' : 'unjudged' });
        }
      }
    }
  }
  return { files: list.length, calls };
}

// The rules a replay can judge: one that would stop or change a call. A warn or hint never does, so
// the calls it fires on running fine says nothing against it.
export const judged = (r) => ['deny', 'ask', 'rewrite'].includes(r.action);

// What the rule, as if enforced, would have done to each call, split by how the call ended.
export function replayRule(rule, calls) {
  const r = { ...rule, state: 'enforce' };
  const hits = { ok: [], failed: [], unjudged: [] };
  for (const c of calls) {
    let res;
    try { res = evaluate(makeContext({ tool: c.tool, input: { command: c.command }, cwd: c.cwd }), [r]); } catch { continue; }
    if (res.decision || res.command) hits[c.outcome].push(c);
  }
  return hits;
}

// Whether the replay holds a rule back from promotion: when enough of its hits can be judged and more
// than `maxRanFine` of those ran fine. `null` when the transcripts hold too few to say.
export function holdsBack(hits, { minHits, maxRanFine }) {
  const n = hits.ok.length + hits.failed.length;
  if (n < minHits) return null;
  return hits.ok.length / n > maxRanFine;
}
