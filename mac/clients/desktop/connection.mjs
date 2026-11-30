import { rokText } from './i18n.mjs';
import { normalizePairingCode } from './pairing-code.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TailcatProcess, tailcatLink } from '../shared/tailcat-process.mjs';

export function credentialUnavailableText() {
  return process.platform === 'darwin'
    ? rokText('请解锁 macOS 钥匙串。', 'Unlock your macOS keychain.')
    : rokText('系统凭据加密不可用，请确认已登录 Windows 账户。', 'System credential encryption is unavailable. Sign in to your Windows account.');
}

export async function openTransport(address, enabled, { identity, binary } = {}) {
  if (!enabled) return { server: normalizeServer(address), address: normalizeServer(address), tailcat: false, close: async () => {} };
  address = tailcatLink(address);
  let networkIdentity = identity;
  const tunnel = new TailcatProcess({ mode: 'forward', link: address, identity }, { binary, onIdentity: value => { networkIdentity = value; } });
  try {
    const status = await tunnel.start();
    return { server: status.localURL, address, tailcat: true, networkIdentity, tunnel, close: () => tunnel.close() };
  } catch (error) { await tunnel.close(); throw error; }
}

export async function restoreConnection(store, binary, open = openTransport) {
  let config = null;
  try {
    config = await store.load();
    if (!config) return { config: null, transport: null, connectionError: '' };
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
  if (!config || (config.tailcat === true) !== tunneled) return false;
  try {
    if (tunneled) return tailcatLink(address) === tailcatLink(config.address);
    return normalizeServer(address) === normalizeServer(config.address ?? config.server);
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

export function credentialStore(profile, safeStorage) {
  const filename = path.join(profile, 'connection.json');
  let writes = Promise.resolve();
  const update = task => { writes = writes.catch(() => {}).then(task); return writes; };
  function available() {
    if (!safeStorage.isEncryptionAvailable()) throw new Error(credentialUnavailableText());
  }
  return {
    async load() {
      await writes.catch(() => {});
      let record;
      try { record = JSON.parse(await readFile(filename, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      available();
      const device = { deviceId: record.deviceId, token: safeStorage.decryptString(Buffer.from(record.encryptedToken, 'base64')) };
      if (!validDevice(device)) throw new Error(rokText('保存的设备凭证无效。', 'Saved device credentials are invalid.'));
      const network = record.encryptedNetwork ? JSON.parse(safeStorage.decryptString(Buffer.from(record.encryptedNetwork, 'base64'))) : null;
      return { ...device, server: network?.tailcat ? '' : normalizeServer(record.server),
        address: network?.tailcat ? tailcatLink(network.address) : normalizeServer(record.server),
        tailcat: network?.tailcat === true, networkIdentity: network?.identity };
    },
    save: config => update(async () => {
      available();
      await mkdir(profile, { recursive: true, mode: 0o700 });
      const record = { version: 1, server: config.tailcat ? '' : normalizeServer(config.address ?? config.server), deviceId: config.deviceId,
        encryptedToken: safeStorage.encryptString(config.token).toString('base64') };
      if (config.tailcat) record.encryptedNetwork = safeStorage.encryptString(JSON.stringify({ tailcat: true,
        address: tailcatLink(config.address), identity: config.networkIdentity })).toString('base64');
      try {
        await writeFile(`${filename}.tmp`, JSON.stringify(record), { mode: 0o600 });
        await rename(`${filename}.tmp`, filename);
      } catch (error) { await rm(`${filename}.tmp`, { force: true }).catch(() => {}); throw error; }
    }),
    clear: () => update(() => rm(filename, { force: true })),
  };
}
