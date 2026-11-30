import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Library, listAgentLibraryFiles } from "../server/library.mjs";
import { Profile } from "../server/profile.mjs";
import { PRIMARY_USER_ID, TenantStore, readAgentOwnerSync } from "../server/tenants.mjs";

const AGENT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALICE = "u_alice0000000001";

async function freshDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "rokbot-tenant-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, hostDataDir: join(dir, "host-data") };
}

async function seedLegacy(dir, hostDataDir) {
  await mkdir(join(hostDataDir, "agents", AGENT_A), { recursive: true });
  await mkdir(join(hostDataDir, "user-memory", "log"), { recursive: true });
  await writeFile(join(hostDataDir, "user-memory", "profile.md"), "# Legacy Memory\nLikes tea.\n");
  await writeFile(join(hostDataDir, "user-memory", "log", "2026-11.md"), "- entry 1\n");
  const library = await new Library(dir).load();
  await library.upload({
    agentId: AGENT_A,
    fileName: "meeting-notes",
    contentType: "text/markdown",
    base64: Buffer.from("# notes").toString("base64"),
  });
  return library;
}

async function allFiles(root, prefix = "") {
  const found = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const relative = join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...(await allFiles(join(root, entry.name), relative)));
    else found.push(relative);
  }
  return found.sort();
}

test("the migration keeps each library file's content type and modification time", async (t) => {
  const { dir, hostDataDir } = await freshDir(t);
  const legacy = await seedLegacy(dir, hostDataDir);
  const old = new Date("2026-01-02T03:04:05Z");
  await utimes(join(dir, "library", AGENT_A, "meeting-notes"), old, old);
  await legacy.index.mutate((index) => {
    index.files[0].updatedAtMs = old.getTime();
  });
  const before = (await legacy.list(AGENT_A)).files[0];
  assert.equal(before.contentType, "text/markdown");
  await utimes(join(hostDataDir, "user-memory", "profile.md"), old, old);

  const tenants = await new TenantStore(dir, { hostDataDir }).load();

  const after = (await (await (await new Library(dir).load()).forUser(PRIMARY_USER_ID)).list(AGENT_A)).files[0];
  const fromRuntime = (await listAgentLibraryFiles(dir, AGENT_A)).files[0];
  assert.equal(after.contentType, "text/markdown");
  assert.equal(fromRuntime.contentType, "text/markdown", "the Bot runtime reads the same index");
  assert.equal(after.updatedAtMs, before.updatedAtMs);
  assert.equal((await stat(join(tenants.userMemoryDir(PRIMARY_USER_ID), "profile.md"))).mtimeMs, old.getTime());
  // Nothing half-written is left under a temporary name.
  const names = [
    ...(await allFiles(join(hostDataDir, "tenants", PRIMARY_USER_ID))),
    ...(await allFiles(join(dir, "tenants", PRIMARY_USER_ID))),
  ];
  assert.deepEqual(names.filter((name) => name.endsWith(".tmp")), []);
});

test("a symbolic link in the legacy data is not followed, and the migration log says so", async (t) => {
  const { dir, hostDataDir } = await freshDir(t);
  await seedLegacy(dir, hostDataDir);
  const archive = join(dir, "archive");
  await mkdir(archive, { recursive: true });
  await writeFile(join(archive, "2026-10.md"), "- archived entry\n");
  const link = join(hostDataDir, "user-memory", "log", "2026-10.md");
  await symlink(join(archive, "2026-10.md"), link);

  const tenants = await new TenantStore(dir, { hostDataDir }).load();
  assert.deepEqual((await readdir(join(tenants.userMemoryDir(PRIMARY_USER_ID), "log"))).sort(), ["2026-11.md"]);
  const log = JSON.parse(await readFile(join(dir, "tenants-migration.json"), "utf8"));
  assert.equal(log.skippedSymbolicLinkCount, 1);
  assert.deepEqual(log.skippedSymbolicLinks, [link]);
  assert.equal(await readFile(link, "utf8"), "- archived entry\n", "the link itself is untouched");
});

