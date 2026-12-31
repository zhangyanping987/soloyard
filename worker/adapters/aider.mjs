import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSimpleAdapter } from './base.mjs';

const PROVIDER_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'AZURE_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'COHERE_API_KEY',
];

const base = createSimpleAdapter({
  name: 'aider',
  displayName: 'Aider',
  binaries: ['aider'],
  loginCommand: 'export OPENAI_API_KEY=你的密钥',
  lazyAuth: true,
  supportsEffort: true,
  buildArgs: ({ prompt, model, effort }) => [
    '--yes',
    '--no-git',
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--reasoning-effort', effort] : []),
    '--message', prompt,
  ],
});

export default {
  ...base,
  checkAuth(detected, { extraEnv = {} } = {}) {
    if (!detected?.installed) {
      return { status: 'not_installed', fixHint: '未检测到 Aider', fixCommand: '' };
    }
    const hasEnvKey = PROVIDER_ENV_KEYS.some(k => {
      const val = extraEnv?.[k] || process.env[k];
      return typeof val === 'string' && val.trim().length > 0;
    });
    const home = os.homedir();
    const hasCfgFile = [
      path.join(home, '.aider.conf.yml'),
      path.join(home, '.aider.env'),
    ].some(f => fs.existsSync(f));
    if (!hasEnvKey && !hasCfgFile) {
      return {
        status: 'need_key',
        fixHint: '未配置外部模型 API Key',
        fixCommand: 'export OPENAI_API_KEY=你的密钥',
      };
    }
    return { status: 'ready (lazy)', fixHint: '', fixCommand: '' };
  },
};
