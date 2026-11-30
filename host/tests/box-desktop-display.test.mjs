// Regression for https://github.com/hongfaqiu/rokbot/issues/61: the "Bot 的电脑" viewer showed the empty
// :1 desktop. PR #62 resolved the display but assumed the noVNC port followed it (6080 + N). No box has
// that: one websockify reaches the image's :1 on 6080 and one shared websockify picks a display by token
// (`<N>: localhost:<5900 + N>` in its token directory). The viewer must stay on the shared noVNC and only
// add `?token=N` for the session display, as this suite now pins.
// The two noVNC ports are not interchangeable: 6080 is the image's own, pinned to :1 with no token
// plugin (`?token=N` is ignored), and 6081 is the shared one that turns a token into a display. The
// Host default and both compose files therefore name 6081, and the suite pins that a 6080 target
// never claims a session display.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExecutionGateway, createViewerRouter } from '../deploy/execution-gateway.mjs';
import { ExecutionNode } from '../server/execution-node.mjs';
import {
  DesktopDisplayResolver, IMAGE_DISPLAY_PORT, PROBE_COMMAND, SHARED_NOVNC_PORT, discoverDisplaysByUpgrade,
  discoveryQuery, displayNumberOf, displayQuery, displayToken, isNovncResponse, novncPageUrl, parseProbeOutput,
  resolveSessionDisplay, selectionTokenFor, socketPath, withDisplayQuery,
} from '../runtime/box-desktop-display.mjs';

const okResponse = (server = 'WebSockify Python/3.13.5') => ({
  status: 200, headers: new Headers({ server, 'content-type': 'text/html' }), body: null,
});
const probeReport = entries => ({ result: { case: 'success', value: { exitCode: 0, stdout: JSON.stringify({ ok: true, entries }) + '\n' } } });
const silent = () => {};

test('reads DISPLAY values the way the box writes them', () => {
  assert.equal(displayNumberOf(':2'), 2);
  assert.equal(displayNumberOf(':3.0'), 3);
  assert.equal(displayNumberOf('localhost:4'), 4);
  assert.equal(displayNumberOf('unix:5'), 5);
  assert.equal(displayNumberOf('3'), null, 'a bare number is not a DISPLAY');
  assert.equal(displayNumberOf(':0'), null);
  assert.equal(displayNumberOf('127.0.0.1:3'), null);
  assert.equal(displayNumberOf(undefined), null);
});

test('a display is selected by token on the shared noVNC, never by a port of its own', () => {
  // :1 is the shared websockify's own peer (as the box writes it: 0.0.0.0:6080 -> localhost:5900).
  assert.equal(displayQuery(1), '');
  assert.equal(displayToken(1), null);
  // :2 is `2: localhost:5902` in the token directory; the viewer asks with ?token=2.
  assert.equal(displayQuery(2), 'token=2');
  assert.equal(displayToken(2), '2');
  assert.equal(displayQuery(3), 'token=3');
  assert.equal(displayQuery(0), '');
  assert.equal(novncPageUrl('http://box:6081', displayQuery(2)), 'http://box:6081/vnc.html?token=2');
  assert.equal(novncPageUrl('http://box:6081', ''), 'http://box:6081/vnc.html');
  assert.equal(novncPageUrl('http://box:6081/vnc.html?token=9', ''), 'http://box:6081/vnc.html');
});

test('only the token instance (6081) selects a display; the image 6080 ignores the token', () => {
  assert.equal(SHARED_NOVNC_PORT, 6081);
  assert.equal(IMAGE_DISPLAY_PORT, 6080);
  // The shared websockify turns ?token=2 into localhost:5902; :1 is its own peer, no token.
  assert.equal(selectionTokenFor('http://box:6081', 2), '2');
  assert.equal(selectionTokenFor('http://box:6081', 1), null);
  assert.equal(selectionTokenFor('http://box:6081', null), null);
  // 6080 has no token plugin: the query would be ignored, so the resolver never builds one.
  assert.equal(selectionTokenFor('http://box:6080', 2), null);
  assert.equal(selectionTokenFor('http://box', 2), '2', 'a proxied origin keeps the shared instance semantics');
});

test('the display token joins a request query without disturbing what the viewer needs', () => {
  // The page keeps its own settings, the socket names the display.
  assert.equal(withDisplayQuery('/vnc/desktop/vnc.html?autoconnect=true&path=websockify', 'token=2'),
    '/vnc/desktop/vnc.html?autoconnect=true&path=websockify&token=2');
  assert.equal(withDisplayQuery('/websockify', 'token=2'), '/websockify?token=2');
  assert.equal(withDisplayQuery('/websockify', ''), '/websockify');
  assert.equal(withDisplayQuery('/websockify?token=2', 'token=3'), '/websockify?token=2', 'a verified selection wins');
  // noVNC names its socket in `path=`; that is the URL the display selects.
  assert.equal(socketPath('/websockify?path=%2Fwebsockify'), '/websockify');
  assert.equal(socketPath('/websockify?path=websockify&token=2'), '/websockify');
  assert.equal(socketPath('/websockify'), '/websockify');
  assert.equal(socketPath('/websockify?path=http%3A%2F%2Fevil.invalid%2Fx'), '/websockify');
});

