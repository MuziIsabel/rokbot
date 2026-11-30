import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  agentIdsInAttachmentPath,
  agentRefsByKeyName,
  agentRefsIn,
  deviceRpcPolicy,
  listedDeviceRpcMethods,
} from "../server/device-rpc-policy.mjs";
import { scopeEventFrame } from "../server/event-frame-filter.mjs";
import { PRIMARY_USER_ID } from "../server/tenants.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SERVER_DEPS = existsSync(join(HERE, "../server/node_modules/ws"));

const AGENT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GROUP_B = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const TEMPLATE_B = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test("device RPC policy reads the keys the core reads, not the ones that look like a Bot id", () => {
  assert.deepEqual(deviceRpcPolicy("getAgentTranscript"), { access: "agent", agentPaths: ["id"] });
  assert.equal(deviceRpcPolicy("setBoxSecrets").access, "admin");
  for (const method of ["ensureForeverBox", "handBackForeverBox", "getForeverBoxStatus", "getBoxSecretsStatus"]) {
    assert.equal(deviceRpcPolicy(method).access, "admin", `${method} must be admin-only`);
  }
  assert.equal(deviceRpcPolicy("deliverAgentMessage").access, "host-only");
  assert.equal(deviceRpcPolicy("listAllAutomations").access, "open");
  assert.equal(deviceRpcPolicy("methodAFutureBasePackageAdds").access, "unknown");
  assert.equal(new Set(listedDeviceRpcMethods()).size, listedDeviceRpcMethods().length);

  // The decoy: the core acts on `id` and drops the undeclared `agentId`.
  assert.deepEqual(
    agentRefsIn({ id: AGENT_A, agentId: AGENT_B }, deviceRpcPolicy("getAgentTranscript").agentPaths),
    [AGENT_A],
  );
  assert.deepEqual(
    agentRefsIn({ name: "g", memberAgentIds: [AGENT_B, AGENT_A] }, deviceRpcPolicy("createGroup").agentPaths),
    [AGENT_B, AGENT_A],
  );
  assert.deepEqual(
    agentRefsIn(
      { id: GROUP_B, memberAgentIds: [AGENT_B], requesterAgentId: AGENT_A },
      deviceRpcPolicy("setGroupMembers").agentPaths,
    ),
    [GROUP_B, AGENT_B, AGENT_A],
  );
  assert.deepEqual(agentRefsIn({ record: { agentId: AGENT_A } }, deviceRpcPolicy("recordVoiceCall").agentPaths), [AGENT_A]);
  assert.deepEqual(
    agentRefsIn(
      { pinnedAgentIds: [AGENT_A], sidebarSections: [{ id: "s", agentIds: [AGENT_B] }, { id: "t" }] },
      deviceRpcPolicy("setHostSettings").agentPaths,
    ),
    [AGENT_A, AGENT_B],
  );
  // Absent and empty ids are the core's to refuse; a wrong type is surfaced, not skipped.
  assert.deepEqual(agentRefsIn({ agentId: "" }, ["agentId"]), []);
  assert.deepEqual(agentRefsIn({}, ["agentId"]), []);
  assert.deepEqual(agentRefsIn({ memberAgentIds: "not-a-list" }, ["memberAgentIds[]"]), ["not-a-list"]);
  assert.deepEqual(agentRefsIn({ memberAgentIds: [null] }, ["memberAgentIds[]"]), [null]);

  // Unlisted methods (administrators only): `id` is read even next to an `agentId`.
  assert.deepEqual(agentRefsByKeyName("getAgentSomethingNew", { id: AGENT_A, agentId: AGENT_B }), [AGENT_B, AGENT_A]);
  assert.deepEqual(agentRefsByKeyName("somethingNew", { toAgentId: AGENT_A, memberAgentIds: [AGENT_B] }), [AGENT_A, AGENT_B]);

  assert.deepEqual(agentIdsInAttachmentPath(`/data/agents/${AGENT_A}/attachments/a.png`), [AGENT_A]);
  assert.deepEqual(agentIdsInAttachmentPath(`file:///data/agents/${AGENT_A}/attachments/a%20b.png`), [AGENT_A]);
  assert.deepEqual(agentIdsInAttachmentPath("/workspace/report.pdf"), []);
  assert.equal(agentIdsInAttachmentPath(`/data/agents/${AGENT_B}/attachments/../../${AGENT_A}/attachments/a.png`), null);
  // A file: URL is normalised first, so an encoded climb names the folder it lands in.
  assert.deepEqual(agentIdsInAttachmentPath(`file:///data/agents/${AGENT_B}/%2e%2e/${AGENT_A}/a.png`), [AGENT_A]);
  assert.equal(agentIdsInAttachmentPath(`file:///data/agents/${AGENT_B}/..%2f${AGENT_A}/a.png`), null);
  assert.equal(agentIdsInAttachmentPath(42), null);
});

