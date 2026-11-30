import { rokText } from './i18n.mjs';
import { normalizePairingCode } from './pairing-code.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TailcatProcess, isTailcatAddress, tailcatLink } from '../shared/tailcat-process.mjs';

export { isTailcatAddress };

export function credentialUnavailableText() {
  return process.platform === 'darwin'
    ? rokText('请解锁 macOS 钥匙串。', 'Unlock your macOS keychain.')
    : rokText('系统凭据加密不可用，请确认已登录 Windows 账户。', 'System credential encryption is unavailable. Sign in to your Windows account.');
}

export async function openTransport(address, enabled, { identity, binary, startTimeoutMs } = {}) {
  if (!enabled) return { server: normalizeServer(address), address: normalizeServer(address), tailcat: false, close: async () => {} };
  address = tailcatLink(address);
  let networkIdentity = identity;
  const tunnel = new TailcatProcess({ mode: 'forward', link: address, identity }, { binary, startTimeoutMs, onIdentity: value => { networkIdentity = value; } });
  try {
    const status = await tunnel.start();
    return { server: status.localURL, address, tailcat: true, networkIdentity, tunnel, close: () => tunnel.close() };
  } catch (error) { await tunnel.close(); throw error; }
}

export async function fetchTailcatLink(publicServer, token, fetcher = fetch) {
  if (!publicServer || !token) return null;
  try {
    const response = await fetcher(`${normalizeServer(publicServer)}/connect/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
    if (!response.ok) { await response.body?.cancel?.(); return null; }
    const status = await response.json().catch(() => null);
    const candidate = status?.tailcat?.link;
    if (typeof candidate === 'string' && candidate.trim()) return tailcatLink(candidate);
  } catch {}
  return null;
}

export async function resolveTransportWithFallback({
  address,
  tryTailcat = true,
  tailcatLink: knownLink = '',
  token = '',
  identity,
  binary,
  fetcher = fetch,
  open = openTransport,
  startTimeoutMs = 12000,
} = {}) {
  if (isTailcatAddress(address)) {
    const transport = await open(address, true, { identity, binary, startTimeoutMs });
    return { ...transport, publicServer: '', preferTailcat: true, fallbackUsed: false };
  }
  const publicServer = normalizeServer(address);
  if (!tryTailcat) {
    const direct = await open(publicServer, false, { binary });
    return { ...direct, publicServer, preferTailcat: false, fallbackUsed: false };
  }
  let discovered = '';
  try {
    if (knownLink) discovered = tailcatLink(knownLink);
    else if (token) discovered = (await fetchTailcatLink(publicServer, token, fetcher)) ?? '';
  } catch { discovered = ''; }
  if (discovered) {
    try {
      const tunneled = await open(discovered, true, { identity, binary, startTimeoutMs });
      return { ...tunneled, publicServer, preferTailcat: true, fallbackUsed: false };
    } catch {}
  }
  const direct = await open(publicServer, false, { binary });
  return { ...direct, publicServer, preferTailcat: true, fallbackUsed: true };
}

export async function restoreConnection(store, binary, open = openTransport, fetcher = fetch) {
  let config = null;
  try {
    config = await store.load();
    if (!config) return { config: null, transport: null, connectionError: '' };
    if (config.publicServer) {
      const transport = await resolveTransportWithFallback({
        address: config.publicServer,
        tryTailcat: config.preferTailcat !== false,
        tailcatLink: config.tailcat ? config.address : '',
        token: config.token,
        identity: config.networkIdentity,
        binary,
        fetcher,
        open,
      });
      return { config: { ...config, ...transport }, transport, connectionError: '' };
    }
    const transport = await open(config.address ?? config.server, config.tailcat, { identity: config.networkIdentity, binary });
    return { config: { ...config, ...transport }, transport, connectionError: '' };
  } catch {
    return { config, transport: null, connectionError: config
      ? rokText('无法打开已保存的连接，请重新连接。', 'Could not open the saved connection. Reconnect to try again.')
      : rokText('无法读取设备凭证，请重新配对。', 'Could not read device credentials. Pair again.') };
  }
}

export function finishPairingWindow(opening, current, connectionError) {
  // A revocation during workspace startup may reopen the same window to show the error.
  if (opening && current === opening && !connectionError) opening.close();
}

export function normalizeServer(input) {
  const url = new URL(String(input).trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash)
    throw new Error(rokText('请输入 Host 的 http:// 或 https:// 地址。', 'Enter the Host http:// or https:// address.'));
  return url.origin;
}

export function savedConnectionMatches(config, address, tunneled) {
  if (!config) return false;
  try {
    if (isTailcatAddress(address)) {
      return config.tailcat === true && tailcatLink(address) === tailcatLink(config.address);
    }
    const normalized = normalizeServer(address);
    if (config.publicServer) {
      return normalized === normalizeServer(config.publicServer);
    }
    if ((config.tailcat === true) !== tunneled) return false;
    return normalized === normalizeServer(config.address ?? config.server);
  } catch { return false; }
}

function validDevice(record) {
  return typeof record?.deviceId === 'string' && Boolean(record.deviceId.trim()) &&
    typeof record.token === 'string' && record.token.length >= 16 && !/[^!-~]/.test(record.token);
}

export function clientDeviceId() {
  const digest = createHash('sha256')
    .update(`${os.hostname()}:${os.userInfo().username}:${process.platform}:${process.arch}`)
    .digest('hex')
    .slice(0, 24);
  return `desktop-${digest}`;
}

export async function pair(server, credential, fetcher = fetch, { tunneled = false, mode = 'code', username = '' } = {}) {
  server = normalizeServer(server);
  const byPassword = mode === 'password';
  const id = clientDeviceId();
  let payload;
  let normalizedUsername = '';
  if (byPassword) {
    const rawPassword = typeof credential === 'object' && credential !== null ? credential.password : credential;
    const candidateUser = typeof username === 'string' && username.trim()
      ? username.trim()
      : (typeof credential === 'object' && credential !== null && typeof credential.username === 'string'
        ? credential.username.trim()
        : '');
    normalizedUsername = candidateUser;
    if (normalizedUsername.length > 64)
      throw new Error(rokText('用户名过长。', 'Username is too long.'));
    if (typeof rawPassword !== 'string' || rawPassword.length === 0)
      throw new Error(normalizedUsername
        ? rokText('请输入密码。', 'Enter your password.')
        : rokText('请输入密码。', 'Enter your password.'));
    if (rawPassword.length > 128)
      throw new Error(rokText('密码过长。', 'Password is too long.'));
    payload = {
      ...(normalizedUsername ? { username: normalizedUsername } : {}),
      password: rawPassword,
      deviceName: os.hostname(),
      platform: 'desktop',
      clientDeviceId: id,
    };
  } else {
    const pairingKey = normalizePairingCode(credential);
    if (!/^[A-Z0-9]{6}$/.test(pairingKey)) throw new Error(rokText('请输入 6 位配对码。', 'Enter a six-character pairing code.'));
    payload = { pairingKey, deviceName: os.hostname(), platform: 'desktop', clientDeviceId: id };
  }
  const response = await fetcher(`${server}/connect/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) {
      throw new Error(byPassword
        ? (normalizedUsername
          ? rokText('用户名或密码不正确。', 'Username or password is incorrect.')
          : rokText('密码不正确。', 'Password is incorrect.'))
        : rokText('配对码 无效或已过期。', 'Pairing code is invalid or expired.'));
    }
    if (response.status === 429) {
      throw new Error(rokText('尝试次数过多，请稍后重试。', 'Too many attempts. Try again later.'));
    }
    if (response.status === 409 && typeof result?.error === 'string' && result.error) {
      throw new Error(result.error);
    }
    throw new Error(rokText(`连接失败（HTTP ${response.status}）。`, `Connection failed (HTTP ${response.status}).`));
  }
  if (!validDevice(result))
    throw new Error(rokText('Host 返回的设备凭证无效。', 'Host returned invalid device credentials.'));
  if (!tunneled && normalizeServer(result.gatewayUrl) !== server)
    throw new Error(rokText('Host 返回了不同的服务地址。', 'Host returned a different server address.'));
  return {
    server,
    deviceId: result.deviceId,
    token: result.token,
    ...(typeof result.tailcatLink === 'string' && result.tailcatLink ? { tailcatLink: result.tailcatLink } : {}),
    ...(result.user && typeof result.user === 'object' ? { user: result.user } : {}),
  };
}

