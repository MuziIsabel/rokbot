import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validateAgentId } from "./library.mjs";
import { JsonStore, readJson, writePrivate } from "./storage.mjs";
import { check } from "./security.mjs";

export const DEFAULT_TENANT_ID = "default";
export const PRIMARY_USER_ID = "default";
export const VALID_ROLES = new Set(["admin", "member"]);
export const VALID_USER_ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
export const VALID_TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
export const VALID_USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;
export const VALID_OWNER_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const emptyTenants = () => ({
  version: 1,
  defaultTenantId: DEFAULT_TENANT_ID,
  primaryUserId: PRIMARY_USER_ID,
  botOwners: {},
  migration: null,
});

export function validateUserId(value) {
  check(
    typeof value === "string" && VALID_USER_ID_RE.test(value),
    400,
    "用户 ID 无效",
  );
  return value;
}

export function validateTenantId(value) {
  check(
    typeof value === "string" && VALID_TENANT_ID_RE.test(value),
    400,
    "租户 ID 无效",
  );
  return value;
}

export function validateUsername(value) {
  check(typeof value === "string", 400, "用户名无效");
  const trimmed = value.trim();
  check(
    VALID_USERNAME_RE.test(trimmed),
    400,
    "用户名需为 2–32 位字母、数字、点、下划线或连字符",
  );
  return trimmed;
}

export function safeTenantSubpath(baseDir, userId, ...parts) {
  const safeId = validateUserId(userId);
  const root = resolve(baseDir, "tenants", safeId);
  const target = resolve(root, ...parts);
  const rel = relative(root, target);
  check(
    rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)),
    403,
    "租户路径越界",
  );
  return target;
}

async function copyTreeIfMissing(srcDir, dstDir, copiedFiles = []) {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return copiedFiles;
    throw error;
  }
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (/\.[a-f0-9]{16}\.tmp$/.test(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await copyTreeIfMissing(src, dst, copiedFiles);
      continue;
    }
    if (!info.isFile()) continue;
    const exists = await stat(dst).then(() => true, () => false);
    if (!exists) {
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      await copyFile(src, dst);
      copiedFiles.push(src);
    }
  }
  return copiedFiles;
}

async function mergeTreeInto(srcDir, dstDir) {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let merged = 0;
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (/\.[a-f0-9]{16}\.tmp$/.test(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      merged += await mergeTreeInto(src, dst);
      continue;
    }
    if (!info.isFile()) continue;
    const dstInfo = await stat(dst).catch(() => null);
    if (!dstInfo || info.mtimeMs > dstInfo.mtimeMs) {
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      await copyFile(src, dst);
      merged++;
    }
  }
  return merged;
}

/**
 * Manages per-user directory isolation, Bot ownership records, and reversible legacy migration.
 */
export class TenantStore {
  constructor(dataDir, { hostDataDir = join(dataDir, "host-data") } = {}) {
    this.dataDir = resolve(dataDir);
    this.hostDataDir = resolve(hostDataDir);
    this.store = new JsonStore(join(this.dataDir, "tenants.json"), emptyTenants());
    this.migrationLogPath = join(this.dataDir, "tenants-migration.json");
    this.ownersMirrorPath = join(this.hostDataDir, "tenants", "bot-owners.json");
  }

  get defaultTenantId() {
    return this.store.value.defaultTenantId || DEFAULT_TENANT_ID;
  }

  get primaryUserId() {
    return this.store.value.primaryUserId || PRIMARY_USER_ID;
  }

  userDataDir(userId) {
    return safeTenantSubpath(this.dataDir, userId);
  }

  userHostDir(userId) {
    return safeTenantSubpath(this.hostDataDir, userId);
  }

  userMemoryDir(userId) {
    return safeTenantSubpath(this.hostDataDir, userId, "user-memory");
  }

  userLibraryDir(userId) {
    return safeTenantSubpath(this.dataDir, userId, "library");
  }

  userProfileFile(userId) {
    return safeTenantSubpath(this.dataDir, userId, "profile.json");
  }

