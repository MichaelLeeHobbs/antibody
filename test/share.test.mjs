import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT, addRule, call, cli, hook, tempHome } from './helpers.mjs';
import { compile, vet } from '../lib/rules.mjs';
import { scrub } from '../lib/events.mjs';
import { BODY_LIMIT, CHANGED, CHECK_LEAD, HEADINGS, LEFT_OUT, NOT_DRAFT, NUMBERS_LEAD, PERSON_DENY, SUBMIT_RULE, THANKS, looksPrivate, parseDraft } from '../lib/share.mjs';

const HOUR = 36e5;
const VERSION = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
let seq = 0;
// One event, `hours` before now, from a session that names private things a draft must never show.
const ev = (kind, hours, extra = {}) => ({ id: `e${++seq}`, ts: ago(hours), kind, session_id: 'sess-secret-1', cwd: '/home/alice/private-proj', agent_type: 'private-agent', ...extra });
const bash = (command) => ({ tool: 'Bash', command });

const writeJson = (f, v) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, JSON.stringify(v, null, 2)); };
const issue = (home, id, meta) => { mkdirSync(join(home, 'issues'), { recursive: true }); writeFileSync(join(home, 'issues', `${id}.md`), `---\n${JSON.stringify({ id, created: '2026-11-01', scope: 'global', rules: [], seen: [], ...meta }, null, 2)}\n---\n\nbody\n`); };

// The review transcript doctor reads: a run of /antibody:review that was refused a write.
const line = (o) => JSON.stringify(o);
const transcript = (home) => [
  line({ type: 'user', message: { role: 'user', content: '<command-name>/antibody:review</command-name>' } }),
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: `Claude requested permissions to edit ${join(home, 'reviews', 'x.md')} which is a sensitive file.` }] } }),
].join('\n');

// A data folder under the Claude folder (so doctor checks the review's writes) holding: three local
// issues (a path in one title, an email address in one fix line, one named by shareExclude), local
// rules (one whose id ends in -token, one whose own cases fail), a review run refused a write, a hook
// crash, and a week of events with distinctive local names in every place one can be.
function seeded() {
  const h = tempHome();
  const env = { ...h.env, ANTIBODY_HOME: join(h.env.CLAUDE_CONFIG_DIR, 'antibody') };
  const home = env.ANTIBODY_HOME;
  cli(env, 'init', '--packs', '');
  writeJson(join(home, 'config.json'), { packs: [], owner: '', shareExclude: ['acme-internal'] });
  issue(home, 'AB-0001', { title: 'make fails in C:/work/zebra-app/src ZEBRA-TITLE', when: { tool: 'Bash', command: '^make\\b' }, fix: 'run make clean first ZEBRA-FIX' });
  issue(home, 'AB-0002', { title: 'push needs access', when: { tool: 'Bash', command: '^git push' }, fix: 'ask ops@example.com for access', fixedAt: ago(30 * 24) });
  issue(home, 'AB-0003', { title: 'acme-internal deploy flakes', when: { tool: 'Bash', command: '^deploy' } });
  writeJson(join(home, 'rules', 'local.json'), [
    { id: 'local.zebra-token', action: 'warn', state: 'shadow', match: { name: 'zebra' }, message: 'm', cases: { fire: ['zebra x'], pass: ['ls'] } },
    { id: 'local.quokka', action: 'deny', match: { name: 'quokka' }, message: 'no', cases: { fire: ['quokka'], pass: ['ls'] } },
    { id: 'local.broken-case', action: 'deny', match: { name: 'wombat' }, message: 'no', cases: { fire: ['ls'], pass: ['cat x'] } },
  ]);
  const projects = join(env.CLAUDE_CONFIG_DIR, 'projects', 'C--data');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 'review-run.jsonl'), transcript(home) + '\n');
  const list = [
    ...['s1', 's2', 's3', 's4'].map((s) => ev('session', 40, { session_id: s })),
    ...['s1', 's1', 's2'].map((s) => ev('failure', 30, { ...bash('make all'), session_id: s })),
    ...['s2', 's3'].map((s) => ev('failure', 30, { ...bash('git push origin'), session_id: s })),
    ev('failure', 30, { ...bash('deploy now'), session_id: 's3' }),
    ev('failure', 30, { id: 'f-foo', ...bash('foo bar'), session_id: 's4' }),
    ev('failure', 30, { ...bash('foo baz'), session_id: 's4' }),
    ev('recovery', 29, { ...bash('foo bar --ok'), session_id: 's4', after: 'f-foo' }),
    ev('block', 20, { id: 'b1', ...bash('grep foo'), rule: 'core.stdin-hang', session_id: 's1' }),
    ev('block', 20, { id: 'b2', ...bash('sort'), rule: 'core.stdin-hang', session_id: 's2' }),
    ev('block', 20, { id: 'b3', ...bash('quokka'), rule: 'local.quokka', session_id: 's2' }),
    ev('shadow', 20, { ...bash('zebra a'), rule: 'local.zebra-token', action: 'warn', session_id: 's3' }),
    ev('shadow', 20, { ...bash('zebra b'), rule: 'local.zebra-token', action: 'warn', session_id: 's4' }),
    ev('rewrite', 20, { ...bash('grep x $F'), rule: 'core.stdin-hang-empty-var', session_id: 's1' }),
    ev('warn', 20, { ...bash('antibody bug --submit b.md --title x'), rule: 'core.confirm-bug-report', action: 'ask', session_id: 's1' }),
    ev('hint', 20, { tool: 'Grep', rule: 'local.hinty', action: 'hint', session_id: 's2' }),
    { id: 'n1', ts: ago(10), kind: 'note', type: 'fix', after: 'b1', text: 'ZEBRA-NOTE the rule is wrong for grep -r' },
    { id: 'x1', ts: ago(1), kind: 'error', hook: 'PreToolUse', tool: 'Bash', name: 'TypeError', message: 'x is not a function', frame: 'lib/rules.mjs:311', version: VERSION },
  ];
  writeFileSync(join(home, 'events.jsonl'), list.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { h, env, home };
}

