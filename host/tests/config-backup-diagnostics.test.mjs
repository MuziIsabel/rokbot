import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSelfHostServer } from '../server/index.mjs';

async function adminLogin(origin, dataDir) {
  const setupKey = (await readFile(join(dataDir, 'setup-key'), 'utf8')).trim();
  const res = await fetch(`${origin}/admin/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ setupKey, password: 'test-admin-password-1234' }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return cookie;
}

async function adminJson(origin, cookie, path, { method = 'GET', body } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      cookie,
      'x-rokbot-csrf': '1',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('admin config backup exports redacted snapshots, verifies sha256, and restores selected sections', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-backup-test-'));
  const core = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url === '/api/listAgents' ? JSON.stringify([{ id: 'b071-0001', name: 'Bot 1', isRunning: false, isGroup: false }]) : 'null');
  });
  await new Promise((done) => core.listen(0, '127.0.0.1', done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: 'e'.repeat(40),
  });
  await host.start(0, '127.0.0.1', 0);
  t.after(async () => {
    await host.close();
    await new Promise((done) => core.close(done));
    await rm(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const setupKey = (await readFile(join(dir, 'setup-key'), 'utf8')).trim();
  const cookie = await adminLogin(origin, dir);

  // Configure non-sensitive settings + sensitive connector & webhook
  await adminJson(origin, cookie, '/admin/api/profile', {
    method: 'PUT',
    body: { displayName: 'Backup Workspace', hostName: 'Primary RokBot', avatarDataUrl: null },
  });
  await adminJson(origin, cookie, '/admin/api/harness', {
    method: 'PUT',
    body: { dreaming: true, browserUse: false },
  });
  await adminJson(origin, cookie, '/admin/api/connectors', {
    method: 'POST',
    body: {
      id: 'demo-mcp',
      name: 'Demo MCP',
      description: 'Test remote MCP',
      url: 'https://mcp.example.invalid/mcp',
      transport: 'streamable-http',
      auth: { type: 'bearer' },
    },
  });
  await adminJson(origin, cookie, '/admin/api/connectors/demo-mcp/authorize', {
    method: 'POST',
    body: { secret: 'SUPER-SECRET-BEARER-TOKEN' },
  });
  const createdHook = await adminJson(origin, cookie, '/admin/api/webhooks', {
    method: 'POST',
    body: { name: 'CI Hook', agentId: 'b071-0001', prompt: 'Check CI', eventTypes: ['build'] },
  });
  assert.equal(createdHook.status, 200);
  const webhookSecret = createdHook.data.key;
  assert.ok(webhookSecret);
  const modelApiKey = 'sk-test-secret-model-key-999';
  await writeFile(join(dir, 'model.env'), `OPENAI_API_KEY=${modelApiKey}\n`, 'utf8');
  const authJson = JSON.parse(await readFile(join(dir, 'auth.json'), 'utf8'));
  const adminPassHash = authJson.admin?.hash ?? authJson.admin ?? '';
  const encKey = (await readFile(join(dir, 'connectors', 'encryption.key'), 'utf8').catch(() => readFile(join(dir, 'encryption.key'), 'utf8').catch(() => ''))).trim();

  const summary = await adminJson(origin, cookie, '/admin/api/backup/summary');
  assert.equal(summary.status, 200);
  assert.ok(summary.data.sections.some((s) => s.id === 'harness'));

  const exported = await adminJson(origin, cookie, '/admin/api/backup/export', { method: 'POST', body: {} });
  assert.equal(exported.status, 200);
  assert.equal(exported.data.kind, 'rokbot-host-config-backup');
  assert.equal(exported.data.redactedSecrets, true);

  // Must never leak connector secrets, webhook signing keys, model API keys, encryption key, setup-key, or admin password hashes
  const serialized = JSON.stringify(exported.data);
  assert.equal(serialized.includes('SUPER-SECRET-BEARER-TOKEN'), false);
  assert.equal(serialized.includes(webhookSecret), false);
  assert.equal(serialized.includes('test-admin-password-1234'), false);
  assert.equal(serialized.includes(modelApiKey), false);
  assert.equal(serialized.includes(setupKey), false);
  if (typeof adminPassHash === 'string' && adminPassHash) {
    assert.equal(serialized.includes(adminPassHash), false);
  }
  if (encKey) {
    assert.equal(serialized.includes(encKey), false);
  }

  // Missing or malformed sha256 fails explicitly
  const noSha = structuredClone(exported.data);
  delete noSha.sha256;
  const badShaPreview = await adminJson(origin, cookie, '/admin/api/backup/preview', {
    method: 'POST',
    body: { backup: noSha },
  });
  assert.equal(badShaPreview.status, 400);

  // Tampering fails sha256 verification
  const tampered = structuredClone(exported.data);
  tampered.sections.profile.displayName = 'Tampered';
  const badPreview = await adminJson(origin, cookie, '/admin/api/backup/preview', {
    method: 'POST',
    body: { backup: tampered },
  });
  assert.equal(badPreview.status, 400);
  assert.match(badPreview.data.error, /校验和/);

  // Valid preview succeeds
  const preview = await adminJson(origin, cookie, '/admin/api/backup/preview', {
    method: 'POST',
    body: { backup: exported.data },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.valid, true);

  // Mutate profile & harness, then selectively restore only harness (profile stays mutated)
  await adminJson(origin, cookie, '/admin/api/profile', {
    method: 'PUT',
    body: { displayName: 'Changed Workspace', hostName: 'Changed Host', avatarDataUrl: null },
  });
  await adminJson(origin, cookie, '/admin/api/harness', {
    method: 'PUT',
    body: { dreaming: false, browserUse: true },
  });

  const restored = await adminJson(origin, cookie, '/admin/api/backup/restore', {
    method: 'POST',
    body: { backup: exported.data, sections: ['harness'] },
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data.restored, ['harness']);
  assert.deepEqual(restored.data.errors, []);

  const harnessAfter = await adminJson(origin, cookie, '/admin/api/harness');
  assert.equal(harnessAfter.data.dreaming, true);
  assert.equal(harnessAfter.data.browserUse, false);

  const profileAfter = await adminJson(origin, cookie, '/admin/api/profile');
  assert.equal(profileAfter.data.displayName, 'Changed Workspace');

  // Restore connectors & webhooks sections cleanly
  const restoreCw = await adminJson(origin, cookie, '/admin/api/backup/restore', {
    method: 'POST',
    body: { backup: exported.data, sections: ['connectors', 'webhooks'] },
  });
  assert.equal(restoreCw.status, 200);
  assert.deepEqual(restoreCw.data.restored, ['connectors', 'webhooks']);
  assert.deepEqual(restoreCw.data.errors, []);
});

test('admin diagnostics endpoint returns redacted runtime, status files, tools, and health checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-diag-test-'));
  const runtimeDir = join(dir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(join(dir, 'notes'), { recursive: true });
  await writeFile(join(dir, 'notes', 'n1.md'), '# Note 1\n', 'utf8');
  await writeFile(
    join(runtimeDir, 'mcp-status.json'),
    JSON.stringify({ ready: true, revision: 2, servers: [{ name: 'mcp-git', status: 'connected', toolCount: 5 }] }),
  );
  const core = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise((done) => core.listen(0, '127.0.0.1', done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: 'f'.repeat(40),
  });
  await host.start(0, '127.0.0.1', 0);
  t.after(async () => {
    await host.close();
    await new Promise((done) => core.close(done));
    await rm(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const setupKey = (await readFile(join(dir, 'setup-key'), 'utf8')).trim();
  const cookie = await adminLogin(origin, dir);
  const diag = await adminJson(origin, cookie, '/admin/api/diagnostics');
  assert.equal(diag.status, 200);
  assert.equal(diag.data.redacted, true);
  assert.equal(diag.data.hostCore.connected, true);
  assert.equal(diag.data.hostCore.hostStatusFile.available, false);
  assert.equal(diag.data.hostCore.mcpStatusFile.ready, true);
  assert.equal(diag.data.hostCore.automationsStatusFile.available, false);
  assert.equal(diag.data.tools.noteCount, 1);
  assert.deepEqual(
    diag.data.tools.presets.map((p) => p.id),
    ['mcp-filesystem', 'mcp-git', 'mcp-sqlite', 'mcp-fetch'],
  );
  assert.ok(diag.data.tools.builtinLocalTools.includes('ListNotes'));
  assert.ok(diag.data.tools.builtinLocalTools.includes('InspectRoutineSchedule'));
  assert.ok(diag.data.tools.builtinLocalTools.includes('HostSystemInfo'));
  assert.ok(diag.data.checks.some((c) => c.id === 'host-core' && c.status === 'ok'));
  assert.equal(JSON.stringify(diag.data).includes('f'.repeat(40)), false);
});