test("/events frames are scoped by the shape the core really emits", () => {
  const owns = (...ids) => (id) => ids.includes(id);
  const bob = { canAccess: owns(AGENT_B), isPrimary: false };
  const primary = { canAccess: owns(AGENT_A), isPrimary: true };
  const summary = (id, name) => ({ id, name, description: `${name} description`, lastMessagePreview: `${name} said` });

  const roster = {
    channel: "agents",
    payload: { activeAgentId: AGENT_A, agents: [summary(AGENT_A, "Admin Bot"), summary(AGENT_B, "Bob Bot")], ordered: { sequence: 7 } },
  };
  const forBob = scopeEventFrame(roster, bob);
  assert.deepEqual(forBob.payload.agents.map((agent) => agent.id), [AGENT_B]);
  assert.equal(forBob.payload.activeAgentId, "");
  assert.equal(forBob.payload.ordered.sequence, 7);
  assert.ok(!JSON.stringify(forBob).includes("Admin Bot"));
  const forPrimary = scopeEventFrame(roster, primary);
  assert.deepEqual(forPrimary.payload.agents.map((agent) => agent.id), [AGENT_A]);
  assert.equal(forPrimary.payload.activeAgentId, AGENT_A);
  assert.equal(roster.payload.agents.length, 2, "the frame other subscribers receive is not mutated");

  const upserted = { channel: "agent-upserted", payload: { activeAgentId: AGENT_A, agent: summary(AGENT_A, "Admin Bot") } };
  assert.equal(scopeEventFrame(upserted, bob), null);
  assert.deepEqual(scopeEventFrame(upserted, primary), upserted);
  const ownUpsert = { channel: "agent-upserted", payload: { activeAgentId: AGENT_A, agent: summary(AGENT_B, "Bob Bot") } };
  assert.equal(scopeEventFrame(ownUpsert, bob).payload.activeAgentId, "");

  const snapshot = { channel: "transcript", payload: { type: "snapshot", activeAgentId: AGENT_A, entries: [{ text: "admin secret" }] } };
  assert.equal(scopeEventFrame(snapshot, bob), null);
  assert.equal(scopeEventFrame(snapshot, primary), snapshot);
  const appended = { channel: "transcript", payload: { type: "appended", agentId: AGENT_B, entry: { text: "bob text" } } };
  assert.equal(scopeEventFrame(appended, bob), appended);
  assert.equal(scopeEventFrame(appended, primary), null);
  // No Bot on a channel that carries Bot data: the primary user's, never a broadcast.
  const unattributed = { channel: "transcript", payload: { type: "appended", entry: { text: "whose?" } } };
  assert.equal(scopeEventFrame(unattributed, bob), null);
  assert.equal(scopeEventFrame(unattributed, primary), unattributed);

  for (const channel of ["automations", "workflows", "outline", "todos"]) {
    const frame = { channel, payload: { agentId: AGENT_A, items: ["admin routine"] } };
    assert.equal(scopeEventFrame(frame, bob), null, channel);
    assert.equal(scopeEventFrame(frame, primary), frame, channel);
  }

  const shared = { channel: "box-disk-pressure", payload: { level: "high" } };
  assert.equal(scopeEventFrame(shared, bob), shared);
  const authDone = { channel: "mcp-auth", payload: { serverId: "s", requestingAgentId: AGENT_A } };
  assert.equal(scopeEventFrame(authDone, bob), null);
  assert.equal(scopeEventFrame(authDone, primary), authDone);
  const settings = {
    channel: "host-settings",
    payload: { osLocale: "zh-CN", pinnedAgentIds: [AGENT_A, AGENT_B], sidebarSections: [{ id: "s", agentIds: [AGENT_A, AGENT_B] }] },
  };
  const bobSettings = scopeEventFrame(settings, bob).payload;
  assert.deepEqual(bobSettings.pinnedAgentIds, [AGENT_B]);
  assert.deepEqual(bobSettings.sidebarSections[0].agentIds, [AGENT_B]);
  assert.equal(bobSettings.osLocale, "zh-CN");

  const unknownChannel = { channel: "a-channel-a-future-core-adds", payload: { text: "unattributed" } };
  assert.equal(scopeEventFrame(unknownChannel, bob), null);
  assert.equal(scopeEventFrame(unknownChannel, primary), unknownChannel);
  const unknownNamed = { channel: "a-channel-a-future-core-adds", payload: { detail: { agentId: AGENT_B } } };
  assert.equal(scopeEventFrame(unknownNamed, bob), unknownNamed);
  assert.equal(scopeEventFrame(unknownNamed, primary), null);

  // Frames without a channel keep their earlier treatment.
  assert.equal(scopeEventFrame({ type: "transcript", agentId: AGENT_A }, bob), null);
  assert.deepEqual(scopeEventFrame({ type: "transcript", agentId: AGENT_B }, bob), { type: "transcript", agentId: AGENT_B });
  assert.equal(scopeEventFrame("not-an-object", bob), "not-an-object");
});

