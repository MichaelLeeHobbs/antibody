import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, tempHome } from './helpers.mjs';

const block = (h, rule, command, session, n) => writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify({ id: `e${rule}${session}${n}`, ts: new Date().toISOString(), kind: 'block', tool: 'Bash', rule, command, session_id: session }) + '\n', { flag: 'a' });

test('the report lists a rule that refused 10 or more times in 2 or more sessions, and no other', () => {
  const h = tempHome();
  cli(h.env, 'init');
  // 10 refusals over 2 sessions: listed. 9 over 3, or 12 in one session: not.
  for (let k = 0; k < 10; k++) block(h, 'core.stdin-hang', `cat > /dev/null; grep -n x${k}`, k % 2 ? 's1' : 's2', k);
  for (let k = 0; k < 9; k++) block(h, 'core.protect-events', 'rm events.jsonl', `s${k % 3}`, k);
  for (let k = 0; k < 12; k++) block(h, 'core.plugin-disable', 'claude plugin disable antibody', 'runaway', k);
  const r = cli(h.env, 'report', '--days', '7');
  assert.equal(r.code, 0, r.err);
  const section = r.out.split('## Refused often')[1]?.split('\n## ')[0] ?? '';
  assert.match(section, /- core\.stdin-hang \[enforce deny\] 10 refusals in 2 sessions/);
  assert.match(section, /refused: "cat > \/dev\/null; grep -n x9"/);
  assert.doesNotMatch(section, /protect-events|plugin-disable/);

  const quiet = tempHome();
  cli(quiet.env, 'init');
  for (let k = 0; k < 9; k++) block(quiet, 'core.stdin-hang', 'grep -n x', `s${k % 2}`, k);
  assert.doesNotMatch(cli(quiet.env, 'report', '--days', '7').out, /## Refused often/);
  h.done();
  quiet.done();
});
