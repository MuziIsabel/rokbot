// "Bot 的电脑" viewer target resolution (issue #61).
//
// A box container runs two kinds of X desktops:
//   * the image's own desktop on :1 (x11vnc 5900), started by the image probe and `box-doctor` and
//     owned by the container's claim principal (`GROK_BOT_CLAIM_PRINCIPAL=box`);
//   * the session desktop the running agent actually draws on (`:2`, `:3`, ... with x11vnc
//     5900 + N). The box's desktop supervisor starts it, and the per-session agent processes (the
//     daemons that take screenshots) carry `CURSOR_AGENT=1` in their env.
// A box runs two websockify instances, and they are NOT interchangeable:
//   * 6080 is the image's own noVNC. It is pinned to :1 (`--vnc localhost:5900`), has no token
//     plugin, so it ignores `?token=N` and always shows the empty :1 desktop;
//   * 6081 is the shared noVNC. It writes `<N>: localhost:<5900 + N>` into its token directory
//     (start-desktop.sh when `SAND_NOVNC_TOKEN` is set) and picks a display from the token the
//     viewer asks for with `?token=N`.
// So the viewer must be configured with the token instance (6081), and the display is selected
// only by the token: neither port follows the display number (PR #62 assumed `6080 + N`, which is
// the real cause of #61), and no 6082 exists at all. A 6080 target is still accepted - it is what
// `ROKBOT_VNC_URL` defaulted to before this fix - but it cannot select a display, so the resolver
// never pretends a token on it reaches the session; it reports that as the reason instead.
// The display number is read from the box process environment and the token that selects it on the
// shared websockify is checked before use; only when nothing can be resolved does the resolver fall
// back to the configured target - and it says so.
//
// The resolved target is an origin (`http://box:6081`) plus the query that selects the display:
// none for :1 (the shared websockify's own peer) and `token=N` for a session display. The Host
// proxy forwards a request's own query untouched and re-adds the display token when the viewer
// switched displays, so the noVNC page (which asks for `/websockify?token=N` itself) keeps
// selecting the same display.

const PRINCIPAL_ENV = 'GROK_BOT_CLAIM_PRINCIPAL';
const MAX_DISPLAY_NUMBER = 63;
// The query name the box's shared websockify reads (`--token-plugin TokenFile`).
export const DISPLAY_TOKEN_PARAM = 'token';

/** Normalize `DISPLAY` (`:2`, `:2.0`, `localhost:2`) into a local display number, or null. */
const DISPLAY_SEPARATOR = ":"; // a local DISPLAY is written ":N" or "host:N[.S]"
export function displayNumberOf(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const separator = text.indexOf(DISPLAY_SEPARATOR);
  if (separator < 0) return null;
  const hostPart = text.slice(0, separator);
  if (hostPart !== "" && hostPart !== "localhost" && hostPart !== "unix") return null;
  const number = Number(text.slice(separator + 1).split(".")[0]);
  return Number.isInteger(number) && number > 0 && number <= MAX_DISPLAY_NUMBER ? number : null;
}

const portOf = origin => {
  try {
    const url = new URL(origin);
    return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  } catch { return null; }
};

/**
 * The port of the image's fixed :1 noVNC: no token plugin, `?token=N` ignored. A viewer pointed here
 * can only ever show :1, so it never carries a display selection.
 */
export const IMAGE_DISPLAY_PORT = 6080;
/**
 * The port of the box's shared noVNC: selects a display by the `?token=N` it is asked with. This is
 * the one `ROKBOT_VNC_URL` / `ROKBOT_FORK_VNC_URL` must name.
 */
export const SHARED_NOVNC_PORT = 6081;

/** The query that selects a display on the box's shared websockify; :1 needs none (it is the default peer). */
export function displayQuery(number) {
  if (!Number.isInteger(number) || number <= 0) return '';
  return number === 1 ? '' : `${DISPLAY_TOKEN_PARAM}=${number}`;
}
/**
 * The token a session display needs on the shared websockify, or null for :1 (no token).
 * :1 is answered by the shared websockify's own peer, so it is asked for without a token too.
 */
