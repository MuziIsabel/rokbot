import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { JsonStore, writePrivate } from "./storage.mjs";
import {
  check,
  equal,
  hash,
  HttpError,
  jsonBody,
  passwordHash,
  secret,
  sendJson,
  verifyPassword,
} from "./security.mjs";
import {
  DEFAULT_TENANT_ID,
  PRIMARY_USER_ID,
  VALID_ROLES,
  validateTenantId,
  validateUserId,
  validateUsername,
} from "./tenants.mjs";

// Bounds on what one account can hold. They are per account so that one user's sign-ins, pairing
// codes or devices can never push another user's out.
const MAX_SESSIONS_PER_USER = 40;
const MAX_PAIRING_CODES_PER_USER = 40;
const MAX_DEVICES_PER_USER = 100;

const ownerOf = (item) => item?.userId ?? PRIMARY_USER_ID;

/** Keeps the newest `limit` entries of `userId` and every entry of the other users, in order. */
function keepNewestOf(list, userId, limit) {
  let excess = list.filter((item) => ownerOf(item) === userId).length - limit;
  if (excess <= 0) return list;
  return list.filter((item) => {
    if (excess > 0 && ownerOf(item) === userId) {
      excess -= 1;
      return false;
    }
    return true;
  });
}

const publicInvite = (invite) =>
  invite
    ? {
        id: invite.id,
        role: invite.role === "admin" ? "admin" : "member",
        boxPreset: invite.boxPreset === "high" ? "high" : "standard",
        note: invite.note ?? "",
        createdBy: invite.createdBy ?? PRIMARY_USER_ID,
        createdAt: invite.createdAt ?? null,
        expiresAt: new Date(invite.expiresAt).toISOString(),
        usedAt: invite.usedAt ?? null,
        usedByUserId: invite.usedByUserId ?? null,
        status: invite.usedAt
          ? "used"
          : invite.expiresAt <= Date.now()
            ? "expired"
            : "active",
      }
    : null;

const MAX_ACTIVE_INVITES = 200;

const publicUser = (user) =>
  user
    ? {
        id: user.id,
        tenantId: user.tenantId ?? DEFAULT_TENANT_ID,
        username: user.username,
        displayName: user.displayName ?? user.username,
        role: user.role === "admin" ? "admin" : "member",
        disabled: Boolean(user.disabled),
        isPrimary: Boolean(user.isPrimary),
        createdAt: user.createdAt ?? null,
        updatedAt: user.updatedAt ?? null,
      }
    : null;

const publicDevice = (
  {
    id,
    name,
    platform,
    clientDeviceId,
    bundleId,
    pairedWith,
    userId,
    createdAt,
    revokedAt,
    lastSeenAt,
  },
  user = null,
) => ({
  id,
  name,
  platform,
  clientDeviceId: clientDeviceId ?? null,
  bundleId: bundleId ?? null,
  pairedWith: pairedWith ?? null,
  userId: user?.id ?? userId ?? PRIMARY_USER_ID,
  tenantId: user?.tenantId ?? DEFAULT_TENANT_ID,
  role: user ? (user.role === "admin" ? "admin" : "member") : "admin",
  createdAt,
  revokedAt,
  lastSeenAt,
});

/** What a member is told at the Host console; the apps show their own copy of it (app-error.mjs). */
export const memberConsoleClosed = () =>
  new HttpError(403, "普通用户不能登录 Host 后台，请使用客户端登录", { appCode: "member-console-closed" });

export function isAdminPairedDevice(device) {
  if (device?.role === "member") return false;
  return device?.pairedWith === "password" || device?.pairedWith === "admin-web";
}

const normalizeKey = (value) =>
  typeof value === "string" ? value.replace(/[\s-]/g, "").toUpperCase() : "";

export const validDeviceName = (value) =>
  check(
    typeof value === "string" && value.trim().length > 0 && value.length <= 80,
    400,
    "设备名称需要 1–80 个字符",
  );

const seenAtMs = (item) => {
  const t = Date.parse(item.lastSeenAt ?? item.createdAt ?? 0);
  return Number.isFinite(t) ? t : 0;
};

export function normalizeClientDeviceId(value) {
  if (value === undefined || value === null || value === "") return null;
  check(typeof value === "string", 400, "客户端设备 ID 无效");
  const trimmed = value.trim();
  if (!trimmed) return null;
  check(
    trimmed.length <= 128 && /^[A-Za-z0-9._:@-]+$/.test(trimmed),
    400,
    "客户端设备 ID 无效",
  );
  return trimmed;
}

export function normalizeBundleId(value) {
  if (value === undefined || value === null || value === "") return null;
  check(typeof value === "string", 400, "设备 Bundle ID 无效");
  const trimmed = value.trim();
  if (!trimmed) return null;
  check(
    trimmed.length <= 128 && /^[A-Za-z0-9._-]+$/.test(trimmed),
    400,
    "设备 Bundle ID 无效",
  );
  return trimmed;
}

