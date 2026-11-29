import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Auth } from "../server/auth.mjs";
import { Library } from "../server/library.mjs";
import { Profile } from "../server/profile.mjs";
import { passwordHash } from "../server/security.mjs";
import {
  PRIMARY_USER_ID,
  TenantStore,
  readAgentOwnerSync,
  resolveUserMemoryDirSync,
  safeTenantSubpath,
} from "../server/tenants.mjs";
import { createLocalUserMemoryStore } from "../runtime/local-state-tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SERVER_DEPS = existsSync(join(HERE, "../server/node_modules/ws"));

const AGENT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AGENT_UNKNOWN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CANVAS_A = "11111111-1111-4111-8111-111111111111";
const CANVAS_B = "22222222-2222-4222-8222-222222222222";
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("TenantStore migrates legacy single-user data idempotently and supports lossless rollback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rokbot-tenant-migrate-"));
  const hostDataDir = join(dir, "host-data");
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Seed legacy single-user data before multi-tenant upgrade.
  await mkdir(join(hostDataDir, "agents", AGENT_A), { recursive: true });
  await writeFile(join(hostDataDir, "agents", AGENT_A, "store.db"), "legacy-db");
  await mkdir(join(hostDataDir, "user-memory", "log"), { recursive: true });
  await writeFile(join(hostDataDir, "user-memory", "profile.md"), "# Legacy Memory\nLikes tea.");
  await writeFile(join(hostDataDir, "user-memory", "log", "2026-11.md"), "- entry 1\n");

  const legacyLib = await new Library(dir).load();
  await legacyLib.upload({
    agentId: AGENT_A,
    fileName: "handbook.txt",
    contentType: "text/plain",
    base64: Buffer.from("legacy-library-content").toString("base64"),
  });

  const legacyProfile = await new Profile(dir).load();
  await legacyProfile.save({ displayName: "Legacy Admin", hostName: "MyHost", avatarDataUrl: null }, { allowHostName: true });

  const legacyAuth = await new Auth(dir).load();
  await legacyAuth.setup(legacyAuth.setupKey, "legacy-admin-pw-123");

  // Upgrade load: Auth reconciles primary user, TenantStore migrates files & owners.
  const upgradedAuth = await new Auth(dir).load();
  assert.equal(upgradedAuth.users().length, 1);
  assert.equal(upgradedAuth.users()[0].id, PRIMARY_USER_ID);
  assert.equal(upgradedAuth.users()[0].role, "admin");
  // Old password still logs in without username.
  const adminToken = await upgradedAuth.login("legacy-admin-pw-123");
  assert.equal(upgradedAuth.sessionInfo(adminToken)?.userId, PRIMARY_USER_ID);

  const tenants = await new TenantStore(dir, { hostDataDir }).load();
  assert.equal(tenants.ownerOf(AGENT_A), PRIMARY_USER_ID);
  assert.equal(tenants.canAccessAgent(PRIMARY_USER_ID, AGENT_A), true);
  assert.equal(tenants.canAccessAgent("u_someoneelse", AGENT_A), false);

  assert.equal(
    await readFile(join(hostDataDir, "tenants", PRIMARY_USER_ID, "user-memory", "profile.md"), "utf8"),
    "# Legacy Memory\nLikes tea.",
  );
  assert.equal(
    await readFile(join(hostDataDir, "tenants", PRIMARY_USER_ID, "user-memory", "log", "2026-11.md"), "utf8"),
    "- entry 1\n",
  );
  const migratedLib = await legacyLib.forUser(PRIMARY_USER_ID);
  const content = await migratedLib.content({ agentId: AGENT_A, name: "handbook.txt" });
  assert.equal(content.bytes.toString("utf8"), "legacy-library-content");

  // Idempotent second load does not overwrite post-migration writes.
  await writeFile(join(hostDataDir, "tenants", PRIMARY_USER_ID, "user-memory", "profile.md"), "# Updated Memory");
  const tenants2 = await new TenantStore(dir, { hostDataDir }).load();
  assert.equal(
    await readFile(join(tenants2.userMemoryDir(PRIMARY_USER_ID), "profile.md"), "utf8"),
    "# Updated Memory",
  );

  // Rollback merges post-migration changes back to legacy paths without data loss.
  await migratedLib.upload({
    agentId: AGENT_A,
    fileName: "post-upgrade.txt",
    contentType: "text/plain",
    base64: Buffer.from("new-after-upgrade").toString("base64"),
  });
  const rollback = await tenants2.rollbackMigration();
  assert.equal(rollback.status, "rolled_back");
  assert.equal(await readFile(join(hostDataDir, "user-memory", "profile.md"), "utf8"), "# Updated Memory");
  const rolledLib = await new Library(dir).load();
  assert.equal((await rolledLib.content({ agentId: AGENT_A, name: "post-upgrade.txt" })).bytes.toString("utf8"), "new-after-upgrade");
});

