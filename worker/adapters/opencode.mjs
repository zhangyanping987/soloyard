import { createSimpleAdapter } from './base.mjs';

export default createSimpleAdapter({
  name: 'opencode',
  displayName: 'OpenCode',
  binaries: ['opencode'],
  loginCommand: 'opencode auth login',
  lazyAuth: true,
  buildArgs: ({ prompt, model }) => [
    'run',
    ...(model ? ['--model', model] : []),
    prompt,
  ],
});
