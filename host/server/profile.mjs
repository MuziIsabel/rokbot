import { join } from "node:path";
import { JsonStore } from "./storage.mjs";
import { check } from "./security.mjs";
import { validateAvatar } from "./avatar.mjs";
import { PRIMARY_USER_ID, safeTenantSubpath, validateUserId } from "./tenants.mjs";

const defaultUserProfile = () => ({
  version: 1,
  displayName: "本地工作区",
  avatarDataUrl: null,
  avatarVersion: 0,
  updatedAt: null,
});

export class Profile {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.store = new JsonStore(join(dataDir, "user-profile.json"), {
      version: 1,
      displayName: "本地工作区",
      hostName: "RokBot Host",
      avatarDataUrl: null,
      avatarVersion: 0,
      updatedAt: null,
    });
    this.userStores = new Map();
    this.userLoads = new Map();
  }

  async load() {
    await this.store.load();
    return this;
  }

  async ensureUser(userId = PRIMARY_USER_ID, fallbackDisplayName = null) {
    const safeId = validateUserId(userId);
    if (safeId === PRIMARY_USER_ID) return this.store;
    let store = this.userStores.get(safeId);
    if (!store) {
      store = new JsonStore(safeTenantSubpath(this.dataDir, safeId, "profile.json"), {
        ...defaultUserProfile(),
        ...(fallbackDisplayName ? { displayName: fallbackDisplayName } : {}),
      });
      this.userStores.set(safeId, store);
    }
    if (!store.value) {
      let pending = this.userLoads.get(safeId);
      if (!pending) {
        pending = store.load().finally(() => this.userLoads.delete(safeId));
        this.userLoads.set(safeId, pending);
      }
      await pending;
    }
    return store;
  }

  async removeUser(userId) {
    const safeId = validateUserId(userId);
    if (safeId === PRIMARY_USER_ID) return;
    const store = this.userStores.get(safeId);
    if (store) await store.tail.catch(() => {});
    this.userStores.delete(safeId);
  }

  current(userId = PRIMARY_USER_ID) {
    const safeId = typeof userId === "string" && userId ? userId : PRIMARY_USER_ID;
    const hostName = this.store.value?.hostName ?? "RokBot Host";
    if (safeId === PRIMARY_USER_ID) {
      return this.currentFrom(this.store.value, hostName);
    }
    const userStore = this.userStores.get(safeId);
    if (userStore?.value) {
      return this.currentFrom(userStore.value, hostName);
    }
    return this.currentFrom(defaultUserProfile(), hostName);
  }

  async currentAsync(userId = PRIMARY_USER_ID, fallbackDisplayName = null) {
    const safeId = validateUserId(userId);
    const hostName = this.store.value?.hostName ?? "RokBot Host";
    if (safeId === PRIMARY_USER_ID) {
      return this.currentFrom(this.store.value, hostName);
    }
    const store = await this.ensureUser(safeId, fallbackDisplayName);
    return this.currentFrom(store.value, hostName);
  }

  async save(input, { allowHostName = false, extra = {}, userId = PRIMARY_USER_ID } = {}) {
    const safeId = validateUserId(userId);
    check(
      typeof input.displayName === "string" &&
        !/[\p{Cc}\u2028\u2029]/u.test(input.displayName),
      400,
      "用户名不能包含控制字符或换行",
    );
    const displayName = input.displayName.trim();
    check(
      [...displayName].length >= 1 && [...displayName].length <= 80,
      400,
      "用户名需要 1–80 个字符",
    );
    const avatarDataUrl = validateAvatar(input.avatarDataUrl);
    let hostName;
    if (Object.hasOwn(input, "hostName")) {
      check(allowHostName, 403, "Host 昵称只能在管理页面修改");
      check(
        typeof input.hostName === "string" &&
          !/[\p{Cc}\u2028\u2029]/u.test(input.hostName),
        400,
        "Host 昵称无效",
      );
      hostName = input.hostName.trim();
      check(
        [...hostName].length >= 1 && [...hostName].length <= 80,
        400,
        "Host 昵称需要 1–80 个字符",
      );
    }

    if (safeId === PRIMARY_USER_ID) {
      return this.store.mutate((value) => {
        Object.assign(value, {
          displayName,
          avatarDataUrl,
          updatedAt: new Date().toISOString(),
          ...(hostName === undefined ? {} : { hostName }),
          ...extra,
        });
        return this.currentFrom(value, value.hostName ?? "RokBot Host");
      });
    }

    if (hostName !== undefined) {
      await this.store.mutate((value) => {
        value.hostName = hostName;
      });
    }
    const userStore = await this.ensureUser(safeId);
    const effectiveHostName = this.store.value?.hostName ?? "RokBot Host";
    return userStore.mutate((value) => {
      Object.assign(value, {
        displayName,
        avatarDataUrl,
        updatedAt: new Date().toISOString(),
        ...extra,
      });
      return this.currentFrom(value, effectiveHostName);
    });
  }

  async flush() {
    await Promise.all([
      this.store.tail,
      ...[...this.userStores.values()].map((store) => store.tail),
    ]);
  }

  currentFrom(
    { displayName, avatarDataUrl, avatarVersion = 0, updatedAt, hostName },
    fallbackHostName = "RokBot Host",
  ) {
    return {
      displayName,
      avatarDataUrl,
      hostName: hostName ?? fallbackHostName,
      updatedAt,
      avatarVersion,
    };
  }
}