const LOCAL_NAMES = ['local.zebra-token', 'local.quokka', 'local.broken-case', 'local.hinty', 'ZEBRA-TITLE', 'ZEBRA-FIX', 'ZEBRA-NOTE', 'zebra-app', 'example.com', 'acme'];
const blockOf = (text) => JSON.parse(text.slice(text.indexOf('```json\n') + 8, text.lastIndexOf('\n```')));
const textOf = (text) => text.slice(0, text.indexOf('```json\n'));

function draft(env) {
  const out = join(env.ANTIBODY_HOME, '..', 'draft.md');
  const r = cli(env, 'share', '--out', out);
  assert.equal(r.code, 0, r.err);
  return { file: out, text: readFileSync(out, 'utf8'), out: r.out };
}

test('the draft has its sections in order, with the expected numbers, and every local name marked and in a code span', () => {
  const { h, env } = seeded();
  const { text, out } = draft(env);
  const heads = text.split('\n').filter((l) => l.startsWith('## '));
  assert.deepEqual(heads, [HEADINGS.check, HEADINGS.setup, HEADINGS.working, HEADINGS.rules, HEADINGS.problems, HEADINGS.broken, HEADINGS.numbers]);
  assert.match(text.split('\n')[0], /^<!-- antibody share draft: \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d -->$/);
  assert.match(out, new RegExp(`Title: Field report: \\d{4}-\\d\\d-\\d\\d to \\d{4}-\\d\\d-\\d\\d \\(antibody ${VERSION.replace(/\./g, '\\.')}\\)`));
  assert.ok(text.includes(`${CHECK_LEAD}\n`));
  assert.ok(text.includes(`${NUMBERS_LEAD}\n\n\`\`\`json\n`));
  assert.ok(text.includes(`- antibody ${VERSION}, Node ${process.versions.node.split('.')[0]}, `));
  for (const l of [
    '- sessions: 4',
    '- failures: 8 (200 per 100 sessions)',
    '- failures that matched a known issue (its fix handed back): 6 of 8',
    '- recoveries: 1',
    '- issues: 0 fixed and holding, 0 watching, 1 recurring, 2 open',
    '- refusals: 3, rewrites: 1, warns: 1, hints delivered: 1',
    '- characters antibody said per session: 0',
    '- T3 refusals that look wrong: 1 of 3',
    '- G1 logged stdin-hang refusals still refused: 2 of 2',
  ]) assert.ok(text.includes(`${l}\n`), l);
  const rules = text.slice(text.indexOf(HEADINGS.rules), text.indexOf(HEADINGS.problems)).trim().split('\n').slice(2);
  assert.deepEqual(rules, [
    '- `core.stdin-hang` (shipped) deny: 2 hits, 0 shadow, 1 disputed',
    '- `local.zebra-token` (local) warn: 0 hits, 2 shadow, 0 disputed',
    '- `core.confirm-bug-report` (shipped) ask: 1 hit, 0 shadow, 0 disputed',
    '- `core.stdin-hang-empty-var` (shipped) rewrite: 1 hit, 0 shadow, 0 disputed',
    '- `local.hinty` (local) hint: 1 hit, 0 shadow, 0 disputed',
    '- `local.quokka` (local) deny: 1 hit, 0 shadow, 0 disputed',
  ]);
  const problems = text.slice(text.indexOf(HEADINGS.problems), text.indexOf(HEADINGS.broken)).trim().split('\n').slice(2);
  assert.deepEqual(problems, [
    '- AB-0001, open, 3 failures: `make fails in C:/work/zebra-app/src ZEBRA-TITLE` (local). Fix: `run make clean first ZEBRA-FIX` (local)',
    '- AB-0002, recurring, 2 failures: `push needs access` (local). Fix: `ask ops@example.com for access` (local)',
  ]);
  const broken = text.slice(text.indexOf(HEADINGS.broken), text.indexOf(HEADINGS.numbers)).trim().split('\n').slice(2);
  assert.deepEqual(broken, [
    '- hook-crash: 1',
    '  - `TypeError: x is not a function` at `lib/rules.mjs:311`',
    '- rule-cases-failing: 1',
    '  - `local.broken-case` (local)',
    '- review-not-run-days: never',
    '- review-writes-refused: 1',
    '- rule-disputed: 1',
    '  - `core.stdin-hang` (shipped): 1 disputed',
    '    - `ZEBRA-NOTE the rule is wrong for grep -r` (local)',
  ]);
  // Every local name in the text is in a code span followed by (local).
  for (const name of ['local.zebra-token', 'local.quokka', 'local.hinty', 'local.broken-case', 'ZEBRA-TITLE', 'ZEBRA-FIX', 'ZEBRA-NOTE']) {
    const lines = textOf(text).split('\n').filter((l) => l.includes(name));
    assert.ok(lines.length, name);
    for (const l of lines) {
      if (/^- `[^`]*`$/.test(l)) continue; // a Check these line quotes the span alone
      assert.match(l, new RegExp(`\`[^\`]*${name.replace(/[.]/g, '\\.')}[^\`]*\` \\(local\\)`), l);
    }
  }
  h.done();
});