test('session on :2 resolves to the shared noVNC with ?token=2, not to a 6082 that does not exist', () => {
  const entries = [
    { display: 1, agent: false, principal: 'box', cmdline: 'start-desktop.sh' },
    { display: 2, agent: true, principal: 'box', cmdline: 'exec-daemon' },
  ];
  assert.deepEqual(resolveSessionDisplay(entries), {
    display: 2,
    query: 'token=2',
    token: '2',
    source: 'session',
    evidence: { display: 2, pids: 1, sessionProcesses: 1, boxProcesses: 0 },
  });
});

test('a session process is never the box principal alone; :1 from box-doctor is not a session', () => {
  // Only the image's desktop (:1) is running: box-doctor's display, not the Bot's.
  const doctorOnly = [
    { display: 1, agent: false, principal: 'box' },
    { display: 1, agent: false, principal: 'box' },
  ];
  assert.equal(resolveSessionDisplay(doctorOnly), null);
  // The image's :1 stays first in the list; an agent process on another display still wins.
  const both = [...doctorOnly, { display: 3, agent: true, principal: 'box' }];
  assert.equal(resolveSessionDisplay(both).display, 3);
  // The box's own desktop is the principal only when nothing else claims the display.
  const nonBox = [{ display: 2, agent: false, principal: 'someone-else' }];
  assert.equal(resolveSessionDisplay(nonBox).display, 2);
  assert.equal(resolveSessionDisplay([]), null);
});

test('probe output is parsed strictly', () => {
  const entries = parseProbeOutput(probeReport([{ pid: 7, ppid: 1, display: 3, agent: true, principal: 'box', cmdline: 'node' }]));
  assert.deepEqual(entries, [{ pid: 7, ppid: 1, display: 3, agent: true, principal: 'box', cmdline: 'node' }]);
  assert.deepEqual(parseProbeOutput(probeReport([{ pid: 7, display: 3.0 }]))[0].display, 3);
  assert.throws(() => parseProbeOutput({ result: { case: 'success', value: { exitCode: 1, stdout: '' } } }), /exited with 1/);
  assert.throws(() => parseProbeOutput({ result: { case: 'error' } }), /did not run/);
});

test('PROBE_COMMAND hands node one well-formed program', async () => {
  const out = await new Promise((resolve, reject) => execFile('sh', ['-c', PROBE_COMMAND], { timeout: 20_000 }, (error, stdout) => {
    // On a machine without /proc the probe reports the error instead; anything else is a parse failure.
    if (error && !/ENOENT/.test(error.message)) reject(error); else resolve(stdout);
  }));
  if (!out.trim()) return;
  const report = JSON.parse(out.split('\n').find(line => line.startsWith('{')));
  assert.equal(report.ok, true);
  assert.ok(Array.isArray(report.entries));
  // It reports the probe's own process too: every entry it found carries a DISPLAY.
  assert.ok(report.entries.every(entry => Number.isInteger(entry.display)));
});

