// Built-in open-source MCP connector presets (disabled by default).
// Each preset generates a zero-dependency Node stdio MCP package (`rokbot-app`)
// with explicit access notices, path/SSRF guards, and safe defaults.
import { check } from './security.mjs';
import { validatePlugin } from './plugin-package.mjs';

function wrapStdioMcpSource({ serverName, tools, body }) {
  return `// Auto-generated RokBot MCP preset (${serverName})
const SERVER_INFO = ${JSON.stringify({ name: serverName, version: '1.0.0' })};
const TOOLS = ${JSON.stringify(tools)};

${body}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    const idx = buffer.indexOf('\\n');
    if (idx < 0) break;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    void handleLine(line);
  }
});

async function handleLine(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON-RPC payload' } });
    return;
  }
  const hasId = req && Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
  const id = req?.id ?? null;
  const method = req?.method;
  if (method === 'notifications/initialized' || !hasId) return;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: req.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const name = req.params?.name;
      const args = req.params?.arguments ?? {};
      const handler = HANDLERS[name];
      if (typeof handler !== 'function') {
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: \`Unknown MCP tool: \${String(name)}\` }] },
        });
        return;
      }
      try {
        const text = await handler(args);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: String(text ?? '') }] },
        });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: err?.message ?? String(err) }] },
        });
      }
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: \`Method not found: \${String(method)}\` } });
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: err?.message ?? String(err) } });
  }
}
`;
}

const FILESYSTEM_BODY = `
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_FILE_BYTES = 256 * 1024;
const ALLOWED_ROOT = resolve(process.env.ALLOWED_ROOT || '/workspace');
const READ_ONLY = String(process.env.READ_ONLY ?? 'true').toLowerCase() !== 'false';

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function safePath(rawPath, { allowMissing = false } = {}) {
  const value = String(rawPath ?? '').trim();
  if (!value) throw new Error('path is required.');
  if (value.includes('\\0')) throw new Error('Invalid path: null byte.');
  if (!existsSync(ALLOWED_ROOT)) throw new Error(\`Configured ALLOWED_ROOT does not exist: \${ALLOWED_ROOT}\`);
  const realRoot = realpathSync(ALLOWED_ROOT);
  const candidate = isAbsolute(value) ? resolve(value) : resolve(realRoot, value);
  if (!isInside(realRoot, candidate)) {
    throw new Error(\`Access denied: path must stay inside \${ALLOWED_ROOT}.\`);
  }
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() && !existsSync(candidate)) {
      throw new Error('Access denied: broken symlink is not allowed.');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    if (!isInside(realRoot, realTarget)) {
      throw new Error('Access denied: symlink escapes ALLOWED_ROOT.');
    }
    return realTarget;
  }
  if (!allowMissing) throw new Error(\`Path not found: \${value}\`);
  let cursor = dirname(candidate);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (existsSync(cursor) && !isInside(realRoot, realpathSync(cursor))) {
    throw new Error('Access denied: parent symlink escapes ALLOWED_ROOT.');
  }
  return candidate;
}

const HANDLERS = {
  list_directory: ({ path = '.' }) => {
    const dir = safePath(path);
    if (!statSync(dir).isDirectory()) throw new Error('Target is not a directory.');
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length === 0) return '(empty directory)';
    return entries.map((e) => \`\${e.isDirectory() ? '[DIR]' : e.isSymbolicLink() ? '[LINK]' : '[FILE]'} \${e.name}\`).join('\\n');
  },
  read_text_file: ({ path }) => {
    const file = safePath(path);
    const st = statSync(file);
    if (!st.isFile()) throw new Error('Target is not a regular file.');
    if (st.size > MAX_FILE_BYTES) throw new Error(\`File exceeds \${MAX_FILE_BYTES} byte limit (\${st.size} bytes).\`);
    return readFileSync(file, 'utf8');
  },
  file_info: ({ path }) => {
    const target = safePath(path);
    const st = lstatSync(target);
    return JSON.stringify({
      path: relative(realpathSync(ALLOWED_ROOT), target) || '.',
      type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
      sizeBytes: st.size,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
    }, null, 2);
  },
  search_files: ({ path = '.', pattern, limit = 50 }) => {
    const needle = String(pattern ?? '').trim().toLowerCase();
    if (!needle) throw new Error('pattern is required.');
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const root = realpathSync(ALLOWED_ROOT);
    const start = safePath(path);
    const matches = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (matches.length >= cap) return;
        const full = join(dir, entry.name);
        if (lstatSync(full).isSymbolicLink()) continue;
        if (entry.name.toLowerCase().includes(needle)) {
          matches.push(relative(root, full).split(sep).join('/'));
        }
        if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
          if (isInside(root, realpathSync(full))) walk(full);
        }
      }
    };
    walk(start);
    return matches.length ? matches.join('\\n') : 'No matching files.';
  },
  write_text_file: ({ path, content }) => {
    if (READ_ONLY) throw new Error('Filesystem preset is in read-only mode (READ_ONLY=true).');
    if (typeof content !== 'string') throw new Error('content must be a string.');
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new Error(\`Content exceeds \${MAX_FILE_BYTES} byte limit.\`);
    }
    const target = safePath(path, { allowMissing: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
    return \`Wrote \${Buffer.byteLength(content, 'utf8')} bytes to \${relative(realpathSync(ALLOWED_ROOT), target) || path}.\`;
  },
};
`;

