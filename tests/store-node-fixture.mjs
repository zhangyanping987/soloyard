// One computer of the fleet in a process of its own: `node store-node-fixture.mjs <config.json> [direct]`.
import path from 'node:path';
import fs from 'node:fs';
import { FleetRunner } from '../worker/runner.mjs';
import { createUiServer } from '../worker/ui/server.mjs';

const [cfgPath, direct] = process.argv.slice(2);
if (cfgPath) {
  const config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const runner = new FleetRunner(config, { baseDir: path.dirname(cfgPath), configPath: cfgPath });
  const ui = createUiServer({ runner, configPath: cfgPath, githubApi: { status: async () => ({ loggedIn: false }) } });
  const { port } = await ui.listen(0, '127.0.0.1');
  if (direct) runner.codeStore._urls = () => [`http://127.0.0.1:${port}`];
  runner.codeStore.holdMs = 1500;
  runner.evaluateRepo = async repo => { if (repo) console.log(`look ${repo}`); return {}; };
  runner.trigger = runner._buildTrigger();
  runner.trigger.start?.();
  runner._started = true;
  runner.codeStore.start();
  process.stdin.on('data', () => {}).on('end', () => process.exit(0));
  console.log(`port ${port}`);
}
