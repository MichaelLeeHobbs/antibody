import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, onWindows, tempHome } from './helpers.mjs';
import { canWrite, isReviewRun, modeOf, parseCrontab, parseLaunchd, parseSchtasks, protectedData, registeredReviews, reviewRuns, scanTranscript } from '../lib/schedule.mjs';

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
  assert.equal(modeOf('claude -p "/antibody:review"'), null, 'no mode named');
  assert.equal(modeOf('claude -p "/antibody:review" --permission-mode=auto'), 'auto');
  assert.equal(modeOf('claude -p "/antibody:review" --dangerously-skip-permissions'), 'bypassPermissions');
  for (const m of ['default', 'acceptEdits', 'plan', 'dontAsk']) assert.equal(canWrite(m), false, m);
  for (const m of ['auto', 'bypassPermissions']) assert.equal(canWrite(m), true, m);
});

test('registered review jobs are found in Task Scheduler, cron and launchd output', () => {
  const xml = `\r\n<Tasks>\r\n${task('other', '/c echo hi')}${task('antibody-review', '/c claude -p &quot;/antibody:review&quot; --permission-mode acceptEdits')}${task('old', '/c claude -p "/antibody:review"', false)}</Tasks>`;
  const jobs = parseSchtasks(xml);
  assert.deepEqual(jobs.map((j) => [j.name, j.enabled, modeOf(j.command)]), [['\\antibody-review', true, 'acceptEdits'], ['\\old', false, null]]);
  assert.match(jobs[0].command, /^cmd\.exe \/c claude -p "\/antibody:review"/, 'entities decoded');

  const cron = parseCrontab('0 9 * * * cd "/h/.claude/antibody" && claude -p "/antibody:review" --permission-mode auto\n# 0 8 * * * claude -p "/antibody:review" --permission-mode acceptEdits\n5 * * * * backup');
  assert.deepEqual(cron.map((j) => [j.enabled, modeOf(j.command)]), [[true, 'auto'], [false, 'acceptEdits']]);

  const plist = '<plist><dict><key>ProgramArguments</key><array><string>claude</string><string>-p</string><string>/antibody:review</string><string>--permission-mode</string><string>acceptEdits</string></array></dict></plist>';
  assert.equal(modeOf(parseLaunchd('a.plist', plist)[0].command), 'acceptEdits');
  assert.equal(parseLaunchd('a.plist', plist.replace('<dict>', '<dict><key>Disabled</key><true/>'))[0].enabled, false);
  assert.deepEqual(parseLaunchd('b.plist', '<plist><string>other</string></plist>'), []);
});