test("safeTenantSubpath rejects path traversal and Auth keeps CLI admin reset in sync", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rokbot-tenant-paths-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(() => safeTenantSubpath(dir, "../escape"), (e) => e.status === 400);
  assert.throws(() => safeTenantSubpath(dir, "alice", "..", "..", "etc"), (e) => e.status === 403);
  assert.throws(() => safeTenantSubpath(dir, "alice", "/etc/passwd"), (e) => e.status === 403);

  const auth = await new Auth(dir).load();
  await auth.setup(auth.setupKey, "initial-pw-123");
  // Simulate `rokbot admin --reset` writing top-level state.admin directly.
  await auth.store.mutate(async (state) => {
    state.admin = await passwordHash("cli-reset-pw-456");
    state.sessions = [];
  });
  const reloaded = await new Auth(dir).load();
  const tok = await reloaded.login("cli-reset-pw-456");
  assert.equal(reloaded.sessionInfo(tok)?.userId, PRIMARY_USER_ID);
  await assert.rejects(() => reloaded.login("initial-pw-123"), (e) => e.status === 401);
});

test("Auth enforces cross-user device slot isolation and disables/deletes users cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rokbot-tenant-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auth = await new Auth(dir).load();
  await auth.setup(auth.setupKey, "admin-pass-123");
  const alice = await auth.createUser({ username: "alice", password: "alice-pass-123", displayName: "Alice", role: "member" });
  const bob = await auth.createUser({ username: "bob", password: "bob-pass-123", displayName: "Bob", role: "member" });

  const alicePair = await auth.createPairing({ userId: alice.id });
  const devA = await auth.pair({
    pairingKey: alicePair.pairingKey,
    deviceName: "Shared Mac",
    platform: "desktop",
    clientDeviceId: "desktop-shared-hw-1",
  });
  assert.equal(devA.userId, alice.id);
  assert.ok(auth.authenticate(devA.token));

  // Re-pairing the same physical clientDeviceId for Bob must NEVER reuse Alice's slot and must revoke Alice's token.
  const bobPair = await auth.createPairing({ userId: bob.id });
  const devB = await auth.pair({
    pairingKey: bobPair.pairingKey,
    deviceName: "Shared Mac",
    platform: "desktop",
    clientDeviceId: "desktop-shared-hw-1",
  });
  assert.equal(devB.userId, bob.id);
  assert.notEqual(devB.deviceId, devA.deviceId);
  assert.ok(devB.revokedDuplicateIds.includes(devA.deviceId));
  assert.equal(auth.authenticate(devA.token), null);
  assert.equal(auth.authenticate(devB.token)?.userId, bob.id);

  // Disabling Bob immediately invalidates his session and device token.
  const bobSession = await auth.login("bob-pass-123", { username: "bob" });
  assert.ok(auth.sessionInfo(bobSession));
  await auth.updateUser(bob.id, { disabled: true });
  assert.equal(auth.sessionInfo(bobSession), null);
  assert.equal(auth.authenticate(devB.token), null);
});

