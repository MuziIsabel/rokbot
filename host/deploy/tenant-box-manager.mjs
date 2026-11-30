import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { check } from "../server/security.mjs";
import {
  BOX_QUOTA_PRESETS,
  DEFAULT_BOX_QUOTA,
  validateUserId,
} from "../server/tenants.mjs";

const DEFAULT_BOX_IMAGE = "rokbot-box:latest";
const DEFAULT_CONTAINER_PREFIX = "rokbot-tenant-box";
const DEFAULT_NETWORK_PREFIX = "rokbot-tenant-net";
const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,254}$/;

function defaultDockerRunner(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const err = new Error(
            `docker ${args[0] ?? ""} failed: ${(stderr || error.message || "").trim()}`,
          );
          err.code = error.code;
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

export function sanitizeBoxImage(image) {
  const value = String(image ?? "").trim() || DEFAULT_BOX_IMAGE;
  check(SAFE_IMAGE_RE.test(value), 400, "Host Box 镜像名称无效");
  return value;
}

export function tenantBoxNames(userId, { containerPrefix = DEFAULT_CONTAINER_PREFIX, networkPrefix = DEFAULT_NETWORK_PREFIX } = {}) {
  const safeId = validateUserId(userId);
  const slug = safeId.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  return {
    containerName: `${containerPrefix}-${slug}`,
    networkName: `${networkPrefix}-${slug}`,
  };
}

/**
 * Manages per-user, on-demand execution desktop containers (boxes).
 *
 * Design invariants:
 * - On-demand & non-resident: containers are never pre-started for idle users, launch with
 *   `--restart=no`, and are automatically stopped after the user's configured idle timeout.
 * - Network isolation: each user gets their own dedicated Docker bridge network so one user's
 *   container can never reach another user's container over Docker DNS or bridge IP.
 * - Unified Host image: every user's box runs the Host-configured box image; per-user image
 *   overrides are never accepted.
 * - Per-user resource quotas: CPU/memory limits (default 2 vCPU / 4 GB, optional 4 vCPU / 8 GB)
 *   are read from TenantStore and enforced via `--cpus` and `--memory`.
 */
export class TenantBoxManager {
  constructor({
    tenants,
    boxImage = process.env.ROKBOT_BOX_IMAGE || process.env.GROKBOT_BOX_IMAGE || DEFAULT_BOX_IMAGE,
    docker = defaultDockerRunner,
    now = () => Date.now(),
    containerPrefix = DEFAULT_CONTAINER_PREFIX,
    networkPrefix = DEFAULT_NETWORK_PREFIX,
    sweepIntervalMs = 60_000,
    log = (msg) => console.log(`[tenant-box] ${msg}`),
  } = {}) {
    this.tenants = tenants;
    this.boxImage = sanitizeBoxImage(boxImage);
    this.docker = docker;
    this.now = now;
    this.containerPrefix = containerPrefix;
    this.networkPrefix = networkPrefix;
    this.sweepIntervalMs = sweepIntervalMs;
    this.log = log;
    this.runtime = new Map();
    this.inFlight = new Map();
    this.sweepTimer = null;
  }

  namesFor(userId) {
    return tenantBoxNames(userId, {
      containerPrefix: this.containerPrefix,
      networkPrefix: this.networkPrefix,
    });
  }

  quotaFor(userId) {
    const safeId = validateUserId(userId);
    if (this.tenants && typeof this.tenants.boxConfigForUser === "function") {
      return this.tenants.boxConfigForUser(safeId);
    }
    return { ...DEFAULT_BOX_QUOTA, idleStopMinutes: 30, enabled: true, onDemand: true, updatedAt: null };
  }

  statusForUser(userId) {
    const safeId = validateUserId(userId);
    const { containerName, networkName } = this.namesFor(safeId);
    const quota = this.quotaFor(safeId);
    const state = this.runtime.get(safeId);
    return {
      userId: safeId,
      state: state?.state ?? "stopped",
      onDemand: true,
      resident: false,
      containerName,
      networkName,
      image: this.boxImage,
      imageLockedToHost: true,
      quota: {
        preset: quota.preset,
        label: BOX_QUOTA_PRESETS[quota.preset]?.label ?? `${quota.cpus}核 ${Math.round(quota.memoryMb / 1024)}G`,
        cpus: quota.cpus,
        memoryMb: quota.memoryMb,
        idleStopMinutes: quota.idleStopMinutes,
        enabled: quota.enabled !== false,
      },
      startedAt: state?.startedAt ?? null,
      lastActivityAt: state?.lastActivityAt ?? null,
      appliedQuota: state?.appliedQuota ?? null,
      error: state?.error ?? null,
    };
  }

  listStatuses(userIds = []) {
    return userIds.map((id) => this.statusForUser(id));
  }

  touchBox(userId) {
    const safeId = validateUserId(userId);
    const entry = this.runtime.get(safeId);
    if (entry && entry.state === "running") {
      entry.lastActivityAt = new Date(this.now()).toISOString();
      entry.lastActivityMs = this.now();
    }
  }

  async ensureNetwork(userId) {
    const safeId = validateUserId(userId);
    const { networkName } = this.namesFor(safeId);
    try {
      await this.docker(["network", "inspect", networkName]);
      return networkName;
    } catch {
      await this.docker([
        "network",
        "create",
        "--driver",
        "bridge",
        "--label",
        "rokbot.managed=1",
        "--label",
        `rokbot.user=${safeId}`,
        networkName,
      ]);
      return networkName;
    }
  }

  buildRunArgs(userId, quota) {
    const safeId = validateUserId(userId);
    const { containerName, networkName } = this.namesFor(safeId);
    const workspaceDir = this.tenants?.userBoxWorkspaceDir?.(safeId) ?? null;
    const args = [
      "run",
      "-d",
      "--rm",
      "--restart=no",
      "--name",
      containerName,
      "--network",
      networkName,
      "--cpus",
      String(quota.cpus),
      "--memory",
      `${quota.memoryMb}m`,
      "--label",
      "rokbot.managed=1",
      "--label",
      "rokbot.on_demand=1",
      "--label",
      `rokbot.user=${safeId}`,
      "--label",
      `rokbot.cpus=${quota.cpus}`,
      "--label",
      `rokbot.memory_mb=${quota.memoryMb}`,
      "--label",
      `rokbot.image=${this.boxImage}`,
      "-e",
      `ROKBOT_TENANT_USER=${safeId}`,
    ];
    if (workspaceDir) {
      args.push("-v", `${workspaceDir}:/workspace`);
    }
    args.push(this.boxImage);
    return args;
  }

  async ensureBox(userId) {
    const safeId = validateUserId(userId);
    const quota = this.quotaFor(safeId);
    check(quota.enabled !== false, 403, "当前用户的 Box 执行容器已被管理员禁用");

    const existing = this.runtime.get(safeId);
    if (
      existing?.state === "running" &&
      existing.appliedQuota?.cpus === quota.cpus &&
      existing.appliedQuota?.memoryMb === quota.memoryMb &&
      existing.image === this.boxImage
    ) {
      this.touchBox(safeId);
      return this.statusForUser(safeId);
    }

    if (this.inFlight.has(safeId)) {
      return this.inFlight.get(safeId);
    }

    const task = (async () => {
      const { containerName } = this.namesFor(safeId);
      this.runtime.set(safeId, {
        state: "starting",
        startedAt: null,
        lastActivityAt: null,
        lastActivityMs: this.now(),
        appliedQuota: null,
        image: this.boxImage,
        error: null,
      });

      try {
        if (this.tenants?.userBoxWorkspaceDir) {
          await mkdir(this.tenants.userBoxWorkspaceDir(safeId), {
            recursive: true,
            mode: 0o700,
          });
        }
        await this.ensureNetwork(safeId);
        // Remove any stale container with the same name before launching cleanly with current quota.
        await this.docker(["rm", "-f", containerName]).catch(() => {});
        const runArgs = this.buildRunArgs(safeId, quota);
        await this.docker(runArgs);
        const ts = this.now();
        const iso = new Date(ts).toISOString();
        this.runtime.set(safeId, {
          state: "running",
          startedAt: iso,
          lastActivityAt: iso,
          lastActivityMs: ts,
          appliedQuota: { preset: quota.preset, cpus: quota.cpus, memoryMb: quota.memoryMb },
          image: this.boxImage,
          error: null,
        });
        return this.statusForUser(safeId);
      } catch (error) {
        this.runtime.set(safeId, {
          state: "error",
          startedAt: null,
          lastActivityAt: null,
          lastActivityMs: this.now(),
          appliedQuota: null,
          image: this.boxImage,
          error: error?.message ?? "启动 Box 失败",
        });
        throw error;
      } finally {
        this.inFlight.delete(safeId);
      }
    })();

    this.inFlight.set(safeId, task);
    return task;
  }

  async stopBox(userId, { removeNetwork = false } = {}) {
    const safeId = validateUserId(userId);
    const { containerName, networkName } = this.namesFor(safeId);
    await this.docker(["rm", "-f", containerName]).catch(() => {});
    if (removeNetwork) {
      await this.docker(["network", "rm", networkName]).catch(() => {});
    }
    this.runtime.set(safeId, {
      state: "stopped",
      startedAt: null,
      lastActivityAt: null,
      lastActivityMs: 0,
      appliedQuota: null,
      image: this.boxImage,
      error: null,
    });
    return this.statusForUser(safeId);
  }

  async sweepIdleBoxes() {
    const stopped = [];
    const currentMs = this.now();
    for (const [userId, entry] of [...this.runtime.entries()]) {
      if (entry.state !== "running") continue;
      const quota = this.quotaFor(userId);
      const idleLimitMs = (quota.idleStopMinutes ?? 30) * 60_000;
      if (currentMs - (entry.lastActivityMs ?? 0) >= idleLimitMs) {
        try {
          await this.stopBox(userId, { removeNetwork: false });
          stopped.push(userId);
        } catch (error) {
          this.log(`idle stop failed for ${userId}: ${error?.message ?? error}`);
        }
      }
    }
    return stopped;
  }

  startIdleSweeper() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleBoxes().catch(() => {});
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  stopIdleSweeper() {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