test('a review job is found in a Task Scheduler listing of over 1 MB (#144)', () => {
  const schtasks = task('other', '/c echo hi').repeat(4000) + task('antibody-review', '/c claude -p "/antibody:review"');
  assert.ok(schtasks.length > 1 << 20);
  assert.deepEqual(onWindows({ schtasks }, () => registeredReviews()).map((j) => j.name), ['\\antibody-review']);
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
const toolError = (text) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: text }] } });
// The two sign-in failures as real scheduled runs logged them: a rejected API key, an expired CLI login.
const keyError = line({ type: 'system', subtype: 'api_error', level: 'error', error: { message: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' } });
const loginExpired = line({ type: 'assistant', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] }, error: 'authentication_failed', isApiErrorMessage: true });

test('a review transcript: refused writes under the data folder and failed sign-ins are found', () => {
  const home = join('/u', '.claude', 'antibody');
  const bad = scanTranscript([...reviewStart, refusal(join(home, 'issues', 'AB-0001.md')), refusal(join('/u', 'project', '.git', 'config')), refusal(join('/u', '.claude', 'antibody-old', 'x.md'))].join('\n'), home);
  assert.deepEqual(bad.refused, ['issues/AB-0001.md'], 'only the data folder counts, not a sibling that shares its prefix');
  assert.equal(bad.authError, null);
  assert.equal(scanTranscript([...reviewStart, keyError].join('\n'), home).authError, 'invalid x-api-key');
  assert.match(scanTranscript([...reviewStart, loginExpired].join('\n'), home).authError, /OAuth session expired/);
  const good = scanTranscript([...reviewStart, line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Updated issues/AB-0001.md' }] } })].join('\n'), home);
  assert.deepEqual(good, { refused: [], authError: null });
});

test('other permission errors under the data folder aren\'t protected-path refusals', () => {
  const home = join('/u', '.claude', 'antibody');
  const errors = [
    `rm: cannot remove '${join(home, 'tmp', 'x')}': Permission denied`,
    `Permission to edit ${join(home, 'guards', 'g.mjs')} has been denied by a deny rule`,
    `Permission for this action was denied by the auto mode classifier: ${join(home, 'learned.md')}`,
  ];
  assert.deepEqual(scanTranscript([...reviewStart, ...errors.map(toolError)].join('\n'), home).refused, []);
});

test('a review run is a transcript whose first prompt is /antibody:review', () => {
  assert.equal(isReviewRun(reviewStart.join('\n')), true);
  assert.equal(isReviewRun(line({ type: 'user', message: { content: '<command-message>antibody:review</command-message>\n<command-name>/antibody:review</command-name>' } })), true);
  const other = [line({ type: 'attachment', attachment: { type: 'instructions', content: 'run `/antibody:review` daily' } }), line({ type: 'user', message: { content: 'fix the build' } })].join('\n');
  assert.equal(isReviewRun(other), false, 'a CLAUDE.md mention isn\'t a review');
  const user = (content) => line({ type: 'user', message: { content } });
  assert.equal(isReviewRun(user('<system-reminder>\nin a worktree\n</system-reminder>\nFix `/antibody:review` scheduling (issue 25)')), false, 'a session about the review isn\'t one');
  const desktop = '<system-reminder>\nscratch workspace\n</system-reminder>\n<scheduled-task name="antibody-review" file="C:\\u\\.claude\\scheduled-tasks\\antibody-review\\SKILL.md">\nThis is an automated run of a scheduled task.\n\n/antibody:review\n</scheduled-task>';
  assert.equal(isReviewRun(user(desktop)), true, 'a desktop-app scheduled task that runs the review');
  assert.equal(isReviewRun(user(desktop.replace('/antibody:review', 'Summarize the news'))), false, 'another scheduled task');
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

test('doctor warns when the newest review run was refused writes, and is quiet once a run is clean', () => {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') };
  cli(env, 'init');
  fakeTranscript(h, 'old', [...reviewStart, refusal(join(env.ANTIBODY_HOME, 'reviews', 'drafts', 'x.md'))], 3 * 36e5);
  const failed = cli(env, 'doctor');
  assert.equal(failed.code, 0, 'a warning: the review runs doctor first and must not stop on it');
  assert.match(failed.out, /WARN  the newest review run \(\d{4}-\d\d-\d\d\) was refused 1 write\(s\) to the data folder \(reviews\/drafts\/x\.md\): .*Auto mode/);
  assert.match(failed.out, /schedule/);
  fakeTranscript(h, 'new', [...reviewStart, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'fixed 2 things' }] } })], 36e5);
  const clean = cli(env, 'doctor');
  assert.equal(clean.code, 0, clean.out);
  assert.match(clean.out, /ok    the newest review run .* had no refused writes/);
  assert.doesNotMatch(clean.out, /WARN/);
  assert.match(clean.out, /note  an earlier review run .* was refused 1 write/);
  assert.equal(reviewRuns({ home: env.ANTIBODY_HOME, projects: join(h.env.CLAUDE_CONFIG_DIR, 'projects') }).length, 2);
  h.done();
});