test('the JSON block parses, equals the numbers in the text, and holds no local name', () => {
  const { h, env } = seeded();
  const { text } = draft(env);
  const b = blockOf(text);
  const t = textOf(text);
  assert.equal(b.schema, 1);
  const n = (re) => t.match(re).slice(1).map(Number);
  assert.deepEqual(n(/^- sessions: (\d+)$/m), [b.working.sessions]);
  assert.deepEqual(n(/^- failures: (\d+) \(([\d.]+) per 100 sessions\)$/m), [b.working.failures, b.working.failuresPer100]);
  assert.deepEqual(n(/its fix handed back\): (\d+) of (\d+)$/m), [b.working.matchedKnown, b.working.failures]);
  assert.deepEqual(n(/^- recoveries: (\d+)$/m), [b.working.recoveries]);
  assert.deepEqual(n(/^- issues: (\d+) fixed and holding, (\d+) watching, (\d+) recurring, (\d+) open$/m), [b.working.issues.fixed, b.working.issues.watching, b.working.issues.recurring, b.working.issues.open]);
  assert.deepEqual(n(/^- refusals: (\d+), rewrites: (\d+), warns: (\d+), hints delivered: (\d+)$/m), [b.working.refusals, b.working.rewrites, b.working.warns, b.working.hints]);
  assert.deepEqual(n(/^- characters antibody said per session: (\d+)$/m), [b.working.saidPerSession]);
  assert.deepEqual(n(/^- T3 refusals that look wrong: (\d+) of (\d+)$/m), [b.working.friction.t3.n, b.working.friction.t3.of]);
  const shipped = [...t.matchAll(/^- `([^`]+)` \(shipped\) (\w+): (\d+) hits?, (\d+) shadow, (\d+) disputed$/gm)].map((m) => ({ id: m[1], action: m[2], hits: Number(m[3]), shadow: Number(m[4]), disputed: Number(m[5]) }));
  assert.deepEqual(shipped, b.rules.shipped);
  const local = [...t.matchAll(/^- `([^`]+)` \(local\) (\w+): (\d+) hits?, (\d+) shadow, (\d+) disputed$/gm)];
  assert.deepEqual(b.rules.local, { rules: local.length, hits: local.reduce((a, m) => a + Number(m[3]), 0), shadow: local.reduce((a, m) => a + Number(m[4]), 0), disputed: local.reduce((a, m) => a + Number(m[5]), 0) });
  assert.deepEqual(b.problems, { issues: 3, failures: 6 }, 'counts include the issue shareExclude leaves out of the text');
  assert.deepEqual(b.notWorking, { 'hook-crash': 1, 'rule-cases-failing': { shipped: [], local: 1 }, 'review-not-run-days': null, 'review-writes-refused': 1, 'rule-disputed': { shipped: { 'core.stdin-hang': 1 }, local: 0 } });
  assert.deepEqual(b.setup.packs, ['core']);
  const json = JSON.stringify(b);
  for (const name of LOCAL_NAMES) assert.ok(!json.includes(name), `${name} is not in the block`);
  for (const id of JSON.stringify(b).match(/"id":"[^"]+"/g) || []) assert.match(id, /"id":"core\./, 'only shipped ids');
  h.done();
});

