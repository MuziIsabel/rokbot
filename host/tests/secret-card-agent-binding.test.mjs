// Secret / card actions must stay bound to the Bot they came from.
//
// The 2bb5e41 kernel's submitSecret switched the single active session to `agentId` and then
// looked the card up in the active transcript. Card ids are positional (t{turn}s{index}) and
// repeat across Bots, so overlapping submissions from several Bots stored a value under another
// Bot's secret name, or found nothing and returned as if saved. Values here are fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { installAgentBoundCards, installOwnWriteSecretStatus } from '../runtime/agent-bound-cards.mjs';
import { createExtensionStarter } from '../runtime/host-extensions.mjs';
import { loadRecoveredHostCore } from '../runtime/recovered-host-core.mjs';
import { defaultPolicy } from '../runtime/model-policy.mjs';

const HOST_DIR = resolve(import.meta.dirname, '..');
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Deterministic model of the kernel: one global active session + mirror, a slow switch, and the
// kernel's own submitSecret (switch, then look up in the mirror).

function secretCard(id, name) {
  return { kind: 'send-message', id, message: { type: 'secret-request', secretRequest: { target: { kind: 'box-env', name } } } };
}

function fakeHost(transcripts, { switchMs = { A: 15, B: 5, C: 10, D: 1 } } = {}) {
  const stored = [];
  const byId = new Map();
  for (const [id, entries] of Object.entries(transcripts)) {
    const rows = new Map(entries.map((e) => [e.id, { ...e }]));
    byId.set(id, {
      id,
      db: {
        getEntryById: (entryId) => rows.get(entryId) ?? null,
        getTranscriptEntries: () => [...rows.values()],
        updateTranscriptEntry(entryId, apply) {
          const prev = rows.get(entryId);
          if (!prev) return null;
          const next = apply(prev);
          rows.set(entryId, next);
          return next;
        },
      },
    });
  }
  const sessions = {
    activeSession: null,
    inMemoryTranscriptAgentId: null,
    liveSessions: byId,
    async ensureActionTarget(agentId) {
      if (agentId == null || this.activeSession?.id === agentId) return;
      await this.activateSession(agentId);
      await tick(20); // switchAgent still awaits announceActivation after the mirror is swapped
    },
    async activateSession(agentId) {
      await tick(switchMs[agentId] ?? 1);
      this.activeSession = byId.get(agentId);
      this.inMemoryTranscriptAgentId = agentId;
    },
    async leaseBackgroundSession(agentId) {
      return { session: byId.get(agentId), [Symbol.dispose]() {} };
    },
  };
  const mirrorFind = (entryId) => sessions.activeSession?.db.getEntryById(entryId);
  const tm = {
    sessions,
    hostLog: () => {},
    roster: { emit() {} },
    trayErrors: { pushError() {} },
    widgetResponses: {
      async routeSecret(agentId, target) {
        await tick(3);
        stored.push({ agentId, name: target.name });
        return true;
      },
      // Shape of the 2bb5e41 WidgetResponses.submitSecret.
      async submitSecret(entryId, value, agentId) {
        await sessions.ensureActionTarget(agentId);
        const session = sessions.activeSession;
        const entry = mirrorFind(entryId);
        if (entry == null || entry.message.type !== 'secret-request' || entry.secretProvided === true) return;
        await this.routeSecret(session.id, entry.message.secretRequest.target, value);
        session.db.updateTranscriptEntry(entryId, (e) => ({ ...e, secretProvided: true }));
      },
    },
  };
  return { tm, stored, session: (id) => byId.get(id) };
}

const threeBots = () => ({
  A: [secretCard('t0s0', 'PW_A')],
  B: [secretCard('t0s0', 'PW_B')],
  C: [secretCard('t0s0', 'PW_C')],
  D: [{ kind: 'send-message', id: 't0s0', message: { type: 'text', content: 'hi' } }],
});

test('model check: the unbound kernel submitSecret misroutes overlapping submissions', async () => {
  const { tm, stored } = fakeHost(threeBots());
  await tm.sessions.ensureActionTarget('D');
  await Promise.all(['A', 'B', 'C'].map((id, i) => tm.widgetResponses.submitSecret('t0s0', `test-pw-${i + 1}`, id)));
  const names = stored.map((s) => s.name).sort();
  assert.notDeepEqual(names, ['PW_A', 'PW_B', 'PW_C'], 'the model must reproduce the race it guards against');
});