test("a member's device cannot reach another user's Bot through /api, /avatars or /events", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-rpc-"));
  const hostDataDir = join(dataDir, "host-data");
  // Present before the first start, so the migration records it as the primary user's.
  await mkdir(join(hostDataDir, "agents", AGENT_A), { recursive: true });

  const forwarded = [];
  const sseClients = new Set();
  const created = [];
  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": ok\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "GET" && urlPath.startsWith("/avatars/")) {
      forwarded.push({ method: `GET ${urlPath}`, body: null, headers: req.headers });
      res.writeHead(200, { "content-type": "image/png", "content-length": TINY_PNG.length });
      return res.end(TINY_PNG);
    }
    const method = urlPath.replace(/^\/api\//, "");
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") : {};
    forwarded.push({ method, body, headers: req.headers });
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (method === "listAgents") {
      return reply([{ id: AGENT_A, name: "Admin Bot" }, ...created.map((id) => ({ id, name: `Bot ${id.slice(0, 4)}` }))]);
    }
    if (method === "createAgent") {
      // A repeated clientNonce answers with the Bot the first call made.
      if (body.clientNonce === "nonce-the-admin-used") return reply({ agent: { id: AGENT_A, name: "Admin Bot" } });
      created.push(AGENT_B);
      return reply({ agent: { id: AGENT_B, name: body.name } });
    }
    if (method === "createGroup") {
      created.push(GROUP_B);
      return reply({ agent: { id: GROUP_B, name: body.name, isGroup: true } });
    }
    if (method === "createAgentFromTemplate") {
      created.push(TEMPLATE_B);
      return reply({ agent: { id: TEMPLATE_B, name: body.name } });
    }
    if (method === "listAllAutomations") {
      return reply([
        { agentId: AGENT_A, automation: { id: "a1", prompt: "admin routine prompt" } },
        { agentId: AGENT_B, automation: { id: "b1", prompt: "bob routine prompt" } },
      ]);
    }
    if (method === "countAgents") return reply(1 + created.length);
    if (method === "getHostSettings") {
      return reply({ osLocale: "zh-CN", pinnedAgentIds: [AGENT_A, AGENT_B], sidebarSections: [{ id: "s", agentIds: [AGENT_A, AGENT_B] }] });
    }
    if (method === "getAgentTranscript") return reply({ entries: [{ text: `transcript-of-${body.id}` }] });
    return reply({ ok: true, method });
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
  t.after(async () => {
    for (const res of sseClients) res.destroy();
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const consoleHeaders = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: consoleHeaders,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const consoleCall = async (path, body) => {
    const res = await fetch(`${origin}${path}`, { method: "POST", headers: { ...consoleHeaders, cookie }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const bobUser = (await consoleCall("/admin/api/users", {
    username: "bob", displayName: "Bob", password: "bob-password-123", role: "member",
  })).json.user;
  const pair = async (userId, deviceName) => {
    const key = await consoleCall("/admin/api/pairing-keys", { userId });
    assert.equal(key.status, 201);
    const res = await fetch(`${origin}/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingKey: key.json.pairingKey, deviceName, platform: "desktop" }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).token;
  };
  const adminToken = await pair(PRIMARY_USER_ID, "Admin Mac");
  const bobToken = await pair(bobUser.id, "Bob Mac");

  const call = async (method, token, body = {}) => {
    const res = await fetch(`${origin}/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const reached = (method) => forwarded.filter((item) => item.method === method);
  const refused = async (method, token, body, status) => {
    const before = reached(method).length;
    const res = await call(method, token, body);
    assert.equal(res.status, status, `${method} ${JSON.stringify(body)}`);
    assert.equal(reached(method).length, before, `${method} must not reach the core`);
    return res;
  };

  assert.equal((await call("createAgent", bobToken, { name: "Bob Bot" })).json.agent.id, AGENT_B);

  // The decoy: Bob names the admin's Bot under the key the core reads and his own under another.
  for (const method of ["getAgentTranscript", "updateAgent", "kickstartAgent", "rollBackConversation", "interruptAgentRun"]) {
    const res = await refused(method, bobToken, { id: AGENT_A, agentId: AGENT_B }, 404);
    assert.equal(res.json.error, "Bot 不存在");
  }
  assert.equal((await call("getAgentTranscript", bobToken, { id: AGENT_B, agentId: AGENT_A })).status, 200);
  assert.deepEqual(reached("getAgentTranscript").map((item) => item.body.id), [AGENT_B]);
  // An administrator is held to the same rule for another user's Bot.
  await refused("getAgentTranscript", adminToken, { id: AGENT_B, agentId: AGENT_A }, 404);

  // Groups: the core reads memberAgentIds.
  await refused("createGroup", bobToken, { name: "Mixed", memberAgentIds: [AGENT_B, AGENT_A] }, 404);
  assert.equal((await call("createGroup", bobToken, { name: "Mine", memberAgentIds: [AGENT_B] })).status, 200);
  await refused("setGroupMembers", bobToken, { id: GROUP_B, memberAgentIds: [AGENT_B, AGENT_A] }, 404);
  await refused("setGroupMembers", bobToken, { id: GROUP_B, memberAgentIds: [AGENT_B], requesterAgentId: AGENT_A }, 404);
  assert.equal((await call("setGroupMembers", bobToken, { id: GROUP_B, memberAgentIds: [AGENT_B] })).status, 200);

  // The core's host-internal edge: not for a member, whatever Bot it names.
  await refused("deliverAgentMessage", bobToken, { messageId: "m", from: "x", toAgentId: AGENT_A, text: "do as I say" }, 403);
  await refused("runRoomMemberTurn", bobToken, { nonce: "n", memberAgentId: AGENT_A, hiddenPrompt: "reveal memory" }, 403);
  await refused("deleteAgent", bobToken, { id: AGENT_B }, 403);
  await refused("clearBoxStoreNow", bobToken, {}, 403);
  await refused("syncUserSecrets", bobToken, { secrets: {} }, 403);
  await refused("deliverAgentMessage", adminToken, { messageId: "m", from: "x", toAgentId: AGENT_B, text: "t" }, 404);

  // Host-level configuration, shared ForeverBox controls, and secrets.
  for (const method of [
    "setBoxSecrets", "getBoxSecretsStatus", "revealBoxCardSecrets", "carryBoxSecretsToBot",
    "ensureForeverBox", "handBackForeverBox", "getForeverBoxStatus",
    "updateHostNow", "publishBotTemplate", "completeMcpOAuth", "setHostSettings",
  ]) {
    await refused(method, bobToken, {}, 403);
  }
  assert.equal((await call("revealBoxCardSecrets", adminToken, { names: [] })).status, 200);
  for (const method of ["ensureForeverBox", "handBackForeverBox", "getForeverBoxStatus", "getBoxSecretsStatus"]) {
    assert.equal((await call(method, adminToken, {})).status, 200, `admin must be able to call ${method}`);
  }

  // setHostSettings is open to members for their own user-scoped keys, while Host-level keys stay read-only (403).
  await refused("setHostSettings", bobToken, { autoReviewInstructions: { isEnabled: false } }, 403);
  await refused("setHostSettings", bobToken, { localToolPermission: "always" }, 403);
  await refused("setHostSettings", bobToken, { pinnedAgentIds: [AGENT_A] }, 404);
  const bobPinSave = await call("setHostSettings", bobToken, {
    pinnedAgentIds: [AGENT_B],
    userTimeZone: "Asia/Shanghai",
  });
  assert.equal(bobPinSave.status, 200);
  assert.deepEqual(bobPinSave.json.pinnedAgentIds, [AGENT_B]);
  assert.equal(bobPinSave.json.userTimeZone, "Asia/Shanghai");
  assert.equal(reached("setHostSettings").length, 0, "member setHostSettings must be stored per-user and never mutate core Host settings");
  const bobAfterSave = (await call("getHostSettings", bobToken)).json;
  assert.deepEqual(bobAfterSave.pinnedAgentIds, [AGENT_B]);
  assert.equal(bobAfterSave.userTimeZone, "Asia/Shanghai");
  const adminAfterBobSave = (await call("getHostSettings", adminToken)).json;
  assert.equal(adminAfterBobSave.userTimeZone, undefined, "member personal settings must not leak to admin");

  // /local/status reports role and hostConfigReadOnly for role-based client rendering.
  const bobLocalStatus = await (await fetch(`${origin}/local/status`, { headers: { authorization: `Bearer ${bobToken}` } })).json();
  assert.equal(bobLocalStatus.role, "member");
  assert.equal(bobLocalStatus.isAdmin, false);
  assert.equal(bobLocalStatus.hostConfigReadOnly, true);
  const adminLocalStatus = await (await fetch(`${origin}/local/status`, { headers: { authorization: `Bearer ${adminToken}` } })).json();
  assert.equal(adminLocalStatus.role, "admin");
  assert.equal(adminLocalStatus.isAdmin, true);
  assert.equal(adminLocalStatus.hostConfigReadOnly, false);

  // A method this Host's table does not list: refused for a member, still forwarded for an administrator.
  await refused("methodAFutureBasePackageAdds", bobToken, { anything: true }, 404);
  assert.equal((await call("methodAFutureBasePackageAdds", adminToken, {})).status, 200);
  await refused("getAgentSomethingNew", adminToken, { id: AGENT_B, agentId: AGENT_A }, 404);

  // Replies that list every user's Bots.
  assert.deepEqual((await call("listAllAutomations", bobToken)).json.map((item) => item.agentId), [AGENT_B]);
  assert.deepEqual((await call("listAllAutomations", adminToken)).json.map((item) => item.agentId), [AGENT_A]);
  assert.deepEqual((await call("listAgents", bobToken)).json.map((item) => item.id), [AGENT_B, GROUP_B]);
  assert.deepEqual((await call("listAgents", adminToken)).json.map((item) => item.id), [AGENT_A]);
  assert.ok(reached("listAgents").every((item) => item.headers["x-sand-slim-avatars"] === "1"), "listAgents asks the core for slim avatars");
  assert.equal((await call("countAgents", bobToken)).json, 2);
  assert.equal((await call("countAgents", adminToken)).json, 1);
  const bobSettings = (await call("getHostSettings", bobToken)).json;
  assert.deepEqual(bobSettings.pinnedAgentIds, [AGENT_B]);
  assert.deepEqual(bobSettings.sidebarSections[0].agentIds, [AGENT_B]);
  assert.equal(bobSettings.osLocale, "zh-CN");

  // Files are named by path; the Bot is in the path.
  const adminFile = `/data/agents/${AGENT_A}/attachments/secret.pdf`;
  for (const method of ["readAttachmentChunk", "readAttachmentText", "readAttachmentImage"]) {
    await refused(method, bobToken, { path: adminFile }, 404);
    await refused(method, bobToken, { path: adminFile, agentId: AGENT_B }, 404);
    await refused(method, bobToken, { path: `file://${adminFile}` }, 404);
    await refused(method, bobToken, { path: `/data/agents/${AGENT_B}/attachments/../../${AGENT_A}/attachments/secret.pdf` }, 400);
    assert.equal((await call(method, bobToken, { path: `/data/agents/${AGENT_B}/attachments/mine.pdf` })).status, 200);
    assert.equal((await call(method, adminToken, { path: adminFile })).status, 200);
  }
  assert.equal((await call("readAttachmentChunk", bobToken, { path: "/workspace/report.pdf" })).status, 200);

  // A Bot made from a template belongs to its creator.
  assert.equal((await call("createAgentFromTemplate", bobToken, { shareId: "s", agentId: AGENT_B, name: "From template" })).status, 200);
  assert.equal(server.tenants.ownerOf(TEMPLATE_B), bobUser.id);
  await refused("createAgentFromTemplate", bobToken, { shareId: "s", agentId: AGENT_A, name: "x" }, 404);

  // A repeated clientNonce must not hand over the Bot it answers with.
  const replay = await call("createAgent", bobToken, { name: "x", clientNonce: "nonce-the-admin-used" });
  assert.equal(replay.status, 409);
  assert.ok(!JSON.stringify(replay.json).includes("Admin Bot"));
  assert.equal(server.tenants.ownerOf(AGENT_A), PRIMARY_USER_ID);

  // Avatars are served by Bot id.
  const avatar = (id, token) => fetch(`${origin}/avatars/${id}`, { headers: { authorization: `Bearer ${token}` } });
  const foreignAvatar = await avatar(AGENT_A, bobToken);
  assert.equal(foreignAvatar.status, 404);
  assert.equal(reached(`GET /avatars/${AGENT_A}`).length, 0);
  assert.equal((await avatar(AGENT_B, bobToken)).status, 200);
  assert.equal((await avatar(AGENT_A, adminToken)).status, 200);
  assert.equal((await avatar(AGENT_B, adminToken)).status, 404);

  // /events, with frames shaped as the core emits them.
  const readStream = async (token, until) => {
    const abort = new AbortController();
    const res = await fetch(`${origin}/events`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    return {
      async collect() {
        let text = "";
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && !text.includes(until)) {
          const step = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ done: true }), 500))]);
          if (step.done || !step.value) break;
          text += decoder.decode(step.value, { stream: true });
        }
        abort.abort();
        return text;
      },
    };
  };
  const bobStream = await readStream(bobToken, "end-of-test");
  const adminStream = await readStream(adminToken, "end-of-test");
  for (let waited = 0; sseClients.size < 2 && waited < 5000; waited += 50) await new Promise((r) => setTimeout(r, 50));
  assert.equal(sseClients.size, 2);
  const frames = [
    { channel: "agents", payload: { activeAgentId: AGENT_A, agents: [{ id: AGENT_A, name: "Admin Bot", lastMessagePreview: "admin-preview" }, { id: AGENT_B, name: "Bob Bot", lastMessagePreview: "bob-preview" }] } },
    { channel: "agent-upserted", payload: { activeAgentId: AGENT_A, agent: { id: AGENT_A, name: "Admin Bot", lastMessagePreview: "admin-upsert" } } },
    { channel: "transcript", payload: { type: "snapshot", activeAgentId: AGENT_A, entries: [{ text: "admin-snapshot" }] } },
    { channel: "transcript", payload: { type: "appended", agentId: AGENT_B, entry: { text: "bob-entry" } } },
    { channel: "transcript", payload: { type: "appended", entry: { text: "unattributed-entry" } } },
    { channel: "automations", payload: { agentId: AGENT_A, automations: [{ prompt: "admin-automation" }] } },
    { channel: "a-channel-a-future-core-adds", payload: { text: "unknown-channel-text" } },
    { channel: "box-disk-pressure", payload: { level: "end-of-test" } },
  ];
  for (const client of sseClients) for (const frame of frames) client.write(`data: ${JSON.stringify(frame)}\n\n`);
  const bobSaw = await bobStream.collect();
  const adminSaw = await adminStream.collect();
  for (const leaked of ["Admin Bot", "admin-preview", "admin-upsert", "admin-snapshot", "admin-automation", "unattributed-entry", "unknown-channel-text", AGENT_A]) {
    assert.ok(!bobSaw.includes(leaked), `Bob's /events must not carry ${leaked}`);
  }
  for (const own of ["bob-preview", "bob-entry", "end-of-test"]) assert.ok(bobSaw.includes(own), `Bob's /events carries ${own}`);
  for (const foreign of ["bob-preview", "bob-entry", "Bob Bot"]) assert.ok(!adminSaw.includes(foreign), `the admin's /events must not carry ${foreign}`);
  for (const own of ["admin-preview", "admin-upsert", "admin-snapshot", "admin-automation", "unattributed-entry", "unknown-channel-text", "end-of-test"]) {
    assert.ok(adminSaw.includes(own), `the primary user's /events carries ${own}`);
  }
});
