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
import { passwordHash, RateLimit } from "../server/security.mjs";
import {
  PRIMARY_USER_ID,
  TenantStore,
  readAgentOwnerSync,
  resolveUserMemoryDirSync,
  safeTenantSubpath,
} from "../server/tenants.mjs";
import { createLocalUserMemoryStore } from "../runtime/local-state-tools.mjs";
import { removeAgentsFromSearchIndex } from "../runtime/content-search.mjs";
import { modules as adminModules } from "../server/public/admin-routes.js";
import {
  ADMIN_ONLY_PAGES,
  ADMIN_ONLY_TABS,
  INHERITED_READONLY_PANELS,
  INHERITED_READONLY_SCOPES,
  INHERITED_READONLY_TABS,
  PER_USER_OR_SYSTEM_PANELS,
  applyReadonlyLocks,
} from "../server/public/role-locks.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SERVER_DEPS = existsSync(join(HERE, "../server/node_modules/ws"));

const AGENT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AGENT_UNKNOWN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CANVAS_A = "11111111-1111-4111-8111-111111111111";
const CANVAS_B = "22222222-2222-4222-8222-222222222222";
const MEMBER_CONSOLE_CLOSED = "普通用户不能登录 Host 后台，请使用客户端登录";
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

test("HTTP server enforces multi-tenant isolation, refuses members at the console, IDOR 404s, and path traversal blocks", {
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
  // Only the Bot that exists before the first start is on disk here; a Bot folder present at
  // migration time is recorded as the primary user's, and Bob's Bot does not exist yet.
  await mkdir(join(hostDataDir, "agents", AGENT_A, "attachments"), { recursive: true });
  await writeFile(join(hostDataDir, "agents", AGENT_A, "attachments", "secret-a.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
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
  // Members are refused at the console: the reason, no session, no rokbot_admin cookie.
  assert.equal(bobLoginRes.status, 403);
  assert.equal((await bobLoginRes.json()).error, MEMBER_CONSOLE_CLOSED);
  assert.equal(bobLoginRes.headers.get("set-cookie"), null);
  assert.equal(server.auth.store.value.sessions.some((item) => item.userId === bobUser.id), false);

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
  await mkdir(join(hostDataDir, "agents", AGENT_B, "attachments"), { recursive: true });
  await writeFile(join(hostDataDir, "agents", AGENT_B, "attachments", "secret-b.png"), Buffer.from(TINY_PNG_BASE64, "base64"));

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

  // 3. The console is closed to members; Host-level config stays read-only for them on the device API.
  // A member can hold a console session only if the store kept one from a build that still let
  // members in (Auth.login without `adminOnly` mints one here). Every console route and method
  // answers it the same way, before it looks at the request, and drops the session.
  const memberConsoleCookie = async (username = "bob") =>
    `rokbot_admin=${await server.auth.login(`${username}-password-123`, { username })}`;
  for (const [method, path, body] of [
    ["GET", "/admin/api/session", undefined],
    ["GET", "/admin/api/status", undefined],
    ["GET", "/admin/api/model", undefined],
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
    ["GET", "/admin/api/diagnostics", undefined],
    ["GET", "/admin/api/backup", undefined],
    ["GET", "/admin/api/auto-approve", undefined],
    ["PUT", "/admin/api/auto-approve", { mode: "apply" }],
    ["GET", "/admin/api/usage", undefined],
    ["POST", "/admin/api/pairing-keys", {}],
    ["PUT", "/admin/api/profile", { displayName: "Bob", hostName: "HijackedHost", avatarDataUrl: null }],
    ["POST", `/admin/api/agents/${AGENT_A}/summarize`, {}],
    ["POST", `/admin/api/agents/${AGENT_B}/summarize`, {}],
    ["POST", `/admin/api/devices/${adminDev.deviceId}/revoke`, {}],
    ["POST", "/admin/api/logout", {}],
  ]) {
    const cookie = await memberConsoleCookie();
    const r = await adminCall(path, { method, cookie, body });
    assert.equal(r.status, 403, `Expected 403 for a member session on ${method} ${path}, got ${r.status}`);
    assert.equal(r.json.error, MEMBER_CONSOLE_CLOSED, `${method} ${path}`);
    assert.match(r.headers.get("set-cookie") ?? "", /^rokbot_admin=; .*Max-Age=0/, `${method} ${path} clears the cookie`);
    assert.equal(server.auth.sessionInfo(cookie.slice("rokbot_admin=".length)), null, `${method} ${path} drops the session`);
  }
  // None of those requests reached its route: the Host is as the administrator left it.
  const usersAfter = await adminCall("/admin/api/users", { cookie: adminCookie });
  assert.deepEqual(usersAfter.json.users.map((user) => user.username).sort(), ["admin", "bob", "carol"]);
  assert.equal((await adminCall("/admin/api/auto-approve", { cookie: adminCookie })).json.mode, "off");
  assert.equal((await devCall("/local/status", adminDev.token, { method: "GET" })).status, 200, "the admin device was not revoked");
  assert.equal(server.auth.pairingKeys({ userId: bobUser.id }).length, 0, "no pairing code was issued to the member");
  // Without any console cookie the same routes are simply signed out.
  assert.equal((await adminCall("/admin/api/model")).status, 401);
  assert.equal((await adminCall("/admin/api/users", { method: "POST", body: { username: "evil", password: "password-123" } })).status, 401);

  // Members change their own displayName through the device API; the Host name is not theirs to set.
  assert.equal((await devCall("/local/profile", bobDev.token, {
    method: "PUT",
    body: { displayName: "Bob Personal", avatarDataUrl: null },
  })).status, 200);
  assert.equal((await devCall("/local/profile", bobDev.token, {
    method: "PUT",
    body: { displayName: "Bob Personal", hostName: "HijackedHost", avatarDataUrl: null },
  })).status, 403);
  const adminProfile = (await adminCall("/admin/api/profile", { cookie: adminCookie })).json;
  assert.equal(adminProfile.displayName, "本地工作区");
  assert.notEqual(adminProfile.hostName, "HijackedHost");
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

test("Read-only inheritance covers every Host-level admin panel and disables buttons, switches, and inputs", async () => {
  const registeredIds = new Set(Object.keys(adminModules));
  const classifiedIds = new Set([...INHERITED_READONLY_PANELS, ...PER_USER_OR_SYSTEM_PANELS]);
  assert.deepEqual(classifiedIds, registeredIds, "Every admin module must be explicitly classified");

  for (const requiredPanel of [
    "model", "speech", "media", "web-services", "harness", "skills", "prompts", "webhooks",
    "apps", "network", "execution", "federation", "updates", "web-client", "sharing", "migrate",
  ]) {
    assert.ok(INHERITED_READONLY_PANELS.has(requiredPanel), `Missing inherited readonly panel: ${requiredPanel}`);
  }
  assert.ok(INHERITED_READONLY_TABS.has("devices/notify"));
  assert.ok(INHERITED_READONLY_SCOPES.devices.includes("section.section:has(#notification-frequency)"));
  assert.ok(INHERITED_READONLY_SCOPES.devices.includes("#push-form"));
  assert.ok(ADMIN_ONLY_PAGES.has("clients"));
  assert.ok(ADMIN_ONLY_TABS.has("bots/apps"));

  // Minimal DOM Element mock to verify applyReadonlyLocks disables buttons, switches, and inputs across panels.
  class FakeEl {
    constructor(tag, { id = "", type = "", role = "", attrs = {}, children = [] } = {}) {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.type = type;
      this.role = role;
      this.disabled = false;
      this.readOnly = false;
      this.tabIndex = 0;
      this.dataset = {};
      this.attrs = new Map(Object.entries(attrs));
      if (id) this.attrs.set("id", id);
      if (type) this.attrs.set("type", type);
      if (role) this.attrs.set("role", role);
      this.children = children;
    }
    hasAttribute(name) { return this.attrs.has(name); }
    getAttribute(name) { return this.attrs.get(name) ?? null; }
    setAttribute(name, val) { this.attrs.set(name, String(val)); }
    removeAttribute(name) { this.attrs.delete(name); }
    matches(selector) {
      for (const raw of selector.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (raw === "[data-inherited-readonly=\"1\"]" && this.getAttribute("data-inherited-readonly") === "1") return true;
        if (raw === "[data-inherited-readonly-scope=\"1\"]" && this.getAttribute("data-inherited-readonly-scope") === "1") return true;
        if (raw === "[data-close]" && this.hasAttribute("data-close")) return true;
        if (raw.startsWith("#") && this.id === raw.slice(1)) return true;
        if (raw === this.tagName.toLowerCase()) return true;
        const panelMatch = /^\[data-panel="([^"]+)"\]$/.exec(raw);
        if (panelMatch && this.attrs.get("data-panel") === panelMatch[1]) return true;
        if (raw === "section.section:has(#notification-frequency)" && this.tagName === "SECTION" && this.attrs.get("class")?.includes("section") && Boolean(this.querySelector("#notification-frequency"))) return true;
        if (raw === "#profile-form [name=\"hostName\"]" && this.attrs.get("name") === "hostName") return true;
      }
      return false;
    }
    querySelectorAll(selector) {
      const hits = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) hits.push(child);
          visit(child);
        }
      };
      visit(this);
      return hits;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  const controls = [];
  const makeCtrl = (tag, opts = {}) => {
    const el = new FakeEl(tag, opts);
    controls.push(el);
    return el;
  };
  const panelNodes = [...INHERITED_READONLY_PANELS].map((id) => new FakeEl("section", {
    attrs: { "data-panel": id },
    children: [
      makeCtrl("button", { id: `${id}-btn`, type: "button" }),
      makeCtrl("button", { id: `${id}-submit`, type: "submit" }),
      makeCtrl("input", { id: `${id}-switch`, type: "checkbox", role: "switch" }),
      makeCtrl("input", { id: `${id}-input`, type: "text" }),
      makeCtrl("textarea", { id: `${id}-textarea` }),
      makeCtrl("sand-select", { id: `${id}-select` }),
    ],
  }));
  // Allowed read-only navigation controls inside prompts & webhooks must stay enabled.
  const promptSelect = new FakeEl("sand-select", { id: "prompt-select" });
  const promptRefresh = new FakeEl("button", { id: "prompt-refresh", type: "button" });
  panelNodes.find((p) => p.getAttribute("data-panel") === "prompts").children.push(promptSelect, promptRefresh);

  const devicesNotifyFreq = makeCtrl("sand-select", { id: "notification-frequency" });
  const devicesPushSwitch = makeCtrl("input", { id: "push-enabled", type: "checkbox", role: "switch" });
  const devicesPushInput = makeCtrl("input", { id: "push-topic", type: "text" });
  const devicesPushSave = makeCtrl("button", { id: "push-save", type: "submit" });
  const devicesUserBtn = new FakeEl("button", { id: "create-key", type: "button" });
  const devicesPanel = new FakeEl("section", {
    attrs: { "data-panel": "devices", class: "module" },
    children: [
      new FakeEl("section", { attrs: { class: "section" }, children: [devicesNotifyFreq] }),
      new FakeEl("form", { id: "push-form", children: [devicesPushSwitch, devicesPushInput, devicesPushSave] }),
      devicesUserBtn,
    ],
  });

  const generalHostInput = makeCtrl("input", { attrs: { name: "hostName" }, type: "text" });
  const generalDisplayInput = new FakeEl("input", { attrs: { name: "displayName" }, type: "text" });
  const generalPanel = new FakeEl("section", {
    attrs: { "data-panel": "general" },
    children: [new FakeEl("form", { id: "profile-form", children: [generalHostInput, generalDisplayInput] })],
  });

  const root = new FakeEl("div", { id: "page-body", children: [...panelNodes, devicesPanel, generalPanel] });

  applyReadonlyLocks(root, true);
  for (const ctrl of controls) {
    assert.equal(ctrl.disabled, true, `${ctrl.id || ctrl.getAttribute("name")} must be disabled`);
    assert.equal(ctrl.hasAttribute("disabled"), true, `${ctrl.id} must have disabled attr`);
    assert.equal(ctrl.getAttribute("aria-disabled"), "true");
    assert.equal(ctrl.tabIndex, -1);
    if (ctrl.tagName === "TEXTAREA" || (ctrl.tagName === "INPUT" && ctrl.type === "text")) {
      assert.equal(ctrl.readOnly, true, `${ctrl.id} text input must be readOnly`);
      assert.equal(ctrl.hasAttribute("readonly"), true);
    }
  }
  assert.equal(devicesUserBtn.disabled, false, "User's own pairing button must remain enabled");
  assert.equal(generalDisplayInput.disabled, false, "User's own displayName must remain enabled");
  assert.equal(promptSelect.disabled, false, "Read-only prompt selector must remain enabled");
  assert.equal(promptRefresh.disabled, false, "Read-only prompt refresh must remain enabled");

  applyReadonlyLocks(root, false);
  for (const ctrl of controls) {
    assert.equal(ctrl.disabled, false, `${ctrl.id} must unlock for admin`);
    assert.equal(ctrl.hasAttribute("disabled"), false);
    assert.equal(ctrl.readOnly, false);
  }
});

test("Cross-user 404 consistency, complete user deletion cleanup, and concurrent/switch/disable scenarios", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-polish-"));
  const hostDataDir = join(dataDir, "host-data");

  const coreAgents = new Map([
    [AGENT_A, { id: AGENT_A, name: "Admin Bot", isRunning: false, isGroup: false }],
  ]);
  const coreAutomations = new Map([
    [AGENT_A, [{ id: "auto-a", name: "Admin Auto", isEnabled: true, trigger: { type: "webhook" } }]],
    [AGENT_B, [{ id: "auto-b", name: "Bob Auto", isEnabled: true, trigger: { type: "webhook" } }]],
  ]);
  const deletedByCore = [];
  const sseClients = new Set();
  let nextAgentId = AGENT_B;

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
    if (urlPath === "/api/listAgents") return res.end(JSON.stringify([...coreAgents.values()]));
    if (urlPath === "/api/createAgent") {
      const id = nextAgentId;
      const agent = { id, name: body.name || id, isRunning: false, isGroup: false };
      coreAgents.set(id, agent);
      return res.end(JSON.stringify(agent));
    }
    if (urlPath === "/api/deleteAgents") {
      for (const id of body.ids ?? []) {
        coreAgents.delete(id);
        deletedByCore.push(id);
      }
      return res.end(JSON.stringify({ deletedIds: body.ids ?? [] }));
    }
    if (urlPath === "/api/getAgentAutomations") return res.end(JSON.stringify(coreAutomations.get(body.id) ?? []));
    if (urlPath === "/api/getAgentTranscriptWindow") return res.end(JSON.stringify({ entries: [] }));
    if (urlPath === "/api/searchAgents" || urlPath === "/api/searchMedia") {
      return res.end(JSON.stringify({ matches: [], coverage: { kind: "complete" } }));
    }
    return res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  // Seed search-index.db before server start.
  await mkdir(hostDataDir, { recursive: true });
  const seedDb = new DatabaseSync(join(hostDataDir, "search-index.db"));
  seedDb.exec(`
    CREATE TABLE agents (agent_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT;
    CREATE TABLE messages (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, entry_id TEXT NOT NULL, role TEXT NOT NULL, timestamp_ms INTEGER NOT NULL, body TEXT NOT NULL, seq INTEGER, in_main_chat INTEGER NOT NULL) STRICT;
    CREATE TABLE media (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, entry_id TEXT NOT NULL, file_name TEXT NOT NULL, ext TEXT NOT NULL, mime TEXT, kind TEXT NOT NULL, timestamp_ms INTEGER NOT NULL, width INTEGER, height INTEGER, seq INTEGER) STRICT;
    CREATE TABLE server_cursors (agent_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, topped_through_seq INTEGER NOT NULL, backfilled_from_seq INTEGER NOT NULL) STRICT;
    CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id');
    CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body); END;
    INSERT INTO agents VALUES ('${AGENT_A}', 'fp-a'), ('${AGENT_C}', 'fp-c');
    INSERT INTO messages (id, agent_id, entry_id, role, timestamp_ms, body, seq, in_main_chat) VALUES (1, '${AGENT_A}', 'm1', 'user', 1, 'admin msg', 1, 1), (2, '${AGENT_C}', 'm2', 'user', 2, 'carol secret', 1, 1);
    INSERT INTO messages_fts(rowid, body) VALUES (1, 'admin msg'), (2, 'carol secret');
    INSERT INTO media (id, agent_id, entry_id, file_name, ext, mime, kind, timestamp_ms, width, height, seq) VALUES (1, '${AGENT_C}', 'med1', 'carol.png', 'png', 'image/png', 'image', 2, 1, 1, 1);
    INSERT INTO server_cursors VALUES ('${AGENT_C}', 1, 1, 1);
  `);
  seedDb.close();

  await mkdir(join(dataDir, "canvases", CANVAS_A), { recursive: true });
  await writeFile(join(dataDir, "canvases", CANVAS_A, "meta.json"), JSON.stringify({
    id: CANVAS_A, agentId: AGENT_A, title: "A", visibility: "private", token: "T".repeat(43), updatedAtMs: Date.now(), version: 1,
  }));
  await mkdir(join(dataDir, "canvases", CANVAS_B), { recursive: true });
  await writeFile(join(dataDir, "canvases", CANVAS_B, "meta.json"), JSON.stringify({
    id: CANVAS_B, agentId: AGENT_C, title: "C", visibility: "public", token: "C".repeat(43), updatedAtMs: Date.now(), version: 1,
  }));
  await writeFile(join(dataDir, "canvases", "tokens.json"), JSON.stringify({ ["C".repeat(43)]: CANVAS_B }));

  const today = new Date().toISOString().slice(0, 10);
  await mkdir(join(dataDir, "usage"), { recursive: true });
  await writeFile(join(dataDir, "usage", `${today}.jsonl`), [
    JSON.stringify({ id: "ua", at: new Date().toISOString(), model: "m", agentId: AGENT_A, input: 10, output: 5, total: 15, status: "ok" }),
    JSON.stringify({ id: "uc", at: new Date().toISOString(), model: "m", agentId: AGENT_C, input: 20, output: 10, total: 30, status: "ok" }),
  ].join("\n") + "\n");
  await mkdir(join(dataDir, "routing"), { recursive: true });
  await writeFile(join(dataDir, "routing", `${today}.jsonl`), [
    JSON.stringify({ id: "ra", at: new Date().toISOString(), agentId: AGENT_A, reason: "default" }),
    JSON.stringify({ id: "rc", at: new Date().toISOString(), agentId: AGENT_C, reason: "default" }),
  ].join("\n") + "\n");

  // The console allows five sign-ins a minute per address; the test rolls that window over itself.
  const signInLimiter = new RateLimit();
  const server = await createSelfHostServer({
    dataDir,
    hostDataDir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    rateLimit: signInLimiter,
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  const webOrigin = `http://127.0.0.1:${server.webServer.address().port}`;
  t.after(async () => {
    for (const res of sseClients) res.destroy();
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const cookieFrom = (res) => res.headers.get("set-cookie")?.split(";")[0] ?? "";
  const setupRes = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  const adminCookie = cookieFrom(setupRes);
  await server.models.save({
    version: 1,
    providers: [{ id: "p1", name: "P1", apiFormat: "openai", baseUrl: "https://api.example.com/v1", apiKey: "sk-test-1234567890" }],
    profiles: [{ id: "prof1", name: "Prof1", providerId: "p1", model: "gpt-test", efforts: ["medium"] }],
    defaultRoute: { profileId: "prof1", effort: "medium", fallbacks: [] },
    botRoutes: { [AGENT_A]: { profileId: "prof1", effort: "medium", fallbacks: [] }, [AGENT_C]: { profileId: "prof1", effort: "medium", fallbacks: [] } },
  });

  const createUser = async (username, password, role = "member") => {
    const r = await fetch(`${origin}/admin/api/users`, {
      method: "POST",
      headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
      body: JSON.stringify({ username, displayName: username, password, role }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).user;
  };
  const bob = await createUser("bob", "bob-password-123");
  const carol = await createUser("carol", "carol-password-123");

  const pairDevice = async (userId, deviceName, clientDeviceId) => {
    const pk = await fetch(`${origin}/admin/api/pairing-keys`, {
      method: "POST",
      headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
      body: JSON.stringify({ userId }),
    }).then((r) => r.json());
    const res = await fetch(`${origin}/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingKey: pk.pairingKey, deviceName, platform: "desktop", ...(clientDeviceId ? { clientDeviceId } : {}) }),
    });
    assert.equal(res.status, 201);
    return res.json();
  };
  const bobDev = await pairDevice(bob.id, "Bob Mac");
  const carolDev = await pairDevice(carol.id, "Carol Mac");

  nextAgentId = AGENT_B;
  await fetch(`${origin}/api/createAgent`, { method: "POST", headers: { authorization: `Bearer ${bobDev.token}`, "content-type": "application/json" }, body: JSON.stringify({ name: "Bob Bot" }) });
  nextAgentId = AGENT_C;
  await fetch(`${origin}/api/createAgent`, { method: "POST", headers: { authorization: `Bearer ${carolDev.token}`, "content-type": "application/json" }, body: JSON.stringify({ name: "Carol Bot" }) });

  // 1. 404 consistency: status + raw body + security headers identical for another user's ID vs nonexistent ID.
  const pickHeaders = (h) => ({
    contentType: h.get("content-type"),
    cacheControl: h.get("cache-control"),
    nosniff: h.get("x-content-type-options"),
    referrer: h.get("referrer-policy"),
    frame: h.get("x-frame-options"),
    appErr: h.get("x-rokbot-error"),
    appLang: h.get("x-rokbot-error-language"),
  });
  const rawDev = async (path, token, { method = "POST", body, headers = {} } = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, rawBody: await res.text(), headers: pickHeaders(res.headers) };
  };

  for (const extraHeaders of [{}, { "accept-language": "en" }]) {
    for (const [method, pathFor, bodyFor] of [
      ["POST", () => "/api/getAgentTranscriptWindow", (id) => ({ id })],
      ["POST", () => "/api/getRunStatus", (id) => ({ id })],
      ["POST", () => "/api/interruptAgentRun", (id) => ({ id })],
      ["POST", () => "/api/sendPrompt", (id) => ({ agentId: id, prompt: "hi" })],
      ["POST", () => "/api/duplicateAgent", (id) => ({ id })],
      ["POST", () => "/api/deleteAgents", (id) => ({ ids: [id] })],
      ["POST", () => "/api/searchConversation", (id) => ({ agentId: id, query: "x" })],
      ["POST", () => "/api/rerunAutomationFromCard", (id) => ({ id, automationId: "a1" })],
      ["POST", () => "/api/runAutomationWebhook", (id) => ({ id, automationId: "a1" })],
      ["POST", () => "/local/app-intents/UpdateGrokBotAgent", (id) => ({ id, name: "x" })],
      ["POST", () => "/local/app-intents/SendGrokBotUserMessage", (id) => ({ agentId: id, messageId: "m1", text: "x" })],
      ["POST", () => "/local/audio/speech", (id) => ({ text: "hi", agentId: id })],
      ["POST", () => "/aiserver.v1.AiService/TextToSpeech", (id) => ({ text: "hi", agentId: id })],
      ["GET", (id) => `/local/files?agentId=${id}`, () => undefined],
      ["GET", (id) => `/local/canvases?agentId=${id}`, () => undefined],
      ["GET", (id) => `/local/usage/report?agent=${id}`, () => undefined],
    ]) {
      const other = await rawDev(pathFor(AGENT_C), bobDev.token, { method, body: bodyFor(AGENT_C), headers: extraHeaders });
      const missing = await rawDev(pathFor(AGENT_UNKNOWN), bobDev.token, { method, body: bodyFor(AGENT_UNKNOWN), headers: extraHeaders });
      assert.equal(other.status, 404, `${method} ${pathFor("X")} should be 404`);
      assert.equal(other.status, missing.status);
      assert.equal(other.rawBody, missing.rawBody, `Body mismatch on ${pathFor("X")} (${JSON.stringify(extraHeaders)})`);
      assert.deepEqual(other.headers, missing.headers, `Header mismatch on ${pathFor("X")}`);
    }
    const canvasOther = await rawDev(`/local/canvases/${CANVAS_A}`, bobDev.token, { method: "GET", headers: extraHeaders });
    const canvasMissing = await rawDev(`/local/canvases/${"99999999-9999-4999-8999-999999999999"}`, bobDev.token, { method: "GET", headers: extraHeaders });
    assert.equal(canvasOther.status, 404);
    assert.equal(canvasOther.rawBody, canvasMissing.rawBody);
    assert.deepEqual(canvasOther.headers, canvasMissing.headers);
  }

  // 2. Concurrent logins + same-device account switches + disable while online.
  const signIn = (body, cookie) => fetch(`${origin}/admin/api/login`, {
    method: "POST",
    headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify(body),
  });
  const consoleStatus = (cookie) => fetch(`${origin}/admin/api/status`, { headers: { cookie } });
  // Members are refused at the console, also when two sign in at the same moment, and nothing is stored for them.
  const [bobLogin1, carolLogin1] = await Promise.all([
    signIn({ username: "bob", password: "bob-password-123" }),
    signIn({ username: "carol", password: "carol-password-123" }),
  ]);
  for (const refused of [bobLogin1, carolLogin1]) {
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get("set-cookie"), null);
    assert.equal((await refused.json()).error, MEMBER_CONSOLE_CLOSED);
  }
  assert.equal(server.auth.store.value.sessions.some((item) => [bob.id, carol.id].includes(item.userId)), false);
  // A member's device token is no console credential either: the members stay on /api and /local.
  for (const token of [bobDev.token, carolDev.token])
    assert.equal((await fetch(`${origin}/admin/api/status`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
  const bobAgents = JSON.parse((await rawDev("/api/listAgents", bobDev.token, { body: {} })).rawBody);
  assert.deepEqual(bobAgents.map((a) => a.id), [AGENT_B]);

  // Two administrators signing in at the same moment each get their own session and their own view.
  const dana = await createUser("dana", "dana-password-123", "admin");
  signInLimiter.entries.clear(); // the sign-in limiter's minute has passed
  const [adminLogin1, danaLogin1] = await Promise.all([
    signIn({ password: "admin-password-123" }),
    signIn({ username: "dana", password: "dana-password-123" }),
  ]);
  assert.equal(adminLogin1.status, 200);
  assert.equal(danaLogin1.status, 200);
  const adminCookie1 = cookieFrom(adminLogin1);
  const danaCookie1 = cookieFrom(danaLogin1);
  const [adminStatus, danaStatus] = await Promise.all([
    consoleStatus(adminCookie1).then((r) => r.json()),
    consoleStatus(danaCookie1).then((r) => r.json()),
  ]);
  assert.equal(adminStatus.user.username, "admin");
  assert.equal(danaStatus.user.username, "dana");
  assert.deepEqual(adminStatus.host.agents.map((a) => a.id), [AGENT_A]);
  // A second administrator manages the Host but owns no Bot here: nobody else's Bots are listed.
  assert.deepEqual(danaStatus.host.agents.map((a) => a.id), []);

  // Same browser switches from the administrator to Dana directly via POST /admin/api/login -> old cookie must be invalidated.
  const switchLogin = await signIn({ username: "dana", password: "dana-password-123" }, adminCookie1);
  assert.equal(switchLogin.status, 200);
  const switchedDanaCookie = cookieFrom(switchLogin);
  assert.equal((await consoleStatus(adminCookie1)).status, 401);
  assert.equal((await consoleStatus(switchedDanaCookie).then((r) => r.json())).user.username, "dana");
  // A member's refused sign-in from that browser leaves the session it already holds alone.
  const refusedSwitch = await signIn({ username: "carol", password: "carol-password-123" }, switchedDanaCookie);
  assert.equal(refusedSwitch.status, 403);
  assert.equal(refusedSwitch.headers.get("set-cookie"), null);
  assert.equal((await consoleStatus(switchedDanaCookie)).status, 200);

  // Same physical device binds clientDeviceId later via PUT /local/device -> previous user's device token is revoked.
  const slotA = await pairDevice(bob.id, "Shared Laptop");
  assert.equal((await rawDev("/local/device", slotA.token, { method: "PUT", body: { clientDeviceId: "shared-hw-99" } })).status, 200);
  const slotB = await pairDevice(carol.id, "Shared Laptop");
  assert.equal((await rawDev("/local/device", slotB.token, { method: "PUT", body: { clientDeviceId: "shared-hw-99" } })).status, 200);
  assert.equal((await rawDev("/local/status", slotA.token, { method: "GET" })).status, 401);
  assert.equal((await rawDev("/local/status", slotB.token, { method: "GET" })).status, 200);

  // Admin disables Bob while Bob is online (active SSE + paired device + web ticket): everything stops immediately.
  await server.webClient.install(await (async () => {
    // No zip needed to test ticket store directly; issue ticket directly via webClient.
    return Buffer.alloc(0);
  })()).catch(() => {});
  const bobTicket = server.webClient.issueTicket("Bob Web", { userId: bob.id });
  const bobNotifController = new AbortController();
  const bobNotifStream = await fetch(`${origin}/notifications/events`, {
    headers: { authorization: `Bearer ${bobDev.token}` },
    signal: bobNotifController.signal,
  });
  assert.equal(bobNotifStream.status, 200);
  const streamReader = bobNotifStream.body.getReader();

  const disableBob = await fetch(`${origin}/admin/api/users/${bob.id}`, {
    method: "PATCH",
    headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ disabled: true }),
  });
  assert.equal(disableBob.status, 200);
  assert.equal((await rawDev("/local/status", bobDev.token, { method: "GET" })).status, 401);
  // A disabled account cannot even learn that the console is closed to members.
  signInLimiter.entries.clear();
  assert.equal((await signIn({ username: "bob", password: "bob-password-123" })).status, 401);
  assert.throws(() => server.webClient.redeemTicket(bobTicket), (e) => e.status === 401);
  // Active SSE stream closes promptly without hanging.
  const readEnd = await Promise.race([
    (async () => {
      try {
        while (!(await streamReader.read()).done) {}
      } catch {
        // Server forcibly destroys revoked device sockets (`connections.revoke`), which terminates the read stream.
      }
      return "closed";
    })(),
    new Promise((r) => setTimeout(() => r("timeout"), 1500)),
  ]);
  bobNotifController.abort();
  assert.equal(readEnd, "closed", "Disabled user's SSE stream must close immediately");
  // Other user (Carol) remains unaffected.
  assert.equal((await rawDev("/local/status", carolDev.token, { method: "GET" })).status, 200);
  // Disabling an administrator ends that account's console sessions at once; the others keep theirs.
  const disableDana = await fetch(`${origin}/admin/api/users/${dana.id}`, {
    method: "PATCH",
    headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ disabled: true }),
  });
  assert.equal(disableDana.status, 200);
  assert.equal((await consoleStatus(switchedDanaCookie)).status, 401);
  assert.equal((await consoleStatus(danaCookie1)).status, 401);
  assert.equal((await consoleStatus(adminCookie)).status, 200);

  // 3. Complete user deletion cleanup for Carol (owns AGENT_C, canvas, webhook, automationWebhook, notification, habits, botRoutes, usage, routing, search index).
  await server.webhooks.save({ name: "Carol Hook", agentId: AGENT_C, prompt: "run" });
  await server.automationWebhooks.ensureCredential({ agentId: AGENT_C, localId: "auto-c" });
  await server.notifications.publish({ type: "completed", agentId: AGENT_C, title: "Carol Done", body: "secret" });
  await server.suggestions.habits.record(AGENT_C, { action: "tap", text: "deploy", shown: ["deploy"] });
  await server.suggestions.persisted.mutate((s) => { s.agents[AGENT_C] = { key: "k", aiSuggestions: ["hi"], lang: "zh", at: Date.now() }; });
  const carolTicket = server.webClient.issueTicket("Carol Web", { userId: carol.id });
  const carolLib = await server.library.forUser(carol.id);
  await carolLib.upload({ agentId: AGENT_C, fileName: "c.txt", contentType: "text/plain", base64: Buffer.from("c").toString("base64") });

  const delCarol = await fetch(`${origin}/admin/api/users/${carol.id}`, {
    method: "DELETE",
    headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({}),
  });
  assert.equal(delCarol.status, 200);
  const delJson = await delCarol.json();
  assert.equal(delJson.deletedAgents, 1);

  assert.ok(deletedByCore.includes(AGENT_C));
  assert.equal(server.tenants.ownerOf(AGENT_C), null);
  const ownersMirror = JSON.parse(await readFile(join(hostDataDir, "tenants", "bot-owners.json"), "utf8"));
  assert.equal(ownersMirror.botOwners[AGENT_C], undefined);
  assert.equal(existsSync(join(dataDir, "tenants", carol.id)), false);
  assert.equal(existsSync(join(hostDataDir, "tenants", carol.id)), false);
  assert.equal(existsSync(join(dataDir, "canvases", CANVAS_B)), false);
  const tokensAfter = JSON.parse(await readFile(join(dataDir, "canvases", "tokens.json"), "utf8"));
  assert.equal(tokensAfter["C".repeat(43)], undefined);
  assert.equal(server.webhooks.list().some((h) => h.agentId === AGENT_C), false);
  assert.equal(Object.values(server.automationWebhooks.store.value.credentials).some((c) => c.agentId === AGENT_C), false);
  assert.equal(server.notifications.list().some((n) => n.agentId === AGENT_C), false);
  assert.equal(server.suggestions.habits.state.agents[AGENT_C], undefined);
  assert.equal(server.suggestions.persisted.value.agents[AGENT_C], undefined);
  assert.equal((await server.models.currentOrEmpty()).routing.botRoutes[AGENT_C], undefined);
  assert.ok((await server.models.currentOrEmpty()).routing.botRoutes[AGENT_A], "Admin botRoute must remain");
  const usageRows = (await readFile(join(dataDir, "usage", `${today}.jsonl`), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(usageRows.map((r) => r.agentId), [AGENT_A]);
  const routingRows = (await readFile(join(dataDir, "routing", `${today}.jsonl`), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(routingRows.map((r) => r.agentId), [AGENT_A]);
  assert.equal(server.auth.devices({ userId: carol.id }).length, 0);
  assert.throws(() => server.webClient.redeemTicket(carolTicket), (e) => e.status === 401);

  const checkDb = new DatabaseSync(join(hostDataDir, "search-index.db"));
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM agents WHERE agent_id = ?").get(AGENT_C).n, 0);
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent_id = ?").get(AGENT_C).n, 0);
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM media WHERE agent_id = ?").get(AGENT_C).n, 0);
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM server_cursors WHERE agent_id = ?").get(AGENT_C).n, 0);
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent_id = ?").get(AGENT_A).n, 1, "Admin search index must remain");
  checkDb.close();
  // Ensure removeAgentsFromSearchIndex also cleanly no-ops when index is missing.
  assert.deepEqual(removeAgentsFromSearchIndex(join(dataDir, "nonexistent"), [AGENT_C]), { removed: 0, skipped: false });
  assert.equal(webOrigin.startsWith("http://127.0.0.1:"), true);
});
