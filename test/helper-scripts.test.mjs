// Helper scripts live in antibody's own data folder, not the shared ~/.claude/bin (#104).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, tempHome } from './helpers.mjs';

// A data folder where a default install keeps it, ~/.claude/antibody, so references can use `~`.
function setup() {
  const h = tempHome();
  h.env.ANTIBODY_HOME = join(h.env.CLAUDE_CONFIG_DIR, 'antibody');
  cli(h.env, 'init');
  const home = h.env.ANTIBODY_HOME;
  const shared = join(h.env.CLAUDE_CONFIG_DIR, 'bin');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'q.mjs'), 'console.log("q")\n');
  writeFileSync(join(shared, 'r.sh'), 'echo r\n');
  writeFileSync(join(shared, 'unrelated.mjs'), 'console.log("not antibody\'s")\n');
  writeFileSync(join(home, 'learned.md'), '# Learned\n\n- Query with `node ~/.claude/bin/q.mjs`. (AB-0001, 2026-12-07)\n- Old: `~/.claude/bin/gone.mjs`. (AB-0002, 2026-12-07)\n');
  // The match is a regex with escaped dots, as the review writes them.
  const rule = { id: 'local.q', match: { command: '~/\\.claude/bin/q\\.mjs' }, action: 'warn', message: 'q prints JSON: node ~/.claude/bin/q.mjs --all', cases: { fire: ['node ~/.claude/bin/q.mjs --all'], pass: ['ls'] } };
  writeFileSync(join(home, 'rules', 'q.json'), JSON.stringify(rule, null, 2) + '\n');
  writeFileSync(join(home, 'guards', 'r.mjs'), "export default { id: 'local.r', action: 'warn', message: 'run ~/.claude/bin/r.sh first', check(ctx) { return /~\\/\\.claude\\/bin\\/r\\.sh/.test(ctx.command || '') ? null : null; } };\n");
  mkdirSync(join(home, 'issues'), { recursive: true });
  writeFileSync(join(home, 'issues', 'AB-0001.md'), `---\n${JSON.stringify({ id: 'AB-0001', title: 'q', fix: 'Run $HOME/.claude/bin/q.mjs instead.' }, null, 2)}\n---\n\nbody\n`);
  return { h, home, shared };
}

