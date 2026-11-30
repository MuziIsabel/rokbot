import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Auth } from "../server/auth.mjs";
import { PRIMARY_USER_ID } from "../server/tenants.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SERVER_DEPS = existsSync(join(HERE, "../server/node_modules/ws"));
const skip = HAS_SERVER_DEPS ? false : "host/server/node_modules not installed";
const ADMIN_PW = "admin-password-123";

async function freshAuth(t) {
  const dir = await mkdtemp(join(tmpdir(), "rokbot-tenant-accounts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auth = await new Auth(dir).load();
  await auth.setup(auth.setupKey, ADMIN_PW);
  return { auth, dir };
}

test("one account's sessions, pairing codes and devices never push another account's out", async (t) => {
  const { auth } = await freshAuth(t);
  const mallory = await auth.createUser({ username: "mallory", password: "mallory-pass-1", role: "member" });

  const adminSession = await auth.login(ADMIN_PW);
  const malloryFirst = await auth.login("mallory-pass-1", { username: "mallory" });
  for (let i = 0; i < 45; i++) await auth.login("mallory-pass-1", { username: "mallory" });
  assert.equal(auth.sessionInfo(adminSession)?.role, "admin", "the administrator's session survives");
  assert.equal(auth.sessionInfo(malloryFirst), null, "the account's own oldest session is the one dropped");
  assert.equal(auth.store.value.sessions.filter((item) => item.userId === mallory.id).length, 40);

  const adminCode = await auth.createPairing({ userId: PRIMARY_USER_ID });
  const malloryCodes = [];
  for (let i = 0; i < 45; i++) malloryCodes.push(await auth.createPairing({ userId: mallory.id }));
  assert.equal(auth.pairingKeys({ userId: mallory.id }).length, 40);
  await assert.rejects(
    () => auth.pair({ pairingKey: malloryCodes[0].pairingKey, deviceName: "m-old", platform: "desktop" }),
    (error) => error.status === 401,
  );
  const adminDevice = await auth.pair({ pairingKey: adminCode.pairingKey, deviceName: "Admin Phone", platform: "ios" });
  assert.equal(auth.authenticate(adminDevice.token)?.userId, PRIMARY_USER_ID);

  for (let i = 0; i < 100; i++) {
    const code = await auth.createPairing({ userId: mallory.id });
    await auth.pair({ pairingKey: code.pairingKey, deviceName: `m-${i}`, platform: "desktop" });
  }
  const extra = await auth.createPairing({ userId: mallory.id });
  await assert.rejects(
    () => auth.pair({ pairingKey: extra.pairingKey, deviceName: "m-100", platform: "desktop" }),
    (error) => error.status === 409 && /设备数量已达上限/.test(error.message),
  );
  const another = await auth.createPairing({ userId: PRIMARY_USER_ID });
  const second = await auth.pair({ pairingKey: another.pairingKey, deviceName: "Admin Mac", platform: "desktop" });
  assert.equal(auth.authenticate(second.token)?.userId, PRIMARY_USER_ID, "a full account does not block another user");
});

test("disabling an account revokes its devices for good; a password change ends its sessions and codes", async (t) => {
  const { auth } = await freshAuth(t);
  const bob = await auth.createUser({ username: "bob", password: "bob-pass-1234", role: "member" });
  const code = await auth.createPairing({ userId: bob.id });
  const device = await auth.pair({ pairingKey: code.pairingKey, deviceName: "Bob Phone", platform: "ios" });

  const disabled = await auth.updateUser(bob.id, { disabled: true });
  assert.deepEqual(disabled.revokedDeviceIds, [device.deviceId]);
  assert.ok(auth.store.value.devices.find((item) => item.id === device.deviceId).revokedAt);
  await auth.updateUser(bob.id, { disabled: false });
  assert.equal(auth.authenticate(device.token), null, "the token from before the account was disabled stays dead");
  const again = await auth.pair({ username: "bob", password: "bob-pass-1234", deviceName: "Bob Phone", platform: "ios" });
  assert.equal(auth.authenticate(again.token)?.userId, bob.id, "the re-enabled account pairs again");

  const oldSession = await auth.login("bob-pass-1234", { username: "bob" });
  const pending = await auth.createPairing({ userId: bob.id });
  const adminSession = await auth.login(ADMIN_PW);
  await auth.updateUser(bob.id, { password: "brand-new-pass-9" });
  await assert.rejects(() => auth.login("bob-pass-1234", { username: "bob" }), (error) => error.status === 401);
  assert.equal(auth.sessionInfo(oldSession), null);
  await assert.rejects(
    () => auth.pair({ pairingKey: pending.pairingKey, deviceName: "Later", platform: "ios" }),
    (error) => error.status === 401,
  );
  assert.equal(auth.authenticate(again.token)?.userId, bob.id, "paired devices are kept, as `rokbot admin --reset` keeps them");
  assert.equal(auth.sessionInfo(adminSession)?.role, "admin", "another account's session is untouched");

  // The primary administrator changing their own password stays signed in where they did it.
  const primaryHere = await auth.login(ADMIN_PW);
  const primaryElsewhere = await auth.login(ADMIN_PW);
  await auth.updateUser(PRIMARY_USER_ID, { password: "admin-password-456" }, {
    actorId: PRIMARY_USER_ID,
    actorSessionHash: auth.sessionInfo(primaryHere).hash,
  });
  assert.equal(auth.sessionInfo(primaryHere)?.userId, PRIMARY_USER_ID);
  assert.equal(auth.sessionInfo(primaryElsewhere), null);
  assert.ok(await auth.login("admin-password-456"));
});

test("an administrator cannot disable or demote the account they are signed in with", async (t) => {
  const { auth } = await freshAuth(t);
  const alice = await auth.createUser({ username: "alice", password: "alice-pass-123", role: "admin" });
  const session = await auth.login("alice-pass-123", { username: "alice" });
  await assert.rejects(() => auth.updateUser(alice.id, { role: "member" }, { actorId: alice.id }), (error) => error.status === 400);
  await assert.rejects(() => auth.updateUser(alice.id, { disabled: true }, { actorId: alice.id }), (error) => error.status === 400);
  assert.equal(auth.sessionInfo(session)?.role, "admin");
  assert.equal((await auth.updateUser(alice.id, { displayName: "Alice A." }, { actorId: alice.id })).user.displayName, "Alice A.");
  // Another administrator still can.
  assert.equal((await auth.updateUser(alice.id, { role: "member" }, { actorId: PRIMARY_USER_ID })).user.role, "member");
  assert.equal(auth.sessionInfo(session), null);
});

test("createUser refuses a tenant id that is not one, and stores nothing", async (t) => {
  const { auth, dir } = await freshAuth(t);
  for (const tenantId of ["../../etc", { a: 1 }, "", "UPPER", 7]) {
    await assert.rejects(
      () => auth.createUser({ username: "eve", password: "eve-pass-1234", tenantId }),
      (error) => error.status === 400,
      `tenantId ${JSON.stringify(tenantId)}`,
    );
  }
  await auth.store.tail;
  const onDisk = JSON.parse(await readFile(join(dir, "auth.json"), "utf8"));
  assert.deepEqual(onDisk.users.map((user) => user.username), ["admin"]);
  assert.equal((await auth.createUser({ username: "eve", password: "eve-pass-1234" })).tenantId, "default");
});

test("a device name and bundle id do not let one user revoke another user's device", async (t) => {
  const { auth } = await freshAuth(t);
  const mallory = await auth.createUser({ username: "mallory", password: "mallory-pass-1", role: "member" });
  // An older iOS client of the administrator: a bundle id, no clientDeviceId.
  const adminCode = await auth.createPairing({ userId: PRIMARY_USER_ID });
  const adminDevice = await auth.pair({ pairingKey: adminCode.pairingKey, deviceName: "iPhone", platform: "ios", bundleId: "com.rokbot.app" });

  const copied = await auth.pair({
    username: "mallory", password: "mallory-pass-1", deviceName: "iPhone", platform: "ios",
    bundleId: "com.rokbot.app", clientDeviceId: "whatever-123",
  });
  assert.equal(copied.userId, mallory.id);
  assert.deepEqual(copied.revokedDuplicateIds, []);
  assert.equal(auth.authenticate(adminDevice.token)?.userId, PRIMARY_USER_ID);

  // The same user's older entry is still folded into the new one.
  const malloryCode = await auth.createPairing({ userId: mallory.id });
  const legacy = await auth.pair({ pairingKey: malloryCode.pairingKey, deviceName: "iPad", platform: "ios", bundleId: "com.rokbot.app" });
  const upgraded = await auth.pair({
    username: "mallory", password: "mallory-pass-1", deviceName: "iPad", platform: "ios",
    bundleId: "com.rokbot.app", clientDeviceId: "ipad-456",
  });
  assert.equal(upgraded.deviceId, legacy.deviceId);
  assert.equal(upgraded.reused, true);
  assert.equal(auth.authenticate(legacy.token), null);
});

async function boot(t) {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-accounts-http-"));
  const hostDataDir = join(dataDir, "host-data");
  const coreState = { agents: new Map(), failDelete: false };
  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const urlPath = (req.url || "").split("?")[0];
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const json = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (urlPath === "/api/listAgents") return json(200, [...coreState.agents.values()]);
    if (urlPath === "/api/createAgent") {
      const agent = { id: randomUUID(), name: body.name || "bot", isRunning: false, isGroup: false };
      coreState.agents.set(agent.id, agent);
      return json(200, agent);
    }
    if (urlPath === "/api/deleteAgents") {
      if (coreState.failDelete) return json(500, { error: "core is busy" });
      for (const id of body.ids ?? []) coreState.agents.delete(id);
      return json(200, { deletedIds: body.ids ?? [] });
    }
    if (urlPath === "/api/getAgentTranscript") return json(200, { entries: [{ text: `secret-of-${body.id}` }] });
    return json(200, { ok: true });
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const server = await createSelfHostServer({
    dataDir, hostDataDir, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl, internalToken: "t".repeat(40),
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: ADMIN_PW }),
  });
  assert.equal(setup.status, 200);
  const adminCookie = setup.headers.get("set-cookie").split(";")[0];
  const consoleReq = async (cookie, method, path, body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        cookie,
        ...(method !== "GET" ? { "x-rokbot-csrf": "1", origin } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const deviceReq = async (token, path, body = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { server, origin, hostDataDir, coreState, adminCookie, consoleReq, deviceReq };
}

test("user management over HTTP: half-created accounts, self-protection and other users' devices", { skip }, async (t) => {
  const { server, adminCookie, consoleReq } = await boot(t);

  const bad = await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "eve", password: "eve-pass-1234", role: "member", tenantId: "../../etc",
  });
  assert.equal(bad.status, 400);
  assert.deepEqual((await consoleReq(adminCookie, "GET", "/admin/api/users")).json.users.map((user) => user.username), ["admin"]);
  await assert.rejects(() => server.auth.login("eve-pass-1234", { username: "eve" }), (error) => error.status === 401);

  const alice = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "alice", password: "alice-pass-123", role: "admin",
  })).json.user;
  const bob = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "bob", password: "bob-pass-1234", role: "member",
  })).json.user;

  // The second administrator, signed in as herself.
  const aliceCookie = `rokbot_admin=${await server.auth.login("alice-pass-123", { username: "alice" })}`;
  assert.equal((await consoleReq(aliceCookie, "PATCH", `/admin/api/users/${alice.id}`, { disabled: true })).status, 400);
  assert.equal((await consoleReq(aliceCookie, "PATCH", `/admin/api/users/${alice.id}`, { role: "member" })).status, 400);
  assert.equal((await consoleReq(aliceCookie, "GET", "/admin/api/session")).json.user.id, alice.id);
  // Changing her own password keeps the session she did it from.
  assert.equal((await consoleReq(aliceCookie, "PATCH", `/admin/api/users/${alice.id}`, { password: "alice-pass-456" })).status, 200);
  assert.equal((await consoleReq(aliceCookie, "GET", "/admin/api/session")).json.authenticated, true);

  // Another user's device is not there for an administrator either.
  const bobDevice = await server.auth.pair({ username: "bob", password: "bob-pass-1234", deviceName: "Bob Mac", platform: "desktop" });
  const missing = randomUUID();
  for (const id of [bobDevice.deviceId, missing]) {
    const renamed = await consoleReq(adminCookie, "PATCH", `/admin/api/devices/${id}`, { name: "Taken over" });
    const revoked = await consoleReq(adminCookie, "POST", `/admin/api/devices/${id}/revoke`, {});
    const pushed = await consoleReq(adminCookie, "PUT", `/admin/api/devices/${id}/push`, {
      provider: "webhook", webhookUrl: "https://push.example.invalid/hook",
    });
    assert.deepEqual(
      [renamed.status, revoked.status, pushed.status, renamed.json?.error, revoked.json?.error, pushed.json?.error],
      [404, 404, 404, "设备不存在", "设备不存在", "设备不存在"],
      id === missing ? "a device that does not exist" : "another user's device",
    );
  }
  assert.equal(server.auth.authenticate(bobDevice.token)?.userId, bob.id);
  assert.equal(server.auth.device(bobDevice.deviceId).name, "Bob Mac");
});