test('3 Bots submitting same-id secret cards concurrently: each key lands under its own Bot, none lost', async () => {
  const { tm, stored, session } = fakeHost(threeBots());
  assert.equal(installAgentBoundCards(tm), true);
  await tm.sessions.ensureActionTarget('D'); // the client has another Bot open
  await Promise.all(['A', 'B', 'C'].map((id, i) => tm.widgetResponses.submitSecret('t0s0', `test-pw-${i + 1}`, id)));
  assert.deepEqual(stored.map((s) => `${s.agentId}:${s.name}`).sort(), ['A:PW_A', 'B:PW_B', 'C:PW_C']);
  for (const id of ['A', 'B', 'C']) {
    assert.equal(session(id).db.getEntryById('t0s0').secretProvided, true, `${id}'s own card is stamped`);
  }
  assert.equal(session('D').db.getEntryById('t0s0').secretProvided, undefined, 'the other Bot\'s same-id entry is untouched');
});

test('a secret card id that exists only in another Bot is rejected, not saved', async () => {
  const { tm, stored, session } = fakeHost(threeBots());
  installAgentBoundCards(tm);
  await assert.rejects(tm.widgetResponses.submitSecret('t0s0', 'test-pw-9', 'D'), /not in this Bot/);
  await assert.rejects(tm.widgetResponses.submitSecret('t5s0', 'test-pw-9', 'A'), /not in this Bot/);
  assert.deepEqual(stored, []);
  assert.equal(session('A').db.getEntryById('t0s0').secretProvided, undefined);
});

test('single Bot, sequential use: unchanged', async () => {
  const { tm, stored, session } = fakeHost({ A: [secretCard('t0s0', 'PW_A'), secretCard('t1s0', 'PW_A2')] });
  installAgentBoundCards(tm);
  await tm.widgetResponses.submitSecret('t0s0', 'test-pw-1', 'A');
  await tm.widgetResponses.submitSecret('t1s0', 'test-pw-2', 'A');
  await tm.widgetResponses.submitSecret('t1s0', 'test-pw-3', 'A'); // already answered: no second write
  assert.deepEqual(stored, [{ agentId: 'A', name: 'PW_A' }, { agentId: 'A', name: 'PW_A2' }]);
  assert.equal(session('A').db.getEntryById('t1s0').secretProvided, true);
  assert.equal(tm.sessions.activeSession.id, 'A');
});

test('widget answers for another Bot\'s card id are rejected under concurrent switches', async () => {
  const { tm, session } = fakeHost({
    A: [{ kind: 'send-message', id: 't0s0', message: { type: 'widget' } }],
    B: [{ kind: 'send-message', id: 't1s0', message: { type: 'text' } }],
  });
  const seen = [];
  tm.widgetResponses.respondToWidget = async (entryId, value, agentId) => {
    // Like the kernel: reads the mirror right after its own ensureActionTarget.
    await tm.sessions.ensureActionTarget(agentId);
    seen.push({ agentId, active: tm.sessions.activeSession.id, found: tm.sessions.activeSession.db.getEntryById(entryId) != null });
    return { accepted: true };
  };
  installAgentBoundCards(tm);
  const [a, b] = await Promise.all([
    tm.widgetResponses.respondToWidget('t0s0', 'yes', 'A'),
    tm.widgetResponses.respondToWidget('t0s0', 'yes', 'B'),
  ]);
  assert.deepEqual(a, { accepted: true });
  assert.deepEqual(b, { accepted: false }, 'B has no card t0s0');
  assert.deepEqual(seen, [{ agentId: 'A', active: 'A', found: true }]);
  assert.ok(session('A'));
});

test('box secret status: an overlapped write that reached the box is not reported as failed', async () => {
  // Generations as in BoxSecretsApplier: each write bumps desired; the box applies in order.
  let desired = 0;
  let applied = 0;
  const keys = new Set();
  const status = () => ({ isApplied: applied === desired, cardKeys: [...keys].sort() });
  const api = {
    async setSecret({ name }) {
      keys.add(name);
      const mine = ++desired;
      await tick(5);
      applied = mine; // own generation applied
      return status(); // ...but compared with the newest desired generation
    },
    async waitUntilApplied() {
      while (applied < desired) await tick(1);
      return status();
    },
  };
  installOwnWriteSecretStatus(api);
  const [first, second] = await Promise.all([api.setSecret({ name: 'PW_A' }), api.setSecret({ name: 'PW_B' })]);
  assert.equal(first.isApplied, true);
  assert.equal(second.isApplied, true);
});

