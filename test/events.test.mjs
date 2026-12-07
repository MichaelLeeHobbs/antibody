import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT, tempHome } from './helpers.mjs';

const h = tempHome();
process.env.ANTIBODY_HOME = h.env.ANTIBODY_HOME;
process.env.CLAUDE_CONFIG_DIR = h.env.CLAUDE_CONFIG_DIR;
const { redact, scrub, trim } = await import('../lib/events.mjs');
const { loadRules, testRule } = await import('../lib/rules.mjs');
after(() => h.done());

// Built at run time, so no fixture here reads as a live credential to a secret scanner.
const fake = (prefix, n, ch = 'a') => prefix + ch.repeat(n);

const hidden = (text, secret, want) => {
  const out = redact(text);
  assert.ok(!out.includes(secret), `${secret} is still in: ${out}`);
  if (want) assert.equal(out, want);
};

test('redact: a password in an https URL', () => {
  hidden('git clone https://alice:hunter2@example.com/r.git', 'hunter2', 'git clone https://alice:[REDACTED]@example.com/r.git');
});

test('redact: a password in a postgres connection string', () => {
  hidden('psql postgres://app:s3cret-pw@db.example.com:5432/app', 's3cret-pw', 'psql postgres://app:[REDACTED]@db.example.com:5432/app');
});

test('redact: --password with its value after a space or =', () => {
  hidden('mysql --password hunter2 -h db', 'hunter2', 'mysql --password [REDACTED] -h db');
  hidden('mysql --password=pw1 -h db', 'pw1', 'mysql --password=[REDACTED] -h db');
  hidden('deploy --token "two words"', 'two words', 'deploy --token [REDACTED]');
  assert.equal(redact('docker login --password-stdin'), 'docker login --password-stdin');
  assert.equal(redact('mysql --password -h db'), 'mysql --password -h db', 'no value: mysql prompts for it');
});

test('redact: -p<value> on a mysql command, and not other -p flags', () => {
  hidden('mysql -u root -phunter2 app', 'hunter2', 'mysql -u root -p[REDACTED] app');
  hidden('mysqldump -uroot -p\'pw 1\' app > a.sql', 'pw 1', 'mysqldump -uroot -p[REDACTED] app > a.sql');
  hidden('sshpass -p hunter2 ssh host', 'hunter2', 'sshpass -p [REDACTED] ssh host');
  for (const s of ['mkdir -p build', 'ssh -p22 host', 'git log -p', 'node -p "1+1"', 'mysql -p app', 'mysql -P3306 app', 'cd mysql-data && mkdir -pv x']) assert.equal(redact(s), s);
});

