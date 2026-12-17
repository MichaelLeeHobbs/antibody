import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT, tempHome } from './helpers.mjs';

const h = tempHome();
process.env.ANTIBODY_HOME = h.env.ANTIBODY_HOME;
process.env.CLAUDE_CONFIG_DIR = h.env.CLAUDE_CONFIG_DIR;
const { readEvents, redact, scrub, trim } = await import('../lib/events.mjs');
const { loadRules, testRule } = await import('../lib/rules.mjs');
after(() => h.done());

test('readEvents gives one event per id, the newest line of it, wherever rotate left the older one', () => {
  const at = (s) => `2026-12-01T00:00:0${s}.000Z`;
  mkdirSync(h.env.ANTIBODY_HOME, { recursive: true });
  const log = join(h.env.ANTIBODY_HOME, 'events.jsonl');
  const lines = [{ id: 'e1', ts: at(3), ranMs: 900 }, { id: 'e1', ts: at(1), ranMs: 130 }, { id: 'e2', ts: at(2) }, { ts: at(4) }, { ts: at(5) }];
  writeFileSync(log, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
  assert.deepEqual(readEvents().map((e) => [e.id, e.ts, e.ranMs]), [['e2', at(2), undefined], ['e1', at(3), 900], [undefined, at(4), undefined], [undefined, at(5), undefined]]);
  rmSync(log);
});

// Built at run time, so no fixture here reads as a live credential to a secret scanner.
const fake = (prefix, n, ch = 'a') => prefix + ch.repeat(n);

const hidden = (text, secret, want) => {
  const out = redact(text);
  assert.ok(!out.includes(secret), `${secret} is still in: ${out}`);
  if (want) assert.equal(out, want);
};

test('redact stops a value at a backtick, so a code span around it keeps its closing backtick', () => {
  for (const [text, want] of [
    ['`deploy token=abcdefgh123`', '`deploy token=[REDACTED]`'],
    ['`export GITHUB_TOKEN=abcdefghijkl`', '`export GITHUB_TOKEN=[REDACTED]`'],
    ['`run --password hunter2xx`', '`run --password [REDACTED]`'],
    ['`set MY_SECRET=abcdef12`', '`set MY_SECRET=[REDACTED]`'],
    ['`pass api_key: abcdefgh12`', '`pass api_key: [REDACTED]`'],
    ['`mysql -u root -phunter2xx`', '`mysql -u root -p[REDACTED]`'],
  ]) assert.equal(redact(text), want);
});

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

test('redact leaves prose with trailing punctuation or a hyphen after "key:" alone', () => {
  for (const s of ['Error: secret: required.', 'token: expired.', 'password: incorrect!', 'error: token: invalid)', 'secret: not-found', 'core.no-token: enforce.']) assert.equal(redact(s), s);
});

test('redact: a password holding a raw @ is taken up to the last @ before the host', () => {
  hidden('git clone https://user:p@ss@example.com/r.git', 'ss@', 'git clone https://user:[REDACTED]@example.com/r.git');
});

test('redact: -p<value> after a mysql reached by a Windows path', () => {
  hidden('C:\\mysql\\bin\\mysql.exe -uroot -phunter2', 'hunter2', 'C:\\mysql\\bin\\mysql.exe -uroot -p[REDACTED]');
});

test('redact leaves the -p port of an ssh that sshpass runs', () => {
  for (const s of ['sshpass -e ssh -p 2222 user@host', 'sshpass -f ~/.pw ssh -p 22 host']) assert.equal(redact(s), s);
  hidden('sshpass -v -p hunter2 ssh host', 'hunter2', 'sshpass -v -p [REDACTED] ssh host');
});

test('redact leaves variables whose name only mentions a credential', () => {
  const names = ['TOKEN_LIMIT=5', 'TOKEN_COUNT=100', 'ACCESS_TOKEN_TTL=3600', 'JWT_SECRET_LENGTH=32', 'MY_TOKEN_URL=https://example.com/t', 'OAUTH_TOKEN_ENDPOINT=https://example.com/o', 'GH_TOKEN_SCOPES=repo', 'API_KEY_FILE=/run/secrets/key', 'GOOGLE_APPLICATION_CREDENTIALS=/path/key.json', 'AWS_SHARED_CREDENTIALS_FILE=~/.aws/credentials', 'AUTH_KEY_ID=abc123', 'GITHUB_PAT_EXPIRES=2026-01-01', 'SECRET_SANTA=yes', 'NO_PASSWORD=1', 'MAX_TOKEN=4096'];
  for (const s of names) assert.equal(redact(`${s} run`), `${s} run`);
  for (const n of ['SECRET_KEY_BASE', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'NPM_TOKEN', 'DB_PASSWORD', 'PGPASSWORD', 'MYSQL_PWD', 'GITHUB_PAT']) hidden(`${n}=v4lue9 run`, 'v4lue9', `${n}=[REDACTED] run`);
});

// trim() redacts error text before cutting it to 2000 characters, so a pattern must stay linear.
test('redact takes linear time on long text', () => {
  const hex = Array.from({ length: 100000 }, (_, i) => '0123456789abcdef'[(i * 31) % 16]).join('');
  const inputs = ['a'.repeat(100000), hex, 'mysql '.repeat(16667), 'sshpass '.repeat(12500), 'ab://'.repeat(20000), '-----BEGIN PRIVATE KEY-----'.repeat(4000)];
  const t = Date.now();
  for (const s of inputs) redact(s);
  const ms = Date.now() - t;
  assert.ok(ms < 200, `redact took ${ms} ms`);
});

test('a private key with a header line is still redacted whole', () => {
  const key = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00FF\n\nMIIEow-x+y/z==\n-----END RSA PRIVATE KEY-----';
  assert.equal(redact(`key: ${key} done`), 'key: [REDACTED] done');
});

test('scrub takes linear time on a long run of backslashes or slashes', () => {
  const t = Date.now();
  const win = { home: 'C:\\Users\\Alice', platform: 'win32' };
  scrub(`C:${'\\'.repeat(100000)}`, win);
  scrub('/'.repeat(100000), win);
  const ms = Date.now() - t;
  assert.ok(ms < 200, `scrub took ${ms} ms`);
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

test('scrub replaces a home folder escaped more than once', () => {
  const twice = scrub({ error: JSON.stringify({ filePath: 'C:\\Users\\Alice\\x.txt' }) }, WIN);
  assert.ok(!/alice/i.test(twice), twice);
  const slashEscaped = scrub('{"p":"C:\\/Users\\/Alice\\/x"}', WIN);
  assert.ok(!/alice/i.test(slashEscaped), slashEscaped);
});

test('scrub leaves text alone when the home folder is the root', () => {
  const s = '-rw-r--r-- 1 root 0 /etc/passwd a-b /';
  assert.equal(scrub(s, { home: '/', platform: 'linux' }), s);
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