  async ensureUserWorkspace(userId, tenantId = DEFAULT_TENANT_ID) {
    const safeUserId = validateUserId(userId);
    const safeTenantId = validateTenantId(tenantId);
    const uDataDir = this.userDataDir(safeUserId);
    const uHostDir = this.userHostDir(safeUserId);
    const uMemDir = this.userMemoryDir(safeUserId);
    await mkdir(uDataDir, { recursive: true, mode: 0o700 });
    await mkdir(join(uMemDir, "log"), { recursive: true, mode: 0o700 });
    const metaPath = join(uHostDir, "meta.json");
    const existing = await readJson(metaPath, null);
    if (!existing) {
      await writePrivate(
        metaPath,
        `${JSON.stringify({ userId: safeUserId, tenantId: safeTenantId, createdAt: new Date().toISOString() }, null, 2)}\n`,
      );
    }
    return { userDataDir: uDataDir, userHostDir: uHostDir, userMemoryDir: uMemDir };
  }

  async syncOwnersMirror() {
    await mkdir(dirname(this.ownersMirrorPath), { recursive: true, mode: 0o700 });
    const payload = {
      version: 1,
      primaryUserId: this.primaryUserId,
      botOwners: this.store.value.botOwners ?? {},
      updatedAt: new Date().toISOString(),
    };
    await writePrivate(this.ownersMirrorPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  ownerOf(agentId) {
    if (typeof agentId !== "string" || !agentId) return null;
    return this.store.value.botOwners?.[agentId]?.ownerId ?? null;
  }

  canAccessAgent(userId, agentId) {
    if (typeof userId !== "string" || !VALID_USER_ID_RE.test(userId)) return false;
    if (typeof agentId !== "string" || !VALID_OWNER_AGENT_ID_RE.test(agentId)) return false;
    const owner = this.ownerOf(agentId);
    if (owner) return owner === userId;
    return userId === this.primaryUserId;
  }

  agentIdsForUser(userId) {
    const ids = new Set();
    if (typeof userId !== "string" || !VALID_USER_ID_RE.test(userId)) return ids;
    for (const [agentId, info] of Object.entries(this.store.value.botOwners ?? {})) {
      if (info?.ownerId === userId) ids.add(agentId);
    }
    return ids;
  }

  agentCountOwnedByOthers(userId) {
    let count = 0;
    for (const info of Object.values(this.store.value.botOwners ?? {})) {
      if (info?.ownerId && info.ownerId !== userId) count += 1;
    }
    return count;
  }

  async assignAgentOwner(agentId, ownerId, tenantId = DEFAULT_TENANT_ID, { migrated = false } = {}) {
    check(typeof agentId === "string" && VALID_OWNER_AGENT_ID_RE.test(agentId), 400, "Bot ID 无效");
    const safeOwnerId = validateUserId(ownerId);
    const safeTenantId = validateTenantId(tenantId);
    await this.ensureUserWorkspace(safeOwnerId, safeTenantId);
    await this.store.mutate((state) => {
      state.botOwners ??= {};
      state.botOwners[agentId] = {
        ownerId: safeOwnerId,
        tenantId: safeTenantId,
        createdAt: state.botOwners[agentId]?.createdAt ?? new Date().toISOString(),
        ...(migrated ? { migrated: true } : {}),
      };
    });
    await this.syncOwnersMirror();
  }

  async ensureLegacyAgentOwners(agentIds) {
    if (!Array.isArray(agentIds) || agentIds.length === 0) return;
    let changed = false;
    await this.store.mutate((state) => {
      state.botOwners ??= {};
      const now = new Date().toISOString();
      for (const id of agentIds) {
        if (typeof id !== "string" || !VALID_OWNER_AGENT_ID_RE.test(id)) continue;
        if (!state.botOwners[id]) {
          state.botOwners[id] = {
            ownerId: state.primaryUserId || PRIMARY_USER_ID,
            tenantId: state.defaultTenantId || DEFAULT_TENANT_ID,
            createdAt: now,
            migrated: true,
          };
          changed = true;
        }
      }
    });
    if (changed) await this.syncOwnersMirror();
  }

  async removeAgents(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    let changed = false;
    await this.store.mutate((state) => {
      state.botOwners ??= {};
      for (const id of ids) {
        if (Object.hasOwn(state.botOwners, id)) {
          delete state.botOwners[id];
          changed = true;
        }
      }
    });
    if (changed) await this.syncOwnersMirror();
  }

  async removeUserWorkspace(userId) {
    if (userId === this.primaryUserId) return;
    const safeId = validateUserId(userId);
    await rm(this.userDataDir(safeId), { recursive: true, force: true });
    await rm(this.userHostDir(safeId), { recursive: true, force: true });
  }

  async load() {
    await this.store.load();
    await this.ensureUserWorkspace(this.primaryUserId, this.defaultTenantId);
    if (this.store.value.migration?.status !== "completed") {
      await this.migrateLegacyData();
    } else {
      const mirrorExists = await stat(this.ownersMirrorPath).then(() => true, () => false);
      if (!mirrorExists) await this.syncOwnersMirror();
    }
    return this;
  }

  async migrateLegacyData() {
    const primaryUserId = this.primaryUserId;
    const defaultTenantId = this.defaultTenantId;
    await this.ensureUserWorkspace(primaryUserId, defaultTenantId);

    const legacyAgentsDir = join(this.hostDataDir, "agents");
    const discoveredAgents = [];
    const agentEntries = await readdir(legacyAgentsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of agentEntries) {
      if (entry.isDirectory() && VALID_OWNER_AGENT_ID_RE.test(entry.name)) {
        discoveredAgents.push(entry.name);
      }
    }

    const copiedUserMemory = await copyTreeIfMissing(
      join(this.hostDataDir, "user-memory"),
      this.userMemoryDir(primaryUserId),
    );

    const copiedLibraryFiles = await copyTreeIfMissing(
      join(this.dataDir, "library"),
      this.userLibraryDir(primaryUserId),
    );

    const legacyLibraryIndex = await readJson(join(this.dataDir, "library-index.json"), null);
    const tenantLibraryIndexPath = join(this.userDataDir(primaryUserId), "library-index.json");
    const tenantLibraryIndexExists = await stat(tenantLibraryIndexPath).then(() => true, () => false);
    if (legacyLibraryIndex && !tenantLibraryIndexExists) {
      await writePrivate(tenantLibraryIndexPath, `${JSON.stringify(legacyLibraryIndex)}\n`);
    }

    const legacyProfile = await readJson(join(this.dataDir, "user-profile.json"), null);
    const tenantProfilePath = this.userProfileFile(primaryUserId);
    const tenantProfileExists = await stat(tenantProfilePath).then(() => true, () => false);
    if (legacyProfile && !tenantProfileExists) {
      await writePrivate(
        tenantProfilePath,
        `${JSON.stringify({
          version: 1,
          displayName: legacyProfile.displayName ?? "本地工作区",
          avatarDataUrl: legacyProfile.avatarDataUrl ?? null,
          avatarVersion: legacyProfile.avatarVersion ?? 0,
          updatedAt: legacyProfile.updatedAt ?? null,
        })}\n`,
      );
    }

    const migratedAt = new Date().toISOString();
    const migratedAgentIds = [];
    await this.store.mutate((state) => {
      state.botOwners ??= {};
      for (const agentId of discoveredAgents) {
        if (!state.botOwners[agentId]) {
          state.botOwners[agentId] = {
            ownerId: primaryUserId,
            tenantId: defaultTenantId,
            createdAt: migratedAt,
            migrated: true,
          };
          migratedAgentIds.push(agentId);
        }
      }
      state.migration = {
        version: 1,
        status: "completed",
        migratedAt,
        primaryUserId,
        migratedAgentIds,
      };
    });

    await writePrivate(
      this.migrationLogPath,
      `${JSON.stringify({
        version: 1,
        status: "completed",
        migratedAt,
        primaryUserId,
        defaultTenantId,
        migratedAgentIds,
        copiedUserMemoryCount: copiedUserMemory.length,
        copiedLibraryFilesCount: copiedLibraryFiles.length,
        legacyPathsPreserved: true,
      }, null, 2)}\n`,
    );
    await this.syncOwnersMirror();
    return this.store.value.migration;
  }

  async rollbackMigration() {
    const primaryUserId = this.primaryUserId;
    const mergedMemory = await mergeTreeInto(
      this.userMemoryDir(primaryUserId),
      join(this.hostDataDir, "user-memory"),
    );
    const mergedLibrary = await mergeTreeInto(
      this.userLibraryDir(primaryUserId),
      join(this.dataDir, "library"),
    );

    const tenantLibraryIndex = await readJson(join(this.userDataDir(primaryUserId), "library-index.json"), null);
    if (tenantLibraryIndex) {
      const legacyIndexPath = join(this.dataDir, "library-index.json");
      const legacyIndex = await readJson(legacyIndexPath, { version: 1, files: [] });
      const byKey = new Map();
      for (const item of legacyIndex.files ?? []) {
        if (item?.agentId && item?.name) byKey.set(`${item.agentId}\0${item.name}`, item);
      }
      for (const item of tenantLibraryIndex.files ?? []) {
        if (item?.agentId && item?.name) byKey.set(`${item.agentId}\0${item.name}`, item);
      }
      await writePrivate(legacyIndexPath, `${JSON.stringify({ version: 1, files: [...byKey.values()] })}\n`);
    }

    const tenantProfile = await readJson(this.userProfileFile(primaryUserId), null);
    if (tenantProfile) {
      const legacyProfilePath = join(this.dataDir, "user-profile.json");
      const legacyProfile = await readJson(legacyProfilePath, {
        version: 1,
        displayName: "本地工作区",
        hostName: "RokBot Host",
        avatarDataUrl: null,
        avatarVersion: 0,
        updatedAt: null,
      });
      const next = {
        ...legacyProfile,
        displayName: tenantProfile.displayName ?? legacyProfile.displayName,
        avatarDataUrl: tenantProfile.avatarDataUrl ?? legacyProfile.avatarDataUrl,
        avatarVersion: tenantProfile.avatarVersion ?? legacyProfile.avatarVersion,
        updatedAt: tenantProfile.updatedAt ?? legacyProfile.updatedAt,
      };
      await writePrivate(legacyProfilePath, `${JSON.stringify(next)}\n`);
    }

    const rolledBackAt = new Date().toISOString();
    await this.store.mutate((state) => {
      for (const [agentId, info] of Object.entries(state.botOwners ?? {})) {
        if (info?.migrated) delete state.botOwners[agentId];
      }
      state.migration = {
        ...(state.migration ?? { version: 1 }),
        status: "rolled_back",
        rolledBackAt,
      };
    });
    await writePrivate(
      this.migrationLogPath,
      `${JSON.stringify({
        version: 1,
        status: "rolled_back",
        rolledBackAt,
        mergedMemoryFiles: mergedMemory,
        mergedLibraryFiles: mergedLibrary,
      }, null, 2)}\n`,
    );
    await this.syncOwnersMirror();
    return {
      status: "rolled_back",
      rolledBackAt,
      mergedMemoryFiles: mergedMemory,
      mergedLibraryFiles: mergedLibrary,
    };
  }
}

const ownerMirrorCache = new Map();

/**
 * Synchronous helper for host/runtime to resolve an agent's ownerId from bot-owners.json.
 * Returns null if multi-tenant mirror has not been initialized.
 */
export function readAgentOwnerSync(hostDataDir, agentId) {
  if (!hostDataDir || typeof agentId !== "string" || !agentId) return null;
  const mirrorPath = join(resolve(hostDataDir), "tenants", "bot-owners.json");
  let info;
  try {
    info = statSync(mirrorPath);
  } catch {
    ownerMirrorCache.delete(mirrorPath);
    return null;
  }
  let cached = ownerMirrorCache.get(mirrorPath);
  if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
    try {
      const parsed = JSON.parse(readFileSync(mirrorPath, "utf8"));
      cached = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        primaryUserId: parsed?.primaryUserId || PRIMARY_USER_ID,
        botOwners: parsed?.botOwners && typeof parsed.botOwners === "object" ? parsed.botOwners : {},
      };
      ownerMirrorCache.set(mirrorPath, cached);
    } catch {
      return null;
    }
  }
  const owner = cached.botOwners[agentId]?.ownerId;
  if (typeof owner === "string" && VALID_USER_ID_RE.test(owner)) return owner;
  return cached.primaryUserId;
}

/**
 * Resolves the user-memory directory for a given agent, isolating per ownerId when enabled.
 */
export function resolveUserMemoryDirSync(hostDataDir, agentId, { userId } = {}) {
  const root = resolve(hostDataDir);
  if (typeof userId === "string" && VALID_USER_ID_RE.test(userId)) {
    return join(root, "tenants", userId, "user-memory");
  }
  const ownerId = readAgentOwnerSync(root, agentId);
  if (ownerId) {
    return join(root, "tenants", ownerId, "user-memory");
  }
  const defaultTenantDir = join(root, "tenants", PRIMARY_USER_ID, "user-memory");
  if (existsSync(defaultTenantDir)) {
    return defaultTenantDir;
  }
  return join(root, "user-memory");
}