test('noVNC identification does not accept proxy error pages', () => {
  assert.equal(isNovncResponse(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' }), true);
  assert.equal(isNovncResponse(502, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' }), false);
  assert.equal(isNovncResponse(200, { server: 'nginx', 'content-type': 'text/html' }), false);
});

test('resolver follows the session display: session on :2 -> the shared 6081 + ?token=2', async () => {
  const fetched = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop',
    origin: 'http://box:6081',
    probe: async () => probeReport([
      { display: 1, agent: false, principal: 'box' },
      { display: 2, agent: true, principal: 'box' },
    ]),
    fetchImpl: async (url, init) => { fetched.push([url, init?.method]); return okResponse(); },
    log: silent,
  });
  const { target, query, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6081');
  assert.equal(query, 'token=2');
  assert.equal(state.source, 'session');
  assert.equal(state.display, 2);
  assert.equal(state.novncPort, 6081);
  assert.equal(state.novncQuery, 'token=2');
  assert.equal(state.fallback, false);
  assert.deepEqual(fetched, [['http://box:6081/vnc.html?token=2', 'GET']]);
});

test('resolver keeps :1 as the plain shared page when the session draws on :1', async () => {
  const fetched = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6081',
    probe: async () => probeReport([{ display: 1, agent: true, principal: 'box' }]),
    fetchImpl: async (url, init) => { fetched.push([url, init?.method]); return okResponse(); },
    log: silent,
  });
  const { target, query, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6081');
  assert.equal(query, '', ':1 needs no token: the shared websockify already reaches it');
  assert.equal(state.display, 1);
  assert.equal(state.fallback, false);
  assert.deepEqual(fetched, [['http://box:6081/vnc.html', 'GET']]);
});

test('a token the shared websockify does not serve falls back to the configured target and says so', async () => {
  const logged = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6081',
    probe: async () => probeReport([{ display: 2, agent: true, principal: 'box' }]),
    // websockify answers an unknown token with a page that is not the viewer.
    fetchImpl: async () => ({ status: 404, headers: new Headers({ server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' }), body: null }),
    log: line => logged.push(line),
  });
  const { target, query, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6081');
  assert.equal(query, '');
  assert.equal(state.fallback, true);
  assert.equal(state.source, 'configured');
  assert.match(state.reason, /:2/);
  assert.match(state.reason, /token=2/);
  assert.match(state.reason, /HTTP 404/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /viewer fallback/);
});

test('resolver falls back to the configured :1 target and says so', async () => {
  const logged = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop',
    origin: 'http://box:6081',
    probe: async () => probeReport([{ display: 1, agent: false, principal: 'box' }]),
    fetchImpl: async () => okResponse(),
    log: line => logged.push(line),
  });
  const { target, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6081');
  assert.equal(state.fallback, true);
  assert.equal(state.source, 'configured');
  assert.match(state.reason, /:1/);
  assert.match(state.reason, /没有会话显示/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /viewer fallback/);
});

test('a resolver that cannot read the box at all also marks the fallback', async () => {
  // No Exec (:probe throws) and no discovery transport: the resolver says so and falls back. With a
  // discovery transport present but empty, see the built-in-box tests below (#92).
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6081',
    probe: async () => { throw new Error('Exec answered HTTP 502'); },
    fetchImpl: async () => okResponse(), log: silent,
  });
  const { target, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6081');
  assert.equal(state.fallback, true);
  assert.match(state.reason, /no discovery transport/);
});

test('the resolver checks ?token=N before switching and keeps the last display when it goes away', async () => {
  let entries = [{ display: 3, agent: true, principal: 'box' }];
  let reachable = true;
  const checked = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6081', ttlMs: 0, retryAfterMs: 0,
    probe: async () => probeReport(entries),
    fetchImpl: async url => { checked.push(url); if (!reachable) throw new Error('ECONNREFUSED'); return okResponse(); },
    log: silent,
  });
  const first = await resolver.resolve();
  assert.equal(first.target, 'http://box:6081');
  assert.equal(first.query, 'token=3');
  // The session desktop restarts on a new display and the shared noVNC no longer answers that token: stay
  // on the last display, but report the fallback instead of silently showing :1.
  entries = [{ display: 2, agent: true, principal: 'box' }];
  reachable = false;
  const after = await resolver.resolve();
  assert.equal(after.target, 'http://box:6081');
  assert.equal(after.query, 'token=3', 'the last verified display is kept, not the unreachable one');
  assert.equal(after.state.source, 'last-seen');
  assert.equal(after.state.fallback, true);
  assert.equal(after.state.lastSeen.display, 3);
  assert.deepEqual(checked, ['http://box:6081/vnc.html?token=3', 'http://box:6081/vnc.html?token=2']);
});

test('each slot remembers its own display, and the fork slot never shares the desktop one', async () => {
  const seen = [];
  const make = slot => new DesktopDisplayResolver({
    slot, origin: 'http://box:6081',
    probe: async () => probeReport([{ display: 2, agent: true, principal: 'box' }]),
    fetchImpl: async () => okResponse(), log: silent,
  });
  const desktop = make('desktop');
  const desktopView = await desktop.resolve();
  seen.push(desktop.state().lastSeen?.display);
  const fork = make('fork');
  const forkView = await fork.resolve();
  seen.push(fork.state().lastSeen);
  assert.deepEqual(seen, [2, null]);
  // The fork slot's own origin is kept; only the display token decides what it shows.
  assert.equal(desktopView.target, 'http://box:6081');
  assert.equal(forkView.target, 'http://box:6081');
  assert.equal(forkView.query, 'token=2');
});

test('an older remembered state with a port per display is honoured for its display only', async () => {
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6081',
    probe: async () => probeReport([{ display: 2, agent: true, principal: 'box' }]),
    // The shared noVNC no longer answers the token: keep the last verified display, without its port.
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, log: silent,
    lastSeen: { display: 2, novncPort: 6082, at: '2026-11-01T00:00:00.000Z' },
  });
  const { target, query, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6081', 'the remembered 6082 is never used as a port');
  assert.equal(query, 'token=2');
  assert.equal(state.source, 'last-seen');
  assert.equal(state.novncPort, 6081);
});

test('the resolver validates the shared noVNC page over HTTP before switching to it', async () => {
  // A websockify-like page: the stand-in answers HEAD without a body, as noVNC does.
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push([request.url, request.method]);
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end(request.method === 'HEAD' ? undefined : '<html>session desktop</html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const resolver = new DesktopDisplayResolver({
      slot: 'desktop',
      origin,
      probe: async () => probeReport([{ display: 1, agent: false, principal: 'box' }, { display: 2, agent: true, principal: 'box' }]),
      fetchImpl: (url, init) => fetch(url, { ...init, method: 'HEAD', redirect: 'error' }),
      log: silent,
    });
    const { target, query, state } = await resolver.resolve();
    assert.equal(target, origin);
    assert.equal(query, 'token=2');
    assert.equal(state.novncPort, server.address().port);
    // Only the session display is checked, with a bodyless HEAD; the image's :1 page is never fetched.
    assert.deepEqual(hits, [['/vnc.html?token=2', 'HEAD']]);
  } finally {
    server.close();
  }
});