test('local lines that still look private are listed under Check these; shareExclude leaves its matches out and counts them; a -token id is unchanged', () => {
  const { h, env } = seeded();
  const { text } = draft(env);
  const check = text.slice(text.indexOf(HEADINGS.check), text.indexOf(HEADINGS.setup));
  assert.ok(check.includes('- `make fails in C:/work/zebra-app/src ZEBRA-TITLE`\n'), 'the title with a path');
  assert.ok(check.includes('- `ask ops@example.com for access`\n'), 'the fix line with an email address');
  assert.ok(!check.includes('push needs access'), 'a title with nothing private in it is not listed');
  assert.ok(check.includes(`${LEFT_OUT(1)}\n`));
  assert.ok(!text.includes('acme-internal') && !text.includes('AB-0003'), 'the issue shareExclude names is left out');
  assert.ok(text.includes('`local.zebra-token` (local)'), 'the scrub leaves a rule id ending in -token alone');
  assert.ok(!text.includes('[REDACTED]'));
  // Nothing about a single event or where it ran.
  for (const s of ['sess-secret-1', '/home/alice', 'private-proj', 'private-agent', 'grep foo', 'quokka\n', 'review-run.jsonl', 'C--data', join(env.ANTIBODY_HOME, 'reviews')]) assert.ok(!text.includes(s), s);
  h.done();
});