test("rollback merges what changed after the migration and leaves the rest of the legacy data alone", async (t) => {
  const { dir, hostDataDir } = await freshDir(t);
  await seedLegacy(dir, hostDataDir);
  const profile = await new Profile(dir).load();
  await profile.save({ displayName: "Name Before Upgrade", avatarDataUrl: null }, { allowHostName: true });

  const tenants = await new TenantStore(dir, { hostDataDir }).load();
  const untouched = join(hostDataDir, "user-memory", "log", "2026-11.md");
  const untouchedBefore = await stat(untouched);

  // After the upgrade: the profile is renamed, one memory file is edited, one is new.
  const upgraded = await new Profile(dir).load();
  await upgraded.save(
    { displayName: "Name After Upgrade", avatarDataUrl: null },
    { userId: PRIMARY_USER_ID, extra: { avatarVersion: 7 } },
  );
  await new Promise((done) => setTimeout(done, 20));
  await writeFile(join(tenants.userMemoryDir(PRIMARY_USER_ID), "profile.md"), "# Edited after upgrade\n");
  await writeFile(join(tenants.userMemoryDir(PRIMARY_USER_ID), "log", "2026-12.md"), "- entry 2\n");

  const result = await tenants.rollbackMigration();
  assert.equal(result.status, "rolled_back");
  assert.equal(result.mergedMemoryFiles, 2, "only the edited and the new file are written back");

  const rolledBack = JSON.parse(await readFile(join(dir, "user-profile.json"), "utf8"));
  assert.equal(rolledBack.displayName, "Name After Upgrade", "the profile saved after the upgrade is kept");
  assert.equal(rolledBack.avatarVersion, 7);
  assert.equal(await readFile(join(hostDataDir, "user-memory", "profile.md"), "utf8"), "# Edited after upgrade\n");
  assert.equal(await readFile(join(hostDataDir, "user-memory", "log", "2026-12.md"), "utf8"), "- entry 2\n");
  assert.equal((await stat(untouched)).mtimeMs, untouchedBefore.mtimeMs, "an unchanged file is not rewritten");
});

test("the runtime's ownership mirror is repaired on start and never disagrees after a failed write", async (t) => {
  const { dir, hostDataDir } = await freshDir(t);
  await seedLegacy(dir, hostDataDir);
  const tenants = await new TenantStore(dir, { hostDataDir }).load();
  await tenants.ensureUserWorkspace(ALICE);

  // A process that died between the record and the mirror.
  await tenants.store.mutate((state) => {
    state.botOwners[AGENT_B] = { ownerId: ALICE, tenantId: "default", createdAt: new Date().toISOString() };
  });
  assert.equal(readAgentOwnerSync(hostDataDir, AGENT_B), PRIMARY_USER_ID, "the stale mirror, before the restart");
  const restarted = await new TenantStore(dir, { hostDataDir }).load();
  assert.equal(restarted.canAccessAgent(ALICE, AGENT_B), true);
  assert.equal(readAgentOwnerSync(hostDataDir, AGENT_B), ALICE, "the runtime resolves the Bot to its owner's memory");

  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const AGENT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const mirrorDir = join(hostDataDir, "tenants");
  await chmod(mirrorDir, 0o500);
  t.after(() => chmod(mirrorDir, 0o700).catch(() => {}));
  await assert.rejects(() => restarted.assignAgentOwner(AGENT_C, ALICE));
  await assert.rejects(() => restarted.removeAgents([AGENT_B]));
  await chmod(mirrorDir, 0o700);

  const mirror = JSON.parse(await readFile(join(mirrorDir, "bot-owners.json"), "utf8")).botOwners;
  assert.equal(restarted.ownerOf(AGENT_C), null, "the record that could not be mirrored is taken back");
  assert.equal(restarted.ownerOf(AGENT_B), ALICE, "and so is the removal");
  assert.deepEqual(Object.keys(mirror).sort(), Object.keys(restarted.store.value.botOwners).sort());
  const onDisk = JSON.parse(await readFile(join(dir, "tenants.json"), "utf8")).botOwners;
  assert.deepEqual(Object.keys(onDisk).sort(), Object.keys(mirror).sort());

  // The store still works afterwards.
  await restarted.assignAgentOwner(AGENT_C, ALICE);
  assert.equal(readAgentOwnerSync(hostDataDir, AGENT_C), ALICE);
});