test("Runtime user-memory store physically isolates memory per Bot owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rokbot-tenant-runtime-mem-"));
  const hostDataDir = join(dir, "host-data");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tenants = await new TenantStore(dir, { hostDataDir }).load();
  await tenants.assignAgentOwner(AGENT_A, PRIMARY_USER_ID);
  await tenants.assignAgentOwner(AGENT_B, "u_alice");

  assert.equal(readAgentOwnerSync(hostDataDir, AGENT_A), PRIMARY_USER_ID);
  assert.equal(readAgentOwnerSync(hostDataDir, AGENT_B), "u_alice");
  assert.equal(
    resolveUserMemoryDirSync(hostDataDir, AGENT_A),
    join(hostDataDir, "tenants", PRIMARY_USER_ID, "user-memory"),
  );
  assert.equal(
    resolveUserMemoryDirSync(hostDataDir, AGENT_B),
    join(hostDataDir, "tenants", "u_alice", "user-memory"),
  );

  // Fake MemoryFolderView matching SandHost runtime contract.
  class FakeMemoryView {
    constructor(dirPath, readFiles, writeFileFn) {
      this.dirPath = dirPath;
      this.readFiles = readFiles;
      this.writeFile = writeFileFn;
    }
    facts() { return []; }
    recall() {
      const { profile } = this.readFiles();
      return { profile: profile ? [{ content: profile }] : [], recent: [] };
    }
    listMemories() { return this.recall().profile; }
    addMemory(content) { this.writeFile(join(this.dirPath, "profile.md"), content); }
    removeMemoryByContent() {}
    getLocation() { return this.dirPath; }
  }

  const fakeLib = { MemoryFolderView: FakeMemoryView };
  const storeA = createLocalUserMemoryStore(fakeLib, hostDataDir, { agentId: AGENT_A });
  const storeB = createLocalUserMemoryStore(fakeLib, hostDataDir, { agentId: AGENT_B });
  storeA.addMemory("Admin secret memory");
  storeB.addMemory("Alice secret memory");

  assert.deepEqual(storeA.recall().profile.map((r) => r.content), ["Admin secret memory"]);
  assert.deepEqual(storeB.recall().profile.map((r) => r.content), ["Alice secret memory"]);
  assert.notEqual(storeA.getLocation(), storeB.getLocation());
});

