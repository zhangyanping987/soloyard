import { createSimpleAdapter } from './base.mjs';

export default createSimpleAdapter({
  name: 'agy',
  displayName: 'Antigravity (agy)',
  binaries: ['agy'],
  lazyAuth: true,
  json: true,
  buildArgs: ({ prompt, model }) => [
    '-p', prompt,
    '--mode', 'auto',
    '--no-server',
    ...(model && model !== 'default' ? ['--model', model] : []),
    '--output-format', 'json',
  ],
});
