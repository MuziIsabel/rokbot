import { randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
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

export const BOX_QUOTA_PRESETS = Object.freeze({
  standard: Object.freeze({ id: "standard", label: "2核 4G", cpus: 2, memoryMb: 4096 }),
  high: Object.freeze({ id: "high", label: "4核 8G", cpus: 4, memoryMb: 8192 }),
});
export const DEFAULT_BOX_QUOTA = BOX_QUOTA_PRESETS.standard;
export const DEFAULT_BOX_IDLE_STOP_MINUTES = 30;
const ALLOWED_BOX_TIERS = new Map([
  ["2:4096", BOX_QUOTA_PRESETS.standard],
  ["4:8192", BOX_QUOTA_PRESETS.high],
]);

export function validateBoxConfig(input = {}, previous = null) {
  check(input && typeof input === "object" && !Array.isArray(input), 400, "Box 配置无效");
  check(
    input.image === undefined || input.image === null || input.image === "",
    400,
    "Box 镜像由 Host 统一指定，不允许用户或单账号自选镜像",
  );
  const base = previous && typeof previous === "object"
    ? {
        preset: previous.preset ?? DEFAULT_BOX_QUOTA.id,
        cpus: previous.cpus ?? DEFAULT_BOX_QUOTA.cpus,
        memoryMb: previous.memoryMb ?? DEFAULT_BOX_QUOTA.memoryMb,
        idleStopMinutes: previous.idleStopMinutes ?? DEFAULT_BOX_IDLE_STOP_MINUTES,
        enabled: previous.enabled !== false,
      }
    : {
        preset: DEFAULT_BOX_QUOTA.id,
        cpus: DEFAULT_BOX_QUOTA.cpus,
        memoryMb: DEFAULT_BOX_QUOTA.memoryMb,
        idleStopMinutes: DEFAULT_BOX_IDLE_STOP_MINUTES,
        enabled: true,
      };

  let cpus = base.cpus;
  let memoryMb = base.memoryMb;
  let preset = base.preset;

  if (input.preset !== undefined) {
    check(typeof input.preset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, input.preset), 400, "Box 规格仅支持 standard（2核4G）或 high（4核8G）");
    const chosen = BOX_QUOTA_PRESETS[input.preset];
    preset = chosen.id;
    cpus = chosen.cpus;
    memoryMb = chosen.memoryMb;
  }
  if (input.cpus !== undefined || input.memoryMb !== undefined) {
    const nextCpus = input.cpus !== undefined ? Number(input.cpus) : cpus;
    const nextMemoryMb = input.memoryMb !== undefined ? Number(input.memoryMb) : memoryMb;
    const matched = ALLOWED_BOX_TIERS.get(`${nextCpus}:${nextMemoryMb}`);
    check(matched, 400, "Box CPU/内存仅支持 2核4G（2/4096）或 4核8G（4/8192）");
    preset = matched.id;
    cpus = matched.cpus;
    memoryMb = matched.memoryMb;
  }

  let idleStopMinutes = base.idleStopMinutes;
  if (input.idleStopMinutes !== undefined) {
    const mins = Number(input.idleStopMinutes);
    check(Number.isInteger(mins) && mins >= 5 && mins <= 1440, 400, "空闲自动停止时间需为 5–1440 分钟");
    idleStopMinutes = mins;
  }

  let enabled = base.enabled;
  if (input.enabled !== undefined) {
    check(typeof input.enabled === "boolean", 400, "Box 启用状态无效");
    enabled = input.enabled;
  }

  return {
    preset,
    cpus,
    memoryMb,
    idleStopMinutes,
    enabled,
    onDemand: true,
  };
}