const GIT_BODY = `
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_DIR = resolve(process.env.REPO_DIR || '/workspace');
const MAX_OUTPUT = 64 * 1024;

function runGit(args) {
  if (!existsSync(REPO_DIR) || !statSync(REPO_DIR).isDirectory()) {
    throw new Error(\`Configured REPO_DIR does not exist: \${REPO_DIR}\`);
  }
  const out = execFileSync('git', args, {
    cwd: REPO_DIR,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return out.length > MAX_OUTPUT ? out.slice(0, MAX_OUTPUT) + '\\n... (truncated)' : out;
}

function safeRef(value, fallback = 'HEAD') {
  const ref = String(value ?? fallback).trim();
  if (!ref || ref.startsWith('-') || /[\\0\\r\\n]/.test(ref)) {
    throw new Error('Invalid git ref.');
  }
  return ref;
}

function safePathArg(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const p = String(value).trim();
  if (p.startsWith('-') || p.includes('\\0')) throw new Error('Invalid repository path argument.');
  return p;
}

const HANDLERS = {
  git_status: () => runGit(['status', '--short', '--branch']) || '(clean)',
  git_branches: () => runGit(['branch', '--list', '-vv']) || '(no branches)',
  git_log: ({ count = 15, ref = 'HEAD' }) => {
    const n = Math.min(Math.max(Number(count) || 15, 1), 100);
    return runGit(['log', \`-n\${n}\`, '--oneline', '--decorate', safeRef(ref)]) || '(no commits)';
  },
  git_diff: ({ target, path, staged = false }) => {
    const args = ['diff'];
    if (staged) args.push('--staged');
    if (target) args.push(safeRef(target));
    const safePath = safePathArg(path);
    if (safePath) args.push('--', safePath);
    return runGit(args) || '(no diff)';
  },
  git_show: ({ ref = 'HEAD', stat_only = false }) => {
    const args = ['show', '--no-patch', '--stat', safeRef(ref)];
    if (!stat_only) args.splice(1, 1);
    return runGit(args);
  },
};
`;

