import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tempHome } from './helpers.mjs';

// Git for Windows' own tools, whatever other sed is on PATH: `git --exec-path` is <root>/mingw64/libexec/git-core.
const gitBin = process.platform === 'win32' ? resolve(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout?.trim() || '.', '../../../usr/bin') : null;
const hasSed = !!gitBin && ['bash.exe', 'sed.exe'].every((f) => existsSync(join(gitBin, f)));
const skip = hasSed ? false : 'needs Git for Windows';

// Runs a command on a file `f` with this text and returns the bytes it leaves. The command goes in a
// script file: as an argument to bash.exe, `\\` reaches it as `\`.
function sedOn(dir, command, text) {
  writeFileSync(join(dir, 'f'), text, 'latin1');
  writeFileSync(join(dir, 'run.sh'), `PATH=/usr/bin:$PATH\n${command}\n`);
  const r = spawnSync(join(gitBin, 'bash.exe'), ['run.sh'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `${command}: ${r.stderr}`);
  return readFileSync(join(dir, 'f'), 'latin1');
}
const crlf = (text) => text.replace(/\n/g, '\r\n');
const lf = (text) => text.replace(/\r\n/g, '\n');

// The retired rule gbw.sed-in-place refused each of these, saying the match misses on a CRLF file.
const EDITS = [
  ["sed -i 's/a$/b/' f", 'xa\nq\n'],
  ["sed -E -i 's/^(x)$/y/' f", 'x\nq\n'],
  ["sed -i.bak -e 's/a/b/' -e 's/ *$//' f", 'a  \nq\n'],
  ["ls f | xargs sed -i 's/X$/Y/g'", 'X\nq\n'],
  ["sed --in-place 'N;s/a\\nb/c/' f", 'a\nb\n'],
  ["sed -i '/start/{N;d}' f", 'start\nz\nq\n'],
  ['sed -i "s/x$/y/" f', 'x\nq\n'],
  ["sed -i --expression='s/a$//' f", 'qa\nq\n'],
  ["sed -i '$!N;s/a/b/' f", 'a\nq\n'],
  ["sed -i '/^export default {$/,/^};$/d' f", 'k\nexport default {\n  a,\n};\nz\n'],
  ["sed -i 's|x$|y|; s|a|b|' f", 'ax\nq\n'],
  ["sed -i 's/\\(a$\\)/b/' f", 'a\nq\n'],
  ["sed -i 's/a\\\\$/b/' f", 'a\\\nq\n'],
  ["sed -i -n -ne 's/a$//p' f", 'qa\nq\n'],
];

test("Windows CI has Git's sed, so the tests below never skip there", { skip: !(process.platform === 'win32' && process.env.CI) }, () => {
  assert.ok(hasSed, `no bash.exe and sed.exe in ${gitBin}`);
});

test("Git for Windows' sed -i lands `$` and multi-line edits on a CRLF file (#122)", { skip }, (t) => {
  const h = tempHome();
  t.after(h.done);
  t.diagnostic(`${spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout.trim()}, ${spawnSync(join(gitBin, 'sed.exe'), ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0].trim()}`);
  for (const [command, text] of EDITS) {
    const want = sedOn(h.dir, command, text);
    assert.notEqual(want, text, `${command}: the edit changes the LF file`);
    assert.equal(lf(sedOn(h.dir, command, crlf(text))), want, command);
  }
});

test('the control: with sed -b, which keeps the CR, the same `$` edit misses', { skip }, (t) => {
  const h = tempHome();
  t.after(h.done);
  assert.equal(sedOn(h.dir, "sed -b -i 's/a$/b/' f", crlf('xa\nq\n')), crlf('xa\nq\n'));
  assert.equal(sedOn(h.dir, "sed -b -i 's/a$/b/' f", 'xa\nq\n'), 'xb\nq\n');
});
