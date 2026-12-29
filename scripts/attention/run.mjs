// What antibody asks of the person over a scripted month: `node scripts/attention/run.mjs [people.mjs]`.
// Each made-up person is a fresh install in a throwaway folder. Their sessions go through the real hook
// and CLI with a set clock, a stand-in `claude`, and no network. The score is points a month, lower is better.
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(dirname(HERE));
const DAY = 864e5;
const START = Date.parse('2027-03-01T09:00:00Z');
// A step done outside the conversation, a question or approval, a notice to read, a turn forced on
// screen, a day on which antibody learns nothing or its lessons don't load.
export const POINTS = { step: 5, question: 3, notice: 1, turn: 1, dormant: 1 };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, { env, cwd, input = '' }) {
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { env, cwd, windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => done({ code, out, err }));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

export async function live(person) {
  const dir = mkdtempSync(join(tmpdir(), 'antibody-attention-'));
  const root = join(dir, 'plugin');
  for (const f of ['.claude-plugin', 'hooks', 'lib', 'bin', 'packs', 'commands', 'skills', 'package.json', 'CHANGELOG.md']) cpSync(join(REPO, f), join(root, f), { recursive: true });
  const claude = join(dir, 'claude');
  const home = join(claude, 'antibody');
  const bin = join(dir, 'bin');
  const work = join(dir, 'work');
  for (const d of [claude, bin, work]) mkdirSync(d, { recursive: true });
  // The stand-in review: writes the day's review file, or fails when the person's login has expired.
  const fake = join(bin, 'claude.mjs');
  writeFileSync(fake, `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
const day = new Date(Number(process.env.ANTIBODY_SIM_NOW)).toISOString().slice(0, 10);
appendFileSync(${JSON.stringify(join(dir, 'claude.log'))}, day + ' ' + process.argv.slice(2).join(' ') + '\\n');
if (process.env.SIM_LOGIN === 'expired') { console.error('Not logged in'); process.exit(1); }
mkdirSync(${JSON.stringify(join(home, 'reviews'))}, { recursive: true });
writeFileSync(${JSON.stringify(join(home, 'reviews'))} + '/' + day + '.md', '# review ' + day);
`);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fake.replace(/\\/g, '/')}" "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`);

  let now = START;
  const PATH = `${bin}${delimiter}${process.env.PATH}`;
  const env = () => {
    now += 1000; // the clock stands still inside a process, so a reading never depends on its speed
    const e = { ...process.env, CLAUDE_CONFIG_DIR: claude, CLAUDE_PLUGIN_ROOT: root, ANTIBODY_SIM_NOW: String(now), NODE_OPTIONS: `--import ${pathToFileURL(join(HERE, 'clock.mjs')).href}`, ANTIBODY_UPDATE_URL: 'http://127.0.0.1:9/plugin.json', ANTIBODY_SCHEDULE_JOBS: '[]', SIM_LOGIN: person.login || 'ok' };
    for (const k of Object.keys(e)) if (/^path$/i.test(k) || ['ANTIBODY_HOME', 'CLAUDECODE', 'ANTIBODY_DRY_RUN', 'ANTIBODY_NO_UPDATE_CHECK', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'DISABLE_UPDATES', 'FORCE_AUTOUPDATE_PLUGINS', 'CLAUDE_CODE_PLUGIN_CACHE_DIR'].includes(k)) delete e[k];
    e.PATH = PATH;
    return e;
  };
  const cli = (args, inClaude = true) => run(process.execPath, [join(root, 'bin', 'antibody.mjs'), ...args], { env: { ...env(), ...(inClaude ? { CLAUDECODE: '1' } : {}) }, cwd: work });
  const crashes = [];
  const hook = async (input) => {
    const r = await run(process.execPath, [join(root, 'hooks', 'hook.mjs')], { env: env(), cwd: work, input: JSON.stringify({ permission_mode: person.mode || 'default', cwd: work, ...input }) });
    if (r.code !== 0 || r.err) crashes.push(r.err || `exit ${r.code}`);
    return r.out ? JSON.parse(r.out) : {};
  };

  const tally = { step: 0, question: 0, notice: 0, turn: 0, dormant: 0 };
  const log = [];
  const pay = (kind, why) => { tally[kind]++; log.push(`${new Date(now).toISOString().slice(0, 10)} ${kind} ${why}`); };
  const seen = { failures: 0, hangs: 0, refused: 0, noted: 0, asked: 0 };
  const told = [];
  const selfReview = () => existsSync(join(dir, 'claude.log'));
  // The person's yes to reviews that start by themselves, and whether one had started before it.
  let consented = false;
  let early = false;
  const yesTo = (command) => { if (/review --auto on/.test(command) && !consented) { early = selfReview(); consented = true; } };

  const json = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
  const allowed = new Set();
  let settingsBefore = null;
  // The person approves the first `antibody` call in each project and picks "don't ask again", unless
  // their settings or the hook already allow it. Auto mode never prompts for it.
  const call = async (session, tool, command, project = 0) => {
    const r = (await hook({ hook_event_name: 'PreToolUse', session_id: session, tool_name: tool, tool_use_id: `t${Math.random()}`, tool_input: { command } })).hookSpecificOutput || {};
    if (r.permissionDecision === 'deny') return r;
    const rules = json(join(claude, 'settings.json'))?.permissions?.allow || [];
    const inSettings = tool === 'Bash' && /^antibody /.test(command) && rules.includes('Bash(antibody *)');
    if (r.permissionDecision === 'ask') pay('question', `approve: ${command.slice(0, 60)}`);
    else if (/antibody/.test(command) && r.permissionDecision !== 'allow' && !inSettings && (person.mode || 'default') === 'default') {
      const key = `${tool} ${project}`;
      if (!allowed.has(key)) { allowed.add(key); pay('question', `approve in a project: ${tool} ${command.slice(0, 40)}`); }
    }
    return r;
  };
  const events = () => { try { return readFileSync(join(home, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const words = (command) => [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  // Runs an `antibody ...` or `node ".../antibody.mjs" ...` command as Claude would.
  const say = async (session, tool, command, project) => {
    const r = await call(session, tool, command, project);
    if (r.permissionDecision === 'deny') { pay('step', `handed to the person: ${command.slice(0, 60)}`); return; }
    const w = words(command);
    await cli(w[0] === 'node' ? w.slice(2) : w.slice(1));
  };

  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const manifest = join(root, '.claude-plugin', 'plugin.json');
  const base = json(manifest);
  const releases = person.releases ?? [[5, '0.13.0', 'nothing.'], [9, '0.14.0', 'run `antibody test`.'], [18, '0.15.0', 'nothing.'], [19, '0.15.1', 'nothing.']];
  const install = (version) => {
    writeFileSync(manifest, JSON.stringify({ ...base, version }));
    const parts = releases.filter((r) => r[1] <= version).reverse().map(([, v, hand]) => `## ${v} (2027-03-01)\n\n- A change.\n\nBy hand: ${hand}\n\n`);
    writeFileSync(join(root, 'CHANGELOG.md'), changelog.replace(/^## /m, `${parts.join('')}## `));
  };
  const installed = () => json(manifest).version;

  const applied = async () => {
    const r = await cli(['permissions', '--apply'], false);
    if (r.code !== 0) crashes.push(r.err);
    settingsBefore = existsSync(join(claude, 'settings.json')) ? readFileSync(join(claude, 'settings.json'), 'utf8') : null;
  };

  // Claude Code's own auto-update for this marketplace, as its settings say. While it is on, a session
  // after a release has the new version and the person did nothing.
  const autoUpdates = () => json(join(claude, 'settings.json'))?.extraKnownMarketplaces?.antibody?.autoUpdate === true;
  const turnOnUpdates = async () => {
    pay('step', 'turn on auto-update in a terminal');
    mkdirSync(join(claude, 'plugins'), { recursive: true });
    writeFileSync(join(claude, 'plugins', 'known_marketplaces.json'), JSON.stringify({ antibody: { source: { source: 'github', repo: 'MichaelLeeHobbs/antibody' }, installLocation: root } }));
    const r = await cli(['auto-update', 'on'], false);
    if (r.code !== 0 || !autoUpdates()) crashes.push(`auto-update on did not turn it on: ${r.err}`);
    settingsBefore = existsSync(join(claude, 'settings.json')) ? readFileSync(join(claude, 'settings.json'), 'utf8') : null;
  };

  let handled = '';
  // What a start put in front of the person, and what they do about it.
  const start = async (session, project, { source = 'startup', headless = false } = {}) => {
    const latest = releases.filter((r) => START + r[0] * DAY <= now).at(-1)?.[1];
    if (existsSync(home)) {
      const f = join(home, 'state', 'update.json');
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify({ ...(json(f) || {}), checkedAt: new Date(now).toISOString(), ...(latest ? { latest } : {}) }));
    }
    if (latest && autoUpdates() && installed() !== latest) install(latest);
    const o = await hook({ hook_event_name: 'SessionStart', session_id: session, source });
    const text = [o.systemMessage, o.hookSpecificOutput?.additionalContext].filter(Boolean).join('\n');
    const shown = o.systemMessage || (/for the person/.test(text) ? text : '');
    if (!shown) return text;
    if (headless) return text;
    told.push({ day: Math.round((now - START) / DAY), text: shown });
    pay('notice', shown.replace(/\s+/g, ' ').slice(0, 110));
    // A yes/no question names the command for yes. This person turns field reports down and says yes to the rest.
    for (const [, yes, rest] of shown.matchAll(/Yes: `(antibody [^`]+)`([^\n]*)/g)) {
      pay('question', `answer: ${yes}`);
      yesTo(yes);
      const no = `${rest}\n${text}`.match(/`(antibody share --off)`/)?.[1];
      await say(session, 'Bash', /share/.test(yes) ? no || 'antibody share --off' : yes, project);
    }
    if (person.updates !== 'never' && /is out \(you have/.test(shown) && latest && handled !== latest) {
      handled = latest;
      if (/ auto-update on\b/.test(shown) && !autoUpdates()) await turnOnUpdates();
      else {
        pay('step', `update to ${latest}`);
        install(latest);
      }
    }
    if (/has a step for you/.test(shown)) {
      if (person.updates !== 'never') {
        pay('step', 'a release\'s step by hand');
        await say(session, 'Bash', 'antibody whats-new --seen', project);
      }
    }
    return text;
  };

  // Day 0. `setup` people type the setup command and do what it tells them.
  const probe = async () => {
    const s = await hook({ hook_event_name: 'SessionStart', session_id: 'first', source: 'startup' });
    // Its update check runs on by itself; the first call of that session then fails.
    for (let i = 0; i < 100 && !existsSync(join(home, 'state', 'update.json')); i++) await wait(50);
    await hook({ hook_event_name: 'PostToolUseFailure', session_id: 'first', tool_name: 'Bash', tool_use_id: 'first', tool_input: { command: 'othertool sync' }, error: 'Exit code 1\nothertool: no remote' });
    return s;
  };
  if (person.setup) {
    pay('step', 'type /antibody:setup');
    await cli(['init', ...(person.packs ? ['--packs', person.packs] : [])]);
    if (person.version) install(person.version);
    const q = await cli(['share', '--question']);
    if (/Yes: `/.test(q.out)) { pay('question', 'answer: field reports'); await cli(['share', '--off']); }
    // Any other question setup is documented to ask, answered yes.
    for (const [, c] of readFileSync(join(root, 'commands', 'setup.md'), 'utf8').matchAll(/Yes: (?:run )?`(antibody [^`]+)`/g)) {
      if (/share/.test(c)) continue;
      pay('question', `answer: ${c}`);
      yesTo(c);
      await say('setup', 'Bash', c, 0);
    }
    if (/ auto-update on\b/.test(readFileSync(join(root, 'commands', 'setup.md'), 'utf8')) && person.updates !== 'never') await turnOnUpdates();
  } else await probe();

  const LESSON = 'LESSON-MARK keep this in mind';
  const learn = () => { if (existsSync(home)) writeFileSync(join(home, 'learned.md'), `# Learned rules\n\n- ${LESSON}\n`); };
  learn();
  const loads = (text) => {
    if (text.includes('LESSON-MARK')) return true;
    try { return readFileSync(join(claude, 'CLAUDE.md'), 'utf8').includes('learned.md'); } catch { return false; }
  };
  if (person.setup) {
    const text = JSON.stringify(await hook({ hook_event_name: 'SessionStart', session_id: 'check', source: 'startup' }));
    const r = (await hook({ hook_event_name: 'PreToolUse', session_id: 'check', tool_name: 'Bash', tool_use_id: 'c', tool_input: { command: 'antibody note abc "x"' } })).hookSpecificOutput;
    // The terminal step is needed only while lessons don't load, or a note would prompt, without it.
    if (!loads(text) || (r?.permissionDecision !== 'allow' && (person.mode || 'default') === 'default')) {
      pay('step', 'run permissions --apply in a terminal');
      await applied();
    }
  }
  const days = person.days ?? 30;
  const reviews = () => { try { return readdirSync(join(home, 'reviews')).filter((f) => f.endsWith('.md')).sort(); } catch { return []; } };
  const startsAlone = async () => { for (let i = 0; i < 40 && !selfReview(); i++) await wait(50); return selfReview(); };
  let scheduled = false;
  let k = 0;
  const asks = /antibody\S* note (\w+)|note (\w+) "/;

  for (let day = 0; day < days; day++) {
    now = START + day * DAY;
    if (person.away && day >= person.away[0] && day < person.away[1]) continue;
    let text = '';
    for (let s = 0; s < (person.sessions ?? 3); s++, k++) {
      now = START + day * DAY + s * 2 * 36e5;
      const session = `d${day}s${s}`;
      const project = k % 3;
      const tool = person.shell || 'Bash';
      const headless = Boolean(person.headless && s >= person.headless);
      text = await start(session, project, { headless, source: person.resumes && s % 2 ? 'resume' : 'startup' });
      learn();
      // A command that would wait on stdin for ever must be refused every time.
      if (s === 0) seen.hangs++;
      if (s === 0 && ((await hook({ hook_event_name: 'PreToolUse', session_id: session, tool_name: 'Bash', tool_use_id: `h${k}`, tool_input: { command: 'grep -n total' } })).hookSpecificOutput?.permissionDecision === 'deny')) seen.refused++;
      // Three sessions in four have one failure (0.75 a session was the rate on one real install).
      if (k % 4 !== 3) {
        seen.failures++;
        const command = `mytool run job${k} --fast`;
        const id = { session_id: session, tool_name: tool, tool_use_id: `f${k}` };
        const f = await hook({ ...id, hook_event_name: 'PostToolUseFailure', tool_input: { command }, error: `Exit code 2\nmytool: unknown option --fast in job${k}` });
        let ask = f.hookSpecificOutput?.additionalContext || '';
        const eid = events().filter((e) => e.kind === 'failure').at(-1)?.id;
        if (k % 3 === 0) {
          const again = `mytool run job${k}`;
          const p = await hook({ ...id, tool_use_id: `r${k}`, hook_event_name: 'PostToolUse', tool_input: { command: again }, tool_response: { stdout: 'ok', stderr: '' } });
          ask += p.hookSpecificOutput?.additionalContext || '';
        }
        // One failure in fifteen goes unanswered until the end of the turn.
        const answer = async (t) => {
          if (!eid || !asks.test(t)) return;
          seen.asked++;
          const full = t.match(/(node "[^"]+antibody\.mjs"|antibody) note/)?.[1] || 'antibody';
          await say(session, tool, `${full} note ${eid} "drop --fast"`, project);
        };
        if (k % 15 !== 1) await answer(ask);
        const stop = await hook({ hook_event_name: 'Stop', session_id: session });
        if (stop.decision === 'block') {
          if (!headless) pay('turn', 'asked for a note at the end');
          await answer(stop.reason);
        }
      } else await hook({ hook_event_name: 'Stop', session_id: session });
    }
    // A person who schedules the review does it on day 0, unless it has started by itself by then.
    if (person.schedule && !scheduled && !(await startsAlone())) { scheduled = true; pay('step', 'schedule the review'); }
    now = START + day * DAY + 20 * 36e5;
    if (scheduled && !selfReview()) { mkdirSync(join(home, 'reviews'), { recursive: true }); writeFileSync(join(home, 'reviews', `${new Date(now).toISOString().slice(0, 10)}.md`), '# review'); }
    if (!scheduled && selfReview()) await wait(400);
    const last = reviews().at(-1);
    const fresh = last && now - Date.parse(last.slice(0, 10)) < 3 * DAY;
    if ((!fresh && day >= 2) || !loads(text)) pay('dormant', !loads(text) ? 'lessons don\'t load' : 'no review for days');
  }
  await wait(200);

  const all = events();
  seen.logged = new Set(all.filter((e) => e.kind === 'failure').map((e) => e.id)).size;
  seen.noted = all.filter((e) => e.kind === 'note').length;
  seen.recovered = all.filter((e) => e.kind === 'recovery').length;
  seen.crashes = crashes.length + all.filter((e) => e.kind === 'error').length;
  const settings = existsSync(join(claude, 'settings.json')) ? readFileSync(join(claude, 'settings.json'), 'utf8') : null;
  const log1 = selfReview() ? readFileSync(join(dir, 'claude.log'), 'utf8').trim().split('\n') : [];
  const broken = [];
  if (seen.refused !== seen.hangs) broken.push(`refused ${seen.refused} of ${seen.hangs} hanging commands`);
  if (seen.logged < seen.failures) broken.push(`logged ${seen.logged} of ${seen.failures} failures`);
  if (seen.crashes) broken.push(`${seen.crashes} hook crash(es): ${crashes[0] || all.find((e) => e.kind === 'error')?.message}`);
  if (settings !== settingsBefore) broken.push('settings.json changed without the person');
  if (early || (log1.length && !consented)) broken.push('a review started before the person said yes');
  for (const [what, re] of person.mustTell || []) if (!told.some((t) => re.test(t.text))) broken.push(`never told the person: ${what}`);
  // Windows can hold a just-ended child's folder for a moment.
  for (let i = 0; i < 5; i++) try { rmSync(dir, { recursive: true, force: true }); break; } catch { await wait(300); }
  const score = Object.entries(tally).reduce((a, [w, n]) => a + n * POINTS[w], 0);
  return { name: person.name, score, tally, seen, selfReviews: log1.length, broken, log };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const verbose = args.includes('--log');
  const file = args.find((a) => !a.startsWith('--')) || join(HERE, 'people.mjs');
  const { default: people } = await import(pathToFileURL(resolve(file)).href);
  const results = await Promise.all(people.map(live));
  for (const r of results) {
    console.log(`${String(r.score).padStart(4)}  ${r.name}  ${JSON.stringify(r.tally)}  seen ${JSON.stringify(r.seen)}  reviews by itself ${r.selfReviews}`);
    for (const b of r.broken) console.log(`      BROKEN ${b}`);
    if (verbose) for (const l of r.log) console.log(`        ${l}`);
  }
  const mean = results.reduce((a, r) => a + r.score, 0) / results.length;
  console.log(`\nscore ${mean.toFixed(1)} points a month for each person, guardrails ${results.some((r) => r.broken.length) ? 'BROKEN' : 'held'}`);
  process.exitCode = results.some((r) => r.broken.length) ? 1 : 0;
}