test('local names go through the scrub: no home folder and no secret reach the draft', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', '');
  const token = `ghp_${'aB3dE5gH7j'.repeat(4)}`;
  issue(h.env.ANTIBODY_HOME, 'AB-0001', { title: `reads ${homedir()}/notes.txt`, when: { tool: 'Bash', command: '^st\\b' }, fix: `export GITHUB_TOKEN=${token} first` });
  // Cut at 300 characters before the scrub, this token would keep a prefix too short for any pattern to know.
  issue(h.env.ANTIBODY_HOME, 'AB-0002', { title: `${'x'.repeat(280)} ${token}`, when: { tool: 'Bash', command: '^st\\b' } });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify(ev('failure', 2, bash('st go'))) + '\n');
  const { text } = draft(h.env);
  assert.ok(text.includes('`reads ~/notes.txt` (local)'), 'the home folder is ~');
  assert.ok(text.includes('`export GITHUB_TOKEN=[REDACTED] first` (local)'));
  assert.ok(text.includes(`\`${'x'.repeat(280)} [REDACTED]\` (local)`));
  for (const s of [token.slice(0, 8), homedir(), homedir().replace(/\\/g, '/')]) assert.ok(!text.includes(s), s);
  h.done();
});

test('a doctor WARN that names a transcript gives review-writes-refused and no path in the draft', () => {
  const { h, env } = seeded();
  const doctor = cli(env, 'doctor');
  assert.match(doctor.out, /WARN  the newest review run .* was refused 1 write\(s\).*; transcript: .*review-run\.jsonl/);
  const { text } = draft(env);
  assert.ok(text.includes('- review-writes-refused: 1\n'));
  for (const s of ['transcript', 'review-run', 'projects', env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR.replace(/\\/g, '/')]) assert.ok(!text.includes(s), s);
  h.done();
});

test('with no event left to show, the draft has no Check these and puts the left-out count at the top', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', '');
  writeJson(join(h.env.ANTIBODY_HOME, 'config.json'), { packs: [], shareExclude: ['secret-thing'] });
  issue(h.env.ANTIBODY_HOME, 'AB-0001', { title: 'secret-thing breaks', when: { tool: 'Bash', command: '^st\\b' } });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify(ev('failure', 2, bash('st go'))) + '\n');
  const { text } = draft(h.env);
  assert.ok(!text.includes(HEADINGS.check));
  assert.equal(text.split('\n')[2], LEFT_OUT(1));
  assert.ok(text.includes(`${HEADINGS.problems}\n\nNothing.\n`));
  writeJson(join(h.env.ANTIBODY_HOME, 'config.json'), { packs: [], shareExclude: ['(unclosed'] });
  const bad = cli(h.env, 'share');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /"shareExclude" in config\.json holds "\(unclosed", which isn't a regular expression/);
  h.done();
});

test('a draft that would pass GitHub\'s body limit is cut, longest list first, and its block stays whole', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', '');
  const errs = Array.from({ length: 400 }, (_, k) => ({ id: `x${k}`, ts: ago(1), kind: 'error', hook: 'PreToolUse', name: 'Error', message: `${'m'.repeat(280)} ${k}`, frame: 'lib/rules.mjs:1' }));
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), errs.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const { text } = draft(h.env);
  assert.ok(text.length <= BODY_LIMIT && BODY_LIMIT < 65536, `${text.length} characters`);
  assert.match(text, /^ {2}- and \d+ more, left out to keep the report under GitHub's size limit for an issue$/m);
  assert.equal(blockOf(text).notWorking['hook-crash'], 400);
  assert.ok(parseDraft(text), 'still a draft --submit accepts');
  h.done();
});

