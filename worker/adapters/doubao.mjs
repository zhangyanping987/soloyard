import { createSimpleAdapter } from './base.mjs';

export default createSimpleAdapter({
  name: 'doubao',
  displayName: '豆包 (Doubao)',
  binaries: ['doubao'],
  lazyAuth: true,
  maxConcurrent: 1,
  supportsResume: true,
  supportsEffort: true,
  renameArgs: ({ sessionId, title }) => ['rename', sessionId, [...title].slice(0, 20).join('').trim()], // it refuses longer names,
  sessionIdRegex: /\[cli-chat\][^\n]*?conversation_id\W{1,8}(\d{6,})/,
  json: true,
  buildArgs: ({ prompt, workdir, model, effort, permissionMode, sessionId }) => [
    '-C', workdir,
    ...(sessionId ? ['--resume', sessionId] : []),
    '-p', prompt,
    '--permission-mode', permissionMode || 'ask_risky',
    '--output-format', 'stream-json', // plain json stays silent until the end, which looks like a hang
    ...(model && model !== 'default' ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ],
});
