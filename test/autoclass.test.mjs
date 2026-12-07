import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { HOOK, call, cli, events, hook, tempHome } from './helpers.mjs';
import { autoClass } from '../lib/events.mjs';
import { measure } from '../lib/friction.mjs';

const VITEST = 'Exit code 1\n FAIL  src/a.test.ts > adds\nAssertionError: expected 2 to be 3\n\n Test Files  1 failed (1)\n      Tests  1 failed | 3 passed (4)\n   Duration  450ms';
const ESLINT = 'Exit code 1\n/repo/src/a.ts\n  12:5  error  \'x\' is defined but never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)';
const TSC = "Exit code 2\nsrc/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.";
const JEST = 'Exit code 1\nTest Suites: 1 failed, 2 passed, 3 total\nTests:       1 failed, 9 passed, 10 total';
const NODE_TEST = 'Exit code 1\nℹ tests 12\nℹ pass 11\nℹ fail 1';
const NO_MODULE = "Exit code 1\nnode:internal/modules/cjs/loader:1228\n  throw err;\nError: Cannot find module '/repo/node_modules/vitest/vitest.mjs'\n  code: 'MODULE_NOT_FOUND'";
const NO_SCRIPT = 'Exit code 1\n ERR_PNPM_NO_SCRIPT  Missing script: tset';
const NOT_FOUND = 'Exit code 127\n/usr/bin/bash: line 1: vitset: command not found';

test('a runner that ran and reported findings is a test run; one that never started is not', () => {
  assert.equal(autoClass('Bash', 'node node_modules/vitest/vitest.mjs run src/a.test.ts', VITEST), 'test');
  assert.equal(autoClass('Bash', 'timeout 120 node packages/x/node_modules/vitest/vitest.mjs run --root packages/x', VITEST), 'test');
  assert.equal(autoClass('Bash', 'pnpm test 2>&1 | tail -20', VITEST), 'test');
  assert.equal(autoClass('Bash', 'npx eslint --max-warnings 0 src', ESLINT), 'test');
  assert.equal(autoClass('Bash', 'node node_modules/eslint/bin/eslint.js src', ESLINT), 'test');
  assert.equal(autoClass('Bash', 'pnpm -r --filter web typecheck', TSC), 'test');
  assert.equal(autoClass('Bash', 'npx tsc --noEmit -p .', TSC), 'test');
  assert.equal(autoClass('Bash', 'npm run test -- --ci', JEST), 'test');
  assert.equal(autoClass('Bash', 'cd pkg && pnpm lint', ESLINT), 'test');
  assert.equal(autoClass('PowerShell', 'pnpm test', VITEST), 'test');
  // The runner never started: Claude's mistake, asked about as before.
  assert.equal(autoClass('Bash', 'node node_modules/vitest/vitest.mjs run', NO_MODULE), null);
  assert.equal(autoClass('Bash', 'pnpm tset', NO_SCRIPT), null);
  assert.equal(autoClass('Bash', 'pnpm run test', NO_SCRIPT), null);
  assert.equal(autoClass('Bash', 'vitset run', NOT_FOUND), null);
  // Findings-shaped output from a command that isn't a runner, and a runner with no findings in its output.
  assert.equal(autoClass('Bash', 'node scripts/check.mjs', VITEST), null);
  assert.equal(autoClass('Bash', 'node test/run.mjs', NODE_TEST), null, 'a script of its own is not a known runner');
  assert.equal(autoClass('Bash', 'pnpm test', 'Exit code 1\nSegmentation fault'), null);
  assert.equal(autoClass('Bash', 'pnpm build', TSC), null, 'build is not a test, lint or typecheck script');
  assert.equal(autoClass('Read', undefined, VITEST), null);
  // tsc pointed at the wrong thing checked nothing.
  assert.equal(autoClass('Bash', 'npx tsc -p wrong/tsconfig.json', "Exit code 1\nerror TS5058: The specified path does not exist: 'wrong/tsconfig.json'."), null);
  assert.equal(autoClass('Bash', 'npx tsc --badflag', "Exit code 1\nerror TS5023: Unknown compiler option '--badflag'."), null);
  assert.equal(autoClass('Bash', 'npx tsc src/missing.ts', "Exit code 2\nerror TS6053: File 'src/missing.ts' not found."), null);
  assert.equal(autoClass('Bash', 'npx tsc -p .', 'Exit code 2\nerror TS18003: No inputs were found in config file.'), null);
  assert.equal(autoClass('Bash', 'npx tsc --noEmit', "Exit code 2\nsrc/a.ts(1,7): error TS6133: 'x' is declared but its value is never read."), 'test', 'an unused-variable error is a finding');
  // The runner passed and a later command failed: not a lint run.
  const warned = '/repo/a.ts\n  3:1  warning  Unexpected console statement  no-console\n\n✖ 1 problem (0 errors, 1 warning)';
  assert.equal(autoClass('Bash', 'pnpm lint && git push', `Exit code 1\n${warned}\n ! [rejected] main -> main (fetch first)\nerror: failed to push some refs`), null);
  assert.equal(autoClass('Bash', 'pnpm test && pnpm build', `Exit code 1\n${VITEST.replace('Exit code 1\n', '')}`), null, 'the build never ran, but the test run is not the last command');
  assert.equal(autoClass('Bash', 'pnpm lint; pnpm test', VITEST), 'test');
});