test('finding private-looking text and scrubbing stay linear on 100k characters', () => {
  const inputs = ['a', 'a/', 'a.', '1.', 'a@', 'a:', 'a1', '-', ' /a', 'a\\', 'http'].map((s) => s.repeat(Math.ceil(1e5 / s.length)).slice(0, 1e5));
  const t0 = Date.now();
  for (const s of inputs) { looksPrivate(s); scrub(s); }
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  assert.equal(looksPrivate('push needs access'), false);
  for (const s of ['C:\\work\\x', '/etc/hosts', 'src/app/main.ts', 'a@b.example', 'see https://x.y', '10.0.0.12', 'db01.internal', 'nas:8080', 'ghp_aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5']) assert.equal(looksPrivate(s), true, s);
  const h = tempHome();
  cli(h.env, 'init', '--packs', '');
  issue(h.env.ANTIBODY_HOME, 'AB-0001', { title: 'a/'.repeat(5e4), when: { tool: 'Bash', command: '^st\\b' } });
  writeFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), JSON.stringify(ev('failure', 2, bash('st go'))) + '\n');
  const t1 = Date.now();
  const { text } = draft(h.env);
  assert.ok(Date.now() - t1 < 10000, `${Date.now() - t1} ms`);
  assert.match(text, /`(a\/){149}a…` \(local\)/, 'a long title is cut to 300 characters');
  h.done();
});

// gh, stood in for by a script that records each call and posts nothing.
const FAKE_GH = `import { appendFileSync, readFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + '\\n');
if (a[0] === '--version') { console.log('gh version 2.0.0'); process.exit(0); }
if (a[0] === 'auth') process.exit(process.env.FAKE_GH_AUTH === 'no' ? 1 : 0);
if (a[0] === 'api') { console.log('alice'); process.exit(0); }
if (a[0] === 'issue' && a[1] === 'create') { appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ body: readFileSync(a[a.indexOf('--body-file') + 1], 'utf8') }) + '\\n'); console.log('https://github.com/MichaelLeeHobbs/antibody/issues/999'); process.exit(0); }
process.exit(2);
`;
function withGh(h, env, extra = {}) {
  const script = join(h.dir, 'gh.mjs');
  writeFileSync(script, FAKE_GH);
  const log = join(h.dir, 'gh.log');
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { env: { ...env, ANTIBODY_GH: script, FAKE_GH_LOG: log, ...extra }, calls };
}

// The title regex the field-report workflow checks, read from its PATTERN line.
function titlePattern() {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'field-report.yml'), 'utf8');
  const m = /^\s*PATTERN:\s*'((?:[^']|'')*)'\s*$/m.exec(yml);
  assert.ok(m, 'the workflow has a PATTERN line');
  return new RegExp(m[1].replace(/''/g, "'"));
}

test('--submit posts the draft as read, under a title the workflow accepts, and records it', () => {
  const { h, env } = seeded();
  const { file, text } = draft(env);
  const gh = withGh(h, env);
  const r = cli(gh.env, 'share', '--submit', file);
  assert.equal(r.code, 0, r.err);
  const title = `Field report: ${blockOf(text).from} to ${blockOf(text).to} (antibody ${VERSION})`;
  assert.match(title, titlePattern());
  assert.equal(r.out, `Posting as alice to MichaelLeeHobbs/antibody: ${title}\nSent: https://github.com/MichaelLeeHobbs/antibody/issues/999\n${THANKS}\n`);
  const calls = gh.calls();
  const create = calls.find((c) => Array.isArray(c) && c[0] === 'issue');
  assert.deepEqual(create, ['issue', 'create', '--repo', 'MichaelLeeHobbs/antibody', '--title', title, '--body-file', file]);
  assert.equal(calls.find((c) => c.body).body, text, 'the body is the file the person read');
  assert.ok(calls.findIndex((c) => c[0] === 'api') < calls.findIndex((c) => c[0] === 'issue'), 'the login is asked for before the post');
  const sent = JSON.parse(readFileSync(join(env.ANTIBODY_HOME, 'state', 'share.json'), 'utf8')).sent;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://github.com/MichaelLeeHobbs/antibody/issues/999');
  assert.match(sent[0].date, /^\d{4}-\d\d-\d\dT/);
  h.done();
});

