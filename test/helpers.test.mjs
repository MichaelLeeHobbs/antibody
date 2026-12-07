import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';

test('a test that fails before h.done() still leaves no throwaway data folder behind', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'antibody-leak-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const report = join(scratch, 'dir.txt');
  const r = spawnSync(process.execPath, [join(ROOT, 'test', 'fixtures', 'fails-with-temp-home.mjs')], { env: { ...process.env, LEAK_REPORT: report }, encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'the fixture fails');
  const dir = readFileSync(report, 'utf8');
  assert.match(dir, /antibody-test-/);
  assert.equal(existsSync(dir), false, `${dir} was removed`);
});
