// Test helpers: every test gets its own throwaway data folder, so nothing touches a real install.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const HOOK = join(ROOT, 'hooks', 'hook.mjs');
export const CLI = join(ROOT, 'bin', 'antibody.mjs');

// A failed assertion never reaches h.done(), so every folder is also removed when the process exits.
const made = new Set();
process.on('exit', () => {
  for (const dir of made) try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

export function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'antibody-test-'));
  made.add(dir);
  return { dir, env: { ...process.env, ANTIBODY_HOME: join(dir, 'antibody'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), CLAUDE_PLUGIN_ROOT: ROOT, ANTIBODY_DRY_RUN: '', ANTIBODY_UPDATE_URL: 'http://127.0.0.1:9/plugin.json', ANTIBODY_NO_UPDATE_CHECK: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '', ANTIBODY_SCHEDULE_JOBS: '[]' }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

export function hook(env, input) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`hook exited ${r.status}: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

export function cli(env, ...args) {
  const opts = typeof args[args.length - 1] === 'object' ? args.pop() : {};
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', cwd: opts.cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// The event log. antibody's own bookkeeping (session and subagent starts, what it said, list updates
// after a reminder) is left out unless a test asks for all of it.
const BOOKKEEPING = ['session', 'agent', 'said', 'plan-update', 'background', 'large-output'];
export function events(env, { all = false } = {}) {
  const f = join(env.ANTIBODY_HOME, 'events.jsonl');
  const list = existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return all ? list : list.filter((e) => !BOOKKEEPING.includes(e.kind));
}

let n = 0;
export const call = (tool, tool_input, extra = {}) => ({ session_id: 'test-session', cwd: '/repo', tool_name: tool, tool_use_id: `tu${++n}`, tool_input, ...extra });
export const pre = (h, tool, input, extra) => hook(h.env, { hook_event_name: 'PreToolUse', ...call(tool, input, extra) });

// Add a local rule the way a person or the review does: `rule add` (shadow), then `rule promote`.
export function addRule(h, rule, { promote = true } = {}) {
  const f = join(h.dir, `${rule.id}.json`);
  writeFileSync(f, JSON.stringify(rule));
  const add = cli(h.env, 'rule', 'add', f);
  assert.equal(add.code, 0, add.err);
  if (promote) assert.match(cli(h.env, 'rule', 'promote', rule.id).out, /shadow -> enforce/);
}
