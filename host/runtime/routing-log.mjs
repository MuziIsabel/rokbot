import { appendFile, mkdir, open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
export function taskPreview(state) {
  return String(state.at(-1)?.text ?? '').replace(/(?:apikey_|sk-)[A-Za-z0-9_-]{16,}/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]').replace(/\s+/g, ' ').trim().slice(0, 240);
}
function routingTarget(value) {
  if (!value) return undefined;
  return {
    profileId: value.profileId,
    profileName: value.profileName,
    providerId: value.providerId,
    providerName: value.providerName,
    apiFormat: value.apiFormat,
    model: value.model,
  };
}
function routingRecord(entry) {
  const clean = { ...entry };
  if (clean.from) clean.from = routingTarget(clean.from);
  if (clean.to) clean.to = routingTarget(clean.to);
  if (Array.isArray(clean.skipped)) clean.skipped = clean.skipped.map(routingTarget).filter(Boolean);
  return clean;
}
export async function recordRouting(directory, entry) {
  if (!directory) return;
  const at = new Date().toISOString();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await appendFile(join(directory, `${at.slice(0, 10)}.jsonl`), JSON.stringify({ id: randomUUID(), at,
    ...routingRecord(entry) }) + '\n', { mode: 0o600 });
  const files = (await readdir(directory)).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort();
  for (const name of files.slice(0, -30)) await unlink(join(directory, name)).catch(() => {});
}
export async function recentRouting(directory, limit = 100) {
  const files = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const records = [];
  for (const file of files.filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse()) {
    const text = await readFile(join(directory, file), 'utf8');
    const rows = text.trim().split('\n').reverse();
    for (const line of rows) { try { const item = JSON.parse(line); if (item.id && item.at) records.push(item); } catch {} if (records.length >= limit) break; }
    if (records.length >= limit) break;
  }
  return records.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

/** Remove routing-log rows belonging to deleted Bots (`agentIds`). */
export async function removeRoutingForAgents(directory, agentIds) {
  const doomed = new Set((agentIds ?? []).filter(id => typeof id === 'string' && id));
  if (!directory || !doomed.size) return 0;
  const files = await readdir(directory).catch(error => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
  let removed = 0;
  for (const name of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    const filePath = join(directory, name);
    const raw = await readFile(filePath, 'utf8').catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (raw === null) continue;
    const kept = [];
    let fileRemoved = 0;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch {}
      if (parsed && typeof parsed.agentId === 'string' && doomed.has(parsed.agentId)) {
        fileRemoved++;
        continue;
      }
      kept.push(line);
    }
    if (!fileRemoved) continue;
    removed += fileRemoved;
    if (kept.length === 0) {
      await rm(filePath, { force: true });
      continue;
    }
    const tmp = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await open(tmp, 'wx', 0o600);
      await handle.writeFile(`${kept.join('\n')}\n`);
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(tmp, filePath);
    } finally {
      await handle?.close();
      await rm(tmp, { force: true });
    }
  }
  return removed;
}