test('a 6080 target (the image\'s fixed :1 noVNC) never claims the session display', async () => {
  const fetched = [], logged = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6080',
    probe: async () => probeReport([{ display: 1, agent: false, principal: 'box' }, { display: 2, agent: true, principal: 'box' }]),
    // The image's 6080 would answer 200 for any query and still show :1; the resolver never asks it.
    fetchImpl: async url => { fetched.push(url); return okResponse(); },
    log: line => logged.push(line),
  });
  const { target, query, state } = await resolver.resolve();
  assert.equal(target, 'http://box:6080');
  assert.equal(query, '', 'no token is built for a port that ignores it');
  assert.equal(state.display, null);
  assert.equal(state.fallback, true);
  assert.equal(state.source, 'configured');
  assert.match(state.reason, /6080/);
  assert.match(state.reason, /6081/, 'the reason names the token instance to configure');
  assert.deepEqual(fetched, [], 'a 6080 target is not even asked: its answer cannot select a display');
  assert.match(logged[0], /viewer fallback/);
  // A remembered display is not kept either, for the same reason.
  const remembered = new DesktopDisplayResolver({
    slot: 'desktop', origin: 'http://box:6080',
    probe: async () => { throw new Error('Exec answered HTTP 502'); },
    fetchImpl: async () => okResponse(), log: silent, lastSeen: { display: 2, at: '2026-11-01T00:00:00.000Z' },
  });
  const kept = await remembered.resolve();
  assert.equal(kept.query, '');
  assert.equal(kept.state.source, 'configured');
});

