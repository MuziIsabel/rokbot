import { dirname, join } from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JsonStore, readJson, writePrivate } from './storage.mjs';
import { check } from './security.mjs';
import { tailcatLink, TailcatProcess } from '../clients/shared/tailcat-process.mjs';
import { DesktopDisplayResolver, DISPLAY_TOKEN_PARAM, PROBE_COMMAND, socketPath, withDisplayQuery } from '../runtime/box-desktop-display.mjs';
import { TenantBoxManager } from '../deploy/tenant-box-manager.mjs';

export { TenantBoxManager };

export function validateExecutionNode(input, previous = {}) {
  check(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid execution node');
  const enabled = input.enabled ?? previous.enabled ?? false;
  const privateNetwork = input.privateNetwork ?? previous.privateNetwork ?? false;
  check(typeof enabled === 'boolean' && typeof privateNetwork === 'boolean', 400, 'Invalid execution node state');
  check(input.name === undefined || typeof input.name === 'string', 400, 'Invalid execution node name');
  check(input.token === undefined || typeof input.token === 'string', 400, 'Invalid execution node key');
  const name = (input.name ?? previous.name ?? 'Bot computer').trim();
  check(name && name.length <= 100 && !/[\r\n\0]/.test(name), 400, 'Invalid execution node name');
  let address = String(input.url ?? previous.url ?? '').trim().replace(/\/+$/, '');
  if (address.startsWith('tailcat:')) address = tailcatLink(address);
  else if (address) {
    let url; try { url = new URL(address); } catch { check(false, 400, 'Invalid execution node URL'); }
    check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash &&
      !/%2f|%5c|%2e/i.test(url.pathname), 400, 'Invalid execution node URL');
    check(url.protocol === 'https:' || privateNetwork, 400, 'Use HTTPS or select a private network');
    address = url.href.replace(/\/+$/, '');
  }
  const changed = address !== previous.url;
  const token = input.token?.trim() || (changed || input.clearToken ? '' : previous.token ?? '');
  check(!token || /^[A-Za-z0-9_-]{32,256}$/.test(token), 400, 'Execution node key must contain 32–256 letters, digits, underscores or hyphens');
  check(!enabled || (address && token), 400, 'Execution node URL and key are required');
  return { enabled, name, url: address, privateNetwork, token };
}

export async function loadExecutionNode(dataDir) {
  const stored = await readJson(join(dataDir, 'execution-node.json'), null);
  return stored ? { ...validateExecutionNode(stored.config), revision: stored.revision } : null;
}