function validDisplayName(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  check(
    typeof value === "string" && !/[\p{Cc}\u2028\u2029]/u.test(value),
    400,
    "显示名称不能包含控制字符或换行",
  );
  const trimmed = value.trim();
  check(
    [...trimmed].length >= 1 && [...trimmed].length <= 80,
    400,
    "显示名称需要 1–80 个字符",
  );
  return trimmed;
}

export class Auth {
  constructor(
    dataDir,
    { sessionMs = 12 * 60 * 60_000, pairingMs = 5 * 60_000 } = {},
  ) {
    this.dataDir = dataDir;
    this.sessionMs = sessionMs;
    this.pairingMs = pairingMs;
    this.touchWrites = new Map();
    this.store = new JsonStore(join(dataDir, "auth.json"), {
      version: 1,
      admin: null,
      users: [],
      sessions: [],
      devices: [],
      pairing: [],
      invites: [],
    });
  }

  async load() {
    await this.store.load();
    await this.reconcileUsers();
    if (!this.initialized) {
      const filename = join(this.dataDir, "setup-key");
      this.setupKey = await readFile(filename, "utf8")
        .then((value) => value.trim())
        .catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (!this.setupKey) {
        this.setupKey = secret();
        await writePrivate(filename, `${this.setupKey}\n`);
      }
    }
    return this;
  }

  async reconcileUsers() {
    const state = this.store.value;
    const users = Array.isArray(state.users) ? state.users : [];
    const needsUsersArray = !Array.isArray(state.users);
    const hasPrimary = users.some((u) => u && (u.isPrimary || u.id === PRIMARY_USER_ID));
    const adminChanged =
      state.admin &&
      hasPrimary &&
      users.find((u) => u && (u.isPrimary || u.id === PRIMARY_USER_ID))?.passwordHash?.hash !==
        state.admin.hash;

    if (!needsUsersArray && !(state.admin && !hasPrimary) && !adminChanged) {
      return;
    }

    await this.store.mutate((next) => {
      if (!Array.isArray(next.users)) next.users = [];
      const now = new Date().toISOString();
      if (next.admin) {
        const primary = next.users.find(
          (u) => u && (u.isPrimary || u.id === PRIMARY_USER_ID),
        );
        if (!primary) {
          next.users.unshift({
            id: PRIMARY_USER_ID,
            tenantId: DEFAULT_TENANT_ID,
            username: "admin",
            displayName: "管理员",
            role: "admin",
            passwordHash: next.admin,
            disabled: false,
            isPrimary: true,
            createdAt: now,
            updatedAt: now,
          });
        } else if (primary.passwordHash?.hash !== next.admin.hash) {
          // Keeps `rokbot admin --reset` (which writes top-level `state.admin`) in sync.
          primary.passwordHash = next.admin;
          primary.disabled = false;
          primary.role = "admin";
          primary.updatedAt = now;
        }
      }
    });
  }

  get initialized() {
    return Boolean(
      this.store.value.admin ||
        (Array.isArray(this.store.value.users) &&
          this.store.value.users.some((u) => u && u.role === "admin" && !u.disabled)),
    );
  }

  _rawUser(id) {
    return (this.store.value.users ?? []).find((u) => u && u.id === id) ?? null;
  }

  _rawPrimaryUser(users = this.store.value.users ?? []) {
    return (
      users.find((u) => u && (u.isPrimary || u.id === PRIMARY_USER_ID)) ??
      users.find((u) => u && u.role === "admin" && !u.disabled) ??
      null
    );
  }

  _findUser(username) {
    const users = this.store.value.users ?? [];
    if (username === undefined || username === null || String(username).trim() === "") {
      return this._rawPrimaryUser(users);
    }
    const lower = String(username).trim().toLowerCase();
    return users.find((u) => u && u.username.toLowerCase() === lower) ?? null;
  }

  user(id) {
    return publicUser(this._rawUser(id));
  }

  users() {
    return (this.store.value.users ?? []).map(publicUser);
  }