test('--submit refuses a file that is not a share draft, and one whose block was broken by hand', () => {
  const { h, env } = seeded();
  const { file, text } = draft(env);
  const gh = withGh(h, env);
  const bug = join(h.dir, 'bug.md');
  writeFileSync(bug, '## What happened\n\nx\n');
  const cases = [
    [bug, null],
    [join(h.dir, 'schema.md'), text.replace('"schema": 1', '"schema": 2')],
    [join(h.dir, 'broken.md'), text.replace('"days": 7,', '"days": 7')],
    [join(h.dir, 'dates.md'), text.replace(/^<!-- antibody share draft: \S+/, '<!-- antibody share draft: 2020-01-01')],
    [join(h.dir, 'unclosed.md'), text.slice(0, text.lastIndexOf('```'))],
    [join(h.dir, 'missing.md'), undefined],
  ];
  for (const [f, body] of cases) {
    if (typeof body === 'string') writeFileSync(f, body);
    const r = cli(gh.env, 'share', '--submit', f);
    assert.equal(r.code, 1, f);
    assert.equal(r.err, `${NOT_DRAFT(f)}\n`);
  }
  assert.deepEqual(gh.calls(), [], 'gh was never called');
  assert.ok(parseDraft(readFileSync(file, 'utf8')), 'the real draft is one');
  h.done();
});

test('--submit posts nothing when a secret was added by hand: it rewrites the file and exits non-zero', () => {
  const { h, env } = seeded();
  const { file, text } = draft(env);
  const gh = withGh(h, env);
  const edited = text.replace(`${HEADINGS.setup}\n`, `${HEADINGS.setup}\n\nThe build used password=hunter2hunter2 yesterday.\n`);
  writeFileSync(file, edited);
  const r = cli(gh.env, 'share', '--submit', file);
  assert.equal(r.code, 1);
  assert.equal(r.err, `${CHANGED(file)}\n`);
  assert.deepEqual(gh.calls(), []);
  const now = readFileSync(file, 'utf8');
  assert.ok(now.includes('password=[REDACTED]') && !now.includes('hunter2'));
  assert.equal(blockOf(now).schema, 1, 'the block is untouched');
  assert.equal(cli(gh.env, 'share', '--submit', file).code, 0, 'the rewritten draft, once shown again, goes');
  h.done();
});

test('--submit without gh or a login says so and gives the file and the new-issue page, as bug --submit does', () => {
  const { h, env } = seeded();
  const { file } = draft(env);
  const gh = withGh(h, env, { FAKE_GH_AUTH: 'no' });
  const manual = `Paste ${file} into a new issue at https://github.com/MichaelLeeHobbs/antibody/issues/new instead.`;
  const r = cli(gh.env, 'share', '--submit', file);
  assert.equal(r.code, 1);
  assert.equal(r.err, `gh isn't signed in (run: gh auth login). ${manual}\n`);
  const bug = cli(gh.env, 'bug', '--submit', file, '--title', 'x');
  assert.equal(bug.err, r.err, 'one check, one message');
  const none = cli({ ...env, ANTIBODY_GH: join(h.dir, 'no-such-gh.mjs') }, 'share', '--submit', file);
  assert.equal(none.err, `gh isn't installed. ${manual}\n`);
  const filed = cli(withGh(h, env).env, 'bug', '--submit', file, '--title', 'x');
  assert.equal(filed.out, 'Filed: https://github.com/MichaelLeeHobbs/antibody/issues/999\n', 'bug --submit files as before');
  h.done();
});

