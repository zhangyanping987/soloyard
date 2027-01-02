// Read-only migration helper: converts legacy poll.mjs JSON configs into a unified worker.json preview.
// NEVER modifies or deletes legacy config files.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from './state.mjs';

function walkConfigs(dir, depth = 0, maxDepth = 2) {
  if (depth > maxDepth || !fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && !['node_modules', '.git', 'look', 'agent-template'].includes(entry.name)) {
      found.push(...walkConfigs(full, depth + 1, maxDepth));
    } else if (entry.isFile() && entry.name.endsWith('.json') && !/\.state\.json$|\.bak/i.test(entry.name)) {
      try {
        const obj = JSON.parse(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, ''));
        if (obj?.repo && (obj.command || obj.pc)) found.push({ file: full, config: obj });
      } catch { /* ignore unreadable json */ }
    }
  }
  return found;
}

export function resolveRepoSlug(config) {
  const raw = String(config?.repo ?? '').trim();
  if (!raw || raw.includes('/')) return raw;
  const candidates = [config?.watch, config?.work].filter(Boolean);
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    try {
      const url = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i.exec(url);
      if (match?.[1]) return match[1];
    } catch {
      // try next candidate
    }
  }
  return raw;
}

export function migrateFromPollDir(pollDir) {
  const discovered = walkConfigs(pollDir);
  let pc = os.hostname().split('-')[0].toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'node-1';
  const projectsMap = new Map();
  const customAdapterHints = [];
  const warnings = [];
  const seenAdapters = new Set();

  for (const { file, config } of discovered) {
    if (typeof config.pc === 'string' && /^[a-z0-9-]+$/.test(config.pc)) pc = config.pc;
    if (!config.command) continue;

    const repo = resolveRepoSlug(config);
    const binName = path.win32.basename(String(config.command[0] ?? 'generic'));
    const cli = binName.replace(/\.(cmd|exe|bat)$/i, '').toLowerCase();
    if (cli === 'claude') {
      const role = config.who?.[0] ?? path.basename(file, '.json');
      warnings.push(`已跳过 ${repo} 的岗位 ${role}，不再内置 Claude，请手动选择其他工具`);
      continue;
    }
    if (!projectsMap.has(repo)) {
      projectsMap.set(repo, {
        repo,
        branch: 'dev',
        taskSource: 'markdown-plan',
        roles: [],
      });
    }
    if (!['codex', 'gemini', 'opencode', 'aider', 'copilot', 'doubao', 'agy'].includes(cli) && !seenAdapters.has(cli)) {
      seenAdapters.add(cli);
      const workPath = typeof config.work === 'string' ? config.work.trim() : '';
      const mappedArgs = config.command.slice(1).map(arg =>
        workPath && String(arg) === workPath ? '{workdir}' : String(arg),
      );
      customAdapterHints.push({
        suggestedFile: `my-adapters/${cli}.json`,
        sourceConfig: file,
        spec: {
          name: cli,
          displayName: cli,
          binaries: [config.command[0]],
          args: mappedArgs,
        },
      });
    }

    const who = Array.isArray(config.who) ? config.who : [];
    projectsMap.get(repo).roles.push({
      id: who[0] ?? path.basename(file, '.json'),
      aliases: who.slice(1),
      cli,
      onlyNamed: Boolean(config.onlyNamed),
      ...(config.work ? { workspaceDir: config.work } : {}),
    });
  }

  return {
    legacyFilesFound: discovered.map(d => d.file),
    workerConfig: {
      schemaVersion: SCHEMA_VERSION,
      pc,
      trigger: { mode: 'direct', pollIntervalMs: 60_000 },
      ui: { enabled: true, host: '127.0.0.1', port: 4310, locale: 'zh-CN' },
      slots: { total: 2, gpu: 0, unity: 0 },
      customAdaptersDir: './my-adapters',
      projects: [...projectsMap.values()],
    },
    customAdapterHints,
    warnings,
  };
}
