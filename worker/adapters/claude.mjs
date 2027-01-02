import { createSimpleAdapter } from './base.mjs';

export default createSimpleAdapter({
  name: 'claude',
  displayName: 'Claude Code',
  binaries: ['claude'],
  loginCommand: 'claude auth login',
  lazyAuth: true,
  json: true,
  supportsEffort: true,
  buildArgs: ({ prompt, model, effort }) => [
    '-p', prompt,
    '--output-format', 'json',
    '--permission-mode', 'bypassPermissions',
    '--dangerously-skip-permissions',
    ...(model && model !== 'default' ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ],
});