const emptyTenants = () => ({
  version: 1,
  defaultTenantId: DEFAULT_TENANT_ID,
  primaryUserId: PRIMARY_USER_ID,
  botOwners: {},
  userBoxes: {},
  userSettings: {},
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

const TEMP_NAME_RE = /\.[a-f0-9]{16}\.tmp$/;
const COPIED_TIME_SLACK_MS = 1;

/**
 * Copies one file so that the destination either does not exist or is complete: a process killed
 * half-way leaves a temporary name the next run ignores, never a truncated file under the real
 * name that "copy if missing" would then keep. The modification time is carried over (to the
 * millisecond, which is what utimes can set): the library index recognises a file by its size and
 * time, and a rollback compares times to tell what changed after the migration.
 */
async function copyFilePreserving(src, dst, info) {
  const temporary = `${dst}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await copyFile(src, temporary);
    await utimes(temporary, info.atime, info.mtime);
    await rename(temporary, dst);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function copyTreeIfMissing(srcDir, dstDir, copiedFiles = [], skippedLinks = []) {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return copiedFiles;
    throw error;
  }
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (TEMP_NAME_RE.test(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) {
      // Not followed: the target may be outside the data directory. Reported, so it is not lost silently.
      skippedLinks.push(src);
      continue;
    }
    if (info.isDirectory()) {
      await copyTreeIfMissing(src, dst, copiedFiles, skippedLinks);
      continue;
    }
    if (!info.isFile()) continue;
    const exists = await stat(dst).then(() => true, () => false);
    if (!exists) {
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      await copyFilePreserving(src, dst, info);
      copiedFiles.push(src);
    }
  }
  return copiedFiles;
}

/**
 * The library index recognises a file by its size and modification time. A copy carries the time
 * only to the millisecond, so each entry that described the legacy file is pointed at the time
 * its copy really has; without this every migrated file loses its stored content type.
 */
async function libraryIndexForCopies(index, legacyLibraryDir, tenantLibraryDir) {
  if (!index || !Array.isArray(index.files)) return index;
  const files = [];
  for (const item of index.files) {
    let next = item;
    const named =
      item &&
      typeof item.agentId === "string" &&
      VALID_OWNER_AGENT_ID_RE.test(item.agentId) &&
      typeof item.name === "string" &&
      item.name !== "" &&
      item.name !== "." &&
      item.name !== ".." &&
      !/[\\/\0]/.test(item.name);
    if (named) {
      const [legacy, copy] = await Promise.all([
        stat(join(legacyLibraryDir, item.agentId, item.name)).catch(() => null),
        stat(join(tenantLibraryDir, item.agentId, item.name)).catch(() => null),
      ]);
      if (
        legacy?.isFile() &&
        copy?.isFile() &&
        item.sizeBytes === legacy.size &&
        item.updatedAtMs === legacy.mtimeMs &&
        copy.size === legacy.size
      ) {
        next = { ...item, updatedAtMs: copy.mtimeMs };
      }
    }
    files.push(next);
  }
  return { ...index, files };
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
    // An untouched copy has its source's time rounded to the millisecond, so it can read as a
    // fraction of a millisecond newer. Only a file written after that counts as changed.
    if (!dstInfo || info.mtimeMs - dstInfo.mtimeMs > COPIED_TIME_SLACK_MS) {
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      await copyFilePreserving(src, dst, info);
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
    this.ownersTail = Promise.resolve();
  }

  /**
   * One ownership change at a time, and never a record the runtime's mirror does not have: the
   * gateway reads tenants.json, the runtime reads the mirror to pick the user memory a Bot uses.
   * If the mirror cannot be written the change is taken back, so the two never disagree about
   * whose Bot it is.
   */
  changeOwners(mutator) {
    const run = this.ownersTail.then(async () => {
      const before = structuredClone(this.store.value.botOwners ?? {});
      const result = await this.store.mutate(mutator);
      try {
        await this.syncOwnersMirror();
      } catch (error) {
        await this.store.mutate((state) => {
          state.botOwners = before;
        }).catch(() => {});
        throw error;
      }
      return result;
    });
    this.ownersTail = run.catch(() => {});
    return run;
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

  userBoxWorkspaceDir(userId) {
    return safeTenantSubpath(this.hostDataDir, userId, "box-workspace");
  }

  boxConfigForUser(userId) {
    const safeId = validateUserId(userId);
    const saved = this.store.value.userBoxes?.[safeId] ?? null;
    const normalized = validateBoxConfig({}, saved);
    return {
      ...normalized,
      updatedAt: saved?.updatedAt ?? null,
    };
  }

  async setBoxConfigForUser(userId, patch) {
    const safeId = validateUserId(userId);
    let saved;
    await this.store.mutate((state) => {
      state.userBoxes ??= {};
      const next = validateBoxConfig(patch, state.userBoxes[safeId] ?? null);
      saved = {
        ...next,
        updatedAt: new Date().toISOString(),
      };
      state.userBoxes[safeId] = saved;
    });
    return saved;
  }

  allBoxConfigs() {
    const out = {};
    for (const [uid, cfg] of Object.entries(this.store.value.userBoxes ?? {})) {
      if (VALID_USER_ID_RE.test(uid)) {
        out[uid] = { ...validateBoxConfig({}, cfg), updatedAt: cfg?.updatedAt ?? null };
      }
    }
    return out;
  }

  userHostSettings(userId) {
    const safeId = validateUserId(userId);
    const saved = this.store.value.userSettings?.[safeId];
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? structuredClone(saved)
      : {};
  }

  async saveUserHostSettings(userId, patch, allowedKeys) {
    const safeId = validateUserId(userId);
    check(patch && typeof patch === "object" && !Array.isArray(patch), 400, "配置格式无效");
    let merged;
    await this.store.mutate((state) => {
      state.userSettings ??= {};
      const current =
        state.userSettings[safeId] && typeof state.userSettings[safeId] === "object"
          ? { ...state.userSettings[safeId] }
          : {};
      for (const [key, value] of Object.entries(patch)) {
        if (allowedKeys && !allowedKeys.has(key)) continue;
        current[key] = structuredClone(value);
      }
      state.userSettings[safeId] = current;
      merged = structuredClone(current);
    });
    return merged;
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
    await this.changeOwners((state) => {
      state.botOwners ??= {};
      state.botOwners[agentId] = {
        ownerId: safeOwnerId,
        tenantId: safeTenantId,
        createdAt: state.botOwners[agentId]?.createdAt ?? new Date().toISOString(),
        ...(migrated ? { migrated: true } : {}),
      };
    });
  }

  async ensureLegacyAgentOwners(agentIds) {
    if (!Array.isArray(agentIds) || agentIds.length === 0) return;
    await this.changeOwners((state) => {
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
        }
      }
    });
  }

  async removeAgents(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    await this.changeOwners((state) => {
      state.botOwners ??= {};
      for (const id of ids) {
        if (Object.hasOwn(state.botOwners, id)) delete state.botOwners[id];
      }
    });
  }

  async removeUserWorkspace(userId) {
    if (userId === this.primaryUserId) return;
    const safeId = validateUserId(userId);
    await this.store.mutate((state) => {
      if (state.userBoxes && Object.hasOwn(state.userBoxes, safeId)) {
        delete state.userBoxes[safeId];
      }
      if (state.userSettings && Object.hasOwn(state.userSettings, safeId)) {
        delete state.userSettings[safeId];
      }
    });
    await rm(this.userDataDir(safeId), { recursive: true, force: true });
    await rm(this.userHostDir(safeId), { recursive: true, force: true });
  }

  async load() {
    await this.store.load();
    await this.ensureUserWorkspace(this.primaryUserId, this.defaultTenantId);
    if (this.store.value.migration?.status !== "completed") {
      await this.migrateLegacyData();
    } else {
      // Written on every start, not only when missing: a process that died between the record and
      // the mirror leaves the runtime resolving a Bot to the wrong user's memory until this runs.
      await this.syncOwnersMirror();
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

    const skippedLinks = [];
    const copiedUserMemory = await copyTreeIfMissing(
      join(this.hostDataDir, "user-memory"),
      this.userMemoryDir(primaryUserId),
      [],
      skippedLinks,
    );

    const legacyLibraryDir = join(this.dataDir, "library");
    const copiedLibraryFiles = await copyTreeIfMissing(
      legacyLibraryDir,
      this.userLibraryDir(primaryUserId),
      [],
      skippedLinks,
    );

    const legacyLibraryIndex = await readJson(join(this.dataDir, "library-index.json"), null);
    const tenantLibraryIndexPath = join(this.userDataDir(primaryUserId), "library-index.json");
    const tenantLibraryIndexExists = await stat(tenantLibraryIndexPath).then(() => true, () => false);
    if (legacyLibraryIndex && !tenantLibraryIndexExists) {
      const index = await libraryIndexForCopies(
        legacyLibraryIndex,
        legacyLibraryDir,
        this.userLibraryDir(primaryUserId),
      );
      await writePrivate(tenantLibraryIndexPath, `${JSON.stringify(index)}\n`);
    }
    if (skippedLinks.length > 0) {
      console.warn(
        `[tenants] migration left ${skippedLinks.length} symbolic link(s) in place; see tenants-migration.json`,
      );
    }

    // The primary user's profile is not copied: Profile keeps it in user-profile.json, where the
    // single-user version reads it too.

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
        // Symbolic links are not followed and stay where they were, at the legacy path.
        skippedSymbolicLinks: skippedLinks.slice(0, 200),
        skippedSymbolicLinkCount: skippedLinks.length,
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

    // user-profile.json is left alone: it is the primary user's live profile on both versions, and
    // an earlier build's snapshot of it under tenants/ is older than what the user has saved since.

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
