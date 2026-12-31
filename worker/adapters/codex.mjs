import path from 'node:path';
import { findBinary } from '../lib/platform.mjs';
import { createSimpleAdapter, probeVersion } from './base.mjs';

export function getBundledCodexPaths(platform = process.platform, env = process.env) {
  if (platform === 'linux') {
    return ['/usr/lib/chatgpt/resources/codex', '/opt/ChatGPT/resources/codex'];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex',
    ];
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || '';
    return local ? [path.join(local, 'Programs', 'Codex', 'resources', 'codex.exe')] : [];
  }
  return [];
}

const baseAdapter = createSimpleAdapter({
  name: 'codex',
  displayName: 'OpenAI Codex CLI',
  binaries: ['codex'],
  loginCommand: 'codex login',
  lazyAuth: true,
  json: true,
  supportsEffort: true,
  buildArgs: ({ prompt, model, effort }) => [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox', 'workspace-write',
    ...(model && model !== 'default' ? ['--model', model] : []),
    ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    prompt,
  ],
});

export default {
  ...baseAdapter,
  detect() {
    const bin = findBinary(['codex']) || findBinary(getBundledCodexPaths());
    if (!bin) return { installed: false, bin: null, version: null };
    return { installed: true, bin, version: probeVersion(bin, ['--version']) };
  },
};