const SQLITE_BODY = `
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ALLOWED_ROOT = resolve(process.env.ALLOWED_ROOT || '/workspace');
const RAW_DB_PATH = String(process.env.DB_PATH || '').trim();
const MAX_ROWS = Math.min(Math.max(Number(process.env.MAX_ROWS) || 100, 1), 200);

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function openReadOnlyDb() {
  if (!RAW_DB_PATH) throw new Error('DB_PATH configuration is required.');
  if (!existsSync(ALLOWED_ROOT)) throw new Error(\`ALLOWED_ROOT does not exist: \${ALLOWED_ROOT}\`);
  const realRoot = realpathSync(ALLOWED_ROOT);
  const candidate = isAbsolute(RAW_DB_PATH) ? resolve(RAW_DB_PATH) : resolve(realRoot, RAW_DB_PATH);
  if (!existsSync(candidate)) throw new Error(\`Database file not found: \${RAW_DB_PATH}\`);
  const realDb = realpathSync(candidate);
  if (!isInside(realRoot, realDb)) {
    throw new Error(\`Access denied: DB_PATH must stay inside \${ALLOWED_ROOT}.\`);
  }
  if (!statSync(realDb).isFile()) throw new Error('DB_PATH must point to a regular file.');
  const db = new DatabaseSync(realDb, { readOnly: true });
  return db;
}

function assertReadOnlySql(sql) {
  const trimmed = String(sql ?? '').trim().replace(/;+\\s*$/, '');
  if (!trimmed) throw new Error('sql query is required.');
  if (trimmed.includes(';')) throw new Error('Multiple SQL statements are not allowed.');
  if (/--|\\/\\*/.test(trimmed)) throw new Error('SQL comments are not allowed.');
  if (/\\b(insert|update|delete|replace|drop|alter|create|attach|detach|vacuum|reindex|pragma\\s+(?!table_info|table_list|index_list))\\b/i.test(trimmed)) {
    throw new Error('Only read-only SELECT, WITH, EXPLAIN, or PRAGMA table_info/table_list queries are allowed.');
  }
  if (!/^(select|with|explain|pragma\\s+(?:table_info|table_list|index_list))\\b/i.test(trimmed)) {
    throw new Error('Query must start with SELECT, WITH, EXPLAIN, or allowed PRAGMA.');
  }
  return trimmed;
}

const HANDLERS = {
  list_tables: () => {
    const db = openReadOnlyDb();
    try {
      const rows = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
      return JSON.stringify(rows, null, 2);
    } finally { db.close(); }
  },
  describe_table: ({ table }) => {
    const name = String(table ?? '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Invalid table identifier.');
    const db = openReadOnlyDb();
    try {
      const exists = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name);
      if (!exists) throw new Error(\`Table or view not found: \${name}\`);
      const columns = db.prepare(\`PRAGMA table_info("\${name}")\`).all();
      return JSON.stringify(columns, null, 2);
    } finally { db.close(); }
  },
  read_query: ({ sql }) => {
    const safeSql = assertReadOnlySql(sql);
    const db = openReadOnlyDb();
    try {
      const rows = db.prepare(safeSql).all();
      const truncated = rows.length > MAX_ROWS;
      return JSON.stringify({
        rowCount: Math.min(rows.length, MAX_ROWS),
        truncated,
        rows: rows.slice(0, MAX_ROWS),
      }, null, 2);
    } finally { db.close(); }
  },
};
`;

const FETCH_BODY = `
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15_000;
const MAX_CHARS = Math.min(Math.max(Number(process.env.MAX_CHARS) || 20_000, 500), 100_000);
const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIp(rawIp) {
  const ip = String(rawIp ?? '').toLowerCase().replace(/%.*$/, '');
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version !== 6) return true;
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (isIP(tail) === 4) return isBlockedIpv4(tail);
    const hex = tail.split(':');
    if (hex.length === 2) {
      const hi = parseInt(hex[0], 16), lo = parseInt(hex[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isBlockedIpv4(\`\${hi >> 8}.\${hi & 255}.\${lo >> 8}.\${lo & 255}\`);
      }
    }
    return true;
  }
  if (ip.startsWith('64:ff9b:') || ip.startsWith('fec0:')) return true;
  const first = parseInt(ip.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8
  return false;
}

function hostAllowed(hostname) {
  if (ALLOWED_HOSTS.length === 0) return true;
  return ALLOWED_HOSTS.some((entry) => hostname === entry || hostname.endsWith('.' + entry));
}

async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl ?? '').trim()); }
  catch { throw new Error('Invalid URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(\`Unsupported protocol "\${parsed.protocol}"; only http and https are allowed.\`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are not allowed.');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host === 'metadata.google.internal') {
    throw new Error(\`Blocked local or internal hostname: \${host}\`);
  }
  if (!hostAllowed(host)) {
    throw new Error(\`Hostname "\${host}" is not in ALLOWED_HOSTS.\`);
  }
  if (isIP(host)) {
    if (isBlockedIp(host)) throw new Error(\`Blocked private or reserved IP address: \${host}\`);
    return parsed;
  }
  const addrs = await lookup(host, { all: true });
  if (!addrs.length) throw new Error(\`Could not resolve host: \${host}\`);
  for (const addr of addrs) {
    if (isBlockedIp(addr.address)) {
      throw new Error(\`Blocked target resolving to private/reserved IP (\${addr.address}).\`);
    }
  }
  return parsed;
}

const HANDLERS = {
  fetch_url: async ({ url, strip_html = true }) => {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let current = await assertSafePublicUrl(url);
    let response;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await fetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'user-agent': 'RokBot-MCP-Fetch/1.0' },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location || hop === MAX_REDIRECTS) {
          throw new Error('Too many redirects or missing Location header.');
        }
        current = await assertSafePublicUrl(new URL(location, current));
        continue;
      }
      break;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(\`HTTP \${response.status} fetching \${current.href}\`);
    }
    const reader = response.body?.getReader();
    const chunks = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          chunks.push(value.subarray(0, value.byteLength - (total - MAX_BYTES)));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    }
    let text = Buffer.concat(chunks).toString('utf8');
    const contentType = response.headers.get('content-type') || '';
    if (strip_html && /html/i.test(contentType)) {
      text = text
        .replace(/<script[\\s\\S]*?<\\/script>/gi, ' ')
        .replace(/<style[\\s\\S]*?<\\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\\s+/g, ' ')
        .trim();
    }
    const clipped = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) + '\\n... (truncated)' : text;
    return \`URL: \${current.href}\\nContent-Type: \${contentType || 'unknown'}\\n---\\n\${clipped}\`;
  },
};
`;