test('a probe of a path that is not there, as the last command, is intended', () => {
  assert.equal(autoClass('Bash', 'ls -la src/maybe', "Exit code 2\nls: cannot access 'src/maybe': No such file or directory"), 'intended');
  assert.equal(autoClass('Bash', 'git status --short; ls -d ~/.thing', "Exit code 2\n M a.ts\nls: cannot access '/home/u/.thing': No such file or directory"), 'intended');
  assert.equal(autoClass('Bash', 'wc -l a.log', 'Exit code 1\nwc: a.log: No such file or directory'), 'intended');
  assert.equal(autoClass('Bash', 'stat out/x.json', "Exit code 1\nstat: cannot stat 'out/x.json': No such file or directory"), 'intended');
  assert.equal(autoClass('Bash', 'ls a b && echo found', "Exit code 2\nls: cannot access 'b': No such file or directory\na"), 'intended');
  // Not a probe: another error in the output, another command last, a permission problem, another code.
  assert.equal(autoClass('Bash', 'ls a; cat b', "Exit code 1\ncat: b: No such file or directory"), null);
  assert.equal(autoClass('Bash', 'node x.mjs; ls out', "Exit code 2\nError: boom\nls: cannot access 'out': No such file or directory"), null);
  assert.equal(autoClass('Bash', 'ls /root', "Exit code 2\nls: cannot open directory '/root': Permission denied"), null);
  assert.equal(autoClass('Bash', 'ls missing', "Exit code 141\nls: cannot access 'missing': No such file or directory"), null);
  // An earlier command failed on a path and the probe never ran: Claude's guess, asked about.
  assert.equal(autoClass('Bash', 'cd wrong/dir && ls', 'Exit code 1\n/usr/bin/bash: line 1: cd: wrong/dir: No such file or directory'), null);
  assert.equal(autoClass('Bash', 'cp src/a.ts dist/ && ls dist', "Exit code 1\ncp: cannot create regular file 'dist/': No such file or directory"), null);
  assert.equal(autoClass('Bash', 'grep foo missing.ts && ls', 'Exit code 2\ngrep: missing.ts: No such file or directory'), null);
  assert.equal(autoClass('Bash', 'python scripts/gen.py && ls out', "Exit code 2\npython: can't open file 'scripts/gen.py': [Errno 2] No such file or directory"), null);
});

const stop = (env) => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'test-session', cwd: '/repo' }), env, encoding: 'utf8' });
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const fail = (env, command, error) => hook(env, { hook_event_name: 'PostToolUseFailure', ...call('Bash', { command }), error });

test('a classed failure is logged with its class and asked about nowhere; a runner that never started still is', () => {
  const h = tempHome();
  cli(h.env, 'init');
  assert.equal(fail(h.env, 'pnpm test', VITEST), null, 'no note prompt');
  assert.equal(fail(h.env, 'ls src/maybe', "Exit code 2\nls: cannot access 'src/maybe': No such file or directory"), null);
  // The recovery after a classed failure is logged and asks nothing.
  fail(h.env, 'pnpm lint', ESLINT);
  assert.equal(hook(h.env, { hook_event_name: 'PostToolUse', ...call('Bash', { command: 'pnpm lint --fix' }), tool_response: 'ok' }), null);
  const evs = events(h.env);
  assert.deepEqual(evs.filter((e) => e.kind === 'failure').map((e) => e.auto), ['test', 'intended', 'test']);
  assert.ok(evs.some((e) => e.kind === 'recovery'), 'the recovery is still logged');
  assert.equal(stop(h.env), null, 'nothing to list at Stop');

  // A test that "timed out" inside the run is the runner's finding, not a call that timed out.
  assert.equal(fail(h.env, 'pnpm test', `Exit code 1\nError: Test timed out in 5000ms.\n${VITEST.replace('Exit code 1\n', '')}`), null);
  assert.deepEqual([events(h.env).at(-1).kind, events(h.env).at(-1).auto], ['failure', 'test']);

  const asked = fail(h.env, 'pnpm tset', NO_SCRIPT);
  assert.match(asked.additionalContext, /antibody logged this as event e\w+\. Once you find what works/);
  assert.match(stop(h.env).reason, /a failed call in this session has no note yet/);
  assert.equal(events(h.env).at(-1).auto, undefined);

  // The report leaves the classed failures out of what needs covering, as it does test and intended notes.
  // A note with no id lands on the failure the session was told about, never on a classed one after it.
  fail(h.env, 'pnpm test', VITEST);
  assert.equal(cli(h.env, 'note', 'use pnpm test', { cwd: h.dir }).code, 0);
  const note = events(h.env).at(-1);
  assert.equal(note.kind, 'note');
  assert.equal(note.after, events(h.env).find((e) => e.command === 'pnpm tset').id);

  const rep = cli(h.env, 'report', '--days', '7');
  assert.match(rep.out, /5 more were classed by the hook/);
  assert.doesNotMatch(rep.out.split('## Not covered')[1].split('\n## ')[0], /"pnpm test"|"pnpm lint"|"ls src/);
  h.done();
});

test('friction counts classed failures, and G4 does not hold them against the note rate', () => {
  const NOW = Date.parse('2026-12-07T12:00:00Z');
  const ev = (kind, extra) => ({ id: extra.id || `x${Math.random()}`, ts: new Date(NOW - 3600e3).toISOString(), kind, session_id: 's1', tool: 'Bash', ...extra });
  const log = [
    ev('session', {}),
    ev('failure', { id: 'f1', command: 'pnpm test', auto: 'test' }),
    ev('recovery', { after: 'f1', command: 'pnpm test x' }),
    ev('failure', { id: 'f2', command: 'pnpm tset' }),
    ev('recovery', { after: 'f2', command: 'pnpm test' }),
    ev('note', { after: 'f2', type: 'fix', text: 'typo in the script name' }),
  ];
  const m = measure(log, { days: 7, now: NOW });
  assert.equal(m.t2.auto, 1);
  assert.equal(m.t2.soft, 0, 'no test or intended note was needed');
  assert.deepEqual(m.g4, { noted: 1, fix: 1, of: 1 });
});
