import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, tempHome } from './helpers.mjs';
import { canWrite, isReviewRun, modeOf, parseCrontab, parseLaunchd, parseSchtasks, protectedData, reviewRuns, scanTranscript } from '../lib/schedule.mjs';

const task = (name, args, enabled = true) => `<!-- \\${name} -->
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Settings>
    <StartWhenAvailable>true</StartWhenAvailable>
    ${enabled ? '' : '<Enabled>false</Enabled>'}
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>${args}</Arguments>
    </Exec>
  </Actions>
</Task>
`;

test('a job\'s permission mode decides whether the review can write under .claude', () => {
  assert.equal(modeOf('claude -p "/antibody:review" --permission-mode acceptEdits'), 'acceptEdits');
  assert.equal(modeOf('claude -p "/antibody:review"'), 'default', 'no mode named');
  assert.equal(modeOf('claude -p "/antibody:review" --permission-mode=auto'), 'auto');
  assert.equal(modeOf('claude -p "/antibody:review" --dangerously-skip-permissions'), 'bypassPermissions');
  for (const m of ['default', 'acceptEdits', 'plan', 'dontAsk']) assert.equal(canWrite(m), false, m);
  for (const m of ['auto', 'bypassPermissions']) assert.equal(canWrite(m), true, m);
});

test('registered review jobs are found in Task Scheduler, cron and launchd output', () => {
  const xml = `\r\n<Tasks>\r\n${task('other', '/c echo hi')}${task('antibody-review', '/c claude -p &quot;/antibody:review&quot; --permission-mode acceptEdits')}${task('old', '/c claude -p "/antibody:review"', false)}</Tasks>`;
  const jobs = parseSchtasks(xml);
  assert.deepEqual(jobs.map((j) => [j.name, j.enabled, modeOf(j.command)]), [['\\antibody-review', true, 'acceptEdits'], ['\\old', false, 'default']]);
  assert.match(jobs[0].command, /^cmd\.exe \/c claude -p "\/antibody:review"/, 'entities decoded');

  const cron = parseCrontab('0 9 * * * cd "/h/.claude/antibody" && claude -p "/antibody:review" --permission-mode auto\n# 0 8 * * * claude -p "/antibody:review" --permission-mode acceptEdits\n5 * * * * backup');
  assert.deepEqual(cron.map((j) => [j.enabled, modeOf(j.command)]), [[true, 'auto'], [false, 'acceptEdits']]);

  const plist = '<plist><dict><key>ProgramArguments</key><array><string>claude</string><string>-p</string><string>/antibody:review</string><string>--permission-mode</string><string>acceptEdits</string></array></dict></plist>';
  assert.equal(modeOf(parseLaunchd('a.plist', plist)[0].command), 'acceptEdits');
  assert.equal(parseLaunchd('a.plist', plist.replace('<dict>', '<dict><key>Disabled</key><true/>'))[0].enabled, false);
  assert.deepEqual(parseLaunchd('b.plist', '<plist><string>other</string></plist>'), []);
});

test('the data folder is protected under the Claude folder or any .claude folder, not elsewhere', () => {
  assert.equal(protectedData(join('/u', '.claude', 'antibody'), join('/u', '.claude')), true);
  assert.equal(protectedData(join('/u', 'cfg', 'antibody'), join('/u', 'cfg')), true, 'CLAUDE_CONFIG_DIR counts');
  assert.equal(protectedData(join('/u', 'data', 'antibody'), join('/u', '.claude')), false);
  assert.equal(protectedData(join('/u', 'p', '.claude', 'x'), join('/u', 'cfg')), true);
});

const line = (o) => JSON.stringify(o);
const reviewStart = [line({ type: 'queue-operation', operation: 'enqueue', content: '/antibody:review' }), line({ type: 'user', message: { role: 'user', content: '<command-name>/antibody:review</command-name>' } })];
const refusal = (path) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: `Claude requested permissions to edit ${path} which is a sensitive file.` }] } });
const authError = line({ type: 'system', subtype: 'api_error', level: 'error', error: { message: '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}' } });