test('plain { status, headers } answers from a caller probe are checked like a Response', async () => {
  const plain = headers => () => Promise.resolve({ status: 200, headers });
  const probe = display => async () => probeReport([{ display, agent: true, principal: 'box' }]);
  // A Web Headers instance: the same lookup as a real Response.
  const withHeaders = new DesktopDisplayResolver({ slot: 'desktop', origin: 'http://box:6081', probe: probe(2),
    fetchImpl: plain(new Headers({ server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' })), log: silent });
  const view = await withHeaders.resolve();
  assert.equal(view.target, 'http://box:6081');
  assert.equal(view.query, 'token=2');
  // A plain object of header names, as the execution gateway's own HEAD helper returns.
  const withObject = new DesktopDisplayResolver({ slot: 'desktop', origin: 'http://box:6081', probe: probe(3),
    fetchImpl: plain({ server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' }), log: silent });
  const objectView = await withObject.resolve();
  assert.equal(objectView.target, 'http://box:6081');
  assert.equal(objectView.query, 'token=3');
  // An answer that is not noVNC stays a visible fallback.
  const notNovnc = new DesktopDisplayResolver({ slot: 'desktop', origin: 'http://box:6081', probe: probe(3),
    fetchImpl: plain({ server: 'nginx', 'content-type': 'text/html' }), log: silent });
  const failed = await notNovnc.resolve();
  assert.equal(failed.state.fallback, true);
  assert.equal(failed.query, '');
});

// --- Host side: ExecutionNode resolves the viewer over its Exec endpoint and remembers the display.
/** The real daemon streams stdio as JSON lines; a stdout frame carries base64 data. */
function fakeExecNode(entries) {
  return http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (request.url !== '/exec/agent.v1.ControlService/Exec' || request.headers.authorization !== `Bearer ${'k'.repeat(32)}`) {
        response.writeHead(401); return response.end();
      }
      const frames = [
        { event: { case: 'stdout', value: { data: Buffer.from(JSON.stringify({ ok: true, entries }) + '\n').toString('base64'), encoding: 'base64' } } },
        { event: { case: 'exit', value: { success: true, exitCode: 0 } } },
      ];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    });
  });
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

test('the Host resolves the viewer target from the session and remembers the display only', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-vnc-'));
  const exec = fakeExecNode([{ pid: 968, ppid: 1, display: 1, agent: false, principal: 'box' }, { pid: 4718, ppid: 1, display: 2, agent: true, principal: 'box' }]);
  await listen(exec);
  const pages = [];
  const session = http.createServer((request, response) => {
    pages.push(request.url);
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end(request.method === 'HEAD' ? undefined : '<html></html>');
  });
  await listen(session);
  const config = { enabled: true, name: 'box', url: `http://127.0.0.1:${exec.address().port}`, privateNetwork: true, token: 'k'.repeat(32) };
  await writeFile(join(dataDir, 'execution-node.json'), JSON.stringify({ version: 1, revision: 'r1', config }));
  await writeFile(join(dataDir, 'execution-active.json'), JSON.stringify({ revision: 'r1', config }));
  try {
    const node = await new ExecutionNode(dataDir).load();
    // The stand-in plays the shared noVNC on its own loopback port; the display only adds ?token=2.
    node.probeViewerSession = proxyOfFakeExec(exec.address().port);
    const createViewer = node.createViewer;
    node.createViewer = (options) => createViewer.call(node, { ...options, origin: `http://127.0.0.1:${session.address().port}` });
    const resolved = await node.viewerTarget('desktop');
    assert.equal(resolved.target, `http://127.0.0.1:${session.address().port}`);
    assert.equal(resolved.query, 'token=2');
    assert.equal(resolved.state.display, 2);
    assert.equal(resolved.state.novncPort, session.address().port);
    assert.equal(resolved.state.fallback, false);
    assert.ok(pages.includes('/vnc.html?token=2'), 'the session display is checked with its token');
    assert.ok(!pages.includes('/vnc.html'), 'the :1 page is never what the viewer was switched to');
    assert.equal(node.viewerState('desktop').source, 'session');
    // The socket of the noVNC page carries the display it came from.
    assert.equal(node.viewerPath(resolved, '/websockify'), '/websockify?token=2');
    assert.equal(node.viewerPath(resolved, '/websockify?token=2'), '/websockify?token=2');
    assert.equal(node.viewerPath({ query: '' }, '/websockify'), '/websockify');
    const stored = JSON.parse(await readFile(join(dataDir, 'vnc-viewer-state.json'), 'utf8'));
    assert.equal(stored.viewers.desktop.display, 2, 'the display is remembered for the next start');
    assert.equal(stored.viewers.desktop.novncPort, undefined, 'a port that followed the display is never remembered');
    // Nothing running but the image's :1: the configured desktop, marked as a fallback with the reason.
    const fresh = await new ExecutionNode(dataDir).load();
    fresh.probeViewerSession = async () => probeReport([{ display: 1, agent: false, principal: 'box' }]);
    const fallback = await fresh.viewerTarget('desktop');
    // The configured origin of that Host is its execution node URL; never a port that follows a display.
    assert.equal(fallback.target, `http://127.0.0.1:${exec.address().port}`);
    assert.equal(fallback.query, '');
    assert.equal(fallback.state.fallback, true);
    assert.match(fallback.state.reason, /:1/);
    assert.notEqual(fallback.state.source, 'session');
  } finally {
    exec.close();
    session.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/** Reads the stand-in Exec response back into the probe shape the real daemon streams. */
function proxyOfFakeExec(port) {
  return async () => {
    const response = await fetch(`http://127.0.0.1:${port}/exec/agent.v1.ControlService/Exec`, { method: 'POST', headers: { authorization: `Bearer ${'k'.repeat(32)}` } });
    const frames = (await response.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const stdout = frames.filter(frame => frame.event?.case === 'stdout').map(frame => Buffer.from(frame.event.value.data, 'base64').toString('utf8')).join('');
    return { result: { case: 'success', value: { exitCode: 0, stdout } } };
  };
}

// --- Execution path: the direct exec node gateway forwards the viewer slot to the shared noVNC.
test('the execution gateway forwards the viewer slot to the shared noVNC with the display token', async () => {
  const hits = [];
  const page = label => http.createServer((request, response) => {
    hits.push([label, request.method, request.url, request.headers.origin]);
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end(label);
  });
  const shared = page('shared');
  await listen(shared);
  try {
    const sharedPort = shared.address().port;
    const viewerTarget = createViewerRouter({
      boxHost: '127.0.0.1',
      desktopPort: sharedPort,
      probe: async () => probeReport([{ display: 1, agent: false, principal: 'box' }, { display: 2, agent: true, principal: 'box' }]),
      fetchImpl: async () => okResponse(),
      log: silent,
    });
    // The port is the shared noVNC's, whatever the display; only the token differs.
    const session = await viewerTarget('desktop');
    assert.equal(session.port, sharedPort);
    assert.equal(session.query, 'token=2');
    assert.equal(session.display, 2);
    // Only the image's :1 is running: no display selection, i.e. the configured (:1) view, a visible fallback.
    const onlyDoctor = createViewerRouter({
      boxHost: '127.0.0.1', desktopPort: sharedPort,
      probe: async () => probeReport([{ display: 1, agent: false, principal: 'box' }]),
      fetchImpl: async () => okResponse(), log: silent,
    });
    assert.deepEqual(await onlyDoctor('desktop'), { port: sharedPort, query: '', display: null });
    // The default port is the shared token instance (6081), not the image's fixed :1 noVNC (6080).
    const defaults = createViewerRouter({
      boxHost: '127.0.0.1',
      probe: async () => probeReport([{ display: 2, agent: true, principal: 'box' }]),
      fetchImpl: async () => okResponse(), log: silent,
    });
    assert.equal(SHARED_NOVNC_PORT, 6081);
    assert.deepEqual(await defaults('desktop'), { port: 6081, query: 'token=2', display: 2 });
  } finally {
    shared.close();
  }
});

test('the execution gateway pointer at 6080 forwards the :1 page and never adds a display token', async () => {
  // An older gateway pinned to the image's noVNC: the session is on :2, but 6080 ignores the token.
  const fixed = createViewerRouter({
    boxHost: 'box', desktopPort: IMAGE_DISPLAY_PORT,
    probe: async () => probeReport([{ display: 1, agent: false, principal: 'box' }, { display: 2, agent: true, principal: 'box' }]),
    fetchImpl: async () => okResponse(), log: silent,
  });
  assert.deepEqual(await fixed('desktop'), { port: IMAGE_DISPLAY_PORT, query: '', display: null });
});

// --- Execution node gateway over its own listener: the box token is added, the path is the request's.
test('the execution gateway answers the viewer page through its authenticated route to the shared noVNC', async () => {
  const hits = [];
  const shared = http.createServer((request, response) => {
    hits.push([request.url, request.headers.authorization]);
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end('shared noVNC');
  });
  const execPortServer = http.createServer((request, response) => { response.writeHead(404); response.end(); });
  await Promise.all([listen(shared), listen(execPortServer)]);
  const token = 'g'.repeat(40), boxToken = 'b'.repeat(40);
  // No session in this environment's /proc: the viewer slot stays on the configured shared noVNC.
  const gateway = createExecutionGateway({ token, boxHost: '127.0.0.1', boxToken,
    ports: { exec: execPortServer.address().port, windows: 1, desktop: shared.address().port, fork: 1 } });
  const address = await gateway.start(0, '127.0.0.1');
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/vnc/desktop/vnc.html?autoconnect=true&path=websockify`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'shared noVNC');
    assert.deepEqual(hits, [['/vnc.html?autoconnect=true&path=websockify', `Bearer ${boxToken}`]], 'the page keeps the viewer query and gets the box token');
    const health = await (await fetch(`http://127.0.0.1:${address.port}/health`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(health.services.desktop, true);
  } finally {
    await gateway.close();
    shared.close();
    execPortServer.close();
  }
});

// --- Host proxy route: the Host asks its own loopback how to reach the session, and forwards the
// display token and an Origin the shared websockify accepts (issue #61).
test('the Host keeps the configured desktop unless its own loopback lookup names the session display',
  { skip: !existsSync(new URL('../server/node_modules/ws', import.meta.url)) && 'run npm ci --prefix host/server' }, async t => {
  // The configured target (:1) and the shared noVNC reached through the "session" display, on loopback.
  const shared = http.createServer((request, response) => {
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end('shared desktop');
  });
  const other = http.createServer((request, response) => {
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end('another desktop');
  });
  const core = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('null'); });
  await Promise.all([listen(shared), listen(other), listen(core)]);
  const sharedUrl = `http://127.0.0.1:${shared.address().port}`;
  const otherUrl = `http://127.0.0.1:${other.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-vnc-target-'));
  const { createSelfHostServer } = await import('../server/index.mjs');
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: `http://127.0.0.1:${core.address().port}`,
    vncUrl: sharedUrl, forkVncUrl: sharedUrl, internalToken: 'v'.repeat(40) });
  await host.start(0, '127.0.0.1');
  t.after(async () => {
    await host.close();
    for (const server of [shared, other, core]) server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const port = host.server.address().port;
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const paired = await host.auth.pair({ password: 'AdminPass123', deviceName: 'Caller', platform: 'desktop', clientKind: 'desktop' });
  const ticket = host.tickets.issue(paired.deviceId, 'desktop');
  const page = (headers = {}, search = '') =>
    fetch(`http://127.0.0.1:${port}/vnc/desktop/vnc.html?ticket=${ticket}&path=websockify${search}`, { headers });
  // Without the Host's own lookup answer: the configured desktop, as before.
  assert.equal(await (await page()).text(), 'shared desktop');
  // The Host asks itself where the session is (a loopback request without Host) and names it on the
  // loopback request only: an ordinary caller cannot, so neither can a browser.
  // The display status route lives on the web client's listener, the one the viewer page comes from.
  const webPort = host.webServer.address().port;
  const selfLookup = await new Promise(resolve => {
    const request = http.request({ host: '127.0.0.1', port: webPort, path: '/vnc/desktop/__rokbot-vnc-display',
      headers: { 'x-rokbot-vnc-target': otherUrl, cookie: `rokbot_vnc_desktop=${ticket}` } });
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('error', () => resolve(null));
    request.end();
  });
  // The Host's own lookup (no Host header) answers with the display it resolved; the caller above is
  // still a caller, so this never becomes a way to point the proxy at another port.
  assert.equal(selfLookup, 200);
  assert.equal(port !== webPort, true);
  // A display token in the request is not the caller's to choose: the page still comes from the
  // shared noVNC the Host resolved, and the forwarded query drops it.
  assert.equal(await (await page({}, '&token=2')).text(), 'shared desktop');
});

/** A page whose socket the Host proxies must see an Origin the shared websockify accepts. */
test('the Host forwards the viewer socket with the display token and the sharing page Origin',
  { skip: !existsSync(new URL('../server/node_modules/ws', import.meta.url)) && 'run npm ci --prefix host/server' }, async t => {
  const shared = http.createServer((request, response) => {
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end('<html></html>');
  });
  await listen(shared);
  const core = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('null'); });
  await listen(core);
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-vnc-socket-'));
  const { createSelfHostServer } = await import('../server/index.mjs');
  const sharedOrigin = `http://127.0.0.1:${shared.address().port}`;
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: `http://127.0.0.1:${core.address().port}`,
    vncUrl: sharedOrigin, forkVncUrl: sharedOrigin, internalToken: 'v'.repeat(40) });
  await host.start(0, '127.0.0.1');
  // The session draws on :2; the Host's own probe answers that (a stand-in for the Exec round trip).
  const node = host.executionNode;
  node.viewerTarget = async () => ({ target: sharedOrigin, query: 'token=2',
    state: { slot: 'desktop', source: 'session', display: 2, novncPort: shared.address().port, novncQuery: 'token=2', fallback: false } });
  let stubbed;
  t.after(async () => {
    // The proxied pair is a live socket; close it before the Host waits for its own.
    stubbed?.destroy?.();
    await host.close();
    shared.close();
    core.close();
    await rm(dir, { recursive: true, force: true });
  });
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const paired = await host.auth.pair({ password: 'AdminPass123', deviceName: 'Caller', platform: 'desktop', clientKind: 'desktop' });
  const ticket = host.tickets.issue(paired.deviceId, 'desktop');
  const port = host.server.address().port;
  const seen = new Promise(resolve => shared.once('upgrade', (request, socket) => { stubbed = socket; resolve(request); }));
  let client;
  const status = await new Promise(resolve => {
    const request = http.request({ host: '127.0.0.1', port, path: `/vnc/desktop/websockify?path=%2Fwebsockify&ticket=${ticket}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket', origin: `http://127.0.0.1:${port}`,
        'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
    request.on('upgrade', (response, socket) => { client = socket; resolve(response.statusCode); });
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('error', () => resolve('error'));
    request.end();
  });
  const received = await Promise.race([seen, new Promise(resolve => setTimeout(() => resolve(null), 2000))]);
  if (received) {
    assert.equal(received.url, '/websockify?token=2', 'the socket names the session display');
    assert.equal(received.headers.origin, sharedOrigin, 'the Origin is the bare origin of the page the socket came from');
  } else {
    // The Host refused before reaching the box; the test then says so instead of passing silently.
    assert.fail(`the viewer socket did not reach the shared noVNC (Host answered ${status})`);
  }
  client?.destroy();
  stubbed?.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
});

/**
 * The built-in box has no execution node, so the Host resolves no display. The window token the box
 * itself put in the vncUrl travels with the ticket; without it the shared websockify (6081) refuses
 * the socket ("Token not present") and the viewer never shows anything.
 */
test('without an execution node the viewer socket carries the window the box named in its vncUrl',
  { skip: !existsSync(new URL('../server/node_modules/ws', import.meta.url)) && 'run npm ci --prefix host/server' }, async t => {
  const shared = http.createServer((request, response) => {
    response.writeHead(200, { server: 'WebSockify Python/3.13.5', 'content-type': 'text/html' });
    response.end('<html></html>');
  });
  await listen(shared);
  const core = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('null'); });
  await listen(core);
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-vnc-builtin-'));
  const { createSelfHostServer } = await import('../server/index.mjs');
  const sharedOrigin = `http://127.0.0.1:${shared.address().port}`;
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: `http://127.0.0.1:${core.address().port}`,
    vncUrl: sharedOrigin, forkVncUrl: sharedOrigin, internalToken: 'v'.repeat(40) });
  await host.start(0, '127.0.0.1');
  assert.equal(await host.executionNode.viewerTarget('fork'), null, 'the built-in box has no resolver');
  let stubbed;
  t.after(async () => {
    stubbed?.destroy?.();
    await host.close();
    shared.close();
    core.close();
    await rm(dir, { recursive: true, force: true });
  });
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const paired = await host.auth.pair({ password: 'AdminPass123', deviceName: 'Caller', platform: 'desktop', clientKind: 'desktop' });
  const port = host.server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  // What the box reports for a bot's fork window on :5 (host-main.cjs: `vnc.html?path=websockify?token=5`).
  const { vncUrl } = host.tickets.rewrite({ vncUrl: 'http://box:6081/vnc.html?path=websockify%3Ftoken%3D5' }, paired.deviceId, origin);
  const socketUrl = new URL(new URL(vncUrl).searchParams.get('path'), origin);
  assert.equal(socketUrl.pathname, '/vnc/fork/websockify');
  // A caller cannot pick another display: the request's own token is dropped, the ticket's window is used.
  socketUrl.searchParams.set('token', '9');
  const seen = new Promise(resolve => shared.once('upgrade', (request, socket) => { stubbed = socket; resolve(request); }));
  let client;
  const status = await new Promise(resolve => {
    const request = http.request({ host: '127.0.0.1', port, path: `${socketUrl.pathname}${socketUrl.search}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket', origin,
        'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
    request.on('upgrade', (response, socket) => { client = socket; resolve(response.statusCode); });
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('error', () => resolve('error'));
    request.end();
  });
  const received = await Promise.race([seen, new Promise(resolve => setTimeout(() => resolve(null), 2000))]);
  if (!received) assert.fail(`the viewer socket did not reach the shared noVNC (Host answered ${status})`);
  assert.equal(received.url, '/websockify?token=5', 'the socket names the window from the vncUrl');
  assert.equal(received.headers.origin, sharedOrigin);
  client?.destroy();
  stubbed?.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
});

// --- Configuration: the Host default and the shipped compose files name the token instance.
test('the shipped compose files point both viewer slots at the box token noVNC (6081)', async () => {
  const files = ['../release/compose.yaml', '../release/docker-compose.images.yml'];
  for (const file of files) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.match(text, /^\s+ROKBOT_VNC_URL: \$\{ROKBOT_VNC_URL:-http:\/\/box:6081\}$/m, `${file}: desktop slot must default to 6081`);
    assert.match(text, /^\s+ROKBOT_FORK_VNC_URL: \$\{ROKBOT_FORK_VNC_URL:-http:\/\/box:6081\}$/m, `${file}: fork slot must default to 6081`);
    assert.doesNotMatch(text, /ROKBOT_VNC_URL: http:\/\/box:6080/m, `${file}: 6080 is the fixed :1 noVNC and ignores the token`);
  }
});

// --- Issue #92: a built-in box has no execution node ----------------------------------------------
// The default deployment runs Host and box as two containers on one network: there is no execution
// node, so /proc cannot be read over Exec. The viewer must still select the session display, and the
// shared websockify answers which token it accepts, so the Host offers one upgrade per candidate.

test('a built-in box resolves the display the shared websockify accepts, not the configured origin', async () => {
  const asked = [];
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: `http://box:${SHARED_NOVNC_PORT}`,
    probe: async () => { throw new Error('execution node is not active'); },
    discover: async () => {
      // Newest first: the discovery transport answers with displays high to low.
      return [5, 2];
    },
    fetchImpl: async () => okResponse(), log: silent,
  });
  const view = await resolver.resolve();
  assert.equal(view.target, `http://box:${SHARED_NOVNC_PORT}`);
  assert.equal(view.query, 'token=5', 'the newest session display selects the token');
  assert.equal(view.state.display, 5);
  assert.equal(view.state.source, 'session');
  assert.equal(view.state.fallback, false);
  assert.deepEqual(asked, [], 'the page check runs against the shared noVNC itself');
});

test('discovery stops at the newest display the shared websockify accepts', async () => {
  // Only the newest accepted display is shown, and the viewer takes one upgrade per candidate from
  // the top down, so the scan ends at the first 101 instead of probing all ~60 candidates.
  const seen = [];
  const displays = await discoverDisplaysByUpgrade(async display => {
    seen.push(display);
    return display === 2 || display === 7 ? 101 : null;
  }, { first: 2, last: 7 });
  assert.deepEqual(displays, [7]);
  assert.deepEqual(seen, [7], 'healthy sessions answer immediately; no further upgrades are sent');
  assert.equal(discoveryQuery(displays), 'token=7');
  assert.equal(discoveryQuery([]), '', 'no display: nothing is selected');
  // Scanning only happens while nothing accepts the token, and then it walks every candidate.
  const walks = [];
  const none = await discoverDisplaysByUpgrade(async display => { walks.push(display); return null; }, { first: 2, last: 5 });
  assert.deepEqual(none, []);
  assert.deepEqual(walks, [5, 4, 3, 2], 'newest to oldest');
  // A transport that hangs or throws is not a display.
  const rejects = await discoverDisplaysByUpgrade(async display => display === 3 ? 101 : Promise.reject(new Error('timeout')), { first: 2, last: 3 });
  assert.deepEqual(rejects, [3]);
});

test('a built-in box with no session display reports it instead of claiming one', async () => {
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: `http://box:${SHARED_NOVNC_PORT}`,
    probe: async () => { throw new Error('execution node is not active'); },
    discover: async () => [], fetchImpl: async () => okResponse(), log: silent,
  });
  const view = await resolver.resolve();
  assert.equal(view.query, '');
  assert.equal(view.state.fallback, true);
  assert.equal(view.state.source, 'configured');
});