test("a member's connector status check reports and does not start an authorization", { skip }, async (t) => {
  const { server, adminCookie, consoleReq, deviceReq } = await boot(t);
  await consoleReq(adminCookie, "POST", "/admin/api/users", { username: "bob", password: "bob-pass-1234", role: "member" });
  const created = await consoleReq(adminCookie, "POST", "/admin/api/connectors", {
    id: "demo-oauth",
    name: "Demo OAuth",
    description: "An OAuth connector every user's Bots share",
    url: "https://mcp.example.invalid/mcp",
    transport: "streamable-http",
    auth: {
      type: "oauth2",
      authorizationUrl: "https://auth.example.invalid/authorize",
      tokenUrl: "https://auth.example.invalid/token",
      clientId: "client-123",
    },
  });
  assert.ok(created.status === 200 || created.status === 201, `connector created (${created.status})`);
  const bobDevice = await server.auth.pair({ username: "bob", password: "bob-pass-1234", deviceName: "Bob Phone", platform: "ios" });
  const adminDevice = await server.auth.pair({ password: ADMIN_PW, deviceName: "Admin Phone", platform: "ios" });
  const pendingAuthorizations = () => (server.connectors.store.data.states ?? []).length;

  for (const body of [{ serverIds: ["demo-oauth"] }, { serverIds: ["demo-oauth"], forceReauth: true }]) {
    const res = await deviceReq(bobDevice.token, "/local/mobile-rpc/CheckHttpMcpStatus", body);
    assert.equal(res.status, 200);
    assert.equal(res.json.statuses.length, 1);
    assert.equal(res.json.statuses[0].requiresAuth, true);
    assert.equal(res.json.statuses[0].hasValidToken, false);
    assert.equal(res.json.statuses[0].authUrl, undefined, "no authorization is offered to a member");
  }
  assert.equal(pendingAuthorizations(), 0, "and none is pending on the Host");

  const asAdmin = await deviceReq(adminDevice.token, "/local/mobile-rpc/CheckHttpMcpStatus", { serverIds: ["demo-oauth"] });
  assert.match(asAdmin.json.statuses[0].authUrl, /^https:\/\/auth\.example\.invalid\/authorize\?/);
  assert.equal(pendingAuthorizations(), 1);
});

