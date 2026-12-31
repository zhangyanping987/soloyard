// Loaded before every test file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The tests read the Chinese output, whatever language the machine is set to.
process.env.AGENT_FLEET_LANG = 'zh';

// Windows keeps a folder busy for a while after a program started in it has ended, so clearing
// a test's own temporary folder may need patience. The error still comes if it stays busy.
if (process.platform === 'win32') {
  const roots = [os.tmpdir(), fs.realpathSync.native(os.tmpdir())].map(p => path.resolve(p).toLowerCase() + path.sep);
  const patient = (target, options) => (options?.recursive && roots.some(r => path.resolve(String(target)).toLowerCase().startsWith(r))
    ? { ...options, maxRetries: Math.max(20, options.maxRetries ?? 0) } : options);
  const { rmSync } = fs;
  const { rm } = fs.promises;
  fs.rmSync = (target, options) => rmSync(target, patient(target, options));
  fs.promises.rm = (target, options) => rm(target, patient(target, options));
  require('node:module').syncBuiltinESMExports();
}