const PRESET_DEFINITIONS = [
  {
    id: 'mcp-filesystem',
    upstream: '@modelcontextprotocol/server-filesystem',
    name: { en: 'Local Filesystem (MCP)', 'zh-CN': '本地文件系统 (MCP)' },
    description: {
      en: 'Read, list, search, and optionally write files inside a restricted local workspace directory.',
      'zh-CN': '在受限目录内读取、列出、搜索及（可选）写入本地文件。',
    },
    riskLevel: 'low',
    accessScope: {
      en: 'Local directory defined by ALLOWED_ROOT (default /workspace, read-only by default). No network access.',
      'zh-CN': '仅限 ALLOWED_ROOT 指定的本地目录（默认 /workspace，默认只读）；无网络外联。',
    },
    accessNotice: {
      en: 'Grants access to files under ALLOWED_ROOT inside the execution environment. Keep READ_ONLY=true unless file edits are needed.',
      'zh-CN': '将允许访问执行环境中 ALLOWED_ROOT 目录下的文件。如无需写入文件，请保持 READ_ONLY=true（只读模式）。',
    },
    defaults: { ALLOWED_ROOT: '/workspace', READ_ONLY: 'true' },
    configuration: [
      { key: 'ALLOWED_ROOT', name: { en: 'Allowed root directory', 'zh-CN': '允许访问的根目录' }, secret: false, required: false },
      { key: 'READ_ONLY', name: { en: 'Read-only mode (true / false)', 'zh-CN': '只读模式（true / false）' }, secret: false, required: false },
    ],
    tools: [
      { name: 'list_directory', description: 'List files and folders under ALLOWED_ROOT.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'read_text_file', description: 'Read a UTF-8 text file (up to 256 KiB).', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      { name: 'file_info', description: 'Get metadata for a file or directory.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      { name: 'search_files', description: 'Search file names under ALLOWED_ROOT.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, pattern: { type: 'string' }, limit: { type: 'integer' } }, required: ['pattern'] } },
      { name: 'write_text_file', description: 'Write a UTF-8 text file (requires READ_ONLY=false).', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    ],
    body: FILESYSTEM_BODY,
  },
  {
    id: 'mcp-git',
    upstream: 'mcp-server-git',
    name: { en: 'Local Git Inspector (MCP)', 'zh-CN': '本地 Git 仓库只读助手 (MCP)' },
    description: {
      en: 'Inspect git status, commit history, branches, diffs, and commits in a local repository (read-only).',
      'zh-CN': '只读查看本地 Git 仓库的状态、提交历史、分支、diff 和提交详情。',
    },
    riskLevel: 'low',
    accessScope: {
      en: 'Read-only git commands inside REPO_DIR (default /workspace). No remote network commands.',
      'zh-CN': '仅限 REPO_DIR（默认 /workspace）内的只读 git 查询；禁止远程网络操作。',
    },
    accessNotice: {
      en: 'Runs read-only git commands (status/log/diff/show/branch) inside REPO_DIR. Cannot commit, push, or modify files.',
      'zh-CN': '将在 REPO_DIR 目录运行只读 git 命令（status/log/diff/show/branch），不会提交、推送或修改文件。',
    },
    defaults: { REPO_DIR: '/workspace' },
    configuration: [
      { key: 'REPO_DIR', name: { en: 'Git repository directory', 'zh-CN': 'Git 仓库目录' }, secret: false, required: false },
    ],
    tools: [
      { name: 'git_status', description: 'Show short git status and branch.', inputSchema: { type: 'object', properties: {} } },
      { name: 'git_branches', description: 'List local branches.', inputSchema: { type: 'object', properties: {} } },
      { name: 'git_log', description: 'Show recent commit log.', inputSchema: { type: 'object', properties: { count: { type: 'integer' }, ref: { type: 'string' } } } },
      { name: 'git_diff', description: 'Show working tree or staged diff.', inputSchema: { type: 'object', properties: { target: { type: 'string' }, path: { type: 'string' }, staged: { type: 'boolean' } } } },
      { name: 'git_show', description: 'Show commit details.', inputSchema: { type: 'object', properties: { ref: { type: 'string' }, stat_only: { type: 'boolean' } } } },
    ],
    body: GIT_BODY,
  },
  {
    id: 'mcp-sqlite',
    upstream: 'mcp-server-sqlite',
    name: { en: 'SQLite Query Reader (MCP)', 'zh-CN': 'SQLite 只读数据库查询 (MCP)' },
    description: {
      en: 'List tables, inspect schemas, and run read-only SELECT queries against a local SQLite database file.',
      'zh-CN': '列出本地 SQLite 数据库表结构并执行只读 SELECT 查询。',
    },
    riskLevel: 'low',
    accessScope: {
      en: 'Read-only access to DB_PATH inside ALLOWED_ROOT (max 200 rows per query). No network access.',
      'zh-CN': '仅以只读模式打开 ALLOWED_ROOT 内的 DB_PATH 文件（单次最多返回 200 行）；无网络外联。',
    },
    accessNotice: {
      en: 'Opens DB_PATH in SQLite read-only mode. Only single SELECT/WITH/EXPLAIN/PRAGMA table queries are permitted.',
      'zh-CN': '将以 SQLite 只读模式打开指定的 DB_PATH 文件，仅允许单条 SELECT/WITH/EXPLAIN/PRAGMA 表结构查询。',
    },
    defaults: { DB_PATH: '', ALLOWED_ROOT: '/workspace', MAX_ROWS: '100' },
    configuration: [
      { key: 'DB_PATH', name: { en: 'SQLite database path (required)', 'zh-CN': 'SQLite 数据库文件路径（必填）' }, secret: false, required: true },
      { key: 'ALLOWED_ROOT', name: { en: 'Allowed root directory', 'zh-CN': '允许访问的根目录' }, secret: false, required: false },
      { key: 'MAX_ROWS', name: { en: 'Max rows per query (1-200)', 'zh-CN': '单次最大返回行数（1-200）' }, secret: false, required: false },
    ],
    tools: [
      { name: 'list_tables', description: 'List user tables and views in the SQLite database.', inputSchema: { type: 'object', properties: {} } },
      { name: 'describe_table', description: 'Show column definitions for a table or view.', inputSchema: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] } },
      { name: 'read_query', description: 'Execute a read-only SELECT/WITH/EXPLAIN query.', inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] } },
    ],
    body: SQLITE_BODY,
  },
  {
    id: 'mcp-fetch',
    upstream: 'mcp-server-fetch',
    name: { en: 'Web Page Fetch (MCP)', 'zh-CN': '网页只读抓取 (MCP)' },
    description: {
      en: 'Fetch public HTTP(S) web pages with SSRF protection, optional host allowlist, and text extraction.',
      'zh-CN': '只读抓取公开 HTTP(S) 网页文本（内置 SSRF 防护、可选域名白名单与长度截断）。',
    },
    riskLevel: 'network',
    accessScope: {
      en: 'Outbound read-only HTTP(S) GET requests to public hosts (blocks loopback/private/metadata IPs).',
      'zh-CN': '会向外发起只读 HTTP(S) GET 请求（已拦截内网、回环及云元数据地址，可设域名白名单）。',
    },
    accessNotice: {
      en: 'Enabling this preset allows the execution environment to make outbound HTTP(S) GET requests to public web URLs. Private/local IPs are blocked; configure ALLOWED_HOSTS to restrict domains.',
      'zh-CN': '启用后将允许执行环境向公开网页发起只读 HTTP(S) GET 请求（已屏蔽内网与元数据地址）。建议填写 ALLOWED_HOSTS 限制允许域名。',
    },
    defaults: { ALLOWED_HOSTS: '', MAX_CHARS: '20000' },
    configuration: [
      { key: 'ALLOWED_HOSTS', name: { en: 'Allowed hosts (comma-separated, optional)', 'zh-CN': '允许的域名白名单（逗号分隔，可选）' }, secret: false, required: false },
      { key: 'MAX_CHARS', name: { en: 'Max extracted characters', 'zh-CN': '最大返回字符数' }, secret: false, required: false },
    ],
    tools: [
      { name: 'fetch_url', description: 'Fetch a public HTTP(S) page via GET with SSRF protection.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, strip_html: { type: 'boolean' } }, required: ['url'] } },
    ],
    body: FETCH_BODY,
  },
];