// ---------------------------------------------------------------------------------------------
// The same through the real 2bb5e41 kernel (needs ROKBOT_TEST_HOST_SEED or ROKBOT_TEST_HOST_ARCHIVE).

const configuredSeed = process.env.ROKBOT_TEST_HOST_SEED || process.env.PROKBOT_TEST_HOST_SEED;
const configuredArchive = process.env.ROKBOT_TEST_HOST_ARCHIVE || process.env.PROKBOT_TEST_HOST_ARCHIVE;

async function materializeSeed(stateDir) {
  let seedDir = configuredSeed;
  if (!seedDir) {
    const matOut = join(stateDir, 'materialized');
    const res = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      [join(HOST_DIR, 'release/patch-host.py'), '--archive', configuredArchive, '--output', matOut],
      { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    seedDir = join(matOut, 'seed');
  }
  const workSeed = join(stateDir, 'seed');
  await cp(seedDir, workSeed, { recursive: true });
  const reliableDir = join(workSeed, 'reliable-core', 'v1');
  await cp(join(workSeed, 'release-reliability'), reliableDir, { recursive: true });
  await cp(join(workSeed, 'release-reliability/host-library-reliable.cjs'), join(workSeed, 'host-library-reliable.cjs'));
  await cp(join(workSeed, 'release-reliability/sand-eval-library-reliable.cjs'), join(workSeed, 'sand-eval-library-reliable.cjs'));
  return { workSeed, reliableDir };
}

const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));
const closeServer = (server) => new Promise((done) => { server.closeAllConnections?.(); server.close(done); });