  async createUser({
    username,
    password,
    displayName,
    role = "member",
    tenantId = DEFAULT_TENANT_ID,
  }) {
    const cleanUsername = validateUsername(username);
    check(VALID_ROLES.has(role), 400, "用户角色无效，应为 admin 或 member");
    const cleanTenantId = validateTenantId(tenantId);
    const cleanDisplayName = validDisplayName(displayName, cleanUsername);
    const pwHash = await passwordHash(password);
    const id = `u_${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    let created;
    await this.store.mutate((state) => {
      state.users ??= [];
      const lower = cleanUsername.toLowerCase();
      check(
        !state.users.some((u) => u && u.username.toLowerCase() === lower),
        409,
        "用户名已存在",
      );
      check(state.users.length < 200, 409, "用户数量已达上限");
      const record = {
        id,
        tenantId: cleanTenantId,
        username: cleanUsername,
        displayName: cleanDisplayName,
        role,
        passwordHash: pwHash,
        disabled: false,
        isPrimary: false,
        createdAt: now,
        updatedAt: now,
      };
      state.users.push(record);
      created = publicUser(record);
    });
    return created;
  }

  /**
   * `actorId` is the signed-in administrator making the change and `actorSessionHash` their
   * console session: nobody disables or demotes the account they are signed in with, and a
   * password change signs the account out everywhere else but not out of that session.
   */
  async updateUser(id, patch = {}, { actorId = null, actorSessionHash = null } = {}) {
    validateUserId(id);
    let pwHash = null;
    if (patch.password !== undefined && patch.password !== null && patch.password !== "") {
      pwHash = await passwordHash(patch.password);
    }
    if (patch.role !== undefined) {
      check(VALID_ROLES.has(patch.role), 400, "用户角色无效，应为 admin 或 member");
    }
    if (patch.disabled !== undefined) {
      check(typeof patch.disabled === "boolean", 400, "禁用状态无效");
    }
    let cleanDisplayName;
    if (patch.displayName !== undefined) {
      cleanDisplayName = validDisplayName(patch.displayName, "");
    }

    let updated;
    const revokedDeviceIds = [];
    await this.store.mutate((state) => {
      state.users ??= [];
      const target = state.users.find((u) => u && u.id === id);
      check(target, 404, "用户不存在");
      const now = new Date().toISOString();

      if (patch.role !== undefined && patch.role !== target.role) {
        check(!target.isPrimary, 400, "主管理员角色不能修改");
        check(id !== actorId, 400, "不能修改当前登录账号的角色");
        if (target.role === "admin" && patch.role !== "admin") {
          const otherAdmins = state.users.filter(
            (u) => u && u.id !== id && u.role === "admin" && !u.disabled,
          );
          check(otherAdmins.length > 0, 409, "至少保留一名可用管理员");
        }
        target.role = patch.role;
        // Drop active sessions so new role takes effect on next login.
        state.sessions = state.sessions.filter((s) => ownerOf(s) !== id);
      }

      if (patch.disabled !== undefined && patch.disabled !== Boolean(target.disabled)) {
        check(!target.isPrimary, 400, "不能禁用主管理员");
        check(!(patch.disabled && id === actorId), 400, "不能禁用当前登录账号");
        if (patch.disabled && target.role === "admin") {
          const otherAdmins = state.users.filter(
            (u) => u && u.id !== id && u.role === "admin" && !u.disabled,
          );
          check(otherAdmins.length > 0, 409, "至少保留一名可用管理员");
        }
        target.disabled = patch.disabled;
        if (patch.disabled) {
          state.sessions = state.sessions.filter((s) => ownerOf(s) !== id);
          state.pairing = state.pairing.filter((p) => ownerOf(p) !== id);
          // Revoked for good: enabling the account again must not bring its old tokens back.
          for (const d of state.devices) {
            if (ownerOf(d) === id && !d.revokedAt) {
              d.revokedAt = now;
              revokedDeviceIds.push(d.id);
            }
          }
        }
      }

      if (cleanDisplayName !== undefined) {
        target.displayName = cleanDisplayName;
      }
      if (pwHash) {
        target.passwordHash = pwHash;
        if (target.isPrimary) state.admin = pwHash;
        // As `rokbot admin --reset` does: the old password's console sessions and unredeemed
        // pairing codes end here, paired devices stay. Disabling the account revokes those too.
        state.sessions = state.sessions.filter(
          (s) => ownerOf(s) !== id || (actorSessionHash && s.hash === actorSessionHash),
        );
        state.pairing = state.pairing.filter((p) => ownerOf(p) !== id);
      }
      target.updatedAt = now;
      updated = publicUser(target);
    });
    return { user: updated, revokedDeviceIds };
  }

  /**
   * Self-service password change for any active user (admin or member).
   * Requires verifying the current password before applying the new one.
   * Invalidates existing console sessions and unredeemed pairing codes for the user.
   */
  async changePassword(userId, currentPassword, newPassword) {
    validateUserId(userId);
    check(
      typeof currentPassword === "string" && currentPassword.length > 0,
      400,
      "请输入当前密码",
    );
    check(this.initialized, 409, "请先设置管理员");
    const target = this._rawUser(userId);
    const savedHash = target
      ? target.disabled
        ? null
        : target.passwordHash
      : userId === PRIMARY_USER_ID
        ? this.store.value.admin
        : null;
    check(savedHash, 404, "用户不存在或已禁用");
    check(
      await verifyPassword(currentPassword, savedHash),
      401,
      "当前密码不正确",
    );
    const nextHash = await passwordHash(newPassword);
    let updated = null;
    await this.store.mutate((state) => {
      state.users ??= [];
      const row = state.users.find((u) => u && u.id === userId);
      const now = new Date().toISOString();
      if (row) {
        check(!row.disabled, 403, "账号已被禁用");
        row.passwordHash = nextHash;
        row.updatedAt = now;
        if (row.isPrimary) state.admin = nextHash;
        updated = publicUser(row);
      } else if (userId === PRIMARY_USER_ID && state.admin) {
        state.admin = nextHash;
      } else {
        check(false, 404, "用户不存在");
      }
      state.sessions = state.sessions.filter((s) => ownerOf(s) !== userId);
      state.pairing = state.pairing.filter((p) => ownerOf(p) !== userId);
    });
    return { ok: true, user: updated };
  }

  async createInvite({
    role = "member",
    expiresHours = 72,
    boxPreset = "standard",
    note = "",
    createdBy = PRIMARY_USER_ID,
  } = {}) {
    check(this.initialized, 409, "请先设置管理员");
    check(VALID_ROLES.has(role), 400, "邀请角色无效，应为 admin 或 member");
    const hours = Number(expiresHours);
    check(Number.isInteger(hours) && hours >= 1 && hours <= 720, 400, "邀请有效期需为 1–720 小时");
    check(boxPreset === "standard" || boxPreset === "high", 400, "Box 规格仅支持 standard 或 high");
    check(typeof note === "string" && note.length <= 120 && !/[\r\n\0]/.test(note), 400, "邀请备注过长或包含非法字符");
    const rawToken = secret();
    const tokenHash = hash(rawToken);
    let created;
    await this.store.mutate((state) => {
      state.invites ??= [];
      const nowMs = Date.now();
      const retainCutoff = nowMs - 30 * 24 * 60 * 60_000;
      state.invites = state.invites.filter((item) => item && (item.expiresAt > retainCutoff || !item.usedAt));
      const activeCount = state.invites.filter((item) => !item.usedAt && item.expiresAt > nowMs).length;
      check(activeCount < MAX_ACTIVE_INVITES, 409, "有效邀请数量已达上限，请先撤销未使用的邀请");
      const record = {
        id: randomUUID(),
        tokenHash,
        role,
        boxPreset,
        note: note.trim(),
        createdBy,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: nowMs + hours * 60 * 60_000,
        usedAt: null,
        usedByUserId: null,
      };
      state.invites.push(record);
      created = publicInvite(record);
    });
    return { invite: created, token: rawToken };
  }

  listInvites() {
    return (this.store.value.invites ?? [])
      .filter(Boolean)
      .map(publicInvite)
      .sort((a, b) => Date.parse(b.createdAt ?? 0) - Date.parse(a.createdAt ?? 0));
  }

  async revokeInvite(id) {
    check(typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id), 400, "邀请 ID 无效");
    await this.store.mutate((state) => {
      state.invites ??= [];
      const idx = state.invites.findIndex((item) => item && item.id === id);
      check(idx >= 0, 404, "邀请不存在");
      state.invites.splice(idx, 1);
    });
    return { ok: true };
  }

  inspectInvite(rawToken) {
    check(typeof rawToken === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(rawToken), 404, "邀请链接无效或已过期");
    const tokenHash = hash(rawToken);
    const invite = (this.store.value.invites ?? []).find((item) => item && item.tokenHash === tokenHash);
    check(invite, 404, "邀请链接无效或已过期");
    check(!invite.usedAt, 410, "该邀请链接已被使用");
    check(invite.expiresAt > Date.now(), 410, "该邀请链接已过期");
    return publicInvite(invite);
  }

  async acceptInvite(rawToken, { username, displayName = "", password } = {}) {
    check(typeof rawToken === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(rawToken), 404, "邀请链接无效或已过期");
    const cleanUsername = validateUsername(username);
    const cleanDisplayName = validDisplayName(displayName, cleanUsername);
    const pwHash = await passwordHash(password);
    const tokenHash = hash(rawToken);
    let created = null;
    let boxPreset = "standard";
    await this.store.mutate((state) => {
      state.invites ??= [];
      state.users ??= [];
      const invite = state.invites.find((item) => item && item.tokenHash === tokenHash);
      check(invite, 404, "邀请链接无效或已过期");
      check(!invite.usedAt, 410, "该邀请链接已被使用");
      check(invite.expiresAt > Date.now(), 410, "该邀请链接已过期");
      const exists = state.users.some(
        (u) => u && u.username.toLowerCase() === cleanUsername.toLowerCase(),
      );
      check(!exists, 409, "用户名已存在");
      const now = new Date().toISOString();
      const record = {
        id: `u_${randomBytes(8).toString("hex")}`,
        tenantId: DEFAULT_TENANT_ID,
        username: cleanUsername,
        displayName: cleanDisplayName,
        role: invite.role === "admin" ? "admin" : "member",
        disabled: false,
        isPrimary: false,
        passwordHash: pwHash,
        createdAt: now,
        updatedAt: now,
      };
      state.users.push(record);
      invite.usedAt = now;
      invite.usedByUserId = record.id;
      boxPreset = invite.boxPreset === "high" ? "high" : "standard";
      created = publicUser(record);
    });
    return { user: created, boxPreset };
  }

  async deleteUser(id, { actorId = null } = {}) {
    validateUserId(id);
    check(id !== actorId, 400, "不能删除当前登录账号");
    const revokedDeviceIds = [];
    await this.store.mutate((state) => {
      state.users ??= [];
      const index = state.users.findIndex((u) => u && u.id === id);
      check(index >= 0, 404, "用户不存在");
      const target = state.users[index];
      check(!target.isPrimary, 400, "主管理员不能删除");
      if (target.role === "admin" && !target.disabled) {
        const otherAdmins = state.users.filter(
          (u) => u && u.id !== id && u.role === "admin" && !u.disabled,
        );
        check(otherAdmins.length > 0, 409, "至少保留一名可用管理员");
      }
      const now = new Date().toISOString();
      state.users.splice(index, 1);
      state.sessions = state.sessions.filter((s) => s.userId !== id);
      state.pairing = state.pairing.filter((p) => p.userId !== id);
      const remainingDevices = [];
      for (const device of state.devices) {
        if ((device.userId ?? PRIMARY_USER_ID) === id) {
          if (!device.revokedAt) {
            device.revokedAt = now;
            revokedDeviceIds.push(device.id);
          }
          continue;
        }
        remainingDevices.push(device);
      }
      state.devices = remainingDevices;
    });
    return { ok: true, revokedDeviceIds };
  }

  async setup(key, password) {
    check(!this.initialized, 409, "管理员已经设置");
    check(equal(key, this.setupKey), 401, "初始化 Key 无效");
    const admin = await passwordHash(password);
    const token = secret();
    const now = new Date().toISOString();
    await this.store.mutate((state) => {
      check(!state.admin, 409, "管理员已经设置");
      state.admin = admin;
      state.users = [
        {
          id: PRIMARY_USER_ID,
          tenantId: DEFAULT_TENANT_ID,
          username: "admin",
          displayName: "管理员",
          role: "admin",
          passwordHash: admin,
          disabled: false,
          isPrimary: true,
          createdAt: now,
          updatedAt: now,
        },
      ];
      state.sessions = [
        {
          hash: hash(token),
          expiresAt: Date.now() + this.sessionMs,
          userId: PRIMARY_USER_ID,
          role: "admin",
        },
      ];
    });
    this.setupKey = null;
    await rm(join(this.dataDir, "setup-key"), { force: true });
    return token;
  }

  /**
   * A session for the Host console. `adminOnly` is how the console signs in: a member who proves
   * the password is told the console is not theirs, and no session is stored for them.
   */
  async login(password, { username, adminOnly = false } = {}) {
    check(this.initialized, 409, "请先设置管理员");
    const target = this._findUser(username);
    const savedHash =
      target && !target.disabled
        ? target.passwordHash
        : !username && this.store.value.admin
          ? this.store.value.admin
          : null;
    check(
      savedHash && (await verifyPassword(password, savedHash)),
      401,
      username ? "用户名或密码不正确" : "管理员密码不正确",
    );
    const userId = target?.id ?? PRIMARY_USER_ID;
    const role = target?.role ?? "admin";
    if (adminOnly && role !== "admin") throw memberConsoleClosed();
    const token = secret();
    await this.store.mutate((state) => {
      state.sessions = keepNewestOf(
        state.sessions.filter((item) => item.expiresAt > Date.now()),
        userId,
        MAX_SESSIONS_PER_USER - 1,
      );
      state.sessions.push({
        hash: hash(token),
        expiresAt: Date.now() + this.sessionMs,
        userId,
        role,
      });
    });
    return token;
  }

  sessionInfo(token) {
    if (typeof token !== "string") return null;
    const fingerprint = hash(token);
    const now = Date.now();
    const item = this.store.value.sessions.find(
      (entry) => entry.hash === fingerprint && entry.expiresAt > now,
    );
    if (!item) return null;
    const userId = item.userId ?? PRIMARY_USER_ID;
    const rawUser = this._rawUser(userId);
    if (rawUser) {
      if (rawUser.disabled) return null;
      return {
        userId: rawUser.id,
        tenantId: rawUser.tenantId ?? DEFAULT_TENANT_ID,
        username: rawUser.username,
        displayName: rawUser.displayName ?? rawUser.username,
        role: rawUser.role === "admin" ? "admin" : "member",
        hash: item.hash,
        expiresAt: item.expiresAt,
      };
    }
    if (userId === PRIMARY_USER_ID && this.store.value.admin) {
      return {
        userId: PRIMARY_USER_ID,
        tenantId: DEFAULT_TENANT_ID,
        username: "admin",
        displayName: "管理员",
        role: "admin",
        hash: item.hash,
        expiresAt: item.expiresAt,
      };
    }
    return null;
  }

  adminSession(token) {
    return this.sessionInfo(token)?.role === "admin";
  }

  async logout(token) {
    if (typeof token !== "string") return;
    await this.store.mutate((state) => {
      state.sessions = state.sessions.filter(
        (item) => item.hash !== hash(token),
      );
    });
  }

  async createPairing({ userId = PRIMARY_USER_ID, createdBy = userId } = {}) {
    validateUserId(userId);
    const targetUser = this._rawUser(userId);
    if (this.store.value.users?.length > 0) {
      check(targetUser && !targetUser.disabled, 404, "用户不存在或已禁用");
    } else {
      check(userId === PRIMARY_USER_ID, 404, "用户不存在");
    }
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let key;
    const expiresAt = Date.now() + this.pairingMs;
    const id = randomUUID();
    await this.store.mutate((state) => {
      state.pairing = keepNewestOf(
        state.pairing.filter((item) => item.expiresAt > Date.now()),
        userId,
        MAX_PAIRING_CODES_PER_USER - 1,
      );
      do {
        key = Array.from({ length: 6 }, () =>
          alphabet[randomInt(alphabet.length)],
        ).join("");
      } while (state.pairing.some((item) => item.hash === hash(key)));
      state.pairing.push({
        id,
        hash: hash(key),
        expiresAt,
        userId,
        createdBy,
      });
    });
    return {
      id,
      userId,
      pairingKey: key,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  pairingKeys({ userId = null } = {}) {
    return this.store.value.pairing
      .filter(
        (item) =>
          item.expiresAt > Date.now() &&
          (!userId || (item.userId ?? PRIMARY_USER_ID) === userId),
      )
      .map(({ id, expiresAt, userId: ownerId }) => ({
        id,
        expiresAt,
        userId: ownerId ?? PRIMARY_USER_ID,
      }));
  }

  /**
   * Pairs a client with a one-time code or user/administrator password. `web` is set only by the Host's
   * own web client sign-in; clients pairing through /connect/pair are desktops, Android phones or iOS devices.
   */
  async pair(
    {
      pairingKey,
      password,
      username,
      deviceName,
      platform,
      clientKind,
      clientDeviceId,
      bundleId,
    },
    { web = false, legacyBundleIdFor = null } = {},
  ) {
    validDeviceName(deviceName);
    const normalizedClientDeviceId = normalizeClientDeviceId(clientDeviceId);
    const normalizedBundleId = normalizeBundleId(bundleId);
    if (!web)
      check(
        ["desktop", "ios"].includes(platform),
        400,
        "设备类型应为 desktop 或 ios",
      );
    const hasKey = pairingKey !== undefined && pairingKey !== null;
    const hasPassword = password !== undefined && password !== null;
    check(!(hasKey && hasPassword), 400, "请只提供配对码或管理员密码之一");
    check(hasKey || hasPassword, 400, "请提供配对码或管理员密码");

    let resolvedUserId = PRIMARY_USER_ID;
    let resolvedRole = "admin";
    if (hasPassword) {
      check(
        typeof password === "string" && password.length > 0,
        400,
        username ? "请输入密码" : "请输入管理员密码",
      );
      check(this.initialized, 409, "请先设置管理员");
      const targetUser = this._findUser(username);
      const savedHash =
        targetUser && !targetUser.disabled
          ? targetUser.passwordHash
          : !username && this.store.value.admin
            ? this.store.value.admin
            : null;
      check(
        savedHash && (await verifyPassword(password, savedHash)),
        401,
        username ? "用户名或密码不正确" : "管理员密码不正确",
      );
      resolvedUserId = targetUser?.id ?? PRIMARY_USER_ID;
      resolvedRole = targetUser?.role ?? "admin";
    }

    const kind = web
      ? "web"
      : platform === "desktop" && clientKind === "android"
        ? "android"
        : platform;
    const pairedWith = hasPassword
      ? resolvedRole === "admin"
        ? "password"
        : "user-password"
      : "pairing-key";

    return this.addDevice(
      deviceName,
      kind,
      (state) => {
        if (hasPassword) return { userId: resolvedUserId, consume: () => {} };
        const index = state.pairing.findIndex(
          (item) =>
            item.hash === hash(normalizeKey(pairingKey)) &&
            item.expiresAt > Date.now(),
        );
        check(index >= 0, 401, "配对码无效、已使用或已过期");
        const entry = state.pairing[index];
        const ownerId = entry.userId ?? PRIMARY_USER_ID;
        const owner = (state.users ?? []).find((u) => u && u.id === ownerId);
        if ((state.users ?? []).length > 0) {
          check(owner && !owner.disabled, 401, "配对码关联用户已禁用或不存在");
        }
        return {
          userId: ownerId,
          consume: () => state.pairing.splice(index, 1),
        };
      },
      {
        clientDeviceId: normalizedClientDeviceId,
        bundleId: normalizedBundleId,
        legacyBundleIdFor,
        pairedWith,
        userId: resolvedUserId,
      },
    );
  }

  /** A browser opened from the signed-in console; no pairing code required. */
  async addWebDevice(
    deviceName,
    { clientDeviceId = null, userId = PRIMARY_USER_ID } = {},
  ) {
    validateUserId(userId);
    const user = this._rawUser(userId);
    if ((this.store.value.users ?? []).length > 0) {
      check(user && !user.disabled, 404, "用户不存在或已禁用");
    }
    const role = user?.role ?? "admin";
    const normalizedClientDeviceId = normalizeClientDeviceId(clientDeviceId);
    return this.addDevice(
      deviceName,
      "web",
      () => ({ userId, consume: () => {} }),
      {
        clientDeviceId: normalizedClientDeviceId,
        pairedWith: role === "admin" ? "admin-web" : "user-web",
        userId,
      },
    );
  }

  async addDevice(
    deviceName,
    platform,
    authorize,
    {
      clientDeviceId = null,
      bundleId = null,
      legacyBundleIdFor = null,
      pairedWith = null,
      userId = PRIMARY_USER_ID,
    } = {},
  ) {
    validDeviceName(deviceName);
    const trimmedName = deviceName.trim();
    const token = secret();
    const generatedId = randomUUID();
    let finalId = generatedId;
    let reused = false;
    let finalUserId = userId;
    const revokedDuplicateIds = [];
    await this.store.mutate((state) => {
      const authResult = authorize(state);
      const consume =
        typeof authResult === "function" ? authResult : authResult.consume;
      if (typeof authResult === "object" && authResult?.userId) {
        finalUserId = authResult.userId;
      }
      const now = new Date().toISOString();
      let sameUserMatches = [];
      if (clientDeviceId) {
        const nameLower = trimmedName.toLowerCase();
        const byId = new Map();
        for (const item of state.devices) {
          if (item.revokedAt || item.platform !== platform) continue;
          const itemOwner = item.userId ?? PRIMARY_USER_ID;
          const sameClientId = item.clientDeviceId === clientDeviceId;
          // A name and a bundle id are not an identity anyone else could not also claim, so they
          // only find this user's own older entries.
          const sameLegacyIdentity = Boolean(
            itemOwner === finalUserId &&
              bundleId &&
              !item.clientDeviceId &&
              (item.bundleId ?? legacyBundleIdFor?.(item.id) ?? null) ===
                bundleId &&
              typeof item.name === "string" &&
              item.name.trim().toLowerCase() === nameLower,
          );
          if (!sameClientId && !sameLegacyIdentity) continue;
          if (itemOwner === finalUserId) {
            byId.set(item.id, item);
          } else {
            // Never reuse a device slot across different users: revoke the previous user's token.
            item.revokedAt ??= now;
            revokedDuplicateIds.push(item.id);
          }
        }
        sameUserMatches = [...byId.values()].sort(
          (a, b) => seenAtMs(b) - seenAtMs(a),
        );
      }
      if (sameUserMatches.length > 0) {
        const primary = sameUserMatches[0];
        primary.name = trimmedName;
        primary.hash = hash(token);
        primary.clientDeviceId = clientDeviceId;
        if (bundleId) primary.bundleId = bundleId;
        primary.pairedWith = pairedWith;
        primary.userId = finalUserId;
        primary.lastSeenAt = now;
        finalId = primary.id;
        reused = true;
        for (const dup of sameUserMatches.slice(1)) {
          dup.revokedAt ??= now;
          revokedDuplicateIds.push(dup.id);
        }
        consume();
      } else {
        check(
          state.devices.filter((item) => !item.revokedAt && ownerOf(item) === finalUserId).length <
            MAX_DEVICES_PER_USER,
          409,
          "设备数量已达上限，请先撤销不用的设备",
        );
        consume();
        state.devices.push({
          id: generatedId,
          name: trimmedName,
          platform,
          clientDeviceId,
          bundleId,
          pairedWith,
          userId: finalUserId,
          hash: hash(token),
          createdAt: now,
          revokedAt: null,
          lastSeenAt: now,
        });
      }
    });
    return {
      deviceId: finalId,
      userId: finalUserId,
      token,
      reused,
      revokedDuplicateIds,
    };
  }

  async bindClientIdentity(
    id,
    {
      clientDeviceId = null,
      bundleId = null,
      legacyName = null,
      legacyBundleIdFor = null,
    } = {},
  ) {
    const normalizedClientDeviceId = normalizeClientDeviceId(clientDeviceId);
    const normalizedBundleId = normalizeBundleId(bundleId);
    const revokedDuplicateIds = [];
    if (!normalizedClientDeviceId && !normalizedBundleId) {
      return { revokedDuplicateIds };
    }
    await this.store.mutate((state) => {
      const current = state.devices.find(
        (item) => item.id === id && !item.revokedAt,
      );
      if (!current) return;
      if (normalizedClientDeviceId)
        current.clientDeviceId = normalizedClientDeviceId;
      if (normalizedBundleId) current.bundleId = normalizedBundleId;
      const currentOwner = current.userId ?? PRIMARY_USER_ID;
      const effectiveBundleId =
        current.bundleId ?? legacyBundleIdFor?.(current.id) ?? null;
      const nameLower =
        typeof (legacyName ?? current.name) === "string"
          ? (legacyName ?? current.name).trim().toLowerCase()
          : "";
      const now = new Date().toISOString();
      for (const other of state.devices) {
        if (
          other.id === id ||
          other.revokedAt ||
          other.platform !== current.platform
        )
          continue;
        const otherOwner = other.userId ?? PRIMARY_USER_ID;
        const sameClientId = Boolean(
          normalizedClientDeviceId &&
            other.clientDeviceId === normalizedClientDeviceId,
        );
        if (otherOwner !== currentOwner) {
          // Never share a physical clientDeviceId across users; revoke the prior user's device slot.
          if (sameClientId) {
            other.revokedAt ??= now;
            revokedDuplicateIds.push(other.id);
          }
          continue;
        }
        const sameLegacyIdentity = Boolean(
          !other.clientDeviceId &&
            effectiveBundleId &&
            nameLower &&
            (other.bundleId ?? legacyBundleIdFor?.(other.id) ?? null) ===
              effectiveBundleId &&
            typeof other.name === "string" &&
            other.name.trim().toLowerCase() === nameLower,
        );
        if (sameClientId || sameLegacyIdentity) {
          other.revokedAt ??= now;
          revokedDuplicateIds.push(other.id);
        }
      }
    });
    return { revokedDuplicateIds };
  }

  authenticate(token) {
    if (typeof token !== "string") return null;
    const fingerprint = hash(token);
    const device = this.store.value.devices.find(
      (item) => !item.revokedAt && item.hash === fingerprint,
    );
    if (!device) return null;
    const ownerId = device.userId ?? PRIMARY_USER_ID;
    const users = this.store.value.users ?? [];
    if (users.length > 0) {
      const user = users.find((u) => u && u.id === ownerId);
      if (!user || user.disabled) return null;
      return publicDevice(device, user);
    }
    return publicDevice(device);
  }

  device(id) {
    const raw = this.store.value.devices.find(
      (item) => item.id === id && !item.revokedAt,
    );
    if (!raw) return undefined;
    const ownerId = raw.userId ?? PRIMARY_USER_ID;
    const user = this._rawUser(ownerId);
    if ((this.store.value.users ?? []).length > 0 && (!user || user.disabled)) {
      return undefined;
    }
    return publicDevice(raw, user);
  }

  devices({ userId = null } = {}) {
    const users = this.store.value.users ?? [];
    return this.store.value.devices
      .filter((item) => !userId || (item.userId ?? PRIMARY_USER_ID) === userId)
      .map((item) => {
        const owner = users.find(
          (u) => u && u.id === (item.userId ?? PRIMARY_USER_ID),
        );
        return publicDevice(item, owner);
      });
  }

  async touch(id) {
    const device = this.device(id);
    if (!device || Date.now() - Date.parse(device.lastSeenAt ?? 0) < 60_000)
      return;
    // One page load can request many resources before the first fsync has finished.
    const inflight = this.touchWrites.get(id);
    if (inflight) return inflight;
    const pending = this.store.mutate((state) => {
      const current = state.devices.find(
        (item) => item.id === id && !item.revokedAt,
      );
      if (current) current.lastSeenAt = new Date().toISOString();
    });
    this.touchWrites.set(id, pending);
    try {
      await pending;
    } finally {
      this.touchWrites.delete(id);
    }
  }

  async revoke(id) {
    await this.store.mutate((state) => {
      const device = state.devices.find((item) => item.id === id);
      check(device, 404, "设备不存在");
      device.revokedAt ??= new Date().toISOString();
    });
  }
}

export async function handleConnectPair({
  request,
  response,
  origin,
  auth,
  federation,
  limiter,
  legacyBundleIdFor = null,
  onPaired = null,
  getTailcatLink = null,
}) {
  check(federation.role() === "primary", 403, "Connect to the primary Host");
  limiter.check(`pair:${request.socket.remoteAddress}`, 6);
  limiter.check("pair:global", 60);
  const body = await jsonBody(request);
  if (body.password !== undefined && body.password !== null) {
    limiter.check(`pair-password:${request.socket.remoteAddress}`, 5);
    limiter.check("pair-password:global", 20);
  }
  const result = await auth.pair(body, { legacyBundleIdFor });
  if (onPaired) {
    await onPaired(result);
  }
  const pairedUser = typeof auth.user === "function" ? auth.user(result.userId) : null;
  const tailcatLink = typeof getTailcatLink === "function" ? getTailcatLink() : null;
  return sendJson(response, 201, {
    deviceId: result.deviceId,
    token: result.token,
    gatewayUrl: origin,
    notificationUrl: `${origin}/notifications/events`,
    ...(tailcatLink ? { tailcatLink } : {}),
    user: pairedUser
      ? {
          id: pairedUser.id,
          username: pairedUser.username,
          displayName: pairedUser.displayName,
          role: pairedUser.role,
        }
      : {
          id: result.userId ?? PRIMARY_USER_ID,
          username: "admin",
          displayName: "Admin",
          role: "admin",
        },
  });
}