test('sending a report needs a person: refused in auto, dontAsk and bypassPermissions, asked in default', () => {
  const h = tempHome();
  cli(h.env, 'init', '--packs', '');
  const send = (command, mode) => hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command }, mode ? { permission_mode: mode } : {}) });
  const cliForm = `node "${join(ROOT, 'bin', 'antibody.mjs').replace(/\\/g, '/')}"`;
  for (const mode of ['auto', 'dontAsk', 'bypassPermissions']) {
    const out = send('antibody share --submit /tmp/r.md', mode);
    assert.equal(out.permissionDecision, 'deny', mode);
    assert.equal(out.permissionDecisionReason, `antibody [core.confirm-share] ${SUBMIT_RULE} ${PERSON_DENY(`${cliForm} share --submit /tmp/r.md`)}`);
  }
  const node = send('node "C:/u/.claude/plugins/cache/antibody/antibody/0.11.0/bin/antibody.mjs" share --submit r.md', 'auto');
  assert.equal(node.permissionDecision, 'deny');
  assert.ok(node.permissionDecisionReason.endsWith(PERSON_DENY('node "C:/u/.claude/plugins/cache/antibody/antibody/0.11.0/bin/antibody.mjs" share --submit r.md')));
  const ps = hook(h.env, { hook_event_name: 'PreToolUse', ...call('PowerShell', { command: 'antibody share --submit r.md' }, { permission_mode: 'auto' }) });
  assert.equal(ps.permissionDecision, 'deny');
  for (const mode of ['default', 'acceptEdits', undefined]) {
    const out = send('antibody share --submit /tmp/r.md', mode);
    assert.equal(out.permissionDecision, 'ask', String(mode));
    assert.equal(out.permissionDecisionReason, `antibody [core.confirm-share] ${SUBMIT_RULE}`);
  }
  assert.equal(send('antibody share --out /tmp/r.md', 'auto'), null, 'drafting needs nobody');
  // An ask with no `person` still steps aside in auto mode, as before.
  const bug = send('antibody bug --submit b.md --title x', 'auto');
  assert.equal(bug.permissionDecision, undefined);
  assert.match(bug.additionalContext, /core\.confirm-bug-report/);
  const logged = readFileSync(join(h.env.ANTIBODY_HOME, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.rule === 'core.confirm-share');
  assert.deepEqual(logged.map((e) => e.kind), ['block', 'block', 'block', 'block', 'block', 'ask', 'ask', 'ask']);
  h.done();
});

test('person goes only on an ask rule: vet, compile and rule add refuse it elsewhere, and a local ask rule with it is refused in auto', () => {
  assert.deepEqual(vet({ id: 'x', action: 'ask', person: true }), []);
  assert.match(vet({ id: 'x', action: 'deny', person: true }).join('\n'), /"person" .* only on a rule whose action is "ask", not "deny"/);
  assert.match(vet({ id: 'x', action: 'ask', person: 'yes' }).join('\n'), /"person" takes true or false/);
  assert.equal(compile({ id: 'x', action: 'deny', person: true }).person, undefined);
  assert.equal(compile({ id: 'x', action: 'ask', person: true }).person, true);
  const h = tempHome();
  cli(h.env, 'init', '--packs', '');
  const f = join(h.dir, 'p.json');
  writeFileSync(f, JSON.stringify({ id: 'local.p', action: 'deny', person: true, match: { name: 'deploy' }, message: 'no', cases: { fire: ['deploy'], pass: ['ls'] } }));
  const add = cli(h.env, 'rule', 'add', f);
  assert.equal(add.code, 1);
  assert.match(add.err, /local\.p: "person" .* not "deny"/);
  addRule(h, { id: 'local.deploy', action: 'ask', person: true, match: { name: 'deploy' }, message: 'Deploys are the person\'s.', cases: { fire: ['deploy prod'], pass: ['ls'] } });
  const auto = hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'deploy prod' }, { permission_mode: 'auto' }) });
  assert.equal(auto.permissionDecision, 'deny');
  assert.equal(auto.permissionDecisionReason, `antibody [local.deploy] Deploys are the person's. ${PERSON_DENY('deploy prod')}`);
  assert.equal(hook(h.env, { hook_event_name: 'PreToolUse', ...call('Bash', { command: 'deploy prod' }, { permission_mode: 'default' }) }).permissionDecision, 'ask');
  h.done();
});
