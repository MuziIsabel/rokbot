// Read-only, redacted Host diagnostics report for the admin console.
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { sendJson } from './security.mjs';
import { listMcpPresets } from './mcp-presets.mjs';

function readJsonStatus(filePath) {
  if (!existsSync(filePath)) return { available: false };
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return { available: false, error: 'Invalid JSON structure' };
    // Keep only redacted status fields; never echo raw env or credential blobs.
    return {
      available: true,
      ready: typeof raw.ready === 'boolean' ? raw.ready : undefined,
      revision: typeof raw.revision === 'string' || typeof raw.revision === 'number' ? raw.revision : undefined,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
      error: raw.error ? (typeof raw.error === 'string' ? raw.error : raw.error.message ?? 'error') : undefined,
      servers: Array.isArray(raw.servers)
        ? raw.servers.map((s) => ({ name: s.name, status: s.status, toolCount: s.toolCount }))
        : undefined,
      trackedDefinitions: Number.isInteger(raw.trackedDefinitions) ? raw.trackedDefinitions : undefined,
      eligibleDefinitions: Number.isInteger(raw.eligibleDefinitions) ? raw.eligibleDefinitions : undefined,
    };
  } catch (err) {
    return { available: false, error: err?.message ?? 'Failed to parse status file' };
  }
}

function countTreeFiles(dir, predicate) {
  if (!dir || !existsSync(dir)) return 0;
  let total = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (/^\.[^.]/.test(entry.name) || entry.name === '.' || entry.name === '..') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (!predicate || predicate(entry.name))) total += 1;
    }
  };
  try { walk(dir); } catch { return 0; }
  return total;
}

/** Collect redacted Host runtime, core status, local tools, MCP status, and health checks. */
export async function collectHostDiagnostics({
  dataDir,
  stateDir,
  startedAt,
  hostVersion,
  hostStatus,
  skills,
  applications,
}) {
  const mem = process.memoryUsage();
  const [load1, load5, load15] = loadavg();
  let disk = { available: false };
  if (dataDir && existsSync(dataDir)) {
    try {
      const fsStat = statfsSync(dataDir);
      disk = {
        available: true,
        freeBytes: Number(fsStat.bavail) * Number(fsStat.bsize),
        totalBytes: Number(fsStat.blocks) * Number(fsStat.bsize),
      };
    } catch {
      disk = { available: false };
    }
  }

  const runtime = {
    generatedAt: new Date().toISOString(),
    startedAt: startedAt ?? null,
    uptimeSec: Math.round(process.uptime()),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    hostVersion: hostVersion ?? null,
    cpuCount: cpus().length,
    loadAvg: [Number(load1.toFixed(2)), Number(load5.toFixed(2)), Number(load15.toFixed(2))],
    memoryBytes: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal },
    disk,
  };

  const statusRoot = stateDir || join(dataDir, 'runtime');
  const liveHost = await Promise.resolve(hostStatus?.()).catch(() => ({ connected: false, agents: [] }));
  const hostCore = {
    connected: Boolean(liveHost?.connected),
    busy: Boolean(liveHost?.busy),
    agentCount: Array.isArray(liveHost?.agents) ? liveHost.agents.filter((a) => !a?.isGroup).length : 0,
    groupCount: Array.isArray(liveHost?.agents) ? liveHost.agents.filter((a) => a?.isGroup).length : 0,
    hostStatusFile: readJsonStatus(join(statusRoot, 'host-status.json')),
    mcpStatusFile: readJsonStatus(join(statusRoot, 'mcp-status.json')),
    automationsStatusFile: readJsonStatus(join(statusRoot, 'local-automations-status.json')),
  };

  const apps = (applications?.list?.() ?? []).map((app) => ({
    id: app.id,
    name: typeof app.name === 'object' ? (app.name['zh-CN'] || app.name.en || app.id) : String(app.name || app.id),
    kind: app.kind,
    enabled: app.enabled !== false,
    installed: Boolean(app.installed),
    connectionStatus: app.connectionStatus ?? 'unchecked',
    toolCount: Number.isInteger(app.toolCount) ? app.toolCount : 0,
  }));

  const presets = listMcpPresets(applications).map((p) => ({
    id: p.id,
    enabled: p.enabled,
    installed: p.installed,
  }));

  const notesRoot = process.env.ROKBOT_NOTES_DIR?.trim()
    ? resolve(process.env.ROKBOT_NOTES_DIR.trim())
    : (dataDir ? join(dataDir, 'notes') : '');
  const tools = {
    builtinLocalTools: [
      'WriteCanvas', 'EditCanvas', 'ReadCanvas', 'ListCanvases',
      'ListNotes', 'ReadNote', 'WriteNote', 'SearchNotes',
      'ListRoutines', 'InspectRoutineSchedule',
      'HostSystemInfo',
      'ListTrackedTasks', 'CreateTrackedTasks', 'UpdateTrackedTasks', 'UpdateTrackedTaskTags',
      'CurrentModel', 'ProposeModelChange',
    ],
    noteCount: notesRoot ? countTreeFiles(notesRoot, (n) => /\.(md|txt|json|ya?ml)$/i.test(n)) : 0,
    canvasCount: dataDir ? countTreeFiles(join(dataDir, 'canvases'), (n) => n === 'meta.json') : 0,
    skillCount: skills?.list?.().length ?? 0,
    apps,
    presets,
  };

  const checks = [];
  checks.push({
    id: 'host-core',
    label: 'Host 核心进程',
    status: hostCore.connected ? 'ok' : 'warn',
    detail: hostCore.connected ? `已连接（${hostCore.agentCount} 个 Bot）` : '尚未连接 Host 核心进程',
  });
  if (disk.available) {
    const freePct = disk.totalBytes > 0 ? Math.round((disk.freeBytes / disk.totalBytes) * 100) : 100;
    checks.push({
      id: 'disk-space',
      label: '存储空间',
      status: freePct < 10 ? 'warn' : 'ok',
      detail: `可用 ${(disk.freeBytes / (1024 * 1024 * 1024)).toFixed(2)} GiB（${freePct}%）`,
    });
  }
  const errorApps = apps.filter((a) => a.enabled && a.connectionStatus === 'error');
  checks.push({
    id: 'mcp-apps',
    label: '应用与 MCP 连接器',
    status: errorApps.length > 0 ? 'warn' : 'ok',
    detail: errorApps.length > 0
      ? `${errorApps.length} 个已启用应用连接异常：${errorApps.map((a) => a.id).join(', ')}`
      : `${apps.filter((a) => a.enabled).length} 个已启用应用状态正常`,
  });
  if (hostCore.automationsStatusFile.available && hostCore.automationsStatusFile.error) {
    checks.push({
      id: 'automations-scheduler',
      label: '例行任务调度器',
      status: 'warn',
      detail: hostCore.automationsStatusFile.error,
    });
  }

  return { redacted: true, runtime, hostCore, tools, checks };
}

/** Handle `/admin/api/diagnostics`. */
export async function diagnosticsAdmin(request, response, path, getDiagnostics) {
  if (path !== '/admin/api/diagnostics' || request.method !== 'GET') return false;
  sendJson(response, 200, await getDiagnostics());
  return true;
}
