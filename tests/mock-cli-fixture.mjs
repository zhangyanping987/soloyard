import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function writeMockCli(script) {
  const stem = script.slice(0, -'.mjs'.length);
  if (process.platform === 'win32') {
    const bin = stem + '.cmd';
    // realProgram resolves the script and launches Node directly.
    fs.writeFileSync(bin, `@"%~dp0${path.basename(script)}" %*\r\n`);
    return bin;
  }
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(stem, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o700 });
  return stem;
}

export async function waitForRuns(runner) {
  const deadline = Date.now() + 60_000;
  while (runner.activeRuns.size > 0 && Date.now() < deadline) {
    await delay(25);
  }
  assert.equal(runner.activeRuns.size, 0, 'active runs should settle');
}

// Removes a test's folder once its runners are idle. A task still going on in the background keeps its
// folder open, and its helper process waits for an answer that a blocking fs.rmSync would never let us give.
export function removeWhenIdle(t, root, runners = []) {
  t.after(async () => {
    for (const r of runners) r.paused = true;
    const deadline = Date.now() + 15_000;
    while (runners.some(r => r.activeRuns.size > 0 || r._evaluating) && Date.now() < deadline) await delay(25);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20 });
  });
}
