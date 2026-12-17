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

// Deep enough for a workflow's agents: <project>/<session>/subagents/workflows/<run>/<agent>.jsonl.
const DEPTH = 6;
function files(dir, since, depth = 0, out = []) {
  let list;
  try { list = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    const p = join(dir, d.name);
    if (d.isDirectory()) { if (depth < DEPTH) files(p, since, depth + 1, out); continue; }
    if (!d.name.endsWith('.jsonl')) continue;
    try { if (statSync(p).mtimeMs >= since) out.push(p); } catch {}
  }
  return out;
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('\n') : '');

// outcome: `ok` (the call ran and returned no error), `failed` (it exited non-zero, or ran past its
// timeout or was interrupted: a hang), or `unjudged` (an error with no exit code: a hook or the person
// refused it, or the tool itself broke, so it says nothing about whether the command works). Only the
// whole command's status is known: a stage that failed inside a pipe or before a `;` still reads `ok`.
// Each call is counted once, by its tool_use id: a session's file can hold the same lines again (a
// resumed or forked session).
export function shellCalls({ dir = join(claudeDir(), 'projects'), days = 30, now = Date.now() } = {}) {
  const since = now - days * DAY;
  const list = files(dir, since);
  const calls = [];
  const seen = new Set();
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
          if (seen.has(c.id) || (Date.parse(l.timestamp) || now) < since) continue;
          seen.add(c.id);
          pending.set(c.id, { tool: c.name, command: c.input.command, cwd: typeof l.cwd === 'string' ? l.cwd : '', agentId: typeof l.agentId === 'string' ? l.agentId : '' });
        } else if (c?.type === 'tool_result' && pending.has(c.tool_use_id)) {
          const call = pending.get(c.tool_use_id);
          pending.delete(c.tool_use_id);
          const out = textOf(c.content);
          const r = l.toolUseResult && typeof l.toolUseResult === 'object' ? l.toolUseResult : {};
          const hung = Boolean(r.timedOutAfterMs) || r.interrupted === true;
          calls.push({ ...call, outcome: hung ? 'failed' : !c.is_error ? 'ok' : /^Exit code \d+/.test(out.trim()) ? 'failed' : 'unjudged' });
        }
      }
    }
  }
  return { files: list.length, calls };
}

// When each background task in one session's transcript ended: task id -> ms. Claude Code queues one
// notice per task that ended, however it ended, and writes the same text again when the model is given
// it, so only the queued line has the time. A notice with no status is about a task still running. The
// summary holds the session's own words, so nothing is read from it.
export function completions(file) {
  const ended = new Map();
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return ended; }
  for (const line of text.split('\n')) {
    if (!line.includes('"queue-operation"') || !line.includes('<task-notification>')) continue;
    let l;
    try { l = JSON.parse(line); } catch { continue; }
    if (l?.operation !== 'enqueue' || typeof l.content !== 'string' || !l.content.startsWith('<task-notification>')) continue;
    const head = l.content.split('<summary>')[0];
    const id = head.match(/<task-id>([^<]+)<\/task-id>/)?.[1];
    const at = Date.parse(l.timestamp);
    if (id && at && head.includes('<status>')) ended.set(id, at);
  }
  return ended;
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
    // A subagent's line names it, but not its type, so a rule scoped to an agent type gets no hits here.
    try { res = evaluate(makeContext({ tool: c.tool, input: { command: c.command }, cwd: c.cwd, agentId: c.agentId }), [r]); } catch { continue; }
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