function sse(res, delta) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function bootHost(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'rokbot-secret-binding-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const { workSeed, reliableDir } = await materializeSeed(stateDir);
  const tokenFile = join(stateDir, 'internal-host-token');
  await writeFile(tokenFile, '0123456789abcdef0123456789abcdef0123456789abcdef\n', { mode: 0o600 });
  let call = 0;
  const modelServer = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const last = JSON.parse(Buffer.concat(chunks).toString('utf8')).messages?.at(-1);
      const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
      const asked = last?.role === 'user' && text.match(/ask secret ([A-Z0-9_]+)/);
      if (asked) {
        call += 1;
        sse(res, { tool_calls: [{ index: 0, id: `call_secret_${call}`, type: 'function', function: { name: 'SendToUser', arguments: JSON.stringify({ type: 'secret-request', secret: { label: `Password ${asked[1]}`, name: asked[1] } }) } }] });
      } else {
        sse(res, { content: 'ok' });
      }
      return;
    }
    if (req.url === '/internal/connectors/runtime') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revision: 0, config: { mcpServers: {} }, display: { servers: [] } }));
      return;
    }
    res.writeHead(req.url?.startsWith('/internal/') ? 200 : 404, { 'content-type': 'application/json' });
    res.end('null');
  });
  const modelBase = await listen(modelServer);
  t.after(() => closeServer(modelServer));
  const execServer = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if ((req.headers['content-type'] || '').includes('application/connect+proto')) {
      res.writeHead(200, { 'content-type': 'application/connect+proto' });
      res.end(Buffer.from([2, 0, 0, 0, 2, 0x7b, 0x7d]));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }
  });
  const execBase = await listen(execServer);
  t.after(() => closeServer(execServer));
  const dataRoot = join(stateDir, 'host-data');
  const envOverrides = {
    ROKBOT_RUNTIME_DIR: join(HOST_DIR, 'runtime'), ROKBOT_STATE_DIR: stateDir, ROKBOT_DATA_DIR: stateDir,
    ROKBOT_INTERNAL_HOST_TOKEN_FILE: tokenFile, ROKBOT_NOTIFICATION_URL: modelBase,
    ROKBOT_CONNECTORS_URL: `${modelBase}/internal/connectors`, ROKBOT_SHARING_URL: `${modelBase}/internal/sharing`,
    ROKBOT_EXECUTION_URL: execBase, ROKBOT_BOX_TOKEN: 'test-box-token', ROKBOT_REMOTE_BOX_DESKTOP: undefined,
    ROKBOT_MODEL_ENV: undefined, SAND_DATA_ROOT: dataRoot, SAND_BACKEND_URL: 'http://127.0.0.1:9',
    SAND_DISABLE_TELEMETRY: '1', SAND_DISABLE_ANALYTICS: '1', SAND_HOST_IN_BOX: '1', SAND_PACKAGED: '1',
    SAND_BOX_MAX_WINDOWS: '1',
  };
  const prevEnv = new Map();
  for (const [k, v] of Object.entries(envOverrides)) {
    prevEnv.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => { for (const [k, v] of prevEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const library = createRequire(import.meta.url)(join(workSeed, 'host-library-reliable.cjs'));
  await loadRecoveredHostCore(library, reliableDir);
  const modelConfig = {
    apiFormat: 'openai', baseUrl: `${modelBase}/v1`, apiKey: 'test-key', model: 'gpt-4o-mini',
    policy: defaultPolicy('gpt-4o-mini'), usageDirectory: join(stateDir, 'usage'), routingDirectory: join(stateDir, 'routing'),
  };
  const host = new library.SandHost({ environment: library.readSandHostEnvironment(process.env), startExtensions: createExtensionStarter(library, modelConfig) });
  await host.start();
  t.after(() => host.dispose());
  // No real box here: applying the environment succeeds after a short, varying delay.
  const box = host.hostExtensions.api('forever-box').box;
  let applies = 0;
  box.applyEnvironment = async () => { applies += 1; await tick(10 + (applies % 3) * 15); };
  return { host, api: host.getApi(), dataRoot };
}

const transcriptOf = async (api, id) => {
  const t = await api.getAgentTranscript({ id });
  return Array.isArray(t) ? t : (t?.entries ?? t?.transcript ?? []);
};
const savedCard = async (dataRoot) => JSON.parse(await readFile(join(dataRoot, 'box-secrets.json'), 'utf8')).card ?? {};

if (configuredSeed || configuredArchive) {
  test('real 2bb5e41 host: 3 Bots submit same-id secret cards at once; each saves under its own name', async (t) => {
    const { host, api, dataRoot } = await bootHost(t);
    const bots = {};
    for (const n of ['A', 'B', 'C', 'D']) bots[n] = (await api.createAgent({ name: `Secret Bot ${n}`, description: 'asks for a secret' })).agent.id;
    const cards = {};
    for (const n of ['A', 'B', 'C']) {
      await api.sendPrompt({ agentId: bots[n], prompt: `please ask secret PW_${n}`, clientNonce: `ask-${n}` });
      await host.transcript.runLifecycle.drainExclusiveRuns(bots[n]);
      cards[n] = (await transcriptOf(api, bots[n])).find((e) => e?.message?.type === 'secret-request');
      assert.ok(cards[n], `Bot ${n} shows a secret card`);
    }
    await api.sendPrompt({ agentId: bots.D, prompt: 'hello', clientNonce: 'hello-D' });
    await host.transcript.runLifecycle.drainExclusiveRuns(bots.D);
    assert.equal(cards.A.id, cards.B.id, 'card ids repeat across Bots (the collision this guards)');
    assert.equal(cards.B.id, cards.C.id);

    await api.openAgent({ id: bots.D }); // the client is looking at another Bot
    await Promise.all(['A', 'B', 'C'].map((n, i) => api.submitSecret({ agentId: bots[n], entryId: cards[n].id, value: `test-pw-${i + 1}` })));

    const card = await savedCard(dataRoot);
    assert.deepEqual(Object.keys(card).sort(), ['PW_A', 'PW_B', 'PW_C']);
    assert.ok(card.PW_A === 'test-pw-1' && card.PW_B === 'test-pw-2' && card.PW_C === 'test-pw-3', 'each value is under its own Bot\'s name');
    for (const n of ['A', 'B', 'C']) {
      const entries = await host.transcript.sessionStore.getAgentTranscriptEntries(bots[n]);
      assert.equal(entries.find((e) => e.id === cards[n].id)?.secretProvided, true, `Bot ${n}'s own card is stamped`);
    }

    // D has no secret card with that id (its entry with the same id is a plain reply).
    await assert.rejects(api.submitSecret({ agentId: bots.D, entryId: cards.A.id, value: 'test-pw-9' }));
    assert.deepEqual(Object.keys(await savedCard(dataRoot)).sort(), ['PW_A', 'PW_B', 'PW_C'], 'nothing new is saved');
  });
}
