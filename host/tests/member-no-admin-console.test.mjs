// The Host console is for the administrator only. Member accounts keep the apps, their paired
// devices and the web client, but /admin, its pages and every /admin/api route refuse them.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PRIMARY_USER_ID } from "../server/tenants.mjs";

const HAS_SERVER_DEPS = existsSync(new URL("../server/node_modules/ws", import.meta.url));
const REJECTED = "普通用户不能登录 Host 后台，请使用客户端登录";

test("member accounts are refused at the Host console while admins keep it", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-member-console-"));
  const hostDataDir = join(dataDir, "host-data");
  const core = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/api/listAgents" ? [] : { ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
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
  const webOrigin = `http://127.0.0.1:${server.webServer.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const cookieFrom = (res) => res.headers.get("set-cookie")?.split(";")[0] ?? "";
  const jsonHeaders = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const login = (body) => fetch(`${origin}/admin/api/login`, { method: "POST", headers: jsonHeaders, body: JSON.stringify(body) });
  const consoleCall = async (path, { method = "GET", cookie, headers = {} } = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method !== "GET" ? jsonHeaders : {}),
        ...headers,
      },
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const errorText = (text) => {
    const body = JSON.parse(text).error;
    return typeof body === "object" ? body.error : body;
  };

  // Administrator setup, then one member account and one paired member device.
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setup.status, 200);
  const adminCookie = cookieFrom(setup);
  const createBob = await fetch(`${origin}/admin/api/users`, {
    method: "POST",
    headers: { ...jsonHeaders, cookie: adminCookie },
    body: JSON.stringify({ username: "bob", displayName: "Bob", password: "bob-password-123", role: "member" }),
  });
  assert.equal(createBob.status, 201);
  const bob = (await createBob.json()).user;
  const pairing = await fetch(`${origin}/admin/api/pairing-keys`, {
    method: "POST",
    headers: { ...jsonHeaders, cookie: adminCookie },
    body: JSON.stringify({ userId: bob.id }),
  });
  assert.equal(pairing.status, 201);
  const paired = await fetch(`${origin}/connect/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingKey: (await pairing.json()).pairingKey, deviceName: "Bob Mac", platform: "desktop" }),
  });
  assert.equal(paired.status, 201);
  const bobToken = (await paired.json()).token;

  // 1. A member's username and password get a 403 and no rokbot_admin cookie.
  const sessionsBefore = server.auth.store.value.sessions.length;
  const bobLogin = await login({ username: "bob", password: "bob-password-123" });
  assert.equal(bobLogin.status, 403);
  assert.equal(bobLogin.headers.get("set-cookie"), null);
  assert.equal(errorText(await bobLogin.text()), REJECTED);
  // No session is minted for the member at all, so repeated attempts cannot push the
  // administrator's sessions out of the bounded session list.
  assert.equal(server.auth.store.value.sessions.length, sessionsBefore, "the refused sign-in stores nothing");
  await assert.rejects(
    server.auth.login("bob-password-123", { username: "bob", adminOnly: true }),
    (error) => error.status === 403 && error.message === REJECTED && error.appCode === "member-console-closed",
  );
  assert.equal(server.auth.store.value.sessions.length, sessionsBefore);
  assert.equal(server.auth.sessionInfo(adminCookie.split("=")[1])?.role, "admin", "the administrator stays signed in");
  // A wrong member password is still just a 401, without leaking the console rule.
  const wrong = await login({ username: "bob", password: "wrong-password" });
  assert.equal(wrong.status, 401);
  assert.notEqual(errorText(await wrong.text()), REJECTED);
  // The administrator paths keep working: password only, and username + password.
  const adminByPassword = await login({ password: "admin-password-123" });
  assert.equal(adminByPassword.status, 200);
  assert.match(cookieFrom(adminByPassword), /^rokbot_admin=[A-Za-z0-9_-]{20,}/);
  assert.equal((await consoleCall("/admin/api/status", { cookie: cookieFrom(adminByPassword) })).status, 200,
    "the cookie an administrator is handed is a live session");
  const adminByUsername = await login({ username: "admin", password: "admin-password-123" });
  assert.equal(adminByUsername.status, 200);
  assert.match(cookieFrom(adminByUsername), /^rokbot_admin=[A-Za-z0-9_-]{20,}/);
  assert.equal(JSON.parse((await consoleCall("/admin/api/session", { cookie: cookieFrom(adminByUsername) })).text).user.role, "admin");

  // 2. A member session can only be one a store kept from a build that still let members in.
  // Auth.login without `adminOnly` is that older behaviour; the console refuses such a session
  // wherever it turns up and drops it together with its cookie.
  const staleMemberSession = async () => {
    const token = await server.auth.login("bob-password-123", { username: "bob" });
    assert.equal(server.auth.sessionInfo(token)?.role, "member");
    return token;
  };
  for (const path of ["/admin/api/session", "/admin/api/model", "/admin/api/status", "/admin/api/users", "/admin/api/diagnostics", "/admin", "/admin/", "/"]) {
    const token = await staleMemberSession();
    const res = await consoleCall(path, { cookie: `rokbot_admin=${token}` });
    assert.equal(res.status, 403, `${path} must refuse a member session`);
    assert.equal(errorText(res.text), REJECTED);
    assert.match(res.headers.get("set-cookie") ?? "", /^rokbot_admin=; .*Max-Age=0/, `${path} clears the cookie`);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /text\/html/, `${path} sends no page to a member`);
    assert.equal(server.auth.sessionInfo(token), null, `${path} drops the session itself, not only the cookie`);
    // Replaying the dead cookie is an ordinary signed-out request.
    if (path.startsWith("/admin/api/") && path !== "/admin/api/session")
      assert.equal((await consoleCall(path, { cookie: `rokbot_admin=${token}` })).status, 401);
  }
  // Writes are refused the same way, before the route looks at anything.
  {
    const token = await staleMemberSession();
    const res = await consoleCall("/admin/api/pairing-keys", { method: "POST", cookie: `rokbot_admin=${token}` });
    assert.equal(res.status, 403);
    assert.equal(errorText(res.text), REJECTED);
    assert.equal(server.auth.sessionInfo(token), null);
  }
  // A cookie that names no session is simply not signed in: the page shell still asks for a sign-in.
  assert.equal((await consoleCall("/admin/api/session", { cookie: "rokbot_admin=not-a-real-token" })).status, 200);
  assert.equal((await consoleCall("/admin", { cookie: "rokbot_admin=not-a-real-token" })).status, 200);
  // An anonymous visitor still gets the page shell, which asks for a sign-in; only members are refused.
  for (const path of ["/admin", "/admin/"]) {
    const res = await consoleCall(path);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  }
  assert.equal((await consoleCall("/admin/api/session")).status, 200);
  assert.equal(JSON.parse((await consoleCall("/admin/api/session")).text).authenticated, false);
  // A member device token is not a console credential either.
  assert.equal((await consoleCall("/admin/api/model", { headers: { authorization: `Bearer ${bobToken}` } })).status, 401);
  // The connector result page is shown to any device's browser and is not part of the console.
  {
    const token = await staleMemberSession();
    assert.equal((await consoleCall("/connectors/result", { cookie: `rokbot_admin=${token}` })).status, 200);
    await server.auth.logout(token);
  }

  // 3. The administrator still has the console.
  const console = await consoleCall("/admin/api/session", { cookie: adminCookie });
  assert.equal(console.status, 200);
  assert.deepEqual(
    { authenticated: JSON.parse(console.text).authenticated, role: JSON.parse(console.text).user.role },
    { authenticated: true, role: "admin" },
  );
  const adminPage = await consoleCall("/admin", { cookie: adminCookie });
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.headers.get("content-type") ?? "", /text\/html/);
  assert.match(adminPage.text, /app\.js/);
  for (const path of ["/admin/api/model", "/admin/api/status", "/admin/api/users"])
    assert.equal((await consoleCall(path, { cookie: adminCookie })).status, 200, path);
  assert.equal((await consoleCall(`/admin/api/users/${bob.id}`, {
    method: "PATCH",
    cookie: adminCookie,
    headers: { "x-rokbot-csrf": "1", origin },
  })).status, 400, "the admin still reaches the users API (and its body check)");

  // 4. Members keep the device API, so the web client's member sign-in path stays open.
  const listBob = await fetch(`${origin}/api/listAgents`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(listBob.status, 200);
  assert.deepEqual(await listBob.json(), []);
  const status = await fetch(`${origin}/local/status`, { headers: { authorization: `Bearer ${bobToken}` } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).role, "member");

  // /web/api/pair signs members into the web client with their own account (no console involved).
  // It needs an installed web bundle; the Host image may or may not ship one, either branch is asserted.
  await server.webClient.setEnabled(true).catch(() => {});
  let webPairCovered = false;
  if (server.webClient.available) {
    webPairCovered = true;
    const webPair = await fetch(`${webOrigin}/web/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-rokbot-web": "1", origin: webOrigin },
      body: JSON.stringify({ username: "bob", password: "bob-password-123", deviceName: "Bob browser" }),
    });
    assert.equal(webPair.status, 201);
    assert.equal((await webPair.json()).userId, bob.id);
    assert.match(webPair.headers.get("set-cookie") ?? "", /^rokbot_web=/);
    assert.equal((webPair.headers.get("set-cookie") ?? "").includes("rokbot_admin"), false);
  } else {
    // Without a web bundle the session layer still signs members in exactly as the web client would.
    const webDevice = await server.auth.pair({ password: "bob-password-123", username: "bob", deviceName: "Bob browser" }, { web: true });
    assert.equal(server.auth.authenticate(webDevice.token).userId, bob.id);
  }

  // 5. An administrator who is made a member loses the console on the next request, and gets it
  // back when the role is restored.
  const createCarol = await fetch(`${origin}/admin/api/users`, {
    method: "POST",
    headers: { ...jsonHeaders, cookie: adminCookie },
    body: JSON.stringify({ username: "carol", displayName: "Carol", password: "carol-password-123", role: "admin" }),
  });
  assert.equal(createCarol.status, 201);
  const carol = (await createCarol.json()).user;
  const carolToken = await server.auth.login("carol-password-123", { username: "carol", adminOnly: true });
  assert.equal((await consoleCall("/admin/api/status", { cookie: `rokbot_admin=${carolToken}` })).status, 200);
  const demote = await fetch(`${origin}/admin/api/users/${carol.id}`, {
    method: "PATCH",
    headers: { ...jsonHeaders, cookie: adminCookie },
    body: JSON.stringify({ role: "member" }),
  });
  assert.equal(demote.status, 200);
  // The role change itself ends her sessions, so the old cookie is simply signed out.
  assert.equal(server.auth.sessionInfo(carolToken), null);
  assert.equal((await consoleCall("/admin/api/status", { cookie: `rokbot_admin=${carolToken}` })).status, 401);
  await assert.rejects(
    server.auth.login("carol-password-123", { username: "carol", adminOnly: true }),
    (error) => error.status === 403 && error.message === REJECTED,
  );
  // The admin's id and role are untouched.
  assert.equal(server.auth.user(PRIMARY_USER_ID).role, "admin");
  t.diagnostic(`/web/api/pair member sign-in exercised: ${webPairCovered}`);
});