test("a member's new Bot whose ownership cannot be recorded is not left for the primary user", {
  skip: skip || (process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX permissions as a normal user" : false),
}, async (t) => {
  const { server, hostDataDir, coreState, adminCookie, consoleReq, deviceReq } = await boot(t);
  const bob = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "bob", password: "bob-pass-1234", role: "member",
  })).json.user;
  const bobDevice = await server.auth.pair({ username: "bob", password: "bob-pass-1234", deviceName: "Bob Mac", platform: "desktop" });

  // The runtime's ownership mirror cannot be written.
  const mirrorDir = join(hostDataDir, "tenants");
  await chmod(mirrorDir, 0o500);
  t.after(() => chmod(mirrorDir, 0o700).catch(() => {}));
  const failed = await deviceReq(bobDevice.token, "/api/createAgent", { name: "Bob Bot" });
  await chmod(mirrorDir, 0o700);

  assert.ok(failed.status >= 500, `expected a server error, got ${failed.status}`);
  assert.equal(coreState.agents.size, 0, "the Bot is taken back out of the core");
  assert.deepEqual([...server.tenants.agentIdsForUser(bob.id)], []);

  const created = await deviceReq(bobDevice.token, "/api/createAgent", { name: "Bob Bot" });
  assert.equal(created.status, 200);
  assert.equal(server.tenants.ownerOf(created.json.id), bob.id);
});

