import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OUTSIDE_OF_PROJECT, createDefaultRules, validateRules } from "./rules.mjs";

const STATE_VERSION = 1;

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeKnownProjectWorkspaces(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || key === OUTSIDE_OF_PROJECT) continue;
    const trimmedKey = key.trim();
    if (
      !trimmedKey ||
      FORBIDDEN_OBJECT_KEYS.has(trimmedKey) ||
      trimmedKey === OUTSIDE_OF_PROJECT
    ) {
      continue;
    }
    const list = raw[key];
    if (!Array.isArray(list)) continue;
    const uniq = Array.from(
      new Set(
        list
          .filter((item) => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim()),
      ),
    ).sort();
    if (uniq.length > 0) {
      Object.defineProperty(out, trimmedKey, {
        value: uniq,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function createEmptyState() {
  return {
    version: STATE_VERSION,
    lastRunAt: null,
    lastScheduledSweepAt: null,
    lastStatus: null,
    lastScanDurationMs: null,
    consecutiveTimeouts: 0,
    backoffUntil: null,
    archivedByPlugin: {},
    unarchivedWatermarks: {},
    staleMarks: {},
    quarantinedIds: {},
    knownProjectWorkspaces: {},
  };
}

function normalizeState(raw) {
  const base = createEmptyState();
  if (!isPlainObject(raw)) {
    return base;
  }
  return {
    ...raw,
    version: STATE_VERSION,
    lastRunAt: typeof raw.lastRunAt === "string" ? raw.lastRunAt : null,
    lastScheduledSweepAt:
      typeof raw.lastScheduledSweepAt === "string" ? raw.lastScheduledSweepAt : null,
    lastStatus: typeof raw.lastStatus === "string" ? raw.lastStatus : null,
    lastScanDurationMs:
      typeof raw.lastScanDurationMs === "number" &&
      Number.isFinite(raw.lastScanDurationMs) &&
      raw.lastScanDurationMs >= 0
        ? raw.lastScanDurationMs
        : null,
    consecutiveTimeouts:
      typeof raw.consecutiveTimeouts === "number" &&
      Number.isInteger(raw.consecutiveTimeouts) &&
      raw.consecutiveTimeouts >= 0
        ? raw.consecutiveTimeouts
        : 0,
    backoffUntil: typeof raw.backoffUntil === "string" ? raw.backoffUntil : null,
    archivedByPlugin: isPlainObject(raw.archivedByPlugin) ? { ...raw.archivedByPlugin } : {},
    unarchivedWatermarks: isPlainObject(raw.unarchivedWatermarks)
      ? { ...raw.unarchivedWatermarks }
      : {},
    staleMarks: isPlainObject(raw.staleMarks) ? { ...raw.staleMarks } : {},
    quarantinedIds: isPlainObject(raw.quarantinedIds) ? { ...raw.quarantinedIds } : {},
    knownProjectWorkspaces: normalizeKnownProjectWorkspaces(raw.knownProjectWorkspaces),
  };
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function resolveHomeDir(env = process.env) {
  const override =
    typeof env?.AUTO_ARCHIVE_HOME === "string" ? env.AUTO_ARCHIVE_HOME.trim() : "";
  if (override.length > 0) {
    return path.resolve(override);
  }
  const baseHome =
    (typeof env?.HOME === "string" && env.HOME.trim().length > 0 ? env.HOME.trim() : null) ||
    (typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim().length > 0
      ? env.USERPROFILE.trim()
      : null) ||
    os.homedir();
  return path.join(baseHome, ".gemini", "config", "auto-archive");
}

export function getStorePaths(homeDir) {
  const resolved = path.resolve(homeDir);
  return {
    homeDir: resolved,
    rulesPath: path.join(resolved, "rules.json"),
    statePath: path.join(resolved, "state.json"),
    auditPath: path.join(resolved, "audit.jsonl"),
    lockPath: path.join(resolved, "run.lock"),
    lastPlanPath: path.join(resolved, "last-plan.json"),
  };
}

export function ensureStoreDir(homeDir) {
  const resolved = path.resolve(homeDir);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

function atomicWriteJson(filePath, data) {
  ensureStoreDir(path.dirname(filePath));
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${rand}`;
  const serialized = JSON.stringify(data, null, 2) + "\n";

  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function loadRules(homeDir) {
  const { rulesPath } = getStorePaths(homeDir);

  let rawText;
  try {
    rawText = fs.readFileSync(rulesPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "missing", path: rulesPath };
    }
    return {
      status: "invalid",
      path: rulesPath,
      errors: [`Failed to read rules file: ${err.message}`],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      status: "invalid",
      path: rulesPath,
      errors: [`Invalid JSON in rules file: ${err.message}`],
    };
  }

  const validation = validateRules(parsed);
  if (!validation.ok) {
    return {
      status: "invalid",
      path: rulesPath,
      errors: validation.errors,
    };
  }

  return {
    status: "ok",
    path: rulesPath,
    rules: validation.rules,
  };
}

export function saveRules(homeDir, rules) {
  const validation = validateRules(rules);
  if (!validation.ok) {
    const err = new Error(`Invalid rules: ${validation.errors.join("; ")}`);
    err.errors = validation.errors;
    throw err;
  }

  const { rulesPath } = getStorePaths(homeDir);
  atomicWriteJson(rulesPath, validation.rules);
  return { path: rulesPath, rules: validation.rules };
}

export function initRules(homeDir, { force = false } = {}) {
  const { rulesPath } = getStorePaths(homeDir);
  ensureStoreDir(homeDir);

  if (!force && fs.existsSync(rulesPath)) {
    const existing = loadRules(homeDir);
    if (existing.status === "ok") {
      return { created: false, path: rulesPath, rules: existing.rules };
    }
    const err = new Error(
      `Existing rules file at "${rulesPath}" is invalid (${(existing.errors || []).join("; ")}); pass force=true to overwrite`,
    );
    err.errors = existing.errors || [];
    throw err;
  }

  const rules = createDefaultRules();
  atomicWriteJson(rulesPath, rules);
  return { created: true, path: rulesPath, rules };
}

export function loadState(homeDir) {
  const { statePath } = getStorePaths(homeDir);
  let rawText;
  try {
    rawText = fs.readFileSync(statePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return createEmptyState();
    }
    return createEmptyState();
  }

  try {
    return normalizeState(JSON.parse(rawText));
  } catch {
    return createEmptyState();
  }
}

export function saveState(homeDir, state) {
  const { statePath } = getStorePaths(homeDir);
  const normalized = normalizeState(state);
  atomicWriteJson(statePath, normalized);
  return { path: statePath, state: normalized };
}

export function saveLastPlan(homeDir, plan) {
  const { lastPlanPath } = getStorePaths(homeDir);
  atomicWriteJson(lastPlanPath, plan);
  return { path: lastPlanPath };
}

export function appendAuditEntry(homeDir, entry) {
  const { auditPath } = getStorePaths(homeDir);
  ensureStoreDir(homeDir);
  fs.appendFileSync(auditPath, JSON.stringify(entry) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  return { path: auditPath };
}

export function readAuditEntries(homeDir, { limit = 50 } = {}) {
  const { auditPath } = getStorePaths(homeDir);

  let rawText;
  try {
    rawText = fs.readFileSync(auditPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const entries = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed/truncated lines defensively.
    }
  }

  entries.reverse();
  if (typeof limit === "number" && Number.isInteger(limit) && limit >= 0) {
    return entries.slice(0, limit);
  }
  return entries;
}

export function acquireLock(homeDir, { staleMs = 10 * 60_000 } = {}) {
  ensureStoreDir(homeDir);
  const { lockPath } = getStorePaths(homeDir);

  function tryCreate() {
    const nowMs = Date.now();
    const payload = {
      pid: process.pid,
      createdAt: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      nonce: crypto.randomBytes(6).toString("hex"),
    };
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(payload) + "\n", "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return payload;
  }

  function inspectExisting() {
    let stat;
    try {
      stat = fs.statSync(lockPath);
    } catch (err) {
      if (err?.code === "ENOENT") return { missing: true };
      throw err;
    }

    let holder = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (isPlainObject(parsed)) {
        holder = parsed;
      }
    } catch {
      holder = null;
    }

    const nowMs = Date.now();
    let stale = false;
    if (holder === null) {
      // Allow a brief window for a concurrent creator to finish writing after open("wx").
      stale = nowMs - stat.mtimeMs > Math.min(staleMs, 5000);
    } else {
      const createdMs =
        parseTimestampMs(holder.createdAtMs) ?? parseTimestampMs(holder.createdAt) ?? stat.mtimeMs;
      const ageExceeded = Number.isFinite(createdMs) && nowMs - createdMs > staleMs;
      const pidDead =
        Number.isInteger(Number(holder.pid)) &&
        Number(holder.pid) > 0 &&
        !isPidAlive(Number(holder.pid));
      stale = ageExceeded || pidDead;
    }

    return { missing: false, holder, stale };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const owned = tryCreate();
      let released = false;
      return {
        acquired: true,
        release() {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
            if (current?.pid !== owned.pid || current?.nonce !== owned.nonce) {
              return;
            }
          } catch {
            return;
          }
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Ignore ENOENT if already removed.
          }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      const existing = inspectExisting();
      if (existing.missing) {
        continue;
      }
      if (existing.stale && attempt === 0) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process may have already unlinked it.
        }
        continue;
      }
      return {
        acquired: false,
        holder: existing.holder ?? { pid: null, createdAt: null },
      };
    }
  }

  const finalCheck = inspectExisting();
  return {
    acquired: false,
    holder: finalCheck.holder ?? { pid: null, createdAt: null },
  };
}