export async function verifyDevice(server, { token, deviceId }, fetcher = fetch) {
  const response = await fetcher(`${normalizeServer(server)}/connect/status`, { headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(35000), redirect: 'error' });
  if (response.ok) {
    const status = await response.json().catch(() => null);
    if (typeof deviceId === 'string' && status?.deviceId === deviceId) return;
  } else await response.body?.cancel();
  throw new Error(rokText('无法验证此 Host 的设备凭据。', 'Could not verify this device with the Host.'));
}

export function accountKeyFor(config) {
  const host = config?.publicServer
    ? normalizeServer(config.publicServer)
    : (config?.tailcat ? tailcatLink(config.address) : normalizeServer(config?.address ?? config?.server));
  const identity = (typeof config?.user?.id === 'string' && config.user.id.trim())
    ? `u:${config.user.id.trim()}`
    : (typeof config?.user?.username === 'string' && config.user.username.trim())
      ? `n:${config.user.username.trim().toLowerCase()}`
      : `d:${String(config?.deviceId ?? '').trim()}`;
  return createHash('sha256').update(`${host}\0${identity}`).digest('hex').slice(0, 24);
}

export function credentialStore(profile, safeStorage) {
  const filename = path.join(profile, 'connection.json');
  const accountsFilename = path.join(profile, 'accounts.json');
  let writes = Promise.resolve();
  const update = task => { writes = writes.catch(() => {}).then(task); return writes; };
  function available() {
    if (!safeStorage.isEncryptionAvailable()) throw new Error(credentialUnavailableText());
  }
  function encodeRecord(config) {
    const record = {
      version: 1,
      server: config.tailcat ? '' : normalizeServer(config.address ?? config.server),
      deviceId: config.deviceId,
      encryptedToken: safeStorage.encryptString(config.token).toString('base64'),
    };
    if (config.publicServer) record.publicServer = normalizeServer(config.publicServer);
    if (typeof config.preferTailcat === 'boolean') record.preferTailcat = config.preferTailcat;
    if (config.user && typeof config.user === 'object') record.user = config.user;
    if (config.tailcat) {
      record.encryptedNetwork = safeStorage.encryptString(JSON.stringify({
        tailcat: true,
        address: tailcatLink(config.address),
        identity: config.networkIdentity,
      })).toString('base64');
    }
    return record;
  }
  function decodeRecord(record) {
    available();
    const device = { deviceId: record.deviceId, token: safeStorage.decryptString(Buffer.from(record.encryptedToken, 'base64')) };
    if (!validDevice(device)) throw new Error(rokText('保存的设备凭证无效。', 'Saved device credentials are invalid.'));
    const network = record.encryptedNetwork ? JSON.parse(safeStorage.decryptString(Buffer.from(record.encryptedNetwork, 'base64'))) : null;
    const publicServer = typeof record.publicServer === 'string' && record.publicServer ? normalizeServer(record.publicServer) : '';
    return {
      ...device,
      server: network?.tailcat ? '' : normalizeServer(record.server),
      address: network?.tailcat ? tailcatLink(network.address) : normalizeServer(record.server),
      ...(publicServer ? { publicServer } : {}),
      ...(typeof record.preferTailcat === 'boolean' ? { preferTailcat: record.preferTailcat } : {}),
      ...(record.user && typeof record.user === 'object' ? { user: record.user } : {}),
      tailcat: network?.tailcat === true,
      networkIdentity: network?.identity,
    };
  }
  async function writeAtomic(target, data) {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    try {
      await writeFile(`${target}.tmp`, JSON.stringify(data), { mode: 0o600 });
      await rename(`${target}.tmp`, target);
    } catch (error) { await rm(`${target}.tmp`, { force: true }).catch(() => {}); throw error; }
  }
  async function readAccountsRaw() {
    try {
      const parsed = JSON.parse(await readFile(accountsFilename, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) return parsed;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { version: 1, activeId: null, accounts: [] };
  }
  return {
    async load() {
      await writes.catch(() => {});
      let record;
      try { record = JSON.parse(await readFile(filename, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      return decodeRecord(record);
    },
    save: config => update(async () => {
      available();
      await writeAtomic(filename, encodeRecord(config));
    }),
    clear: () => update(() => rm(filename, { force: true })),
    saveAccount: config => update(async () => {
      available();
      const id = accountKeyFor(config);
      const record = encodeRecord(config);
      await writeAtomic(filename, record);
      const state = await readAccountsRaw();
      const entry = {
        id,
        savedAt: new Date().toISOString(),
        record,
      };
      const idx = state.accounts.findIndex(item => item?.id === id);
      if (idx >= 0) state.accounts[idx] = entry;
      else state.accounts.push(entry);
      state.activeId = id;
      await writeAtomic(accountsFilename, state);
      return id;
    }),
    async listAccounts() {
      await writes.catch(() => {});
      const state = await readAccountsRaw();
      const out = [];
      for (const item of state.accounts) {
        if (!item?.id || !item.record) continue;
        const rec = item.record;
        out.push({
          id: item.id,
          deviceId: rec.deviceId,
          server: rec.publicServer || rec.server || '',
          publicServer: rec.publicServer || '',
          tailcat: Boolean(rec.encryptedNetwork),
          preferTailcat: rec.preferTailcat !== undefined ? rec.preferTailcat === true : Boolean(rec.encryptedNetwork),
          user: rec.user ?? null,
          active: state.activeId === item.id,
          savedAt: item.savedAt ?? null,
        });
      }
      return out;
    },
    async loadAccount(accountId) {
      await writes.catch(() => {});
      const state = await readAccountsRaw();
      const entry = state.accounts.find(item => item?.id === accountId);
      if (!entry?.record) throw new Error(rokText('未找到已保存的账号连接。', 'Saved account connection not found.'));
      return { id: entry.id, ...decodeRecord(entry.record) };
    },
    switchAccount: accountId => update(async () => {
      available();
      const state = await readAccountsRaw();
      const entry = state.accounts.find(item => item?.id === accountId);
      if (!entry?.record) throw new Error(rokText('未找到已保存的账号连接。', 'Saved account connection not found.'));
      const decoded = decodeRecord(entry.record);
      state.activeId = entry.id;
      await writeAtomic(filename, entry.record);
      await writeAtomic(accountsFilename, state);
      return { id: entry.id, ...decoded };
    }),
    removeAccount: accountId => update(async () => {
      const state = await readAccountsRaw();
      const idx = state.accounts.findIndex(item => item?.id === accountId);
      if (idx < 0) return { removed: false, wasActive: false };
      state.accounts.splice(idx, 1);
      const wasActive = state.activeId === accountId;
      if (wasActive) {
        state.activeId = null;
        await rm(filename, { force: true });
      }
      await writeAtomic(accountsFilename, state);
      return { removed: true, wasActive };
    }),
  };
}
