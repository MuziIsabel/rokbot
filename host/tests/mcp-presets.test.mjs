import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { Connectors } from '../server/connectors.mjs';
import { Plugins } from '../server/plugins.mjs';
import { Skills } from '../server/skills.mjs';
import { Applications } from '../server/applications.mjs';
import { applicationsAdmin } from '../server/applications-api.mjs';
import { buildPresetPackage, disableMcpPreset, enableMcpPreset, listMcpPresets } from '../server/mcp-presets.mjs';

function startStdioMcp(scriptPath, env = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let seq = 1;
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for MCP method ${method}`));
    }, 5000);
    pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const close = () => {
    child.kill('SIGTERM');
  };
  return { rpc, close };
}

test('all MCP presets are disabled by default, pass validatePlugin, and enforce access requirements', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-presets-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const connectors = await new Connectors(dir).load();
  const skills = await new Skills(dir).load();
  const plugins = await new Plugins(dir, { connectors, skills }).load();
  const applications = await new Applications({ connectors, plugins }).load();
  t.after(() => connectors.close());

  const initialPresets = listMcpPresets(applications);
  assert.deepEqual(
    initialPresets.map((p) => p.id),
    ['mcp-filesystem', 'mcp-git', 'mcp-sqlite', 'mcp-fetch'],
  );
  for (const preset of initialPresets) {
    assert.equal(preset.defaultEnabled, false);
    assert.equal(preset.added, false);
    assert.equal(preset.enabled, false);
    assert.ok(preset.accessNotice.en && preset.accessNotice['zh-CN']);
    const pkg = buildPresetPackage(preset.id);
    assert.equal(pkg.kind, 'rokbot-app');
    assert.deepEqual(pkg.dependencies, {});
  }

  // Enabling mcp-sqlite without DB_PATH fails explicitly with 400
  await assert.rejects(enableMcpPreset(applications, 'mcp-sqlite', {}), /Missing required setting: DB_PATH/);

  // Enabling mcp-filesystem works offline and sets defaults
  const enabled = await enableMcpPreset(applications, 'mcp-filesystem', { ALLOWED_ROOT: '/workspace', READ_ONLY: 'true' });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.app.enabled, true);
  assert.equal(enabled.app.installed, true);
  assert.equal(enabled.presets.find((p) => p.id === 'mcp-filesystem').enabled, true);

  // Disabling retains configuration and sets enabled=false
  const disabled = await disableMcpPreset(applications, 'mcp-filesystem');
  assert.equal(disabled.presets.find((p) => p.id === 'mcp-filesystem').enabled, false);

  // Re-enabling and reconfiguring work cleanly without an execution box attached
  const reenabled = await enableMcpPreset(applications, 'mcp-filesystem', { ALLOWED_ROOT: '/workspace', READ_ONLY: 'false' });
  assert.equal(reenabled.app.enabled, true);
  assert.equal(reenabled.app.values.READ_ONLY, 'false');
  const reconfigured = await enableMcpPreset(applications, 'mcp-filesystem', { ALLOWED_ROOT: '/workspace', READ_ONLY: 'true' });
  assert.equal(reconfigured.app.values.READ_ONLY, 'true');

  // applicationsAdmin GET /admin/api/apps returns presets alongside apps
  let responseBody;
  const fakeRes = {
    writeHead() {},
    end(chunk) { responseBody = JSON.parse(chunk.toString('utf8')); },
  };
  const handled = await applicationsAdmin(
    { method: 'GET' },
    fakeRes,
    '/admin/api/apps',
    applications,
    'http://127.0.0.1:8000',
    { kind: 'admin' },
  );
  assert.equal(handled, true);
  assert.equal(Array.isArray(responseBody.presets), true);
  assert.equal(responseBody.presets.length, 4);
});

test('mcp-filesystem preset enforces read-only default and prevents traversal/symlink escapes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-mcp-fs-'));
  const workDir = join(dir, 'workspace');
  const outsideFile = join(dir, 'outside.txt');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, 'hello.txt'), 'world\n', 'utf8');
  writeFileSync(outsideFile, 'SECRET', 'utf8');
  symlinkSync(outsideFile, join(workDir, 'bad-link.txt'));
  const scriptPath = join(dir, 'index.mjs');
  writeFileSync(scriptPath, buildPresetPackage('mcp-filesystem').files[0].content, 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const client = startStdioMcp(scriptPath, { ALLOWED_ROOT: workDir, READ_ONLY: 'true' });
  t.after(() => client.close());

  const init = await client.rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(init.result.serverInfo.name, 'mcp-filesystem');
  const tools = await client.rpc('tools/list');
  assert.ok(tools.result.tools.some((tool) => tool.name === 'read_text_file'));

  const readOk = await client.rpc('tools/call', { name: 'read_text_file', arguments: { path: 'hello.txt' } });
  assert.equal(readOk.result.isError, undefined);
  assert.equal(readOk.result.content[0].text, 'world\n');

  const writeBlocked = await client.rpc('tools/call', { name: 'write_text_file', arguments: { path: 'new.txt', content: 'x' } });
  assert.equal(writeBlocked.result.isError, true);
  assert.match(writeBlocked.result.content[0].text, /read-only/i);

  const traversalBlocked = await client.rpc('tools/call', { name: 'read_text_file', arguments: { path: '../outside.txt' } });
  assert.equal(traversalBlocked.result.isError, true);

  const symlinkBlocked = await client.rpc('tools/call', { name: 'read_text_file', arguments: { path: 'bad-link.txt' } });
  assert.equal(symlinkBlocked.result.isError, true);
  assert.match(symlinkBlocked.result.content[0].text, /symlink/i);

  const listDir = await client.rpc('tools/call', { name: 'list_directory', arguments: { path: '.' } });
  assert.equal(listDir.result.isError, undefined);
  assert.match(listDir.result.content[0].text, /hello\.txt/);

  const infoRes = await client.rpc('tools/call', { name: 'file_info', arguments: { path: 'hello.txt' } });
  assert.equal(infoRes.result.isError, undefined);
  assert.match(infoRes.result.content[0].text, /"type": "file"/);

  const searchRes = await client.rpc('tools/call', { name: 'search_files', arguments: { pattern: 'hello' } });
  assert.equal(searchRes.result.isError, undefined);
  assert.match(searchRes.result.content[0].text, /hello\.txt/);

  // READ_ONLY=false allows writes while still blocking dangling symlinks outside ALLOWED_ROOT
  symlinkSync(join(dir, 'missing-outside.txt'), join(workDir, 'dangling-link.txt'));
  const rwClient = startStdioMcp(scriptPath, { ALLOWED_ROOT: workDir, READ_ONLY: 'false' });
  t.after(() => rwClient.close());
  const writeOk = await rwClient.rpc('tools/call', { name: 'write_text_file', arguments: { path: 'created.txt', content: 'ok' } });
  assert.equal(writeOk.result.isError, undefined);
  const danglingBlocked = await rwClient.rpc('tools/call', { name: 'write_text_file', arguments: { path: 'dangling-link.txt', content: 'x' } });
  assert.equal(danglingBlocked.result.isError, true);
  assert.match(danglingBlocked.result.content[0].text, /symlink/i);
});

test('mcp-git preset runs read-only git queries and rejects flag injection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-mcp-git-'));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@rokbot.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'RokBot Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init commit'], { cwd: repoDir });
  const scriptPath = join(dir, 'index.mjs');
  writeFileSync(scriptPath, buildPresetPackage('mcp-git').files[0].content, 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const client = startStdioMcp(scriptPath, { REPO_DIR: repoDir });
  t.after(() => client.close());

  const logRes = await client.rpc('tools/call', { name: 'git_log', arguments: { count: 5 } });
  assert.equal(logRes.result.isError, undefined);
  assert.match(logRes.result.content[0].text, /init commit/);

  const badRef = await client.rpc('tools/call', { name: 'git_log', arguments: { ref: '--exec=evil' } });
  assert.equal(badRef.result.isError, true);
  assert.match(badRef.result.content[0].text, /Invalid git ref/);

  const statusRes = await client.rpc('tools/call', { name: 'git_status', arguments: {} });
  assert.equal(statusRes.result.isError, undefined);
  const branchRes = await client.rpc('tools/call', { name: 'git_branches', arguments: {} });
  assert.equal(branchRes.result.isError, undefined);
  const diffRes = await client.rpc('tools/call', { name: 'git_diff', arguments: {} });
  assert.equal(diffRes.result.isError, undefined);
  const showRes = await client.rpc('tools/call', { name: 'git_show', arguments: { ref: 'HEAD', stat_only: true } });
  assert.equal(showRes.result.isError, undefined);
  assert.match(showRes.result.content[0].text, /README\.md/);
  const badPath = await client.rpc('tools/call', { name: 'git_diff', arguments: { path: '--output=/tmp/evil' } });
  assert.equal(badPath.result.isError, true);
  assert.match(badPath.result.content[0].text, /Invalid repository path/);
});

test('mcp-sqlite preset serves read-only queries and blocks writes/multi-statements', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-mcp-sqlite-'));
  const dbPath = join(dir, 'sample.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES (\'alpha\'), (\'beta\');');
  db.close();
  const scriptPath = join(dir, 'index.mjs');
  writeFileSync(scriptPath, buildPresetPackage('mcp-sqlite').files[0].content, 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const client = startStdioMcp(scriptPath, { ALLOWED_ROOT: dir, DB_PATH: dbPath, MAX_ROWS: '10' });
  t.after(() => client.close());

  const tables = await client.rpc('tools/call', { name: 'list_tables', arguments: {} });
  assert.match(tables.result.content[0].text, /"name": "items"/);

  const selectRes = await client.rpc('tools/call', { name: 'read_query', arguments: { sql: 'SELECT id, name FROM items ORDER BY id' } });
  assert.equal(selectRes.result.isError, undefined);
  assert.match(selectRes.result.content[0].text, /alpha/);

  const descRes = await client.rpc('tools/call', { name: 'describe_table', arguments: { table: 'items' } });
  assert.equal(descRes.result.isError, undefined);
  assert.match(descRes.result.content[0].text, /"name": "name"/);

  const cteRes = await client.rpc('tools/call', { name: 'read_query', arguments: { sql: 'WITH c AS (SELECT name FROM items) SELECT * FROM c' } });
  assert.equal(cteRes.result.isError, undefined);
  assert.match(cteRes.result.content[0].text, /beta/);

  const explainRes = await client.rpc('tools/call', { name: 'read_query', arguments: { sql: 'EXPLAIN SELECT * FROM items' } });
  assert.equal(explainRes.result.isError, undefined);

  const outsideRootClient = startStdioMcp(scriptPath, { ALLOWED_ROOT: join(dir, 'sub'), DB_PATH: dbPath });
  mkdirSync(join(dir, 'sub'), { recursive: true });
  t.after(() => outsideRootClient.close());
  const outsideBlocked = await outsideRootClient.rpc('tools/call', { name: 'list_tables', arguments: {} });
  assert.equal(outsideBlocked.result.isError, true);
  assert.match(outsideBlocked.result.content[0].text, /Access denied/);

  for (const dangerous of [
    'DELETE FROM items',
    'DROP TABLE items',
    'SELECT 1; DROP TABLE items',
    'ATTACH DATABASE "/tmp/x.db" AS x',
  ]) {
    const blocked = await client.rpc('tools/call', { name: 'read_query', arguments: { sql: dangerous } });
    assert.equal(blocked.result.isError, true, `Expected SQL rejection for: ${dangerous}`);
  }
});

test('mcp-fetch preset blocks SSRF targets and enforces ALLOWED_HOSTS', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-mcp-fetch-'));
  const scriptPath = join(dir, 'index.mjs');
  writeFileSync(scriptPath, buildPresetPackage('mcp-fetch').files[0].content, 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const localPort = server.address().port;
  t.after(() => new Promise((done) => server.close(done)));

  const client = startStdioMcp(scriptPath, { ALLOWED_HOSTS: 'example.com' });
  t.after(() => client.close());

  for (const target of [
    `http://127.0.0.1:${localPort}/secret`,
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.1/internal',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://[::1]:8000/',
    'http://[::ffff:127.0.0.1]/',
    'http://user:pass@example.com/',
    'http://localhost:8000/admin',
    'file:///etc/passwd',
    'https://not-allowed.invalid/',
  ]) {
    const res = await client.rpc('tools/call', { name: 'fetch_url', arguments: { url: target } });
    assert.equal(res.result.isError, true, `Expected SSRF/allowlist block for ${target}`);
  }
});
