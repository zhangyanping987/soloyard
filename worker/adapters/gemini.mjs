import { createSimpleAdapter } from './base.mjs';

export default createSimpleAdapter({
  name: 'gemini',
  displayName: 'Gemini CLI',
  binaries: ['gemini'],
  loginCommand: 'gemini',
  lazyAuth: true,
  json: true,
  buildArgs: ({ prompt, model }) => [
    '-p', prompt,
    '--output-format', 'json',
    ...(model ? ['--model', model] : []),
  ],
});