/** Viewer refresh is cheap (one /proc read plus one noVNC HEAD); keep it close to real time. */
const DISPLAY_REFRESH_MS = 5_000;
/** After a failed refresh, retry promptly: the session desktop appears a moment after the image's :1. */
const DISPLAY_RETRY_MS = 15_000;
export class ExecutionNode {
  constructor(dataDir, { network, boxViewerOrigin, builtinBox = false, tenantBoxes = null } = {}) {
    this.dataDir = dataDir;
    this.network = network;
    this.tenantBoxes = tenantBoxes;
    this.store = new JsonStore(join(dataDir, 'execution-node.json'), { version: 1, revision: '', config: validateExecutionNode({}) });
    // A built-in box (the default deployment) has no execution node: both containers share a network
    // and the Host reaches the box's shared noVNC directly. The origin it would resolve against is
    // handed in by index.mjs from ROKBOT_VNC_URL, so the built-in box resolves its session display
    // the same way an execution node does (issue #92).
    this.boxViewerOrigin = boxViewerOrigin ?? null;
    this.builtinBox = builtinBox === true;
  }
  tenantBoxStatus(userId) {
    return this.tenantBoxes ? this.tenantBoxes.statusForUser(userId) : null;
  }
  listTenantBoxes(userIds) {
    return this.tenantBoxes ? this.tenantBoxes.listStatuses(userIds) : [];
  }
  async ensureTenantBox(userId) {
    check(this.tenantBoxes, 503, '每用户独立 Box 管理器未启用');
    return this.tenantBoxes.ensureBox(userId);
  }
  async stopTenantBox(userId, options = {}) {
    if (!this.tenantBoxes) return null;
    return this.tenantBoxes.stopBox(userId, options);
  }
  /**
   * The viewer origin to resolve a built-in box's display against, or null when this is not one.
   * Only the image deployment enables it (`ROKBOT_BOX_BUILTIN`, set by both compose files): there the
   * Host always runs beside the box it forwards to. Any other Host without an execution node keeps the
   * old behaviour, so a viewer proxy to a foreign noVNC is never probed with guessed tokens.
   */
  builtinViewerOrigin() {
    if (this.active()?.config?.enabled) return null;
    if (this.boxViewerOrigin === null || this.boxViewerOrigin === undefined) return null;
    if (!this.builtinBox) return null;
    try {
      const url = new URL(this.boxViewerOrigin);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch { return null; }
  }
  async load() { await this.store.load(); return this; }
  active() {
    try { return JSON.parse(readFileSync(join(this.dataDir, 'execution-active.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  publicConfig() {
    const { token, ...config } = this.store.value.config, active = this.active();
    return { ...config, hasToken: Boolean(token), revision: this.store.value.revision,
      applied: active?.revision === this.store.value.revision, activeName: active?.config?.name ?? null };
  }
  async save(input) {
    await this.store.mutate(state => { state.config = validateExecutionNode(input, state.config); state.revision = randomUUID(); });
    // Shares the existing idle/quiesce/restart mechanism with model changes.
    await writePrivate(join(this.dataDir, 'model-reload-request.json'), JSON.stringify({
      revision: randomUUID(), reason: 'execution-node', requestedAt: new Date().toISOString(),
    }));
    return this.publicConfig();
  }
  async test(input = {}) {
    const config = validateExecutionNode(input, this.store.value.config);
    check(config.url && config.token, 400, 'Execution node URL and key are required');
    try {
      const url = this.network ? await this.network.resolve(config.url) : config.url;
      const response = await fetch(`${url}/health`, { headers: { authorization: `Bearer ${config.token}` },
        signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!response.ok) return { ok: false, status: response.status };
      const body = await response.json();
      return { ok: body.protocol === 'rokbot-execution/v1' && body.ready === true,
        protocol: body.protocol, services: body.services };
    } catch { return { ok: false, error: 'Execution node is unavailable' }; }
  }
  vnc(slot, path) {
    const active = this.active(); if (!active?.config?.enabled) return null;
    const target = new URL(active.config.url);
    return { target, path: `${target.pathname.replace(/\/$/, '')}/vnc/${slot}${path}`, token: active.config.token, revision: active.revision };
  }
  /**
   * Viewer target per slot in the box container (issue #61). Both slots are desktops of the same box,
   * so they share the box's process listing; they are remembered separately because the fork desktop
   * only exists on the older multi-desktop protocol. :1 (the image's own desktop that box-doctor
   * checks) is never reported as a session.
   */
  async viewerTarget(slot) {
    const active = this.active();
    const builtin = active?.config?.enabled ? null : this.builtinViewerOrigin();
    if (!active?.config?.enabled && !builtin) return null;
    // A configured viewer URL may carry a display selection from an older Host; the resolver builds it.
    const origin = new URL(builtin ?? active.config.url);
    origin.search = '';
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return null;
    if (!this.viewers) this.viewers = new Map();
    let viewer = this.viewers.get(slot);
    if (!viewer) {
      viewer = this.createViewer({
        slot,
        origin: origin.origin,
        probe: () => this.probeViewerSession(),
        // Only a built-in box has no Exec: it asks the shared websockify which token it accepts.
        discover: builtin ? origin => this.discoverBuiltinViewer(origin) : undefined,
        fetchImpl: fetch,
        ttlMs: DISPLAY_REFRESH_MS,
        retryAfterMs: DISPLAY_RETRY_MS,
        lastSeen: (await this.readRememberedViewers())[slot] ?? null,
        log: line => console.warn(line),
      });
      this.viewers.set(slot, viewer);
    }
    const resolved = await viewer.resolve();
    const remembered = await this.readRememberedViewers();
    const shown = resolved.state.source === 'session' || resolved.state.source === 'last-seen';
    if (shown && remembered[slot]?.display !== resolved.state.display) {
      // Only the display is remembered: on a box the port is always the shared noVNC's, never 6080 + N.
      await this.writeRememberedViewer({ ...remembered, [slot]: {
        display: resolved.state.display, at: resolved.state.checkedAt ?? new Date().toISOString(),
      } }).catch(error => console.warn('[vnc] could not remember the session display:', error?.message ?? error));
    }
    return resolved;
  }
  createViewer(options) { return new DesktopDisplayResolver(options); }
  /** What the last resolution for a slot concluded, without probing again (status pages). */
  viewerState(slot) {
    return this.viewers?.get(slot)?.state() ?? { slot, source: 'unknown', fallback: true, reason: 'viewer has not been resolved yet' };
  }
  /**
   * The path a viewer request should be forwarded with (issue #61): the request keeps its own query,
   * and the display's token is added when it names a session display and the request carries none.
   * An image display (:1) needs no token and gets none.
   */
  viewerPath(target, pathAndSearch) {
    // noVNC builds its socket URL from the page's `path=` setting, so a page's socket may arrive as
    // `/websockify?path=%2Fwebsockify`; the display selects that socket, not the request's query.
    const query = String(target?.query ?? '');
    const selectsDisplay = new URLSearchParams(query).get(DISPLAY_TOKEN_PARAM);
    return withDisplayQuery(socketPath(pathAndSearch), selectsDisplay ? query : '');
  }
  /** One read of the box process listing over the local Exec daemon; never touches a desktop. */
  async probeViewerSession() {
    const base = this.active()?.config?.url;
    if (!base) throw new Error('execution node is not active');
    const url = `${String(base).replace(/\/+$/, '')}/exec/agent.v1.ControlService/Exec`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.active().config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify([{ id: 1, shellStreamArgs: { command: PROBE_COMMAND, workingDirectory: '/workspace',
        stdio: [{ case: 'stdoutPipe' }, { case: 'stderrPipe' }] } }]),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Exec answered HTTP ${response.status}`);
    // The daemon streams one JSON frame per line; stdout arrives as base64 in a stdout frame.
    const frames = (await response.text()).split('\n').filter(line => line.trim())
      .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const stdout = frames.filter(frame => frame.event?.case === 'stdout')
      .map(frame => Buffer.from(frame.event.value?.data ?? [], frame.event.value?.encoding ?? 'base64').toString('utf8')).join('');
    return { result: { case: 'success', value: { exitCode: 0, stdout } } };
  }
  /**
   * Displays the built-in box's shared websockify accepts, read over its own socket (issue #92).
   * A built-in box has no Exec daemon to read /proc from, but the shared noVNC selects a display
   * only by the token it is asked for and refuses an unknown one, so offering one WebSocket upgrade
   * per candidate display tells the Host exactly which displays exist. Nothing is bypassed: the
   * token stays required up front, and only the Host's own selection query is filled in from what
   * the box accepted. Runs newest-first and stops at the first accepted display.
   */
  async discoverBuiltinViewer(origin) {
    const { discoverDisplaysByUpgrade, probeWebsocketUpgrade } = await import('../runtime/box-desktop-display.mjs');
    const url = new URL(origin);
    return discoverDisplaysByUpgrade(display => probeWebsocketUpgrade({
      host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), secure: url.protocol === 'https:',
      display, timeoutMs: 2_500,
    }));
  }

  viewerStatePath() { return join(this.dataDir, 'vnc-viewer-state.json'); }
  /** Last displays that answered as noVNC, written once so a restarted Host does not forget them. */
  async readRememberedViewers() {
    try {
      const stored = JSON.parse(await readFile(this.viewerStatePath(), 'utf8'));
      const viewers = stored && typeof stored.viewers === 'object' && stored.viewers ? stored.viewers : {};
      return Object.fromEntries(Object.entries(viewers).filter(([, seen]) =>
        seen && Number.isInteger(seen.display)));
    } catch { return {}; }
  }
  async writeRememberedViewer(viewers) {
    const file = this.viewerStatePath();
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ viewers, savedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, file);
  }}

export async function connectExecutionNode(config, dataDir) {
  if (!config?.enabled || !config.url.startsWith('tailcat:')) return { config, close: async () => {} };
  const file = join(dataDir, 'execution-tailcat-identity.json'), identity = await readJson(file, null);
  const tunnel = new TailcatProcess({ mode: 'forward', link: config.url, identity }, {
    onIdentity: value => writePrivate(file, JSON.stringify(value)),
  });
  try {
    const state = await tunnel.start();
    return { config: { ...config, sourceURL: config.url, url: state.localURL }, close: () => tunnel.close() };
  } catch (error) { await tunnel.close(); throw error; }
}