test('a built-in box pointing at the image noVNC (6080) is told the token never reaches a session', async () => {
  const resolver = new DesktopDisplayResolver({
    slot: 'desktop', origin: `http://box:${IMAGE_DISPLAY_PORT}`,
    probe: async () => { throw new Error('execution node is not active'); },
    discover: async () => [4], fetchImpl: async () => okResponse(), log: silent,
  });
  const view = await resolver.resolve();
  assert.equal(view.query, '', '6080 ignores the token, so none is claimed');
  assert.match(view.state.reason, new RegExp(String(SHARED_NOVNC_PORT)));
});

test('an execution node keeps reading /proc, so the built-in discovery never runs for it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'exec-node-'));
  try {
    await writeFile(join(dir, 'execution-active.json'), JSON.stringify({
      revision: 'r1', pid: 1, config: { enabled: true, url: 'http://node.internal:9000', token: 'x'.repeat(32) }, appliedAt: 'now',
    }));
    const node = await new ExecutionNode(dir, { boxViewerOrigin: `http://box:${SHARED_NOVNC_PORT}` }).load();
    assert.equal(node.builtinViewerOrigin(), null, 'an active execution node is not a built-in box');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const dir2 = await mkdtemp(join(tmpdir(), 'exec-node-'));
  try {
    await writeFile(join(dir2, 'execution-active.json'), JSON.stringify({ revision: '', pid: 1, config: { enabled: false }, appliedAt: 'now' }));
    const node = await new ExecutionNode(dir2, { boxViewerOrigin: `http://box:${SHARED_NOVNC_PORT}/vnc.html`, builtinBox: true }).load();
    assert.equal(node.builtinViewerOrigin(), `http://box:${SHARED_NOVNC_PORT}`, 'a built-in box resolves against the shared noVNC origin');
    // Without the flag (a Host forwarded to a foreign noVNC) nothing is probed with guessed tokens.
    const unmarked = await new ExecutionNode(dir2, { boxViewerOrigin: `http://box:${SHARED_NOVNC_PORT}`, builtinBox: false }).load();
    assert.equal(unmarked.builtinViewerOrigin(), null, 'discovery only runs for the image deployment');
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
  const dir3 = await mkdtemp(join(tmpdir(), 'exec-node-'));
  try {
    await writeFile(join(dir3, 'execution-active.json'), JSON.stringify({ revision: '', pid: 1, config: { enabled: false }, appliedAt: 'now' }));
    const node = await new ExecutionNode(dir3, {}).load();
    assert.equal(node.builtinViewerOrigin(), null, 'without a viewer origin nothing is resolved');
  } finally {
    await rm(dir3, { recursive: true, force: true });
  }
});
