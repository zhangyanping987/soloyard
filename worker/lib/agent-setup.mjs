// One-command AI client integration helper (`soloyard setup-agent`).
// Safely installs the portable `SKILL.md` and non-destructively merges `mcpServers["agent-fleet"]`
// into detected AI coding clients (Claude Code, Codex, Cursor, Antigravity).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './state.mjs';

export function buildMcpServerEntry({
  nodeBin = process.execPath,
  entryScript,
  url = 'http://127.0.0.1:4310',
} = {}) {
  return {
    command: nodeBin,
    args: [entryScript, 'mcp'],
    env: {
      AGENT_FLEET_URL: url,
    },
  };
}

function isTomlMcpConfigured(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return /^\[mcp_servers\.(?:"agent-fleet"|'agent-fleet'|agent-fleet)\]/m.test(raw);
  } catch {
    return false;
  }
}

function mergeMcpTomlFile(filePath, entry, { dryRun = false } = {}) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const lines = existing ? existing.replace(/\r\n/g, '\n').split('\n') : [];
  const kept = [];
  let skipping = false;
  const targetHeaderRe = /^\[mcp_servers\.(?:"agent-fleet"|'agent-fleet'|agent-fleet)(?:\.env)?\]\s*$/;
  const anyHeaderRe = /^\[[^\]]+\]\s*$/;
  for (const line of lines) {
    if (targetHeaderRe.test(line.trim())) {
      skipping = true;
      continue;
    }
    if (skipping && anyHeaderRe.test(line.trim())) {
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();

  const argsToml = (entry.args ?? []).map(a => JSON.stringify(String(a))).join(', ');
  const envEntries = Object.entries(entry.env ?? {})
    .map(([k, v]) => `${k} = ${JSON.stringify(String(v))}`);
  const block = [
    '[mcp_servers.agent-fleet]',
    `command = ${JSON.stringify(String(entry.command))}`,
    `args = [${argsToml}]`,
    ...(envEntries.length ? ['', '[mcp_servers.agent-fleet.env]', ...envEntries] : []),
  ].join('\n');

  const next = kept.length ? `${kept.join('\n')}\n\n${block}\n` : `${block}\n`;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, next, 'utf8');
    fs.renameSync(tmp, filePath);
  }
  return filePath;
}

function isMcpConfigured(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const parsed = readJsonSafe(filePath, null);
  return Boolean(parsed && typeof parsed === 'object' && parsed.mcpServers?.['agent-fleet']);
}

function mergeMcpJsonFile(filePath, entry, { dryRun = false } = {}) {
  const existing = fs.existsSync(filePath) ? readJsonSafe(filePath, null) : {};
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const prevServers = base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
    ? base.mcpServers
    : {};
  const next = {
    ...base,
    mcpServers: {
      ...prevServers,
      'agent-fleet': entry,
    },
  };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeJsonAtomic(filePath, next);
  }
  return filePath;
}

function buildClientSpecs(homeDir) {
  return [
    {
      id: 'agy',
      detectDir: path.join(homeDir, '.gemini', 'config'),
      skillDest: path.join(homeDir, '.gemini', 'config', 'skills', 'agent-fleet', 'SKILL.md'),
      mcpFile: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    },
    {
      id: 'agy-ide',
      detectDir: path.join(homeDir, '.gemini', 'antigravity'),
      skillDest: path.join(homeDir, '.gemini', 'antigravity', 'skills', 'agent-fleet', 'SKILL.md'),
      mcpFile: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    },
    {
      id: 'claude',
      detectDir: path.join(homeDir, '.claude'),
      detectFile: path.join(homeDir, '.claude.json'),
      skillDest: path.join(homeDir, '.claude', 'skills', 'agent-fleet', 'SKILL.md'),
      mcpFile: path.join(homeDir, '.claude.json'),
    },
    {
      id: 'codex',
      detectDir: path.join(homeDir, '.codex'),
      skillDest: path.join(homeDir, '.codex', 'skills', 'agent-fleet', 'SKILL.md'),
      mcpFile: path.join(homeDir, '.codex', 'config.toml'),
      mcpFormat: 'toml',
    },
    {
      id: 'cursor',
      detectDir: path.join(homeDir, '.cursor'),
      skillDest: path.join(homeDir, '.cursor', 'skills', 'agent-fleet', 'SKILL.md'),
      mcpFile: path.join(homeDir, '.cursor', 'mcp.json'),
    },
    {
      id: 'copilot',
      detectDir: path.join(homeDir, '.copilot'),
      skillDest: path.join(homeDir, '.copilot', 'skills', 'agent-fleet', 'SKILL.md'),
      mcpFile: path.join(homeDir, '.copilot', 'mcp-config.json'),
      mcpExtras: { type: 'local', tools: ['*'] },
    },
  ];
}

