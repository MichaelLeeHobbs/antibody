// Run by helpers.test.mjs as its own process: a test that fails before it reaches h.done().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tempHome } from '../helpers.mjs';

test('fails on purpose', () => {
  const h = tempHome();
  writeFileSync(process.env.LEAK_REPORT, h.dir);
  assert.fail('on purpose');
});