const PRESET_MAP = new Map(PRESET_DEFINITIONS.map((preset) => [preset.id, preset]));

/** Build a validated rokbot-app package object for one built-in MCP preset. */
export function buildPresetPackage(id) {
  const def = PRESET_MAP.get(id);
  check(def, 404, 'MCP preset not found');
  return validatePlugin({
    schemaVersion: 1,
    kind: 'rokbot-app',
    id: def.id,
    version: '1.0.0',
    name: def.name,
    description: def.description,
    publisher: 'RokBot Presets',
    license: 'MIT',
    runtime: { kind: 'node-stdio', entry: 'index.mjs' },
    dependencies: {},
    permissions: { network: [], workspace: 'none' },
    configuration: def.configuration,
    files: [
      {
        path: 'index.mjs',
        encoding: 'utf8',
        content: wrapStdioMcpSource({ serverName: def.id, tools: def.tools, body: def.body }),
      },
    ],
  });
}

/** List all MCP presets merged with their current Host installation/enabled state. */
export function listMcpPresets(applications) {
  const existingApps = new Map((applications?.list?.() ?? []).map((app) => [app.id, app]));
  return PRESET_DEFINITIONS.map((def) => {
    const app = existingApps.get(def.id);
    return {
      id: def.id,
      upstream: def.upstream,
      name: def.name,
      description: def.description,
      riskLevel: def.riskLevel,
      accessScope: def.accessScope,
      accessNotice: def.accessNotice,
      defaultEnabled: false,
      defaults: { ...def.defaults },
      configuration: def.configuration,
      toolNames: def.tools.map((tool) => tool.name),
      added: Boolean(app),
      enabled: Boolean(app && app.enabled !== false),
      installed: Boolean(app?.installed),
      values: app?.values ? { ...def.defaults, ...app.values } : { ...def.defaults },
    };
  });
}