test("HTTP server enforces multi-tenant isolation, read-only host config inheritance, IDOR 404s, and path traversal blocks", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-e2e-"));
  const hostDataDir = join(dataDir, "host-data");

  // In-memory mock sand-host core tracking agents, transcripts, automations, attachments, and SSE clients.
  const coreAgents = new Map([
    [AGENT_A, { id: AGENT_A, name: "Admin Bot", isRunning: false, isGroup: false }],
  ]);
  const coreAutomations = new Map([
    [AGENT_A, [{ id: "auto-a-1", name: "Admin Daily", isEnabled: true, trigger: { type: "webhook" } }]],
    [AGENT_B, [{ id: "auto-b-1", name: "Bob Daily", isEnabled: true, trigger: { type: "webhook" } }]],
  ]);
  const sseClients = new Set();
  let createCounter = 0;

  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": ok\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.writeHead(200, { "content-type": "application/json" });
    if (urlPath === "/api/listAgents") {
      return res.end(JSON.stringify([...coreAgents.values()]));
    }
    if (urlPath === "/api/createAgent") {
      const id = createCounter++ === 0 ? AGENT_B : AGENT_C;
      const agent = { id, name: body.name || `Bot ${id.slice(0, 4)}`, isRunning: false, isGroup: false };
      coreAgents.set(id, agent);
      return res.end(JSON.stringify(agent));
    }
    if (urlPath === "/api/deleteAgents") {
      for (const id of body.ids ?? []) coreAgents.delete(id);
      return res.end(JSON.stringify({ deletedIds: body.ids ?? [] }));
    }
    if (urlPath === "/api/getAgentTranscriptWindow") {
      return res.end(JSON.stringify({
        entries: [{ id: "e1", role: "user", text: `secret-transcript-for-${body.id}`, timestampMs: Date.now() }],
      }));
    }
    if (urlPath === "/api/getAgentAutomations") {
      return res.end(JSON.stringify(coreAutomations.get(body.id) ?? []));
    }
    if (urlPath === "/api/searchAgents" || urlPath === "/api/searchMedia") {
      return res.end(JSON.stringify({
        matches: [
          { agentId: AGENT_A, snippet: "admin hit" },
          { agentId: AGENT_B, snippet: "bob hit" },
          { agentId: AGENT_C, snippet: "carol hit" },
        ],
        coverage: { kind: "complete" },
      }));
    }
    if (urlPath === "/api/uploadAttachmentChunk") {
      return res.end(JSON.stringify({ committedPath: `/data/agents/${body.agentId}/attachments/${body.filename}` }));
    }
    if (urlPath === "/api/sendPrompt" || urlPath === "/api/updateAgent" || urlPath === "/api/runAgentAutomationNow") {
      return res.end(JSON.stringify({ accepted: true, ok: true }));
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  // Pre-seed attachments & canvases & usage ledger before starting server.
  await mkdir(join(hostDataDir, "agents", AGENT_A, "attachments"), { recursive: true });
  await mkdir(join(hostDataDir, "agents", AGENT_B, "attachments"), { recursive: true });
  await writeFile(join(hostDataDir, "agents", AGENT_A, "attachments", "secret-a.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
  await writeFile(join(hostDataDir, "agents", AGENT_B, "attachments", "secret-b.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
  await mkdir(join(dataDir, "canvases", CANVAS_A), { recursive: true });
  await writeFile(join(dataDir, "canvases", CANVAS_A, "meta.json"), JSON.stringify({
    id: CANVAS_A, agentId: AGENT_A, title: "Admin Canvas", visibility: "private", updatedAtMs: Date.now(), version: 1,
  }));
  await writeFile(join(dataDir, "canvases", CANVAS_A, "bundle.js"), "document.body.textContent='A';");
  await mkdir(join(dataDir, "canvases", CANVAS_B), { recursive: true });
  await writeFile(join(dataDir, "canvases", CANVAS_B, "meta.json"), JSON.stringify({
    id: CANVAS_B, agentId: AGENT_B, title: "Bob Canvas", visibility: "private", updatedAtMs: Date.now(), version: 1,
  }));
  await writeFile(join(dataDir, "canvases", CANVAS_B, "bundle.js"), "document.body.textContent='B';");

  const todayStr = new Date().toISOString().slice(0, 10);
  await mkdir(join(dataDir, "usage"), { recursive: true });
  await writeFile(
    join(dataDir, "usage", `${todayStr}.jsonl`),
    [
      JSON.stringify({ id: "u1", at: new Date().toISOString(), model: "gpt-test", agentId: AGENT_A, input: 100, output: 50, total: 150, status: "ok" }),
      JSON.stringify({ id: "u2", at: new Date().toISOString(), model: "gpt-test", agentId: AGENT_B, input: 10, output: 5, total: 15, status: "ok" }),
    ].join("\n") + "\n",
  );

  const server = await createSelfHostServer({
    dataDir,
    hostDataDir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    for (const res of sseClients) res.destroy();
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  // Helper to call admin APIs with CSRF + Cookie.
  const adminCall = async (path, { method = "GET", cookie = "", body } = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method !== "GET" ? { "content-type": "application/json", "x-rokbot-csrf": "1", origin } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
  };
  const cookieFrom = (res) => res.headers.get("set-cookie")?.split(";")[0] ?? "";

  // 1. Setup primary admin, login, and create two member users (Bob & Carol).
  const setupRes = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setupRes.status, 200);
  const adminCookie = cookieFrom(setupRes);

  const createBob = await adminCall("/admin/api/users", {
    method: "POST",
    cookie: adminCookie,
    body: { username: "bob", displayName: "Bob", password: "bob-password-123", role: "member" },
  });
  assert.equal(createBob.status, 201);
  const bobUser = createBob.json.user;

  const createCarol = await adminCall("/admin/api/users", {
    method: "POST",
    cookie: adminCookie,
    body: { username: "carol", displayName: "Carol", password: "carol-password-123", role: "member" },
  });
  assert.equal(createCarol.status, 201);
  const carolUser = createCarol.json.user;

  // Login as Bob on console.
  const bobLoginRes = await fetch(`${origin}/admin/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ username: "bob", password: "bob-password-123" }),
  });
  assert.equal(bobLoginRes.status, 200);
  const bobCookie = cookieFrom(bobLoginRes);

  // Pair devices for Admin, Bob, Carol.
  const pairForUser = async (userId, name) => {
    const pk = await adminCall("/admin/api/pairing-keys", {
      method: "POST",
      cookie: adminCookie,
      body: { userId },
    });
    assert.equal(pk.status, 201);
    const pRes = await fetch(`${origin}/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingKey: pk.json.pairingKey, deviceName: name, platform: "desktop" }),
    });
    assert.equal(pRes.status, 201);
    return pRes.json();
  };
  const adminDev = await pairForUser(PRIMARY_USER_ID, "Admin Mac");
  const bobDev = await pairForUser(bobUser.id, "Bob Mac");
  const carolDev = await pairForUser(carolUser.id, "Carol Mac");

  const devCall = async (path, token, { method = "POST", body } = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined || method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null), text: null };
  };

  // Bob and Carol create their own Bots via /api/createAgent.
  const bobBotRes = await devCall("/api/createAgent", bobDev.token, { body: { name: "Bob Bot" } });
  assert.equal(bobBotRes.status, 200);
  assert.equal(bobBotRes.json.id, AGENT_B);

  const carolBotRes = await devCall("/api/createAgent", carolDev.token, { body: { name: "Carol Bot" } });
  assert.equal(carolBotRes.status, 200);
  assert.equal(carolBotRes.json.id, AGENT_C);

  // 2. Verify listAgents isolation: each user only sees their own Bot.
  const adminList = await devCall("/api/listAgents", adminDev.token, { body: {} });
  assert.deepEqual(adminList.json.map((a) => a.id), [AGENT_A]);
  const bobList = await devCall("/api/listAgents", bobDev.token, { body: {} });
  assert.deepEqual(bobList.json.map((a) => a.id), [AGENT_B]);
  const carolList = await devCall("/api/listAgents", carolDev.token, { body: {} });
  assert.deepEqual(carolList.json.map((a) => a.id), [AGENT_C]);

  // 3. Verify Host-level config read-only inheritance (both admin API and device API).
  const bobModelGet = await adminCall("/admin/api/model", { cookie: bobCookie });
  assert.equal(bobModelGet.status, 200);
  assert.equal(bobModelGet.json.readOnly, true);
  assert.equal(bobModelGet.json.inheritedFrom, "host-admin");

  for (const [method, path, body] of [
    ["PUT", "/admin/api/model", { defaultRoute: null }],
    ["PUT", "/admin/api/model/policy", { allowGuestModelConfig: true }],
    ["PUT", "/admin/api/notification-settings", { frequency: "task-complete" }],
    ["PUT", "/admin/api/push", { ntfyServer: "https://ntfy.sh" }],
    ["POST", "/admin/api/webhooks", { name: "evil", agentId: AGENT_B, prompt: "hi" }],
    ["PUT", "/admin/api/harness", { dreaming: false }],
    ["PUT", "/admin/api/voice", { enabled: true }],
    ["PUT", "/admin/api/speech", { provider: "openai" }],
    ["PUT", "/admin/api/media", {}],
    ["PUT", "/admin/api/web-services", {}],
    ["GET", "/admin/api/users", undefined],
    ["POST", "/admin/api/users", { username: "evil", password: "password-123" }],
    ["GET", "/admin/api/network", undefined],
    ["GET", "/admin/api/execution", undefined],
    ["GET", "/admin/api/federation", undefined],
    ["GET", "/admin/api/updates", undefined],
    ["PUT", "/admin/api/profile", { displayName: "Bob", hostName: "HijackedHost", avatarDataUrl: null }],
  ]) {
    const r = await adminCall(path, { method, cookie: bobCookie, body });
    assert.equal(r.status, 403, `Expected 403 for member on ${method} ${path}, got ${r.status}`);
  }

  // Member CAN update own displayName without affecting Admin profile.
  const bobProfilePut = await adminCall("/admin/api/profile", {
    method: "PUT",
    cookie: bobCookie,
    body: { displayName: "Bob Personal", avatarDataUrl: null },
  });
  assert.equal(bobProfilePut.status, 200);
  assert.equal((await adminCall("/admin/api/profile", { cookie: adminCookie })).json.displayName, "本地工作区");
  assert.equal((await devCall("/local/profile", bobDev.token, { method: "GET" })).json.displayName, "Bob Personal");

  // Device-level Host config locks for member.
  const bobLocalStatus = await devCall("/local/status", bobDev.token, { method: "GET" });
  assert.equal(bobLocalStatus.status, 200);
  assert.equal(bobLocalStatus.json.canConfigureModel, false);
  assert.equal((await devCall("/local/model", bobDev.token, { method: "GET" })).status, 403);
  assert.equal((await devCall("/local/model", bobDev.token, { method: "PUT", body: {} })).status, 403);
  assert.equal((await devCall("/api/setHostSettings", bobDev.token, { body: {} })).status, 403);
  assert.equal((await devCall("/api/installMcpEntry", bobDev.token, { body: {} })).status, 403);

  // 4. Verify cross-user IDOR isolation and non-leakage of existence (same 404 for others vs unknown).
  for (const targetId of [AGENT_A, AGENT_C, AGENT_UNKNOWN]) {
    const tr = await devCall("/api/getAgentTranscriptWindow", bobDev.token, { body: { id: targetId } });
    assert.equal(tr.status, 404);
    assert.equal(tr.json.error, "Bot 不存在");

    const promptRes = await devCall("/api/sendPrompt", bobDev.token, { body: { agentId: targetId, prompt: "steal" } });
    assert.equal(promptRes.status, 404);
    assert.equal(promptRes.json.error, "Bot 不存在");

    const autoRes = await devCall("/api/getAgentAutomations", bobDev.token, { body: { id: targetId } });
    assert.equal(autoRes.status, 404);

    const delRes = await devCall("/api/deleteAgents", bobDev.token, { body: { ids: [targetId] } });
    assert.equal(delRes.status, 404);

    const dupRes = await devCall("/api/duplicateAgent", bobDev.token, { body: { id: targetId } });
    assert.equal(dupRes.status, 404);

    const searchConv = await devCall("/api/searchConversation", bobDev.token, { body: { agentId: targetId, query: "secret" } });
    assert.equal(searchConv.status, 404);

    const libGet = await devCall(`/local/files?agentId=${targetId}`, bobDev.token, { method: "GET" });
    assert.equal(libGet.status, 404);

    const sumRes = await adminCall(`/admin/api/agents/${targetId}/summarize`, { method: "POST", cookie: bobCookie, body: {} });
    assert.equal(sumRes.status, 404);
  }

  // Own Bot library works & is isolated from others.
  assert.equal(
    (await devCall("/local/files", bobDev.token, {
      method: "POST",
      body: { agentId: AGENT_B, fileName: "bob-note.txt", contentType: "text/plain", base64: Buffer.from("bob-only").toString("base64") },
    })).status,
    200,
  );
  assert.equal((await devCall(`/local/files?agentId=${AGENT_B}`, carolDev.token, { method: "GET" })).status, 404);
  assert.equal((await devCall(`/local/files/content?agentId=${AGENT_B}&name=bob-note.txt`, carolDev.token, { method: "GET" })).status, 404);

  // Attachment isolation & identical 404 for cross-user vs nonexistent.
  const bobAttachOther = await devCall("/connect/attachment", bobDev.token, {
    body: { url: pathToFileURL(join(hostDataDir, "agents", AGENT_A, "attachments", "secret-a.png")).href },
  });
  const bobAttachMissing = await devCall("/connect/attachment", bobDev.token, {
    body: { url: pathToFileURL(join(hostDataDir, "agents", AGENT_UNKNOWN, "attachments", "missing.png")).href },
  });
  assert.equal(bobAttachOther.status, 404);
  assert.equal(bobAttachMissing.status, 404);
  assert.equal(bobAttachOther.json.error, bobAttachMissing.json.error);

  const bobAttachOwn = await devCall("/connect/attachment", bobDev.token, {
    body: { url: pathToFileURL(join(hostDataDir, "agents", AGENT_B, "attachments", "secret-b.png")).href },
  });
  assert.equal(bobAttachOwn.status, 200);
  assert.ok(bobAttachOwn.json.dataUrl.startsWith("data:image/png;base64,"));

  // Search filtering & usage filtering.
  const searchBob = await devCall("/api/searchAgents", bobDev.token, { body: { query: "hit" } });
  assert.deepEqual(searchBob.json.matches.map((m) => m.agentId), [AGENT_B]);
  const usageBob = await devCall("/local/usage", bobDev.token, { method: "GET" });
  assert.equal(usageBob.json.total, 15);
  assert.equal((await devCall(`/local/usage/report?agent=${AGENT_A}`, bobDev.token, { method: "GET" })).status, 404);

  // Canvas & App Intents & Devices isolation.
  assert.equal((await devCall(`/local/canvases?agentId=${AGENT_A}`, bobDev.token, { method: "GET" })).status, 404);
  assert.equal((await devCall(`/local/canvases/${CANVAS_A}`, bobDev.token, { method: "GET" })).status, 404);
  assert.equal((await devCall(`/local/canvases/${CANVAS_B}`, bobDev.token, { method: "GET" })).status, 200);
  const canvasAppA = await fetch(`${origin}/canvas/app/${CANVAS_A}`, { headers: { authorization: `Bearer ${bobDev.token}` } });
  assert.equal(canvasAppA.status, 404);

  const intentsBob = await devCall("/local/app-intents/ListGrokBotAgents", bobDev.token, { body: {} });
  assert.deepEqual(intentsBob.json.agents.map((a) => a.id), [AGENT_B]);
  assert.equal((await devCall("/local/app-intents/SendGrokBotUserMessage", bobDev.token, {
    body: { agentId: AGENT_A, messageId: "m1", text: "hi" },
  })).status, 404);

  assert.equal((await adminCall(`/admin/api/devices/${adminDev.deviceId}/revoke`, { method: "POST", cookie: bobCookie, body: {} })).status, 404);

  // Notifications isolation.
  await server.notifications.publish({ type: "completed", agentId: AGENT_A, title: "Admin Done", body: "secret A" });
  await server.notifications.publish({ type: "completed", agentId: AGENT_B, title: "Bob Done", body: "ok B" });
  const bobNotifs = await devCall("/notifications", bobDev.token, { method: "GET" });
  assert.deepEqual(bobNotifs.json.items.map((i) => i.agentId), [AGENT_B]);

  // SSE /events isolation: Bob's stream receives AGENT_B events and drops AGENT_A events.
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${origin}/events`, {
    headers: { authorization: `Bearer ${bobDev.token}` },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  await new Promise((r) => setTimeout(r, 50));
  for (const client of sseClients) {
    client.write(`data: ${JSON.stringify({ type: "transcript", agentId: AGENT_A, secret: "leak" })}\n\n`);
    client.write(`data: ${JSON.stringify({ type: "transcript", agentId: AGENT_B, secret: "own" })}\n\n`);
  }
  let collected = "";
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !collected.includes('"own"')) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise((r) => setTimeout(() => r({ done: true }), 500)),
    ]);
    if (done || !value) break;
    collected += decoder.decode(value, { stream: true });
  }
  sseAbort.abort();
  assert.ok(collected.includes(AGENT_B), "Bob should receive his own Bot SSE event");
  assert.ok(!collected.includes(AGENT_A) && !collected.includes("leak"), "Bob must NOT receive Admin Bot SSE event");

  // 5. Path traversal & symlink escape rejection on upload & attachment read.
  for (const badName of ["../evil.png", "../../store.db", "sub/evil.png", "sub\\evil.png", "bad\x00.png", ".."]) {
    assert.equal(
      (await devCall("/api/uploadAttachment", bobDev.token, {
        body: { agentId: AGENT_B, filename: badName, bytesBase64: TINY_PNG_BASE64 },
      })).status,
      400,
    );
    assert.equal(
      (await devCall("/api/uploadAttachmentChunk", bobDev.token, {
        body: { agentId: AGENT_B, uploadId: "u1", filename: badName, offset: 0, totalSize: 4, bytesBase64: "AQIDBA==" },
      })).status,
      400,
    );
    assert.equal(
      (await devCall("/local/files", bobDev.token, {
        method: "POST",
        body: { agentId: AGENT_B, fileName: badName, contentType: "text/plain", base64: "YQ==" },
      })).status,
      400,
    );
  }
  assert.equal(
    (await devCall("/api/uploadAttachment", bobDev.token, {
      body: { agentId: "../other", filename: "ok.png", bytesBase64: TINY_PNG_BASE64 },
    })).status,
    400,
  );
  assert.equal(
    (await devCall("/connect/attachment", bobDev.token, {
      body: { url: pathToFileURL(join(hostDataDir, "agents", AGENT_B, "attachments", "..", "..", "etc", "passwd")).href },
    })).status,
    403,
  );

  // Symlink escape inside Bob's attachments must be rejected.
  const secretHostFile = join(dataDir, "host-secret.png");
  await writeFile(secretHostFile, Buffer.from(TINY_PNG_BASE64, "base64"));
  await symlink(secretHostFile, join(hostDataDir, "agents", AGENT_B, "attachments", "escape.png"));
  assert.equal(
    (await devCall("/connect/attachment", bobDev.token, {
      body: { url: pathToFileURL(join(hostDataDir, "agents", AGENT_B, "attachments", "escape.png")).href },
    })).status,
    403,
  );
});