test('a review transcript: refused writes under the data folder and failed sign-ins are found', () => {
  const home = join('/u', '.claude', 'antibody');
  const bad = scanTranscript([...reviewStart, refusal(join(home, 'issues', 'AB-0001.md')), refusal(join('/u', 'project', '.git', 'config'))].join('\n'), home);
  assert.deepEqual(bad.refused, ['issues/AB-0001.md'], 'only the data folder counts');
  assert.equal(bad.authFailed, false);
  assert.equal(scanTranscript([...reviewStart, authError].join('\n'), home).authFailed, true);
  const good = scanTranscript([...reviewStart, line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Updated issues/AB-0001.md' }] } })].join('\n'), home);
  assert.deepEqual(good, { refused: [], authFailed: false });
});

test('a review run is a transcript whose first prompt is /antibody:review', () => {
  assert.equal(isReviewRun(reviewStart.join('\n')), true);
  const other = [line({ type: 'attachment', attachment: { type: 'instructions', content: 'run `/antibody:review` daily' } }), line({ type: 'user', message: { content: 'fix the build' } })].join('\n');
  assert.equal(isReviewRun(other), false, 'a CLAUDE.md mention isn\'t a review');
});

function fakeTranscript(h, name, lines, ageMs) {
  const dir = join(h.env.CLAUDE_CONFIG_DIR, 'projects', 'C--data');
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${name}.jsonl`);
  writeFileSync(f, lines.join('\n') + '\n');
  const t = new Date(Date.now() - ageMs);
  utimesSync(f, t, t);
  return f;
}

test('doctor fails when the newest review run was refused writes, and passes once a run is clean', () => {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') };
  cli(env, 'init');
  fakeTranscript(h, 'old', [...reviewStart, refusal(join(env.ANTIBODY_HOME, 'reviews', 'drafts', 'x.md'))], 3 * 36e5);
  const failed = cli(env, 'doctor');
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /FAIL  the newest review run \(\d{4}-\d\d-\d\d\) was refused 1 write\(s\) to the data folder \(reviews\/drafts\/x\.md\)/);
  assert.match(failed.out, /schedule/);
  fakeTranscript(h, 'new', [...reviewStart, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'fixed 2 things' }] } })], 36e5);
  const clean = cli(env, 'doctor');
  assert.equal(clean.code, 0, clean.out);
  assert.match(clean.out, /ok    the newest review run .* had no refused writes/);
  assert.match(clean.out, /note  an earlier review run .* was refused 1 write/);
  assert.equal(reviewRuns({ home: env.ANTIBODY_HOME, projects: join(h.env.CLAUDE_CONFIG_DIR, 'projects') }).length, 2);
  h.done();
});

test('doctor fails when the newest review run couldn\'t sign in', () => {
  const h = tempHome();
  cli(h.env, 'init');
  fakeTranscript(h, 'r', [...reviewStart, authError], 1000);
  const r = cli(h.env, 'doctor');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /FAIL  the newest review run .* couldn't sign in \(401\): run `claude setup-token`/);
  h.done();
});

test('permissions: a data folder under .claude gets no Edit allow entries, and says why', () => {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') };
  cli(env, 'init');
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  const old = 'Edit(~/.claude/antibody/issues/**)';
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ permissions: { allow: [old] } }));
  const r = cli(env, 'permissions');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /\+ allow Edit\(/);
  assert.match(r.out, /\+ allow Bash\(antibody \*\)/);
  assert.match(r.out, /no allow entry approves the review's writes there/);
  assert.match(r.out, /Auto mode/);
  assert.ok(r.out.includes(`  - ${old}`), 'points out the entry that does nothing');
  h.done();
});

test('schedule recommends Auto mode everywhere and never acceptEdits', () => {
  const h = tempHome();
  const out = cli({ ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') }, 'schedule').out;
  assert.match(out, /under \.claude, which Claude Code protects/);
  assert.match(out, /desktop app[\s\S]*permission mode Auto/);
  assert.match(out, /claude -p "\/antibody:review" --permission-mode auto/);
  assert.doesNotMatch(out, /acceptEdits(?! mode an unattended)/, 'acceptEdits named only as what fails');
  assert.match(out, /doctor says whether the review was refused any writes/);
  if (process.platform === 'win32') assert.match(out, /Register-ScheduledTask -Force /, 'replaces an older job');
  else assert.match(out, /0 9 \* \* \* cd ".*" && claude -p "\/antibody:review" --permission-mode auto/);
  h.done();
});