test('redact: an upper-case environment name that holds a credential', () => {
  hidden('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY aws s3 ls', 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY', 'AWS_SECRET_ACCESS_KEY=[REDACTED] aws s3 ls');
  hidden('PGPASSWORD=root psql -h db', 'root', 'PGPASSWORD=[REDACTED] psql -h db');
  hidden('$env:GITHUB_PAT="abc123"', 'abc123');
  for (const s of ['MAX_TOKENS=4096 run', 'PWD=/x ls', 'GH_TOKEN=$(gh auth token) gh pr list', 'NPM_TOKEN=${NPM_TOKEN} npm publish', 'PATH=/usr/bin:$PATH']) assert.equal(redact(s), s);
});

test('redact: a Stripe live key (sk_live_)', () => {
  const k = fake('sk_live_', 24, 'Q');
  hidden(`curl -u ${k}: https://api.stripe.com`, k);
});

test('redact: a GitLab token (glpat-)', () => {
  const k = fake('glpat-', 20, 'x');
  hidden(`git push https://gitlab.example.com -o ${k}`, k);
});

test('redact: an npm token (npm_)', () => {
  const k = fake('npm_', 36, 'Z');
  hidden(`echo ${k} | npm login`, k);
  assert.equal(redact('npm_config_cache=/tmp/x npm ci'), 'npm_config_cache=/tmp/x npm ci');
});

test('redact: a Google API key (AIza)', () => {
  const k = fake('AIza', 35, 'b');
  hidden(`curl "https://maps.example.com/api?key=${k}"`, k);
});

test('redact: Authorization: Basic', () => {
  hidden('curl -H "Authorization: Basic YWxpY2U6aHVudGVyMg==" https://x', 'YWxpY2U6aHVudGVyMg==', 'curl -H "Authorization: Basic [REDACTED]" https://x');
  assert.equal(redact('Basic authentication is off'), 'Basic authentication is off');
});

test('redact leaves prose after "token:" alone', () => {
  assert.equal(redact('token: missing workflow scope'), 'token: missing workflow scope');
  assert.equal(redact('error: secret: required'), 'error: secret: required');
});

test('redact leaves a rule id ending in -token or -secret with its state', () => {
  for (const s of ['core.no-token: enforce', 'local.api-secret: shadow', '{"ruleState":{"x.no-token":"enforce","y.secret":"retired"}}']) assert.equal(redact(s), s);
});

test('redact still takes a credential-looking value after key: or key=', () => {
  hidden('password: Hunter2!', 'Hunter2!', 'password: [REDACTED]');
  hidden('token=abcdef', 'abcdef', 'token=[REDACTED]');
  hidden('{"api_key": "k3y-value-1"}', 'k3y-value-1');
});

const WIN = { home: 'C:\\Users\\Alice', platform: 'win32' };

test('scrub replaces a Windows home folder in all five spellings, ignoring case', () => {
  const spellings = {
    'as the OS gives it': 'C:\\Users\\Alice\\proj\\a.txt',
    'forward slashes': 'C:/Users/Alice/proj/a.txt',
    'lower-case drive': 'c:/Users/Alice/proj/a.txt',
    'Git Bash': '/c/Users/Alice/proj/a.txt',
    WSL: '/mnt/c/Users/Alice/proj/a.txt',
    'doubled backslashes': 'C:\\\\Users\\\\Alice\\\\proj',
    'other case': 'c:\\users\\alice\\proj',
    'Git Bash, other case': '/c/users/alice/proj',
  };
  for (const [name, s] of Object.entries(spellings)) {
    const out = scrub(`cat ${s}`, WIN);
    assert.ok(!/alice/i.test(out), `${name}: ${out}`);
    assert.match(out, /^cat ~/, name);
  }
  assert.equal(scrub('/mnt/c/Users/Alice/x', WIN), '~/x', 'the WSL form is replaced whole, not as /mnt + the Git Bash form');
});

test('scrub replaces the home folder inside an event turned into JSON', () => {
  const out = scrub({ command: 'type C:\\Users\\Alice\\x.txt', file: 'c:/users/alice/y' }, WIN);
  assert.ok(!/alice/i.test(out), out);
});

test('scrub replaces the home folder as Claude Code encodes it in a projects folder name', () => {
  const out = scrub('C:\\Users\\Alice\\.claude\\projects\\C--Users-Alice-proj\\x.jsonl', WIN);
  assert.ok(!/alice/i.test(out), out);
});

test('scrub leaves a longer folder name that only starts with the home folder', () => {
  assert.equal(scrub('C:\\Users\\Alicette\\x', WIN), 'C:\\Users\\Alicette\\x');
});

test('scrub on Linux matches the home folder with its case', () => {
  const linux = { home: '/home/alice', platform: 'linux' };
  assert.equal(scrub('ls /home/alice/x', linux), 'ls ~/x');
  assert.equal(scrub('ls /home/Alice/x', linux), 'ls /home/Alice/x', 'another folder on a case-sensitive system');
});

test('scrub with no options uses this machine\'s home folder, and redacts', () => {
  const k = fake('ghp_', 36);
  const out = scrub(`cat ${join(homedir(), 'x.txt')} ${k}`);
  assert.ok(!out.includes(homedir()), out);
  assert.ok(!out.includes(k), out);
});

// replay judges the logged, redacted copy of a call: a fire case must still fire once redacted.
test('every shipped rule judges its cases the same after redaction, as replay sees them', async () => {
  const packs = readdirSync(join(ROOT, 'packs'));
  const { rules, errors } = await loadRules({ packs, rulesDir: null, guardsDir: null, ruleState: {} });
  assert.deepEqual(errors, []);
  const logged = (c) => {
    const { to, message, ...k } = trim(typeof c === 'string' ? { command: c } : c);
    return k;
  };
  for (const r of rules) {
    const copy = { ...r, cases: { fire: [].concat(r.cases?.fire || []).map(logged), pass: [].concat(r.cases?.pass || []).map(logged) } };
    assert.deepEqual(testRule(copy), [], r.id);
  }
});