test('doctor warns when the newest review run couldn\'t sign in, with the fix for its cause', () => {
  const h = tempHome();
  cli(h.env, 'init');
  fakeTranscript(h, 'r', [...reviewStart, keyError], 1000);
  const key = cli(h.env, 'doctor');
  assert.equal(key.code, 0, key.out);
  assert.match(key.out, /WARN  the newest review run .* couldn't sign in \("invalid x-api-key"\): the API rejected its key: if ANTHROPIC_API_KEY is set for the job, fix or unset it/);
  fakeTranscript(h, 'r2', [...reviewStart, loginExpired], 500);
  assert.match(cli(h.env, 'doctor').out, /WARN  the newest review run .* couldn't sign in \("Failed to authenticate: OAuth session expired.*"\): the claude CLI has no working login: run `claude setup-token`/);
  fakeTranscript(h, 'r3', [...reviewStart, keyError, loginExpired], 100);
  assert.match(cli(h.env, 'doctor').out, /couldn't sign in \("Failed to authenticate/, 'Claude Code\'s own message names the cause better than the raw 401');
  h.done();
});

test('doctor warns about an OS job in a mode that can\'t write, and passes one in Auto mode', () => {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') };
  cli(env, 'init');
  const doctor = (jobs) => cli({ ...env, ANTIBODY_SCHEDULE_JOBS: JSON.stringify(jobs) }, 'doctor');
  const job = (command, enabled = true) => ({ where: 'Task Scheduler task \\antibody-review', command, enabled });
  const old = doctor([job('cmd.exe /c claude -p "/antibody:review" --permission-mode acceptEdits')]);
  assert.equal(old.code, 0, old.out);
  assert.match(old.out, /WARN  the Task Scheduler task \\antibody-review runs the review in acceptEdits mode, which can't write under \.claude/);
  const good = doctor([job('cmd.exe /c claude -p "/antibody:review" --permission-mode auto')]);
  assert.match(good.out, /ok    the Task Scheduler task \\antibody-review runs the review in auto mode/);
  assert.doesNotMatch(good.out, /WARN/);
  assert.match(doctor([job('claude -p "/antibody:review" --permission-mode acceptEdits', false)]).out, /note  the Task Scheduler task \\antibody-review is disabled/);
  const bare = job('claude -p "/antibody:review"');
  assert.match(doctor([bare]).out, /WARN  .* with no --permission-mode, so in default mode from settings/);
  mkdirSync(join(env.ANTIBODY_HOME, '.claude'), { recursive: true });
  writeFileSync(join(env.ANTIBODY_HOME, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }));
  assert.match(doctor([bare]).out, /ok    .* with no --permission-mode, so in auto mode from settings/, 'defaultMode in the job folder\'s settings counts');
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
  else assert.match(out, /^  0 \* \* \* \* .*node ".*antibody\.mjs" review --if-due >> ".*cron\.log" 2>&1$/m);
  h.done();
});

test('a bug draft keeps doctor\'s review-run warning without the transcript\'s path, session id or text', () => {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') };
  cli(env, 'init');
  const session = '0b5e6f1a-7c2d-4e8f-9a1b-3c4d5e6f7a8b';
  fakeTranscript(h, session, [...reviewStart, refusal(join(env.ANTIBODY_HOME, 'issues', 'AB-0042.md')), loginExpired], 1000);
  assert.match(cli(env, 'doctor').out, /transcript: .*0b5e6f1a/, 'doctor itself still names the transcript');
  const out = join(h.dir, 'bug.md');
  const r = cli(env, 'bug', '--out', out);
  assert.equal(r.code, 0, r.err);
  const draft = readFileSync(out, 'utf8');
  assert.match(draft, /WARN  the newest review run \(\d{4}-\d\d-\d\d\) was refused 1 write\(s\) to the data folder and couldn't sign in: the claude CLI has no working login/);
  assert.match(draft, /ok    node /, 'doctor\'s other lines stay');
  assert.doesNotMatch(draft, /transcript:/);
  assert.ok(!draft.includes(session), 'no session id');
  assert.doesNotMatch(draft, /OAuth session expired|Failed to authenticate/, 'no text quoted from the transcript');
  assert.doesNotMatch(draft, /AB-0042/, 'no path taken from the transcript');
  h.done();
});