test('doctor names helpers in ~/.claude/bin, and --move-helpers copies them into the data folder and repoints every name', () => {
  const { h, home, shared } = setup();
  const before = cli(h.env, 'doctor');
  assert.equal(before.code, 0, before.out + before.err);
  assert.match(before.out, /WARN {2}helpers in ~\/\.claude\/bin, which antibody doesn't own: q\.mjs, r\.sh \(named in learned\.md, rules\/q\.json, guards\/r\.mjs, issues\/AB-0001\.md\); .* doctor --move-helpers/);
  assert.match(before.out, /WARN {2}helper missing: learned\.md names ~\/\.claude\/bin\/gone\.mjs, which doesn't exist/);
  assert.doesNotMatch(before.out, /unrelated/);
  const forBug = cli(h.env, 'doctor', '--for-bug');
  assert.match(forBug.out, /WARN {2}helpers in ~\/\.claude\/bin, which antibody doesn't own: 2 script\(s\)/);
  assert.doesNotMatch(forBug.out, /q\.mjs|learned\.md names/, 'a bug report names no local file or script');

  const move = cli(h.env, 'doctor', '--move-helpers');
  assert.equal(move.code, 0, move.out + move.err);
  assert.equal(readFileSync(join(home, 'bin', 'q.mjs'), 'utf8'), 'console.log("q")\n');
  assert.equal(readFileSync(join(home, 'bin', 'r.sh'), 'utf8'), 'echo r\n');
  assert.ok(existsSync(join(shared, 'q.mjs')) && existsSync(join(shared, 'r.sh')), 'the originals stay');
  assert.equal(existsSync(join(home, 'bin', 'unrelated.mjs')), false, 'only what antibody names moves');
  assert.match(readFileSync(join(home, 'learned.md'), 'utf8'), /`node ~\/\.claude\/antibody\/bin\/q\.mjs`[\s\S]*~\/\.claude\/bin\/gone\.mjs/);
  const rule = JSON.parse(readFileSync(join(home, 'rules', 'q.json'), 'utf8'));
  assert.equal(rule.match.command, '~/\\.claude/antibody/bin/q\\.mjs', 'the regex keeps its escapes');
  assert.equal(rule.message, 'q prints JSON: node ~/.claude/antibody/bin/q.mjs --all');
  assert.deepEqual(rule.cases.fire, ['node ~/.claude/antibody/bin/q.mjs --all']);
  assert.match(readFileSync(join(home, 'guards', 'r.mjs'), 'utf8'), /'run ~\/\.claude\/antibody\/bin\/r\.sh first'[\s\S]*\/~\\\/\\\.claude\\\/antibody\\\/bin\\\/r\\\.sh\//, 'a regex literal keeps its escaped slashes');
  assert.match(readFileSync(join(home, 'issues', 'AB-0001.md'), 'utf8'), /Run \$HOME\/\.claude\/antibody\/bin\/q\.mjs instead/);
  assert.ok(readdirSync(join(home, 'rules')).some((f) => f.startsWith('q.json.antibody-backup-')), 'each rewritten file is backed up');
  assert.equal(cli(h.env, 'test').code, 0);

  const after = cli(h.env, 'doctor');
  assert.doesNotMatch(after.out, /helpers in ~\/\.claude\/bin/);
  assert.match(after.out, /helper missing: learned\.md names ~\/\.claude\/bin\/gone\.mjs/, 'a reference to nothing stays a warning');
  writeFileSync(join(home, 'learned.md'), readFileSync(join(home, 'learned.md'), 'utf8').replace(/- Old.*\n/, ''));
  assert.match(cli(h.env, 'doctor').out, /ok {4}2 helper script\(s\) named, all in ~\/\.claude\/antibody\/bin/);
  assert.match(cli(h.env, 'doctor', '--move-helpers').out, /nothing to move/, 'a second run changes nothing');

  rmSync(join(home, 'bin', 'r.sh'));
  assert.match(cli(h.env, 'doctor').out, /WARN {2}helper missing: guards\/r\.mjs names ~\/\.claude\/antibody\/bin\/r\.sh, which doesn't exist/);
  h.done();
});

test('--move-helpers puts everything back when antibody test gets worse, and leaves a name it would clash with', () => {
  const { h, home } = setup();
  // The fire case names the helper in a spelling the move rewrites; the match regex doesn't, so it
  // stops firing once the case moves.
  const broken = { id: 'local.case', match: { command: '\\.claude/bin/q\\.mjs' }, action: 'warn', message: 'm', cases: { fire: ['node $HOME/.claude/bin/q.mjs'], pass: ['ls'] } };
  writeFileSync(join(home, 'rules', 'case.json'), JSON.stringify(broken));
  const learned = readFileSync(join(home, 'learned.md'), 'utf8');
  const r = cli(h.env, 'doctor', '--move-helpers');
  assert.equal(r.code, 1);
  assert.match(r.err, /antibody test got worse .* every file is back as it was and nothing was copied/);
  assert.equal(readFileSync(join(home, 'learned.md'), 'utf8'), learned);
  assert.equal(existsSync(join(home, 'bin', 'q.mjs')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'rules', 'case.json'), 'utf8')), broken);
  rmSync(join(home, 'rules', 'case.json'));

  mkdirSync(join(home, 'bin'), { recursive: true });
  writeFileSync(join(home, 'bin', 'r.sh'), 'echo another r\n');
  const clash = cli(h.env, 'doctor', '--move-helpers');
  assert.equal(clash.code, 1);
  assert.match(clash.out, /not moved {2}r\.sh: .* is a different file from ~\/\.claude\/bin\/r\.sh/);
  assert.equal(readFileSync(join(home, 'bin', 'r.sh'), 'utf8'), 'echo another r\n');
  assert.match(readFileSync(join(home, 'guards', 'r.mjs'), 'utf8'), /'run ~\/\.claude\/bin\/r\.sh first'/, 'its references stay');
  assert.match(readFileSync(join(home, 'learned.md'), 'utf8'), /~\/\.claude\/antibody\/bin\/q\.mjs/, 'the rest moves');
  h.done();
});

test('--move-helpers with the data folder outside ~/.claude writes its full path in the spelling each reference used', () => {
  const h = tempHome();
  cli(h.env, 'init');
  const home = h.env.ANTIBODY_HOME;
  const shared = join(h.env.CLAUDE_CONFIG_DIR, 'bin');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'r.sh'), 'echo r\n');
  writeFileSync(join(home, 'guards', 'r.mjs'), "export default { id: 'local.r', action: 'warn', message: 'm', check(ctx) { return /~\\/\\.claude\\/bin\\/r\\.sh/.test(ctx.command || '') ? 'm' : null; } };\n");
  const move = cli(h.env, 'doctor', '--move-helpers');
  assert.equal(move.code, 0, move.out + move.err);
  const full = home.replace(/\\/g, '/');
  const want = `${full.split('/').map((s) => s.replace(/\./g, '\\.')).join('\\/')}\\/bin\\/r\\.sh`;
  assert.ok(readFileSync(join(home, 'guards', 'r.mjs'), 'utf8').includes(`/${want}/`), 'the regex literal keeps its escaped slashes and dots');
  assert.equal(cli(h.env, 'test').code, 0, 'the guard still loads');
  assert.doesNotMatch(cli(h.env, 'doctor').out, /WARN {2}helper/);
  h.done();
});

test('doctor reads a helper in a subfolder, a regex character class, Git Bash\'s /c/ form and a quoted $HOME, and never a folder', () => {
  const { h, home, shared } = setup();
  mkdirSync(join(shared, 'tools'), { recursive: true });
  writeFileSync(join(shared, 'tools', 'x.mjs'), 'x\n');
  writeFileSync(join(shared, 'a.mjs'), 'a\n');
  writeFileSync(join(shared, 'c.mjs'), 'c\n');
  const claude = h.env.CLAUDE_CONFIG_DIR.replace(/\\/g, '/');
  const bash = claude.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
  writeFileSync(join(home, 'learned.md'), [
    '- Run `node ~/.claude/bin/tools/x.mjs`. (AB-0003)',
    '- Match `~/\\.claude[\\\\/]bin[\\\\/]a\\.mjs`. (AB-0004)',
    `- Run \`node "$HOME"/.claude/bin/c.mjs\` or \`${bash}/bin/c.mjs\`. (AB-0005)`,
    '- Never put anything in `~/.claude/bin/tools/`. (AB-0006)',
    '',
  ].join('\n'));
  const out = cli(h.env, 'doctor').out;
  assert.match(out, /WARN {2}helpers in ~\/\.claude\/bin, which antibody doesn't own: tools\/x\.mjs, a\.mjs, c\.mjs, q\.mjs, r\.sh /);
  assert.doesNotMatch(out, /helper missing: learned\.md names ~\/\.claude\/bin\/tools,/, 'a folder is no missing script');
  const cc = join(h.dir, 'cc.json');
  writeFileSync(cc, JSON.stringify({ id: 'local.cc', match: { name: 'node' }, action: 'warn', message: `run ${bash}/bin/c.mjs`, cases: { fire: ['node x'], pass: ['ls'] } }));
  assert.equal(cli(h.env, 'rule', 'add', cc).code, 1, 'rule add reads the /c/ form too');

  assert.equal(cli(h.env, 'doctor', '--move-helpers').code, 0);
  assert.equal(readFileSync(join(home, 'bin', 'tools', 'x.mjs'), 'utf8'), 'x\n');
  const learned = readFileSync(join(home, 'learned.md'), 'utf8');
  assert.match(learned, /`node ~\/\.claude\/antibody\/bin\/tools\/x\.mjs`/);
  assert.ok(learned.includes('`~/\\.claude[\\\\/]antibody[\\\\/]bin[\\\\/]a\\.mjs`'), 'a character class stays one');
  assert.ok(learned.includes('`node "$HOME"/.claude/antibody/bin/c.mjs`'));
  assert.ok(learned.includes(`\`${bash}/antibody/bin/c.mjs\``));
  assert.ok(learned.includes('`~/.claude/bin/tools/`'), 'a folder named there is left alone');
  assert.doesNotMatch(cli(h.env, 'doctor').out, /WARN {2}helper/);
  h.done();
});

test('--move-helpers puts everything back when a copy fails', () => {
  const { h, home, shared } = setup();
  // The data folder's bin is a file, so the copy into it fails after nothing else was written.
  writeFileSync(join(home, 'bin'), 'not a folder\n');
  const learned = readFileSync(join(home, 'learned.md'), 'utf8');
  const r = cli(h.env, 'doctor', '--move-helpers');
  assert.equal(r.code, 1);
  assert.match(r.err, /The move failed .* every file is back as it was and nothing was copied/);
  assert.equal(readFileSync(join(home, 'learned.md'), 'utf8'), learned);
  assert.ok(existsSync(join(shared, 'q.mjs')));
  assert.deepEqual(readdirSync(join(home, 'rules')), ['q.json'], 'no backup is left behind');
  h.done();
});

test('rule add refuses a rule that names a script in ~/.claude/bin', () => {
  const { h } = setup();
  const add = (id, path) => {
    const f = join(h.dir, `${id}.json`);
    writeFileSync(f, JSON.stringify({ id, match: { name: 'node' }, action: 'warn', message: `run node ${path}`, cases: { fire: ['node x'], pass: ['ls'] } }));
    return cli(h.env, 'rule', 'add', f);
  };
  const shared = add('local.shared', '~/.claude/bin/x.mjs');
  assert.equal(shared.code, 1);
  assert.match(shared.err, /names a script in ~\/\.claude\/bin, which antibody doesn't own. Keep the helper in ~\/\.claude\/antibody\/bin/);
  assert.equal(add('local.own', '~/.claude/antibody/bin/x.mjs').code, 0);
  h.done();
});
