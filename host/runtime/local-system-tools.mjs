// Local read-only HostSystemInfo tool.
// Reports redacted runtime, storage, and capability summaries without leaking secrets or env vars.
import { existsSync, readdirSync, statfsSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { makeLocalHarnessTool } from './local-state-tools.mjs';
import { resolveNotesDir } from './local-notes-tools.mjs';

export const LOCAL_SYSTEM_TOOL_NAMES = ['HostSystemInfo'];

function countFiles(dir, predicate) {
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

function mib(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function gib(bytes) {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/** Collect redacted runtime, storage, and capability diagnostics for local Host tools. */
export async function gatherRedactedSystemInfo({ dataDir, session, tm, mcpExt, canReach = () => true, notesDir }) {
  const mem = process.memoryUsage();
  const [load1, load5, load15] = loadavg();
  const runtime = {
    nowIso: new Date().toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    uptimeSec: Math.round(process.uptime()),
    cpuCount: cpus().length,
    loadAvg: [Number(load1.toFixed(2)), Number(load5.toFixed(2)), Number(load15.toFixed(2))],
    memoryMiB: {
      rss: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
      heapTotal: Number((mem.heapTotal / (1024 * 1024)).toFixed(1)),
    },
  };

  let disk = { available: false };
  if (dataDir && existsSync(dataDir)) {
    try {
      const fsStat = statfsSync(dataDir);
      const totalBytes = Number(fsStat.blocks) * Number(fsStat.bsize);
      const freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
      disk = { available: true, totalBytes, freeBytes };
    } catch {
      disk = { available: false };
    }
  }
  const notesRoot = resolveNotesDir({ dataDir, notesDir });
  const storage = {
    disk,
    noteCount: notesRoot ? countFiles(notesRoot, (name) => /\.(md|txt|json|ya?ml)$/i.test(name)) : 0,
    canvasCount: dataDir ? countFiles(join(dataDir, 'canvases'), (name) => name === 'meta.json') : 0,
  };

  // Counted for the Bot's user: the roster is the whole Host's.
  const agents = (tm?.roster?.listAgentsSync?.() ?? []).filter((a) => canReach(a?.id));
  const routines = session?.automations?.list?.() ?? [];
  const mcpServersRaw = (await mcpExt?.management?.listServers?.().catch?.(() => [])) ?? [];
  const mcpServers = mcpServersRaw.map((srv) => ({
    name: String(srv?.name ?? srv?.identifier ?? 'unknown'),
    status: String(srv?.status ?? 'unknown'),
    toolCount: Number.isFinite(srv?.toolCount) ? srv.toolCount : undefined,
  }));

  return {
    runtime,
    storage,
    capabilities: {
      agentCount: agents.filter((a) => !a?.isGroup).length,
      groupCount: agents.filter((a) => a?.isGroup).length,
      routineCount: routines.length,
      mcpServers,
    },
  };
}

/** Create the HostSystemInfo tool. */
export function createLocalSystemTools({ library, dataDir, session, tm, mcpExt, canReach = () => true, notesDir }) {
  const infoTool = makeLocalHarnessTool(library, {
    name: 'HostSystemInfo',
    description:
      'Inspect redacted local RokBot Host runtime metrics, storage capacity, and loaded MCP/routine capabilities (read-only). ' +
      'Never exposes environment variables, tokens, keys, or secrets.',
    schema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['all', 'runtime', 'storage', 'capabilities'],
          description: 'Which section to display (default "all").',
        },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const section = args.section ?? 'all';
      if (!['all', 'runtime', 'storage', 'capabilities'].includes(section)) {
        throw new Error(`Invalid section "${section}". Expected all, runtime, storage, or capabilities.`);
      }
      const info = await gatherRedactedSystemInfo({ dataDir, session, tm, mcpExt, canReach, notesDir });
      const lines = [];
      if (section === 'all' || section === 'runtime') {
        const r = info.runtime;
        lines.push(
          'Runtime:',
          `  Time: ${r.nowIso} (${r.timeZone})`,
          `  Node: ${r.nodeVersion} (${r.platform}/${r.arch}) | Uptime: ${r.uptimeSec}s`,
          `  CPU: ${r.cpuCount} cores | Load: ${r.loadAvg.join(', ')}`,
          `  Memory: rss=${mib(r.memoryMiB.rss * 1024 * 1024)}, heap=${mib(r.memoryMiB.heapUsed * 1024 * 1024)}/${mib(r.memoryMiB.heapTotal * 1024 * 1024)}`,
        );
      }
      if (section === 'all' || section === 'storage') {
        const s = info.storage;
        const diskLine = s.disk.available
          ? `${gib(s.disk.freeBytes)} free / ${gib(s.disk.totalBytes)} total`
          : 'unavailable';
        lines.push(
          'Storage:',
          `  Disk: ${diskLine}`,
          `  Local items: ${s.noteCount} note(s), ${s.canvasCount} canvas(es)`,
        );
      }
      if (section === 'all' || section === 'capabilities') {
        const c = info.capabilities;
        const mcpSummary = c.mcpServers.length > 0
          ? c.mcpServers.map((s) => `${s.name} [${s.status}${s.toolCount !== undefined ? `, ${s.toolCount} tools` : ''}]`).join('; ')
          : 'none';
        lines.push(
          'Capabilities:',
          `  Bots: ${c.agentCount} | Groups: ${c.groupCount} | Bot routines: ${c.routineCount}`,
          `  MCP servers: ${mcpSummary}`,
        );
      }
      return lines.join('\n');
    },
  });

  return { tools: [infoTool] };
}