export function refreshInstalledSkills({
  repoRoot,
  homeDir = os.homedir(),
  dryRun = false,
} = {}) {
  const skillSrc = path.join(repoRoot, 'skills', 'agent-fleet', 'SKILL.md');
  if (!fs.existsSync(skillSrc)) return [];
  const skillContent = fs.readFileSync(skillSrc, 'utf8');
  const refreshed = [];

  for (const spec of buildClientSpecs(homeDir)) {
    if (!spec.skillDest) continue;
    let exists = false;
    let current = null;
    try {
      fs.lstatSync(spec.skillDest);
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) continue;
    try {
      current = fs.readFileSync(spec.skillDest, 'utf8');
    } catch {
      // Broken symlink or unreadable file; overwrite below.
      current = null;
    }
    if (current === skillContent) continue;
    if (!dryRun) {
      fs.mkdirSync(path.dirname(spec.skillDest), { recursive: true });
      fs.writeFileSync(spec.skillDest, skillContent, 'utf8');
    }
    refreshed.push({ client: spec.id, path: spec.skillDest });
  }
  return refreshed;
}

export function setupAgentIntegrations({
  repoRoot,
  homeDir = os.homedir(),
  nodeBin = process.execPath,
  url = process.env.AGENT_FLEET_URL || 'http://127.0.0.1:4310',
  targets = 'auto',
  dryRun = false,
} = {}) {
  const skillSrc = path.join(repoRoot, 'skills', 'agent-fleet', 'SKILL.md');
  const entryScript = path.join(repoRoot, 'bin', 'agent-fleet.mjs');
  const entry = buildMcpServerEntry({ nodeBin, entryScript, url });
  const mcpSnippet = { mcpServers: { 'agent-fleet': entry } };

  const requestedList = Array.isArray(targets)
    ? targets.map(s => String(s).trim().toLowerCase()).filter(Boolean)
    : String(targets || 'auto').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const isAll = requestedList.includes('all');
  const isAuto = requestedList.includes('auto');
  const wants = id => isAll || requestedList.includes(id) || (id === 'agy-ide' && requestedList.includes('agy'));

  const clientSpecs = buildClientSpecs(homeDir);

  const skillContent = fs.existsSync(skillSrc) ? fs.readFileSync(skillSrc, 'utf8') : null;
  const skillsInstalled = [];
  const mcpConfigured = [];

  for (const spec of clientSpecs) {
    const detected = fs.existsSync(spec.detectDir) || (spec.detectFile ? fs.existsSync(spec.detectFile) : false);
    if (!wants(spec.id) && !(isAuto && detected)) continue;

    if (skillContent && spec.skillDest) {
      if (!dryRun) {
        fs.mkdirSync(path.dirname(spec.skillDest), { recursive: true });
        fs.writeFileSync(spec.skillDest, skillContent, 'utf8');
      }
      skillsInstalled.push({ client: spec.id, path: spec.skillDest });
    }
    if (spec.mcpFile) {
      const serverEntry = spec.mcpExtras ? { ...spec.mcpExtras, ...entry } : entry;
      if (spec.mcpFormat === 'toml') mergeMcpTomlFile(spec.mcpFile, serverEntry, { dryRun });
      else mergeMcpJsonFile(spec.mcpFile, serverEntry, { dryRun });
      mcpConfigured.push({ client: spec.id, path: spec.mcpFile });
    }
  }

  const clients = clientSpecs.map(spec => ({
    id: spec.id,
    detected: fs.existsSync(spec.detectDir) || (spec.detectFile ? fs.existsSync(spec.detectFile) : false),
    skillInstalled: Boolean(spec.skillDest && fs.existsSync(spec.skillDest)),
    mcpConfigured: Boolean(spec.mcpFile && (spec.mcpFormat === 'toml' ? isTomlMcpConfigured(spec.mcpFile) : isMcpConfigured(spec.mcpFile))),
    hasSkill: Boolean(spec.skillDest),
    hasMcp: Boolean(spec.mcpFile),
  }));

  return {
    ok: true,
    dryRun,
    skillsInstalled,
    mcpConfigured,
    mcpSnippet,
    clients,
  };
}