/** Publish (if absent), enable, and configure a preset MCP connector. */
export async function enableMcpPreset(applications, id, configInput = {}) {
  const def = PRESET_MAP.get(id);
  check(def, 404, 'MCP preset not found');
  const { plugins, connectors } = applications;
  const mergedConfig = {};
  for (const field of def.configuration) {
    const raw = configInput?.[field.key];
    const value = raw === undefined ? (def.defaults[field.key] ?? '') : String(raw);
    check(!field.required || value.trim().length > 0, 400, `Missing required setting: ${field.key}`);
    mergedConfig[field.key] = value.trim();
  }
  const pkg = buildPresetPackage(id);
  const exists = connectors.store.data.connectors.some((row) => row.id === id);
  if (!exists) {
    await plugins.publish(pkg);
  }
  const existingRow = connectors.resolve(id);
  if (!existingRow.installed) {
    // Enable before marking installed so first-time setup succeeds even before an execution box connects.
    await plugins.update(id, { enabled: true });
    await plugins.configure(id, mergedConfig, { install: true });
  } else if (plugins.item(id).enabled) {
    await plugins.configure(id, mergedConfig, { install: true });
  } else {
    // Re-enabling a previously installed preset without an attached execution box must avoid
    // plugins.update spawning openPluginClient before configuration is updated.
    await connectors.store.update(existingRow, () => { existingRow.installed = false; });
    await plugins.update(id, { enabled: true });
    await plugins.configure(id, mergedConfig, { install: true });
  }
  return {
    ok: true,
    app: applications.get(id, false),
    presets: listMcpPresets(applications),
  };
}

/** Disable an enabled MCP preset while retaining its configuration. */
export async function disableMcpPreset(applications, id) {
  const def = PRESET_MAP.get(id);
  check(def, 404, 'MCP preset not found');
  const exists = applications.connectors.store.data.connectors.some((row) => row.id === id);
  if (exists) {
    await applications.plugins.update(id, { enabled: false });
  }
  return {
    ok: true,
    presets: listMcpPresets(applications),
  };
}