test("deleting a user whose Bots the core fails to delete leaves them nobody's, not the primary user's", { skip }, async (t) => {
  const { server, coreState, adminCookie, consoleReq, deviceReq } = await boot(t);
  const bob = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "bob", password: "bob-pass-1234", role: "member",
  })).json.user;
  const bobDevice = await server.auth.pair({ username: "bob", password: "bob-pass-1234", deviceName: "Bob Mac", platform: "desktop" });
  const adminDevice = await server.auth.pair({ password: ADMIN_PW, deviceName: "Admin Mac", platform: "desktop" });
  const botId = (await deviceReq(bobDevice.token, "/api/createAgent", { name: "Bob Bot" })).json.id;
  assert.equal(server.tenants.ownerOf(botId), bob.id);

  coreState.failDelete = true;
  const deleted = await consoleReq(adminCookie, "DELETE", `/admin/api/users/${bob.id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual([deleted.json.deletedAgents, deleted.json.pendingAgents], [0, 1]);
  assert.ok(coreState.agents.has(botId), "the core still lists the Bot");

  assert.equal(server.tenants.canAccessAgent(PRIMARY_USER_ID, botId), false);
  assert.deepEqual((await deviceReq(adminDevice.token, "/api/listAgents")).json, []);
  const transcript = await deviceReq(adminDevice.token, "/api/getAgentTranscript", { id: botId });
  assert.equal(transcript.status, 404);
  assert.equal(server.auth.authenticate(bobDevice.token), null);

  // When the core does delete them, nothing is left behind.
  coreState.failDelete = false;
  const carol = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "carol", password: "carol-pass-123", role: "member",
  })).json.user;
  const carolDevice = await server.auth.pair({ username: "carol", password: "carol-pass-123", deviceName: "Carol Mac", platform: "desktop" });
  const carolBot = (await deviceReq(carolDevice.token, "/api/createAgent", { name: "Carol Bot" })).json.id;
  const gone = await consoleReq(adminCookie, "DELETE", `/admin/api/users/${carol.id}`);
  assert.deepEqual([gone.json.deletedAgents, gone.json.pendingAgents], [1, 0]);
  assert.equal(server.tenants.ownerOf(carolBot), null);
  assert.equal(coreState.agents.has(carolBot), false);
});

test("self-service password change requires the old password, works over device and web routes, and invalidates the old password", { skip }, async (t) => {
  const { server, origin, adminCookie, consoleReq } = await boot(t);
  const webOrigin = `http://127.0.0.1:${server.webServer.address().port}`;
  await server.webClient.setEnabled(true).catch(() => {});

  const alice = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "alice", displayName: "Alice", password: "alice-old-pass-123", role: "member",
  })).json.user;

  const pairDesktop = async (username, password) => {
    const body = { password, deviceName: "Alice Mac", platform: "desktop" };
    if (username) body.username = username;
    const res = await fetch(`${origin}/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const paired = await pairDesktop("alice", "alice-old-pass-123");
  assert.equal(paired.status, 201);
  assert.equal(paired.json.user.username, "alice");
  const aliceToken = paired.json.token;

  // Wrong old password must be rejected (401) over POST /local/account/password.
  const wrongOld = await fetch(`${origin}/local/account/password`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: "wrong-password-123", newPassword: "alice-new-pass-456" }),
  });
  assert.equal(wrongOld.status, 401);

  // Too-short new password rejected (400).
  const weakNew = await fetch(`${origin}/local/account/password`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: "alice-old-pass-123", newPassword: "short" }),
  });
  assert.equal(weakNew.status, 400);

  // Valid change succeeds (200).
  const changed = await fetch(`${origin}/local/account/password`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: "alice-old-pass-123", newPassword: "alice-new-pass-456" }),
  });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).ok, true);

  // Old password no longer works; new password logs in cleanly.
  assert.equal((await pairDesktop("alice", "alice-old-pass-123")).status, 401);
  assert.equal((await pairDesktop("alice", "alice-new-pass-456")).status, 201);

  // Web route POST /web/api/password works with browser cookie and enforces currentPassword.
  Object.defineProperty(server.webClient, "available", { value: true, configurable: true });
  const webDevice = await server.auth.addWebDevice("Alice Browser", { userId: alice.id });
  const webCookie = server.webClient.sessionCookie(webDevice.token, webOrigin).split(";")[0];
  const webHeaders = { "content-type": "application/json", "x-rokbot-web": "1", origin: webOrigin, cookie: webCookie };

  const webWrong = await fetch(`${webOrigin}/web/api/password`, {
    method: "POST",
    headers: webHeaders,
    body: JSON.stringify({ currentPassword: "alice-old-pass-123", newPassword: "alice-web-pass-789" }),
  });
  assert.equal(webWrong.status, 401);
  assert.equal((await webWrong.json()).error, "当前密码不正确");

  const webOk = await fetch(`${webOrigin}/web/api/password`, {
    method: "POST",
    headers: webHeaders,
    body: JSON.stringify({ currentPassword: "alice-new-pass-456", newPassword: "alice-web-pass-789" }),
  });
  assert.equal(webOk.status, 200);

  assert.equal((await pairDesktop("alice", "alice-new-pass-456")).status, 401);
  assert.equal((await pairDesktop("alice", "alice-web-pass-789")).status, 201);

  // Web client workspace also calls /local/account/password through the web listener.
  const webLocalOk = await fetch(`${webOrigin}/local/account/password`, {
    method: "POST",
    headers: webHeaders,
    body: JSON.stringify({ currentPassword: "alice-web-pass-789", newPassword: "alice-final-pass-000" }),
  });
  assert.equal(webLocalOk.status, 200);
  await assert.rejects(
    server.auth.pair({ username: "alice", password: "alice-web-pass-789", deviceName: "Alice Check", platform: "desktop" }),
    (err) => err.status === 401,
  );
  const aliceFinal = await server.auth.pair({
    username: "alice", password: "alice-final-pass-000", deviceName: "Alice Check", platform: "desktop",
  });
  assert.ok(aliceFinal.token);

  // Primary admin self-service password change also keeps state.admin synced.
  await assert.rejects(
    server.auth.changePassword(PRIMARY_USER_ID, "wrong-admin-pass", "admin-next-pass-999"),
    (err) => err.status === 401,
  );
  await server.auth.changePassword(PRIMARY_USER_ID, ADMIN_PW, "admin-next-pass-999");
  await assert.rejects(
    server.auth.pair({ password: ADMIN_PW, deviceName: "Admin Check", platform: "desktop" }),
    (err) => err.status === 401,
  );
  const adminNext = await server.auth.pair({
    password: "admin-next-pass-999", deviceName: "Admin Check", platform: "desktop",
  });
  assert.ok(adminNext.token);
});

test("invite links let admins invite new users via a public landing page and enforce single-use and revocation", { skip }, async (t) => {
  const { server, origin, adminCookie, consoleReq } = await boot(t);

  // Admin creates an invite link for a member with high box quota.
  const created = await consoleReq(adminCookie, "POST", "/admin/api/invites", {
    role: "member",
    boxPreset: "high",
    expiresHours: 24,
    note: "Engineering",
  });
  assert.equal(created.status, 201);
  assert.ok(created.json.token);
  assert.equal(created.json.url, `${origin}/invite/${created.json.token}`);
  assert.equal(created.json.invite.status, "active");

  // Invite list never exposes raw token or hash.
  const listRes = await consoleReq(adminCookie, "GET", "/admin/api/invites");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.invites.length, 1);
  assert.equal("tokenHash" in listRes.json.invites[0], false);
  assert.equal("token" in listRes.json.invites[0], false);

  // Public landing page returns HTML without admin auth.
  const pageRes = await fetch(`${origin}/invite/${created.json.token}`);
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /invite-form/);

  // Public inspect endpoint returns invite metadata.
  const inspectRes = await fetch(`${origin}/api/public/invites/${created.json.token}`);
  assert.equal(inspectRes.status, 200);
  const info = await inspectRes.json();
  assert.equal(info.role, "member");
  assert.equal(info.boxPreset, "high");
  assert.equal(info.note, "Engineering");

  // Accepting the invite creates the user, workspace, and box quota, and allows immediate login.
  const acceptRes = await fetch(`${origin}/api/public/invites/${created.json.token}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "diana", displayName: "Diana", password: "diana-password-123" }),
  });
  assert.equal(acceptRes.status, 201);
  const accepted = await acceptRes.json();
  assert.equal(accepted.user.username, "diana");
  assert.equal(accepted.user.role, "member");
  assert.equal(accepted.user.box.quota.cpus, 4);
  assert.equal(accepted.user.box.quota.memoryMb, 8192);

  const dianaPaired = await server.auth.pair({
    username: "diana", password: "diana-password-123", deviceName: "Diana Mac", platform: "desktop",
  });
  assert.ok(dianaPaired.token);

  // Single-use: inspecting or accepting again fails with 410.
  const reuseRes = await fetch(`${origin}/api/public/invites/${created.json.token}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "diana2", password: "diana2-password-123" }),
  });
  assert.equal(reuseRes.status, 410);

  // Revoking an unused invite invalidates it immediately.
  const second = await consoleReq(adminCookie, "POST", "/admin/api/invites", { role: "member" });
  assert.equal(second.status, 201);
  const revoked = await consoleReq(adminCookie, "DELETE", `/admin/api/invites/${second.json.invite.id}`);
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(`${origin}/api/public/invites/${second.json.token}`)).status, 404);
});

test("clearing a user's Bot data removes their Bots and memory while preserving their account and active devices", { skip }, async (t) => {
  const { server, coreState, adminCookie, consoleReq, deviceReq } = await boot(t);
  const bob = (await consoleReq(adminCookie, "POST", "/admin/api/users", {
    username: "bob", password: "bob-password-123", role: "member",
  })).json.user;
  const bobDevice = await server.auth.pair({ username: "bob", password: "bob-password-123", deviceName: "Bob Mac", platform: "desktop" });
  const adminDevice = await server.auth.pair({ password: ADMIN_PW, deviceName: "Admin Mac", platform: "desktop" });

  const bobBot = (await deviceReq(bobDevice.token, "/api/createAgent", { name: "Bob Bot" })).json.id;
  const adminBot = (await deviceReq(adminDevice.token, "/api/createAgent", { name: "Admin Bot" })).json.id;
  assert.equal(server.tenants.ownerOf(bobBot), bob.id);
  assert.equal(server.tenants.ownerOf(adminBot), PRIMARY_USER_ID);

  // Clear Bob's Bot data only, keeping Bob's account and device intact.
  const cleared = await consoleReq(adminCookie, "POST", `/admin/api/users/${bob.id}/clear-data`, {});
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.accountPreserved, true);
  assert.equal(cleared.json.deletedAgents, 1);
  assert.equal(cleared.json.pendingAgents, 0);

  // Bob's Bot is gone; Admin's Bot is untouched.
  assert.equal(coreState.agents.has(bobBot), false);
  assert.equal(server.tenants.ownerOf(bobBot), null);
  assert.equal(coreState.agents.has(adminBot), true);

  // Bob's account and existing device token remain valid and can create new Bots.
  assert.ok(server.auth.user(bob.id));
  assert.ok(server.auth.authenticate(bobDevice.token));
  const nextBot = await deviceReq(bobDevice.token, "/api/createAgent", { name: "Bob Fresh Bot" });
  assert.equal(nextBot.status, 200);
  assert.equal(server.tenants.ownerOf(nextBot.json.id), bob.id);
});