export function displayToken(number) {
  return Number.isInteger(number) && number > 1 ? String(number) : null;
}

/**
 * The token that selects a display on a given origin, or null when that origin cannot select one.
 * The image's 6080 has no token plugin and answers :1 whatever the query says, so asking it for
 * `token=N` is silently ignored; only the shared 6081 turns a token into a display.
 */
export function selectionTokenFor(origin, number) {
  const token = displayToken(number);
  if (!token || portOf(origin) === IMAGE_DISPLAY_PORT) return null;
  return token;
}

/** Join an origin with `/vnc.html` and an optional query string. */
export function novncPageUrl(origin, query = '') {
  try {
    const url = new URL('/vnc.html', new URL(origin).origin);
    url.search = query ? `?${query}` : '';
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Merge a display's selection query into a request path without disturbing the request's own query
 * (a viewer may carry its own `path=`/`autoconnect=` for the noVNC page). A request that already names
 * a token wins, because it is the one the caller verified.
 */
export function withDisplayQuery(pathAndSearch, query) {
  const text = String(pathAndSearch ?? '/');
  const mark = text.indexOf('?');
  const pathname = mark < 0 ? text : text.slice(0, mark);
  const search = new URLSearchParams(mark < 0 ? '' : text.slice(mark + 1));
  for (const [name, value] of new URLSearchParams(query ?? '')) if (!search.has(name)) search.set(name, value);
  const rendered = search.toString();
  return rendered ? `${pathname}?${rendered}` : pathname;
}

/** The path behind a viewer request's `path=` setting (noVNC's socket URL), else the path itself. */
export function socketPath(pathAndSearch, fallback = '/websockify') {
  const text = String(pathAndSearch ?? '');
  const mark = text.indexOf('?');
  const raw = new URLSearchParams(mark < 0 ? '' : text.slice(mark + 1)).get('path');
  if (!raw) return mark < 0 ? text : text.slice(0, mark);
  let candidate;
  try { candidate = new URL(raw, 'http://vnc.invalid/'); } catch { return fallback; }
  return candidate.origin === 'http://vnc.invalid' && candidate.pathname === '/websockify' ? '/websockify' : fallback;
}

/** `DISPLAY` of one `/proc` entry as text; serialized reports may carry the bare number. */
function displayText(entry) {
  if (!entry) return "";
  const value = entry.display;
  if (typeof value === "string") return value;
  return Number.isInteger(value) ? DISPLAY_SEPARATOR + String(value) : "";
}
/**
 * Pure resolution of the process listing read from the box.
 * `entries` holds one `{ pid, ppid, display, agent, principal, cmdline }` per live `/proc/<pid>`.
 * The result names the session display and the query that selects it on the shared websockify (6081);
 * the origin and port stay the configured noVNC ones.
 */
export function resolveSessionDisplay(entries = [], { principal = 'box' } = {}) {
  const displays = new Map();
  for (const entry of entries) {
    const number = displayNumberOf(displayText(entry));
    if (number === null) continue;
    const item = displays.get(number) ?? { display: number, session: 0, boxOnly: 0, pids: 0 };
    item.pids += 1;
    // An agent-marked environment is the strongest signal (=== the per-session daemons); a live
    // process that is not the image's claim principal also has to belong to the session.
    if (entry.agent === true || (entry.principal && entry.principal !== principal)) item.session += 1;
    else if (entry.principal === principal) item.boxOnly += 1;
    displays.set(number, item);
  }
  const sessions = [...displays.values()].filter(item => item.session > 0).sort((a, b) => b.display - a.display);
  if (sessions.length === 0) return null;
  const chosen = sessions[0];
  return {
    display: chosen.display,
    query: displayQuery(chosen.display),
    token: displayToken(chosen.display),
    source: 'session',
    evidence: { display: chosen.display, pids: chosen.pids, sessionProcesses: chosen.session, boxProcesses: chosen.boxOnly },
  };
}

// Program run inside the box over Exec: it only reads /proc and never touches the desktop. It is
// passed to `node -e` as one argv element, so the quoting never depends on the box shell. It runs
// inside the container, so it uses no regular expressions and no nested templates.
const probeProgram = [
  'const fs=require(process.argv[1]);const principal=process.argv[2];',
  'const numberOf=value=>{const text=String(value??"").trim();const index=text.indexOf(String.fromCharCode(58));if(index<0)return null;const host=text.slice(0,index);if(host!==""&&host!=="localhost"&&host!=="unix")return null;const digits=text.slice(index+1).split(".")[0];if(digits===""||digits.length>3)return null;for(const ch of digits){if(ch<"0"||ch>"9")return null;}const n=Number(digits);return n>0&&n<=63?n:null;};',
  'const list=[];',
  'for(const d of fs.readdirSync("/proc")){',
  ' let env;try{if(!fs.statSync("/proc/"+d).isDirectory())continue;env=fs.readFileSync("/proc/"+d+"/environ","latin1");}catch{continue;}',
  ' const fields=Object.create(null);for(const pair of env.split(String.fromCharCode(0))){const i=pair.indexOf("=");if(i>0)fields[pair.slice(0,i)]=pair.slice(i+1);}',
  ' const n=numberOf(fields.DISPLAY);if(n===null)continue;',
  ' let ppid=0;try{const stat=fs.readFileSync("/proc/"+d+"/stat","latin1");ppid=Number(stat.slice(stat.lastIndexOf(")")+2).split(" ")[1])}catch{}',
  ' let cmd="";try{cmd=fs.readFileSync("/proc/"+d+"/cmdline","latin1").split(String.fromCharCode(0)).filter(Boolean).join(" ")}catch{}',
  ' list.push({pid:Number(d),ppid:Number.isInteger(ppid)?ppid:0,display:n,agent:fields.CURSOR_AGENT==="1",principal:fields[principal]??null,cmdline:cmd.slice(0,160)});',
  '}',
  'process.stdout.write(JSON.stringify({ok:true,entries:list})+String.fromCharCode(10));',
].join('\n');

/** POSIX single-quote: the only character that needs care is the quote itself. */
function singleQuote(value) {
  return "'" + String(value).split("'").join("'\\''") + "'";
}

/** Shell command for the Exec shell executor; exactly one JSON line on stdout. */
export const PROBE_COMMAND = ['node', '-e', singleQuote(probeProgram), 'fs', singleQuote(PRINCIPAL_ENV)].join(' ');
function firstJsonLine(stdout) {
  return String(stdout ?? '').split('\n').map(part => part.trim()).find(part => part.startsWith('{')) ?? null;
}

function count(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

/** Parse the probe's stdout; throws when the box answered with anything other than the report. */
/**
 * Displays a shared websockify can reach right now, read over its own socket instead of Exec
 * (issue #92: a built-in box has no execution node, so the /proc probe never runs and the viewer is
 * forwarded without a token). The shared noVNC selects a display only by the token it is asked for,
 * and refuses an unknown one, so each candidate token is offered one WebSocket upgrade and kept when
 * it answers 101. Nothing here trusts a client supplied token: the Host decides the display and the
 * answer is only used to fill in its own selection query.
 *
 * `upgrade` is the transport (`(token) => Promise<number|null>` of the HTTP status, 101 when the
 * socket was accepted); the caller owns sockets and timeouts. Returns displays high to low, so a
 * newer session wins as the /proc path already prefers.
 */
export const DISCOVERY_FIRST_DISPLAY = 2;
export const DISCOVERY_MAX_DISPLAY = 63;

export async function discoverDisplaysByUpgrade(upgrade, { first = DISCOVERY_FIRST_DISPLAY, last = DISCOVERY_MAX_DISPLAY } = {}) {
  const found = [];
  const from = Math.min(last, DISCOVERY_MAX_DISPLAY), to = Math.max(first, DISCOVERY_FIRST_DISPLAY);
  for (let display = from; display >= to; display--) {
    const status = await upgrade(display).catch(() => null);
    if (status === 101) {
      found.push(display);
      // The viewer shows the newest session display and nothing else, so one accepted token answers
      // the question. Probing every candidate would be ~60 upgrades per refresh against the box.
      break;
    }
  }
  return found.sort((a, b) => b - a);
}

/**
 * One WebSocket upgrade against the shared websockify for `display`, resolved to its HTTP status
 * (101 accepted, anything else refused). The socket is destroyed either way and never carries a
 * payload: the upgrade answer alone says whether that token selects a live desktop.
 */
export async function probeWebsocketUpgrade({ host, port, secure = false, display, timeoutMs = 2_500, origin } = {}) {
  const transport = secure ? await import('node:https') : await import('node:http');
  const key = Buffer.from(`${display}:${Math.random()}`).toString('base64').slice(0, 22) + '==';
  const originHeader = origin ?? `${secure ? 'https' : 'http'}://${host}${port && port !== (secure ? 443 : 80) ? `:${port}` : ''}`;
  return new Promise(resolve => {
    let settled = false;
    const finish = status => {
      if (settled) return;
      settled = true;
      request.destroy();
      resolve(status);
    };
    const request = transport.request({
      host, port, method: 'GET', path: `/websockify?token=${display}`, timeout: timeoutMs,
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
        'sec-websocket-key': key, origin: originHeader },
    }, response => {
      response.resume();
      finish(response.statusCode ?? null);
    });
    request.on('upgrade', response => finish(response.statusCode === 101 ? 101 : response.statusCode ?? null));
    request.on('error', () => finish(null));
    request.on('timeout', () => finish(null));
    request.end();
  });
}

/** The query that shows the newest display a discovery found, or '' when it found none. */
export function discoveryQuery(displays) {
  const newest = Array.isArray(displays) && displays.length ? displays[0] : null;
  return Number.isInteger(newest) ? displayQuery(newest) : '';
}

export function parseProbeOutput(execResult) {
  if (execResult?.result?.case !== 'success') throw new Error('probe did not run');
  const { exitCode, stdout } = execResult.result.value ?? {};
  if (exitCode !== 0) throw new Error(`probe exited with ${exitCode}`);
  const line = firstJsonLine(stdout);
  if (!line) throw new Error('probe produced no report');
  const report = JSON.parse(line);
  if (report?.ok !== true || !Array.isArray(report.entries)) throw new Error('probe report is malformed');
  return report.entries.map(entry => ({
    pid: count(entry?.pid),
    ppid: count(entry?.ppid),
    display: typeof entry?.display === 'number' ? entry.display : displayNumberOf(entry?.display),
    agent: entry?.agent === true,
    principal: typeof entry?.principal === 'string' ? entry.principal : null,
    cmdline: typeof entry?.cmdline === 'string' ? entry.cmdline : '',
  }));
}

/** True when the response is the noVNC page served by websockify, not a proxy error page. */
export function isNovncResponse(status, headers = {}) {
  const server = String(headers.server ?? '').toLowerCase();
  const type = String(headers['content-type'] ?? '').toLowerCase();
  return status === 200 && server.includes('websockify') && type.includes('text/html');
}


function configuredState(origin, reason, checkedAt) {
  return { target: origin, display: null, query: '', novncPort: portOf(origin), source: 'configured', fallback: Boolean(reason), reason: reason ?? null, checkedAt };
}

/**
 * Resolve where the desktop viewer should connect (one instance per slot).
 *
 * Each slot caches its own answer. The order is: session display read from the box -> the shared
 * noVNC (`ROKBOT_VNC_URL`) with `?token=N` -> the last display seen for the slot -> the configured
 * origin with `fallback: true` and a reason, so a failed resolution stays visible (status and logs)
 * instead of a silently empty screen. The port is never derived from the display number: on a box
 * there is no per-display port, only the shared websockify that reads the token.
 */
export class DesktopDisplayResolver {
  constructor({ slot, origin, probe, discover, fetchImpl = globalThis.fetch, log = console.warn,
    ttlMs = 10_000, retryAfterMs = 30_000, lastSeen = null, now = Date.now } = {}) {
    this.slot = slot;
    this.origin = origin;
    this.probe = probe;
    // Where Exec is unavailable (a built-in box), the shared websockify is asked directly. Returns
    // the displays whose token it accepts, newest first; undefined when the caller has no transport.
    this.discover = discover;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.ttlMs = ttlMs;
    this.retryAfterMs = retryAfterMs;
    this.now = now;
    // Remembered displays from an older Host carried a port that followed the display; keep the display only.
    this.lastSeen = lastSeen && Number.isInteger(lastSeen.display) ? { display: lastSeen.display, at: lastSeen.at } : null;
    this.current = configuredState(origin, null, null);
    this.previousTarget = null;
    this.cached = null;
    this.inFlight = null;
  }

  /** Cached state without touching the box; this is what the admin status shows. */
  state() {
    const current = this.current, lastSeen = this.lastSeen;
    return {
      slot: this.slot,
      source: current.source,
      display: current.display,
      novncPort: current.novncPort,
      novncQuery: current.query ?? '',
      fallback: current.fallback,
      reason: current.reason,
      checkedAt: current.checkedAt,
      lastSeen: lastSeen?.display ? { display: lastSeen.display, novncPort: portOf(this.origin), at: lastSeen.at } : null,
    };
  }

  view() {
    return { target: this.current.target, query: this.current.query ?? '', state: this.state() };
  }

  /** Displays the shared websockify accepts a token for, via this.discover (undefined when unset). */
  async discoverSessions() {
    if (typeof this.discover !== 'function') throw new Error('no discovery transport');
    const displays = await this.discover(this.origin);
    return { displays: Array.isArray(displays) ? displays.filter(Number.isInteger).sort((a, b) => b - a) : [] };
  }

  /** Current viewer target; a failed refresh keeps the last answer and marks it as fallback. */
  async resolve() {
    const fresh = this.cached && this.now() - this.cached.at < (this.cached.ok ? this.ttlMs : this.retryAfterMs);
    if (!fresh) {
      if (!this.inFlight) this.inFlight = this.refresh().catch(() => {}).finally(() => { this.inFlight = null; });
      await this.inFlight;
    }
    return this.view();
  }

  fallback(reason, { keepTarget = false } = {}) {
    const checkedAt = new Date(this.now()).toISOString();
    this.cached = { at: this.now(), ok: false };
    let next = configuredState(this.origin, reason, checkedAt);
    // A remembered display is only worth keeping where a token can select it: on the image's 6080
    // the same token is ignored, so keeping it would claim a session the viewer cannot show.
    const remembered = keepTarget ? selectionTokenFor(this.origin, this.lastSeen?.display) : null;
    if (remembered) {
      next = {
        target: this.origin,
        display: this.lastSeen.display,
        query: displayQuery(this.lastSeen.display),
        novncPort: portOf(this.origin),
        source: 'last-seen',
        fallback: true,
        reason,
        checkedAt,
      };
    }
    this.current = next;
    const seen = this.lastSeen?.display ? ` (last session display :${this.lastSeen.display} at ${this.lastSeen.at})` : '';
    this.log(`[vnc] ${this.slot} viewer fallback: ${reason} -> ${next.target}${seen}`);
    return this.view();
  }

  async refresh() {
    const checkedAt = new Date(this.now()).toISOString();
    let entries;
    try {
      entries = parseProbeOutput(await this.probe());
    } catch (error) {
      // No Exec (a built-in box): ask the shared websockify which token it accepts. The token it
      // answers is exactly the one the viewer needs, so the display is chosen here, not by hand.
      const discovered = await this.discoverSessions().catch(problem => ({ reason: problem?.message ?? 'discovery failed' }));
      if (discovered?.displays?.length) {
        const query = discoveryQuery(discovered.displays);
        const target = this.origin;
        if (portOf(target) === IMAGE_DISPLAY_PORT) {
          return this.fallback(`共享 noVNC 的地址指向 ${IMAGE_DISPLAY_PORT}（镜像固定的 :1、忽略 token），`
            + `会话显示 :${discovered.displays[0]} 无法显示；ROKBOT_VNC_URL 应指向 token 实例 ${SHARED_NOVNC_PORT}`);
        }
        if (!query) {
          return this.fallback(`共享 noVNC 只认领了显示 :1（镜像自检用），没有会话显示`);
        }
        this.cached = { at: this.now(), ok: true };
        if (this.slot === 'desktop') this.lastSeen = { display: discovered.displays[0], at: checkedAt };
        this.current = { target, display: discovered.displays[0], query, novncPort: portOf(target), source: 'session', fallback: false, reason: null, checkedAt };
        const shown = `${target}${query}`;
        if (this.previousTarget !== shown) {
          if (this.previousTarget) this.log(`[vnc] ${this.slot} viewer target moved to ${shown} (session display :${discovered.displays[0]}, discovered over the shared noVNC)`);
          this.previousTarget = shown;
        }
        return this.view();
      }
      return this.fallback(`无法读取执行桌面里的会话显示（${discovered?.reason ?? error?.message ?? 'probe failed'}）`);
    }
    const session = resolveSessionDisplay(entries);
    if (!session) {
      const boxDisplays = [...new Set(entries.map(entry => displayNumberOf(displayText(entry))))].filter(Boolean).sort((a, b) => a - b);
      return this.fallback(boxDisplays.length
        ? `执行桌面里只有镜像自检用的显示 ${boxDisplays.map(number => `:${number}`).join('、')}，没有会话显示`
        : '执行桌面里没有找到任何带 DISPLAY 的会话进程');
    }
    const target = this.origin;
    if (portOf(target) === IMAGE_DISPLAY_PORT) {
      // The image's 6080 ignores `?token=N`: forwarding the display there would show :1 anyway.
      return this.fallback(`共享 noVNC 的地址指向 ${IMAGE_DISPLAY_PORT}（镜像固定的 :1、忽略 token），`
        + `会话显示 :${session.display} 无法显示；ROKBOT_VNC_URL 应指向 token 实例 ${SHARED_NOVNC_PORT}`);
    }
    const page = novncPageUrl(target, session.query);
    if (!page) return this.fallback(`无法解析共享 noVNC 的地址（${target}）`);
    const shown = session.query ? `${target}${session.query}` : target;
    let response;
    try {
      response = await this.fetchImpl(page, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5_000) });
    } catch {
      return this.fallback(`会话显示 :${session.display} 的共享 noVNC（${shown}）连不上`, { keepTarget: true });
    }
    // The check may receive a real Response or a plain { status, headers } from a caller's probe.
    const raw = response?.headers;
    const headers = raw && typeof raw.entries === 'function' ? Object.fromEntries(raw.entries())
      : typeof raw?.get === 'function' ? { server: raw.get('server') ?? '', 'content-type': raw.get('content-type') ?? '' }
        : raw ?? {};
    response?.body?.cancel?.()?.catch?.(() => {});
    if (!isNovncResponse(response?.status, headers)) {
      return this.fallback(`会话显示 :${session.display} 的共享 noVNC（${shown}）没有返回查看页（HTTP ${response?.status ?? '无响应'}）`, { keepTarget: true });
    }
    this.cached = { at: this.now(), ok: true };
    // :1 is shared by every bot of the box, so only the desktop slot remembers a seen display.
    if (this.slot === 'desktop') this.lastSeen = { display: session.display, at: checkedAt };
    this.current = { target, display: session.display, query: session.query, novncPort: portOf(target), source: 'session', fallback: false, reason: null, checkedAt };
    if (this.previousTarget !== shown) {
      if (this.previousTarget) this.log(`[vnc] ${this.slot} viewer target moved to ${shown} (session display :${session.display})`);
      this.previousTarget = shown;
    }
    return this.view();
  }
}
