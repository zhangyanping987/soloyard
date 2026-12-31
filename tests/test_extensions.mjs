import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { signinInstalled } from '../worker/lib/signin.mjs';

// Every extension that is here brings its own tests.
const root = new URL('../extensions/', import.meta.url);
const found = fs.existsSync(root) ? fs.readdirSync(root).filter(n => fs.existsSync(new URL(`${n}/test.mjs`, root))) : [];
for (const name of found) await import(new URL(`${name}/test.mjs`, root));

test('the main program knows whether the check-in extension is here', () => {
  assert.equal(signinInstalled, found.includes('signin'));
});
