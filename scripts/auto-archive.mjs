#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import {
  OUTSIDE_OF_PROJECT,
  PROJECT_OVERRIDE_KEYS,
  createDefaultRules,
  validateRules,
  resolveProjectPolicy,
} from "../lib/rules.mjs";
import { REASON_CODES, evaluatePlan } from "../lib/policy.mjs";
import {
  redactSecret,
  discoverEndpoint,
  createLsClient,
} from "../lib/ls-client.mjs";
import {
  resolveHomeDir,
  getStorePaths,
  loadRules,
  saveRules,
  initRules,
  loadState,
  saveState,
  saveLastPlan,
  appendAuditEntry,
  readAuditEntries,
  acquireLock,
} from "../lib/store.mjs";

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const SLOW_SCAN_WARNING_MS = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const SOFT_ARCHIVE_BOUNDARY_NOTE =
  "说明：本插件仅执行可逆软归档（隐藏侧边栏条目），保留完整本地记录，不删除 .db/brain 也不释放磁盘空间。";
const TAG_VISIBILITY_NOTE =
  "提示: Antigravity App 侧边栏目前不显示 annotations.tags（#212004），宽限标签仅在 CLI（status / dry-run）与 API 中可见；如需永久保留某会话，可执行 keep --id <conversationId>。";

const PROJECT_OVERRIDE_KEY_SET =
  PROJECT_OVERRIDE_KEYS instanceof Set
    ? PROJECT_OVERRIDE_KEYS
    : new Set(Array.isArray(PROJECT_OVERRIDE_KEYS) ? PROJECT_OVERRIDE_KEYS : []);

const activeSecrets = new Set();
if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
  activeSecrets.add(process.env.ANTIGRAVITY_CSRF_TOKEN);
}

function registerSecret(secret) {
  if (typeof secret === "string" && secret.length > 0) {
    activeSecrets.add(secret);
  }
}

function redactText(value) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of activeSecrets) {
    text = redactSecret(text, secret);
  }
  return text;
}

function redactError(err) {
  const message = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return redactText(message);
}

function writeJson(payload, stream = process.stdout) {
  stream.write(`${redactText(JSON.stringify(payload, null, 2))}\n`);
}

function writeLine(line = "", stream = process.stdout) {
  stream.write(`${redactText(line)}\n`);
}

function compareStringAsc(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function generateBatchId(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "T",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join("");
  const rand = crypto.randomBytes(2).toString("hex");
  return `batch-${stamp}-${rand}`;
}

function getRuntimeContext(force = false) {
  return {
    currentConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "",
    rootConversationId: process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID || "",
    force: Boolean(force),
  };
}

function extractItemId(item) {
  return item?.id ?? item?.conversationId ?? "";
}

function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  return rawTags.filter((tag) => typeof tag === "string" && tag.length > 0);
}

function collectAllTags(conv) {
  return [
    ...normalizeTags(conv?.annotations?.tags),
    ...normalizeTags(conv?.metadata?.tags),
  ];
}

function extractWorkspaceUris(trajectory, conv) {
  const rawList = [];
  if (Array.isArray(trajectory?.workspaces)) rawList.push(...trajectory.workspaces);
  if (Array.isArray(trajectory?.workspaceUris)) rawList.push(...trajectory.workspaceUris);
  if (Array.isArray(conv?.metadata?.workspaceUris)) rawList.push(...conv.metadata.workspaceUris);
  if (Array.isArray(conv?.metadata?.workspaces)) rawList.push(...conv.metadata.workspaces);

  const uris = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.length > 0) {
      uris.push(item);
    } else if (item && typeof item === "object") {
      const candidate =
        item.workspaceFolderAbsoluteUri ||
        item.uri ||
        item.folderUri ||
        item.path ||
        item.rootUri;
      if (typeof candidate === "string" && candidate.length > 0) {
        uris.push(candidate);
      }
    }
  }
  return uris;
}

function normalizeProjectId(conv) {
  const raw = conv?.metadata?.projectId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : OUTSIDE_OF_PROJECT;
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function mergeKnownProjectWorkspaces(existingCache, conversations, trajectoriesById) {
  const merged = new Map();
  if (existingCache && typeof existingCache === "object" && !Array.isArray(existingCache)) {
    for (const key of Object.getOwnPropertyNames(existingCache)) {
      if (FORBIDDEN_PATH_SEGMENTS.has(key) || key === OUTSIDE_OF_PROJECT) continue;
      const trimmedKey = key.trim();
      if (!trimmedKey || FORBIDDEN_PATH_SEGMENTS.has(trimmedKey) || trimmedKey === OUTSIDE_OF_PROJECT) {
        continue;
      }
      const list = Array.isArray(existingCache[key]) ? existingCache[key] : [];
      for (const uri of list) {
        if (typeof uri === "string" && uri.trim().length > 0) {
          if (!merged.has(trimmedKey)) merged.set(trimmedKey, new Set());
          merged.get(trimmedKey).add(uri.trim());
        }
      }
    }
  }

  for (const conv of conversations || []) {
    if (!conv || typeof conv.id !== "string") continue;
    const projectId = normalizeProjectId(conv);
    if (projectId === OUTSIDE_OF_PROJECT || FORBIDDEN_PATH_SEGMENTS.has(projectId)) continue;
    const trajectory = trajectoriesById instanceof Map ? trajectoriesById.get(conv.id) : null;
    const uris = extractWorkspaceUris(trajectory, conv);
    if (uris.length === 0) continue;
    if (!merged.has(projectId)) merged.set(projectId, new Set());
    for (const uri of uris) {
      merged.get(projectId).add(uri);
    }
  }

  const result = {};
  for (const projectId of Array.from(merged.keys()).sort(compareStringAsc)) {
    const sorted = Array.from(merged.get(projectId)).sort(compareStringAsc);
    if (sorted.length > 0) {
      Object.defineProperty(result, projectId, {
        value: sorted,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return result;
}

function buildLiveProjectsMap(conversations, trajectoriesById) {
  const map = new Map();
  for (const conv of conversations || []) {
    if (!conv || typeof conv.id !== "string" || conv.id.length === 0) continue;
    const projectId = normalizeProjectId(conv);
    if (projectId === OUTSIDE_OF_PROJECT || FORBIDDEN_PATH_SEGMENTS.has(projectId)) continue;
    if (!map.has(projectId)) {
      map.set(projectId, new Set());
    }
    const trajectory = trajectoriesById instanceof Map ? trajectoriesById.get(conv.id) : null;
    for (const uri of extractWorkspaceUris(trajectory, conv)) {
      map.get(projectId).add(uri);
    }
  }
  const out = new Map();
  for (const [projectId, uriSet] of map.entries()) {
    out.set(projectId, Array.from(uriSet).sort(compareStringAsc));
  }
  return out;
}

function resolveProjectSelector(
  selector,
  { liveProjectsMap = null, knownProjectWorkspaces = null, existingRuleProjects = null, extraExactIds = null } = {},
) {
  const trimmed = typeof selector === "string" ? selector.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "--project 不能为空字符串", candidates: [] };
  }

  if (trimmed === OUTSIDE_OF_PROJECT) {
    return { ok: true, projectId: OUTSIDE_OF_PROJECT, resolvedFrom: "exact" };
  }

  const knownIds = new Set();
  const workspacesByProject = new Map();

  const registerProject = (projectId, uris) => {
    if (
      typeof projectId !== "string" ||
      projectId.trim().length === 0 ||
      projectId === OUTSIDE_OF_PROJECT ||
      FORBIDDEN_PATH_SEGMENTS.has(projectId)
    ) {
      return;
    }
    const pid = projectId.trim();
    knownIds.add(pid);
    if (!workspacesByProject.has(pid)) {
      workspacesByProject.set(pid, new Set());
    }
    if (Array.isArray(uris)) {
      for (const uri of uris) {
        if (typeof uri === "string" && uri.trim().length > 0) {
          workspacesByProject.get(pid).add(uri.trim());
        }
      }
    }
  };

  if (liveProjectsMap instanceof Map) {
    for (const [pid, uris] of liveProjectsMap.entries()) {
      registerProject(pid, uris);
    }
  } else if (liveProjectsMap && typeof liveProjectsMap === "object") {
    for (const pid of Object.getOwnPropertyNames(liveProjectsMap)) {
      registerProject(pid, liveProjectsMap[pid]);
    }
  }

  if (knownProjectWorkspaces && typeof knownProjectWorkspaces === "object" && !Array.isArray(knownProjectWorkspaces)) {
    for (const pid of Object.getOwnPropertyNames(knownProjectWorkspaces)) {
      registerProject(pid, knownProjectWorkspaces[pid]);
    }
  }

  const hasExistingRuleKey =
    existingRuleProjects &&
    typeof existingRuleProjects === "object" &&
    !Array.isArray(existingRuleProjects) &&
    !FORBIDDEN_PATH_SEGMENTS.has(trimmed) &&
    Object.prototype.hasOwnProperty.call(existingRuleProjects, trimmed);

  if (knownIds.has(trimmed) || hasExistingRuleKey || (extraExactIds && extraExactIds.has(trimmed))) {
    return { ok: true, projectId: trimmed, resolvedFrom: "exact" };
  }

  const lower = trimmed.toLowerCase();

  // Unique prefix match (>= 6 chars, case-insensitive) against known/live projectIds.
  if (trimmed.length >= 6) {
    const prefixMatches = Array.from(knownIds)
      .filter((pid) => pid.toLowerCase().startsWith(lower))
      .sort(compareStringAsc);
    if (prefixMatches.length === 1) {
      return { ok: true, projectId: prefixMatches[0], resolvedFrom: "prefix" };
    }
    if (prefixMatches.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        matchType: "prefix",
        error: `项目前缀 "${trimmed}" 匹配到多个项目，请改用完整 projectId 或更长前缀: ${prefixMatches.join(", ")}`,
        candidates: prefixMatches,
      };
    }
  }

  // Unique case-insensitive substring match against workspace URIs/basenames.
  const wsMatches = [];
  for (const [pid, uriSet] of workspacesByProject.entries()) {
    let matched = false;
    for (const uri of uriSet) {
      const decoded = safeDecodeUri(uri);
      if (uri.toLowerCase().includes(lower) || decoded.toLowerCase().includes(lower)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      wsMatches.push(pid);
    }
  }
  wsMatches.sort(compareStringAsc);

  if (wsMatches.length === 1) {
    return { ok: true, projectId: wsMatches[0], resolvedFrom: "workspace" };
  }
  if (wsMatches.length > 1) {
    const detail = wsMatches
      .map((pid) => {
        const uris = Array.from(workspacesByProject.get(pid) || []).sort(compareStringAsc);
        return uris.length > 0 ? `${pid} (${uris.join(", ")})` : pid;
      })
      .join("; ");
    return {
      ok: false,
      ambiguous: true,
      matchType: "workspace",
      error: `工作区名称/路径 "${trimmed}" 匹配到多个项目，请改用完整 projectId 或唯一前缀: ${detail}`,
      candidates: wsMatches,
    };
  }

  return {
    ok: false,
    notFound: true,
    error: `未找到匹配的项目: "${trimmed}"`,
    candidates: [],
  };
}

function collectRuleWarnings(rules) {
  const warnings = [];
  if (!rules || typeof rules !== "object" || !rules.projects || typeof rules.projects !== "object") {
    return warnings;
  }
  const scopesWithPattern = [];
  for (const scopeKey of Object.getOwnPropertyNames(rules.projects)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(scopeKey)) continue;
    const entry = rules.projects[scopeKey];
    if (entry && typeof entry.workspacePattern === "string" && entry.workspacePattern.trim().length > 0) {
      scopesWithPattern.push(scopeKey);
    }
  }
  if (scopesWithPattern.length > 0) {
    warnings.push(
      `检测到项目规则使用了 workspacePattern (${scopesWithPattern.join(", ")})：该匹配依赖实时或缓存轨迹中的工作区路径，Antigravity 重启后闲置项目轨迹会被逐出缓存；建议通过 projects / keep --project 绑定持久 projectId UUID。`,
    );
  }
  return warnings;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return NaN;
  return Date.parse(value);
}

function parseDurationMs(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Missing duration for --older-than (expected <Nd|Nh>, e.g. 7d or 12h)");
  }
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([dh])$/i);
  if (!match) {
    throw new Error(`Invalid --older-than value "${raw}" (expected <Nd|Nh>, e.g. 7d or 12h)`);
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`--older-than must be > 0, got "${raw}"`);
  }
  const unit = match[2].toLowerCase();
  return unit === "d" ? amount * MS_PER_DAY : amount * MS_PER_HOUR;
}

function formatAgeDays(ageDays) {
  if (typeof ageDays !== "number" || !Number.isFinite(ageDays)) return "-";
  return `${ageDays.toFixed(1)}d`;
}

function formatShortTitle(title, id) {
  const clean = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (clean.length > 0) {
    return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
  }
  return `(untitled ${id ? id.slice(0, 8) : "unknown"})`;
}

function isNotFoundError(err) {
  return err?.status === 404 || err?.code === "not_found" || err?.code === 404;
}

function pruneExpiredQuarantines(state, nowMs) {
  if (!state.quarantinedIds || typeof state.quarantinedIds !== "object" || Array.isArray(state.quarantinedIds)) {
    state.quarantinedIds = {};
    return 0;
  }
  let pruned = 0;
  for (const [id, entry] of Object.entries(state.quarantinedIds)) {
    const expiresMs = parseTimestampMs(entry?.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      delete state.quarantinedIds[id];
      pruned += 1;
    }
  }
  return pruned;
}

function upsertQuarantine(state, id, { nowMs, nowIso, quarantineDays, reason, lastError }) {
  if (!state.quarantinedIds || typeof state.quarantinedIds !== "object" || Array.isArray(state.quarantinedIds)) {
    state.quarantinedIds = {};
  }
  if (!(typeof quarantineDays === "number" && Number.isFinite(quarantineDays) && quarantineDays > 0)) {
    return { quarantined: false, expiresAt: null };
  }
  const prev = Object.prototype.hasOwnProperty.call(state.quarantinedIds, id)
    ? state.quarantinedIds[id]
    : null;
  const prevCount =
    Number.isInteger(prev?.errorCount) && prev.errorCount >= 0 ? prev.errorCount : 0;
  const expiresAt = new Date(nowMs + quarantineDays * MS_PER_DAY).toISOString();
  state.quarantinedIds[id] = {
    quarantinedAt: nowIso,
    expiresAt,
    reason,
    errorCount: prevCount + 1,
    lastError,
  };
  return { quarantined: true, expiresAt };
}

function parseCliArgs(argv) {
  if (argv.length === 0) {
    return { command: "help", args: [], flags: {} };
  }

  let startIdx = 0;
  const preFlags = {
    target: null,
    appDataDir: null,
  };

  while (startIdx < argv.length) {
    const tok = argv[startIdx];
    if (tok === "--target") {
      if (startIdx + 1 >= argv.length) {
        throw new Error("Missing value for --target");
      }
      preFlags.target = argv[startIdx + 1];
      startIdx += 2;
      continue;
    }
    if (tok.startsWith("--target=")) {
      preFlags.target = tok.slice("--target=".length);
      startIdx += 1;
      continue;
    }
    if (tok === "--app-data-dir") {
      if (startIdx + 1 >= argv.length) {
        throw new Error("Missing value for --app-data-dir");
      }
      preFlags.appDataDir = argv[startIdx + 1];
      startIdx += 2;
      continue;
    }
    if (tok.startsWith("--app-data-dir=")) {
      preFlags.appDataDir = tok.slice("--app-data-dir=".length);
      startIdx += 1;
      continue;
    }
    break;
  }

  if (preFlags.target !== null && preFlags.target !== "app" && preFlags.target !== "cli") {
    throw new Error(`Invalid --target "${preFlags.target}" (expected "app" or "cli")`);
  }
  if (preFlags.appDataDir !== null && preFlags.appDataDir.trim().length === 0) {
    throw new Error("Missing value for --app-data-dir");
  }

  if (startIdx >= argv.length || argv[startIdx] === "-h" || argv[startIdx] === "--help") {
    return { command: "help", args: [], flags: {} };
  }

  const command = argv[startIdx];
  const rest = argv.slice(startIdx + 1);
  const flags = {
    json: false,
    dryRun: false,
    scheduled: false,
    force: false,
    noSave: false,
    permanent: false,
    unkeep: false,
    help: false,
    batch: null,
    ids: [],
    limit: null,
    target: preFlags.target,
    appDataDir: preFlags.appDataDir,
    project: null,
    projects: [],
    olderThan: null,
    query: null,
  };
  const positionals = [];

  const isRulesSet = command === "rules" && rest[0] === "set";

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];

    // For `rules set <dot.path> <jsonValue>` or `rules set --project <id> <field> <jsonValue>`,
    // allow negative numbers or non-flag values in the value slot (positionals[2]).
    if (
      isRulesSet &&
      positionals.length === 2 &&
      !token.startsWith("--") &&
      token !== "-h"
    ) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (token === "--json") {
      flags.json = true;
      continue;
    }
    if (token === "--dry-run") {
      flags.dryRun = true;
      continue;
    }
    if (token === "--scheduled") {
      flags.scheduled = true;
      continue;
    }
    if (token === "--force") {
      flags.force = true;
      continue;
    }
    if (token === "--no-save") {
      flags.noSave = true;
      continue;
    }
    if (token === "--permanent") {
      flags.permanent = true;
      continue;
    }
    if (token === "--unkeep") {
      flags.unkeep = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "--batch") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --batch");
      }
      flags.batch = rest[++i];
      continue;
    }
    if (token.startsWith("--batch=")) {
      flags.batch = token.slice("--batch=".length);
      continue;
    }
    if (token === "--id") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --id");
      }
      flags.ids.push(rest[++i]);
      continue;
    }
    if (token.startsWith("--id=")) {
      flags.ids.push(token.slice("--id=".length));
      continue;
    }
    if (token === "--limit") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --limit");
      }
      flags.limit = rest[++i];
      continue;
    }
    if (token.startsWith("--limit=")) {
      flags.limit = token.slice("--limit=".length);
      continue;
    }
    if (token === "--target") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --target");
      }
      flags.target = rest[++i];
      continue;
    }
    if (token.startsWith("--target=")) {
      flags.target = token.slice("--target=".length);
      continue;
    }
    if (token === "--app-data-dir") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --app-data-dir");
      }
      flags.appDataDir = rest[++i];
      continue;
    }
    if (token.startsWith("--app-data-dir=")) {
      flags.appDataDir = token.slice("--app-data-dir=".length);
      continue;
    }
    if (token === "--project") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --project");
      }
      const val = rest[++i];
      flags.project = val;
      flags.projects.push(val);
      continue;
    }
    if (token.startsWith("--project=")) {
      const val = token.slice("--project=".length);
      flags.project = val;
      flags.projects.push(val);
      continue;
    }
    if (token === "--older-than") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --older-than");
      }
      flags.olderThan = rest[++i];
      continue;
    }
    if (token.startsWith("--older-than=")) {
      flags.olderThan = token.slice("--older-than=".length);
      continue;
    }
    if (token === "--query") {
      if (i + 1 >= rest.length) {
        throw new Error("Missing value for --query");
      }
      flags.query = rest[++i];
      continue;
    }
    if (token.startsWith("--query=")) {
      flags.query = token.slice("--query=".length);
      continue;
    }

    if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    }

    positionals.push(token);
  }

  if (flags.target !== null && flags.target !== "app" && flags.target !== "cli") {
    throw new Error(`Invalid --target "${flags.target}" (expected "app" or "cli")`);
  }
  if (flags.appDataDir !== null && flags.appDataDir.trim().length === 0) {
    throw new Error("Missing value for --app-data-dir");
  }

  return { command, args: positionals, flags };
}

function printHelp() {
  writeLine(`auto-archive CLI — Google Antigravity 可逆对话软归档工具

用法:
  node scripts/auto-archive.mjs <command> [options]

通用端点参数（适用于所有与 Language Server 通信的命令）:
  --target <app|cli>        指定连接 Desktop (~/.gemini/antigravity) 或 CLI (~/.gemini/antigravity-cli)
  --app-data-dir <path>     显式指定 Antigravity 数据目录（优先于 ANTIGRAVITY_LS_ADDRESS）

命令:
  dry-run | preview [--json] [--force] [--no-save]
      只读评估当前规则并输出归档计划（绝不写入宿主）。

  explain [--id <convId> | --query <text>] [--limit N] [--json]
      严格只读解释任意会话的命中规则、桶内排名、剩余天数与轨迹缓存状态（不写磁盘）。
      未提供 --id/--query 时默认解释当前会话 ($ANTIGRAVITY_CONVERSATION_ID)。

  run [--scheduled] [--dry-run] [--force] [--json]
      执行一次对账归档。若规则 dryRun=true 或指定 --dry-run，仅预览不写入。
      若规则文件损坏则 Fail-Closed 暂停；若缺失则自动初始化为 dryRun=true。

  archive [--id <convId> ...] [--project <projectId|prefix|dir>] [--older-than <Nd|Nh>] [--dry-run] [--force] [--json]
      按会话 ID 或整项目手动执行可逆软归档并写入审计批次（支持 unarchive --batch last 撤销）。
      当前会话、运行中对话、活跃子代理/后台任务即使传入 --force 也始终保护。

  unarchive (--batch <batchId|last> | --id <id>...) [--dry-run] [--permanent] [--json]
      按批次或指定会话 ID 恢复归档，并写入解档冷却/永久保护水位。

  archived [--query <text>] [--project <projectId|prefix|dir>] [--limit N] [--json]
      检索已归档对话（含手动归档），标注是否由本插件归档及对应批次。

  projects [--json]
      聚合列出所有项目 UUID（含 outside-of-project）、活跃/归档/置顶数及工作区路径（合并已缓存工作区）。

  keep [--id <convId> ...] [--project <projectId|prefix|dir> ...] [--unkeep] [--json]
      将指定会话 ID 或项目加入（或 --unkeep 移除）rules.json 的 exemptions.conversationIds / exemptions.projectIds 永久豁免。

  status [--json]
      显示配置路径、规则校验状态、定时健康度、扫描耗时、宽限期列表与隔离计数。

  rules init [--force] [--json]
      生成默认 rules.json（默认 dryRun=true）。

  rules show [--json]
      显示当前规则与校验状态。

  rules validate [--json]
      严格校验 rules.json（Fail-Closed，异常退出码 1）。

  rules set (<dot.path> | --project <projectId|prefix|dir> <field>) <jsonValue> [--json]
      修改单个规则字段，校验通过后原子写入 rules.json（100% 离线，支持本地缓存项目解析及含 "." 的 projectId）。

  audit [--limit N] [--json]
      查看最近的归档与撤销审计批次。

${SOFT_ARCHIVE_BOUNDARY_NOTE}`);
}

function checkFreshPrecondition(fresh, candidate, origConv, rules, { forceExemptions = false } = {}) {
  if (!fresh || typeof fresh !== "object") {
    return "GetConversation returned empty response";
  }
  if (fresh.annotations?.archived === true) {
    return "Conversation is already archived";
  }
  if (fresh.state?.runState !== "RUN_STATE_IDLE") {
    return `Run state changed to ${fresh.state?.runState ?? "unknown"}`;
  }

  const exemptions = rules?.exemptions || {};
  if (!forceExemptions) {
    if (exemptions.pinned && fresh.annotations?.pinned === true) {
      return "Conversation became pinned";
    }
    if (exemptions.starred && fresh.annotations?.starred === true) {
      return "Conversation became starred";
    }
    if (
      exemptions.grouped &&
      typeof fresh.annotations?.conversationGroupId === "string" &&
      fresh.annotations.conversationGroupId.length > 0
    ) {
      return "Conversation joined a group";
    }

    if (Array.isArray(exemptions.tags) && exemptions.tags.length > 0) {
      const exemptSet = new Set(exemptions.tags.map((t) => String(t).toLowerCase()));
      const freshTags = collectAllTags(fresh);
      const matchedTag = freshTags.find((tag) => exemptSet.has(tag.toLowerCase()));
      if (matchedTag) {
        return `Conversation acquired exempt tag "${matchedTag}"`;
      }
    }

    if (Array.isArray(exemptions.titlePatterns) && exemptions.titlePatterns.length > 0) {
      const title = fresh.annotations?.title ?? "";
      const summary = fresh.state?.summary ?? "";
      for (const pattern of exemptions.titlePatterns) {
        const re = new RegExp(pattern, "i");
        if (re.test(title) || re.test(summary)) {
          return `Conversation matched exempt title pattern "${pattern}"`;
        }
      }
    }
  }

  const freshUpdateMs = parseTimestampMs(fresh.state?.updateTime);
  if (!Number.isFinite(freshUpdateMs)) {
    return "Conversation updateTime is missing or invalid on fresh check";
  }

  const candidateActivityMs = parseTimestampMs(
    candidate.activityMs ?? candidate.activityTime ?? candidate.updateTime ?? origConv?.state?.updateTime
  );
  const origUpdateMs = parseTimestampMs(origConv?.state?.updateTime);

  if (Number.isFinite(candidateActivityMs) && freshUpdateMs > candidateActivityMs) {
    return `updateTime advanced to ${fresh.state.updateTime} (> candidate activity time)`;
  }
  if (Number.isFinite(origUpdateMs) && freshUpdateMs > origUpdateMs) {
    return `updateTime advanced to ${fresh.state.updateTime} (> scanned updateTime)`;
  }

  return null;
}

function recordDetectedUnarchives(state, plan, _rules) {
  if (!state.unarchivedWatermarks || typeof state.unarchivedWatermarks !== "object") {
    state.unarchivedWatermarks = {};
  }
  const detected = Array.isArray(plan?.detectedUnarchives) ? plan.detectedUnarchives : [];

  for (const item of detected) {
    const id = extractItemId(item);
    if (!id) continue;
    const unarchivedAt = item.unarchivedAt || item.detectedAt || plan.nowIso || new Date().toISOString();
    state.unarchivedWatermarks[id] = {
      unarchivedAt,
      reason: item.reason || "detected_user_unarchive",
      permanent: Boolean(item.permanent),
      previousArchivedAt:
        item.previousArchivedAt || item.archivedAt || state.archivedByPlugin?.[id]?.archivedAt || null,
    };
    if (state.archivedByPlugin && typeof state.archivedByPlugin === "object") {
      delete state.archivedByPlugin[id];
    }
  }
  return detected.length;
}

async function createEndpointClient(flags, { timeoutMs } = {}) {
  const endpoint = await discoverEndpoint({
    env: process.env,
    target: flags?.target || undefined,
    appDataDir: flags?.appDataDir || undefined,
  });
  registerSecret(endpoint.csrfToken);

  const clientOpts = {
    address: endpoint.address,
    csrfToken: endpoint.csrfToken,
  };
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    clientOpts.timeoutMs = timeoutMs;
  }

  const ls = createLsClient(clientOpts);
  return { endpoint, ls };
}

async function fetchSnapshot(rules, flags, { includeArchived = false } = {}) {
  const { endpoint, ls } = await createEndpointClient(flags, {
    timeoutMs: rules?.safety?.rpcTimeoutMs,
  });

  const scanStartMs = Date.now();
  const conversations = await ls.listAllConversations({ includeArchived });
  let trajectoriesById = new Map();
  let trajectoriesOk = false;
  let trajectoriesWarning = null;

  if (rules?.safety?.enrichWithTrajectories !== false) {
    const traj = await ls.getAllCascadeTrajectories();
    if (traj?.ok) {
      trajectoriesById = traj.trajectoriesById instanceof Map ? traj.trajectoriesById : new Map();
      trajectoriesOk = true;
    } else {
      trajectoriesWarning = redactText(traj?.error || "GetAllCascadeTrajectories unavailable");
    }
  }
  const scanDurationMs = Math.max(0, Date.now() - scanStartMs);

  return {
    endpoint,
    ls,
    conversations,
    trajectoriesById,
    trajectoriesOk,
    trajectoriesWarning,
    scanDurationMs,
  };
}

function loadBestEffortRules(homeDir) {
  const loaded = loadRules(homeDir);
  if (loaded.status === "ok") {
    return { status: "ok", rules: loaded.rules, path: loaded.path, usingDefaults: false };
  }
  return {
    status: loaded.status,
    rules: createDefaultRules(),
    path: loaded.path,
    usingDefaults: true,
    errors: loaded.errors || [],
  };
}

function printPlanSummary(plan, options = {}) {
  const {
    mode = "dry-run",
    usingDefaults = false,
    bootstrapped = false,
    rulesPath = "",
    trajectoriesWarning = null,
    scanDurationMs = null,
  } = options;
  const s = plan.summary || {};

  writeLine(`[auto-archive] 模式: ${mode} | 时间: ${plan.nowIso}`);
  if (usingDefaults) {
    writeLine(`提示: 未找到规则文件 (${rulesPath})，本次使用内置默认规则预览（未写入磁盘）。`);
  }
  if (bootstrapped) {
    writeLine(`提示: 已自动初始化默认规则文件 (${rulesPath})，默认开启 dryRun=true，本次仅预览，未归档任何对话。`);
  }
  if (trajectoriesWarning) {
    writeLine(`提示: GetAllCascadeTrajectories 不可用，已降级为仅 ConversationService + 归档前复核 (${trajectoriesWarning})。`);
  }
  if (typeof scanDurationMs === "number" && scanDurationMs > SLOW_SCAN_WARNING_MS) {
    writeLine(
      `警告: 本次 LS 扫描耗时 ${scanDurationMs}ms（>${SLOW_SCAN_WARNING_MS}ms），建议适当调大 schedule.intervalMinutes 或 safety.rpcTimeoutMs。`
    );
  }

  writeLine(
    `统计: 扫描=${s.totalScanned ?? 0} | 活跃根会话=${s.activeRootCount ?? 0} | 待归档=${s.toArchiveCount ?? 0} | 待标宽限=${s.toMarkStaleCount ?? 0} | 待清宽限=${s.toUnmarkStaleCount ?? 0} | 跳过=${s.skippedCount ?? 0}`
  );

  if (s.circuitBreakerTripped) {
    writeLine("熔断器已触发 (CIRCUIT_BREAKER_TRIPPED): 候选占比超过 safety.maxArchiveRatio，本轮不执行归档。");
  }
  if ((s.cappedCount ?? 0) > 0) {
    writeLine(`已触发单轮上限截断 (BLAST_RADIUS_CAPPED): 额外 ${s.cappedCount} 条顺延至后续批次。`);
  }
  if ((s.detectedUnarchiveCount ?? 0) > 0) {
    writeLine(`检测到用户手动取消归档: ${s.detectedUnarchiveCount} 条（将写入解档保护水位）。`);
  }

  const toArchive = Array.isArray(plan.toArchive) ? plan.toArchive : [];
  if (toArchive.length > 0) {
    writeLine("\n待归档列表:");
    for (const item of toArchive) {
      const id = extractItemId(item);
      writeLine(
        `  - ${formatShortTitle(item.title, id)} [${id}] | project=${item.projectId || OUTSIDE_OF_PROJECT} | age=${formatAgeDays(item.ageDays)} | reason=${item.reasonCode}`
      );
    }
  }

  const toMarkStale = Array.isArray(plan.toMarkStale) ? plan.toMarkStale : [];
  if (toMarkStale.length > 0) {
    writeLine("\n待标记宽限 (toMarkStale):");
    for (const item of toMarkStale) {
      const id = extractItemId(item);
      writeLine(
        `  - ${formatShortTitle(item.title, id)} [${id}] | tag=${item.staleTag || ""} | reason=${item.reasonCode}`
      );
    }
  }

  const skipped = Array.isArray(plan.skipped) ? plan.skipped : [];
  const gracePending = skipped.filter((item) => item.reasonCode === "GRACE_PENDING");
  if (gracePending.length > 0) {
    writeLine("\n宽限期倒计时中 (GRACE_PENDING):");
    for (const item of gracePending) {
      const id = extractItemId(item);
      writeLine(
        `  - ${formatShortTitle(item.title, id)} [${id}] | markedAt=${item.markedAt || "-"} | tag=${item.staleTag || "-"}`
      );
    }
  }

  if (toMarkStale.length > 0 || gracePending.length > 0) {
    writeLine(`\n${TAG_VISIBILITY_NOTE}`);
  }

  const toUnmarkStale = Array.isArray(plan.toUnmarkStale) ? plan.toUnmarkStale : [];
  if (toUnmarkStale.length > 0) {
    writeLine("\n待移除宽限标记 (toUnmarkStale):");
    for (const item of toUnmarkStale) {
      const id = extractItemId(item);
      writeLine(
        `  - ${formatShortTitle(item.title, id)} [${id}] | tag=${item.staleTag || ""} | reason=${item.reasonCode}`
      );
    }
  }

  if (skipped.length > 0) {
    const counts = new Map();
    for (const item of skipped) {
      const code = item.reasonCode || "UNKNOWN";
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    writeLine("\n跳过原因分布:");
    for (const [code, count] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      writeLine(`  - ${code}: ${count}`);
    }
  }

  writeLine(`\n${SOFT_ARCHIVE_BOUNDARY_NOTE}`);
}

async function handleDryRun(homeDir, flags) {
  const loaded = await loadRules(homeDir);
  if (loaded.status === "invalid") {
    const payload = {
      ok: false,
      status: "invalid_rules",
      path: loaded.path,
      errors: loaded.errors || ["Invalid rules file"],
    };
    if (flags.json) {
      writeJson(payload, process.stderr);
    } else {
      writeLine(`[auto-archive] 规则校验失败（Fail-Closed）: ${loaded.path}`, process.stderr);
      for (const err of payload.errors) {
        writeLine(`  - ${err}`, process.stderr);
      }
    }
    return 1;
  }

  const usingDefaults = loaded.status === "missing";
  const rules = usingDefaults ? createDefaultRules() : loaded.rules;
  const state = await loadState(homeDir);
  const nowMs = Date.now();

  const snapshot = await fetchSnapshot(rules, flags);
  const effectiveState = snapshot.trajectoriesOk
    ? {
        ...state,
        knownProjectWorkspaces: mergeKnownProjectWorkspaces(
          state.knownProjectWorkspaces,
          snapshot.conversations,
          snapshot.trajectoriesById,
        ),
      }
    : state;

  const plan = evaluatePlan({
    conversations: snapshot.conversations,
    trajectoriesById: snapshot.trajectoriesById,
    rules,
    state: effectiveState,
    nowMs,
    runtimeContext: getRuntimeContext(flags.force),
  });

  if (!flags.noSave) {
    await saveLastPlan(homeDir, {
      ...plan,
      mode: "dry_run",
      usingDefaults,
      savedAt: plan.nowIso,
    });
  }

  const result = {
    ok: true,
    status: "dry_run",
    mode: "dry-run",
    usingDefaults,
    homeDir,
    rulesPath: loaded.path,
    enabled: rules.enabled,
    dryRunConfig: rules.dryRun,
    endpointSource: snapshot.endpoint.source,
    trajectoriesOk: snapshot.trajectoriesOk,
    trajectoriesWarning: snapshot.trajectoriesWarning,
    scanDurationMs: snapshot.scanDurationMs,
    plan,
  };

  if (flags.json) {
    writeJson(result);
  } else {
    printPlanSummary(plan, {
      mode: "dry-run",
      usingDefaults,
      rulesPath: loaded.path,
      trajectoriesWarning: snapshot.trajectoriesWarning,
      scanDurationMs: snapshot.scanDurationMs,
    });
  }
  return 0;
}

async function handleRun(homeDir, flags) {
  const scheduled = Boolean(flags.scheduled);
  const lock = await acquireLock(homeDir);
  if (!lock.acquired) {
    if (scheduled) {
      const payload = {
        ok: true,
        status: "skipped_locked",
        scheduled: true,
        holder: lock.holder || null,
      };
      if (flags.json) {
        writeJson(payload);
      } else {
        writeLine("[auto-archive] 已有运行中的实例，本次定时扫描已跳过 (skipped_locked)。");
      }
      return 0;
    }

    const payload = {
      ok: false,
      status: "locked",
      scheduled: false,
      holder: lock.holder || null,
    };
    if (flags.json) {
      writeJson(payload, process.stderr);
    } else {
      const pidText = lock.holder?.pid ? ` (PID ${lock.holder.pid})` : "";
      writeLine(`[auto-archive] 无法获取运行锁：另一个实例正在执行${pidText}。`, process.stderr);
    }
    return 2;
  }

  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const state = await loadState(homeDir);
    pruneExpiredQuarantines(state, nowMs);
    const loaded = await loadRules(homeDir);

    // 1. Fail-Closed on invalid rules
    if (loaded.status === "invalid") {
      state.lastRunAt = nowIso;
      state.lastStatus = "paused_invalid_rules";
      await saveState(homeDir, state);

      const payload = {
        ok: false,
        status: "paused_invalid_rules",
        scheduled,
        path: loaded.path,
        errors: loaded.errors || ["Invalid rules file"],
      };
      if (flags.json) {
        writeJson(payload, process.stderr);
      } else {
        writeLine(`[auto-archive] 规则校验失败，已暂停执行 (paused_invalid_rules): ${loaded.path}`, process.stderr);
        for (const err of payload.errors) {
          writeLine(`  - ${err}`, process.stderr);
        }
      }
      return 1;
    }

    // 2. Bootstrap safe default rules (dryRun: true) when rules.json is missing
    let rules;
    let bootstrapped = false;
    if (loaded.status === "missing") {
      const initialized = await initRules(homeDir);
      rules = initialized.rules;
      bootstrapped = true;
    } else {
      rules = loaded.rules;
    }

    // 3. Respect global enabled switch
    if (!rules.enabled) {
      state.lastRunAt = nowIso;
      state.lastStatus = "disabled";
      await saveState(homeDir, state);

      const payload = {
        ok: true,
        status: "disabled",
        scheduled,
        rulesPath: loaded.path,
      };
      if (flags.json) {
        writeJson(payload);
      } else {
        writeLine("[auto-archive] 规则已禁用 (enabled=false)，跳过扫描。");
      }
      return 0;
    }

    // 4. Scheduled gating & timeout backoff (BEFORE hitting LS)
    if (scheduled) {
      const intervalMinutes = rules.schedule?.intervalMinutes ?? 240;
      if (intervalMinutes === 0) {
        const payload = {
          ok: true,
          status: "schedule_disabled",
          scheduled: true,
        };
        if (flags.json) {
          writeJson(payload);
        } else {
          writeLine("[auto-archive] 定时扫描已关闭 (schedule.intervalMinutes=0)。");
        }
        return 0;
      }

      const backoffUntilMs = parseTimestampMs(state.backoffUntil);
      if (Number.isFinite(backoffUntilMs) && nowMs < backoffUntilMs) {
        const payload = {
          ok: true,
          status: "backoff_active",
          scheduled: true,
          backoffUntil: state.backoffUntil,
          consecutiveTimeouts: state.consecutiveTimeouts ?? 0,
        };
        if (flags.json) {
          writeJson(payload);
        } else {
          writeLine(
            `[auto-archive] 上次 LS 扫描超时，当前处于退避冷却期至 ${state.backoffUntil} (backoff_active)。`
          );
        }
        return 0;
      }

      const lastSweepMs = parseTimestampMs(state.lastScheduledSweepAt);
      if (Number.isFinite(lastSweepMs)) {
        const requiredMs = intervalMinutes * 60_000;
        const toleranceMs = Math.min(60_000, Math.floor(requiredMs / 4));
        const elapsedMs = nowMs - lastSweepMs;
        if (elapsedMs >= 0 && elapsedMs < requiredMs - toleranceMs) {
          const remainingMs = Math.max(0, requiredMs - elapsedMs);
          const payload = {
            ok: true,
            status: "interval_not_elapsed",
            scheduled: true,
            lastScheduledSweepAt: state.lastScheduledSweepAt,
            intervalMinutes,
            remainingMs,
          };
          if (flags.json) {
            writeJson(payload);
          } else {
            writeLine(
              `[auto-archive] 未到定时扫描间隔 (${intervalMinutes}m)，已跳过 (interval_not_elapsed)。`
            );
          }
          return 0;
        }
      }
    }

    // 5. Query LS (with timeout backoff handling) and evaluate pure policy plan
    let snapshot;
    try {
      snapshot = await fetchSnapshot(rules, flags);
    } catch (err) {
      if (err?.isTimeout === true) {
        const prevTimeouts =
          Number.isInteger(state.consecutiveTimeouts) && state.consecutiveTimeouts >= 0
            ? state.consecutiveTimeouts
            : 0;
        const nextTimeouts = prevTimeouts + 1;
        const baseIntervalMinutes = Math.max(rules.schedule?.intervalMinutes || 30, 30);
        const multiplier = rules.safety?.timeoutBackoffMultiplier ?? 4;
        const backoffMs = Math.min(
          24 * MS_PER_HOUR,
          baseIntervalMinutes * 60_000 * multiplier * nextTimeouts
        );
        const timeoutNowMs = Date.now();
        const timeoutNowIso = new Date(timeoutNowMs).toISOString();
        const backoffUntil = new Date(timeoutNowMs + backoffMs).toISOString();

        state.consecutiveTimeouts = nextTimeouts;
        state.backoffUntil = backoffUntil;
        state.lastStatus = "timeout_backoff";
        state.lastRunAt = timeoutNowIso;
        await saveState(homeDir, state);

        const safeError = redactError(err);
        const payload = {
          ok: false,
          status: "timeout_backoff",
          scheduled,
          consecutiveTimeouts: nextTimeouts,
          backoffUntil,
          error: safeError,
        };
        if (flags.json) {
          writeJson(payload, process.stderr);
        } else {
          writeLine(
            `[auto-archive] LS 扫描超时，已进入退避期至 ${backoffUntil} (consecutiveTimeouts=${nextTimeouts}): ${safeError}`,
            process.stderr
          );
        }
        return 1;
      }
      throw err;
    }

    state.lastScanDurationMs = snapshot.scanDurationMs;
    state.consecutiveTimeouts = 0;
    state.backoffUntil = null;
    if (snapshot.trajectoriesOk) {
      state.knownProjectWorkspaces = mergeKnownProjectWorkspaces(
        state.knownProjectWorkspaces,
        snapshot.conversations,
        snapshot.trajectoriesById,
      );
    }

    const plan = evaluatePlan({
      conversations: snapshot.conversations,
      trajectoriesById: snapshot.trajectoriesById,
      rules,
      state,
      nowMs,
      runtimeContext: getRuntimeContext(flags.force),
    });

    // Always persist newly detected manual unarchives so user intent is remembered immediately
    recordDetectedUnarchives(state, plan, rules);

    const effectiveDryRun = Boolean(flags.dryRun || rules.dryRun || bootstrapped);

    await saveLastPlan(homeDir, {
      ...plan,
      mode: effectiveDryRun ? "dry_run" : "live",
      scheduled,
      bootstrapped,
      savedAt: plan.nowIso,
    });

    // 6. Dry-run short-circuit (ZERO writes to LS)
    if (effectiveDryRun) {
      state.lastRunAt = plan.nowIso;
      if (scheduled) {
        state.lastScheduledSweepAt = plan.nowIso;
      }
      state.lastStatus = bootstrapped ? "bootstrapped_dry_run" : "dry_run";
      await saveState(homeDir, state);

      const payload = {
        ok: true,
        status: "dry_run",
        mode: "dry_run",
        scheduled,
        bootstrapped,
        rulesPath: loaded.path,
        endpointSource: snapshot.endpoint.source,
        trajectoriesOk: snapshot.trajectoriesOk,
        trajectoriesWarning: snapshot.trajectoriesWarning,
        scanDurationMs: snapshot.scanDurationMs,
        plan,
      };
      if (flags.json) {
        writeJson(payload);
      } else {
        printPlanSummary(plan, {
          mode: scheduled ? "scheduled dry-run" : "dry-run",
          bootstrapped,
          rulesPath: loaded.path,
          trajectoriesWarning: snapshot.trajectoriesWarning,
          scanDurationMs: snapshot.scanDurationMs,
        });
      }
      return 0;
    }

    // 7. Live execution mode
    if (!state.archivedByPlugin || typeof state.archivedByPlugin !== "object") {
      state.archivedByPlugin = {};
    }
    if (!state.staleMarks || typeof state.staleMarks !== "object") {
      state.staleMarks = {};
    }
    if (!state.quarantinedIds || typeof state.quarantinedIds !== "object") {
      state.quarantinedIds = {};
    }

    const quarantineDays = rules.safety?.quarantineDays ?? 7;
    const convById = new Map(snapshot.conversations.map((c) => [c.id, c]));
    const batchId = generateBatchId(new Date(nowMs));
    const unmarkedStale = [];
    const markedStale = [];
    const archivedItems = [];
    const abortedPrecheck = [];
    const quarantinedItems = [];
    const failedItems = [];

    // 7a. Remove staleTag from active/recovered conversations
    for (const item of plan.toUnmarkStale || []) {
      const id = extractItemId(item);
      if (!id) continue;
      const staleTag = item.staleTag || rules.defaults.staleTag;
      const origConv = convById.get(id);
      const itemTitle = item.title ?? origConv?.annotations?.title ?? "";
      const projectId = item.projectId ?? origConv?.metadata?.projectId ?? OUTSIDE_OF_PROJECT;
      const currentTags = normalizeTags(origConv?.annotations?.tags);
      const nextTags = Array.isArray(item.nextTags)
        ? item.nextTags
        : currentTags.filter((t) => t.toLowerCase() !== staleTag.toLowerCase());
      try {
        await snapshot.ls.updateConversationTags(id, nextTags);
        delete state.staleMarks[id];
        unmarkedStale.push({
          id,
          title: itemTitle,
          staleTag,
        });
      } catch (err) {
        if (isNotFoundError(err)) {
          const lastError = redactError(err);
          const q = upsertQuarantine(state, id, {
            nowMs,
            nowIso: plan.nowIso,
            quarantineDays,
            reason: "http_404_not_found",
            lastError,
          });
          delete state.staleMarks[id];
          quarantinedItems.push({
            id,
            title: itemTitle,
            projectId,
            reason: "http_404_not_found",
            quarantined: q.quarantined,
            expiresAt: q.expiresAt,
            detail: lastError,
          });
        } else {
          failedItems.push({
            id,
            title: itemTitle,
            stage: "unmark_stale",
            error: redactError(err),
          });
        }
      }
    }

    // 7b. Mark newly stale conversations (two-phase grace period)
    for (const item of plan.toMarkStale || []) {
      const id = extractItemId(item);
      if (!id) continue;
      const staleTag = item.staleTag || rules.defaults.staleTag;
      const origConv = convById.get(id);
      const itemTitle = item.title ?? origConv?.annotations?.title ?? "";
      const projectId = item.projectId ?? origConv?.metadata?.projectId ?? OUTSIDE_OF_PROJECT;
      const currentTags = normalizeTags(origConv?.annotations?.tags);
      const hasTag = currentTags.some((t) => t.toLowerCase() === staleTag.toLowerCase());
      const nextTags = Array.isArray(item.nextTags)
        ? item.nextTags
        : hasTag
          ? currentTags
          : [...currentTags, staleTag];
      try {
        await snapshot.ls.updateConversationTags(id, nextTags);
        state.staleMarks[id] = {
          markedAt: plan.nowIso,
          staleTag,
          title: itemTitle,
        };
        markedStale.push({
          id,
          title: itemTitle,
          staleTag,
        });
      } catch (err) {
        if (isNotFoundError(err)) {
          const lastError = redactError(err);
          const q = upsertQuarantine(state, id, {
            nowMs,
            nowIso: plan.nowIso,
            quarantineDays,
            reason: "http_404_not_found",
            lastError,
          });
          delete state.staleMarks[id];
          quarantinedItems.push({
            id,
            title: itemTitle,
            projectId,
            reason: "http_404_not_found",
            quarantined: q.quarantined,
            expiresAt: q.expiresAt,
            detail: lastError,
          });
        } else {
          failedItems.push({
            id,
            title: itemTitle,
            stage: "mark_stale",
            error: redactError(err),
          });
        }
      }
    }

    // 7c. Pre-archive TOCTOU & active-child guards + post-write verified reversible archive
    for (const candidate of plan.toArchive || []) {
      const id = extractItemId(candidate);
      if (!id) continue;
      const origConv = convById.get(id);
      const title = candidate.title ?? origConv?.annotations?.title ?? "";
      const projectId = candidate.projectId ?? origConv?.metadata?.projectId ?? OUTSIDE_OF_PROJECT;

      try {
        if (rules.safety?.requireFreshCheck !== false) {
          const fresh = await snapshot.ls.getConversation(id);
          const abortReason = checkFreshPrecondition(fresh, candidate, origConv, rules);
          if (abortReason) {
            abortedPrecheck.push({
              id,
              title,
              projectId,
              reasonCode: "PRECHECK_CHANGED_ABORT",
              detail: abortReason,
            });
            continue;
          }
        }

        if (rules.safety?.requireChildCheck !== false) {
          const children = await snapshot.ls.listChildConversations(id);
          const activeChild = children.find((child) => child?.state?.runState !== "RUN_STATE_IDLE");
          if (activeChild) {
            abortedPrecheck.push({
              id,
              title,
              projectId,
              reasonCode: "PRECHECK_ACTIVE_CHILD_ABORT",
              detail: `Active child conversation ${activeChild.id ?? "unknown"} (${activeChild.state?.runState ?? "unknown"})`,
            });
            continue;
          }
        }

        const updated = await snapshot.ls.archiveConversation(id);
        if (updated?.annotations?.archived !== true) {
          const lastError = "UpdateConversation returned archived !== true";
          const q = upsertQuarantine(state, id, {
            nowMs,
            nowIso: plan.nowIso,
            quarantineDays,
            reason: "silent_noop",
            lastError,
          });
          delete state.staleMarks[id];
          quarantinedItems.push({
            id,
            title,
            projectId,
            reason: "silent_noop",
            quarantined: q.quarantined,
            expiresAt: q.expiresAt,
            detail: lastError,
          });
          continue;
        }

        archivedItems.push({
          id,
          title,
          projectId,
          reasonCode: candidate.reasonCode || "IDLE_TTL_EXCEEDED",
          ageDays: candidate.ageDays ?? null,
          activityTime: candidate.activityTime ?? origConv?.state?.updateTime ?? null,
        });
        state.archivedByPlugin[id] = {
          archivedAt: plan.nowIso,
          batchId,
          title,
          projectId,
        };
        delete state.staleMarks[id];
        delete state.quarantinedIds[id];
      } catch (err) {
        if (isNotFoundError(err)) {
          const lastError = redactError(err);
          const q = upsertQuarantine(state, id, {
            nowMs,
            nowIso: plan.nowIso,
            quarantineDays,
            reason: "http_404_not_found",
            lastError,
          });
          delete state.staleMarks[id];
          quarantinedItems.push({
            id,
            title,
            projectId,
            reason: "http_404_not_found",
            quarantined: q.quarantined,
            expiresAt: q.expiresAt,
            detail: lastError,
          });
        } else {
          failedItems.push({
            id,
            title,
            projectId,
            stage: "archive",
            error: redactError(err),
          });
        }
      }
    }

    // Prune staleMarks that are no longer active roots or were skipped for non-grace/non-deferred reasons
    const activeRootIds = new Set();
    for (const conv of snapshot.conversations) {
      if (!conv || typeof conv.id !== "string") continue;
      if (conv.annotations?.archived === true) continue;
      if (
        typeof conv.metadata?.parentConversationId === "string" &&
        conv.metadata.parentConversationId.trim().length > 0
      ) {
        continue;
      }
      activeRootIds.add(conv.id);
    }
    const preservedStaleSkipReasons = new Set([
      REASON_CODES.GRACE_PENDING,
      REASON_CODES.BLAST_RADIUS_CAPPED,
      REASON_CODES.CIRCUIT_BREAKER_TRIPPED,
    ]);
    const preservedStaleSkipIds = new Set();
    const skippedPrunableIds = new Set();
    for (const item of plan.skipped || []) {
      const skippedId = extractItemId(item);
      if (!skippedId) continue;
      if (preservedStaleSkipReasons.has(item.reasonCode)) {
        preservedStaleSkipIds.add(skippedId);
      } else {
        skippedPrunableIds.add(skippedId);
      }
    }
    const newlyMarkedStaleIds = new Set(markedStale.map((item) => item.id));
    for (const staleId of Object.keys(state.staleMarks)) {
      if (newlyMarkedStaleIds.has(staleId) || preservedStaleSkipIds.has(staleId)) {
        continue;
      }
      if (!activeRootIds.has(staleId) || skippedPrunableIds.has(staleId)) {
        delete state.staleMarks[staleId];
      }
    }

    const summary = {
      ...plan.summary,
      archivedCount: archivedItems.length,
      markedStaleCount: markedStale.length,
      unmarkedStaleCount: unmarkedStale.length,
      abortedPrecheckCount: abortedPrecheck.length,
      quarantinedCount: quarantinedItems.length,
      failedCount: failedItems.length,
    };

    const hasAuditEvents =
      archivedItems.length > 0 || failedItems.length > 0 || quarantinedItems.length > 0;
    if (hasAuditEvents) {
      await appendAuditEntry(homeDir, {
        action: "archive",
        batchId,
        timestamp: plan.nowIso,
        mode: "live",
        scheduled,
        archived: archivedItems,
        abortedPrecheck,
        quarantined: quarantinedItems,
        failed: failedItems,
        summary,
      });
    }

    state.lastRunAt = plan.nowIso;
    if (scheduled) {
      state.lastScheduledSweepAt = plan.nowIso;
    }
    state.lastStatus = failedItems.length > 0 ? "completed_with_errors" : "ok";
    await saveState(homeDir, state);

    const payload = {
      ok: failedItems.length === 0,
      status: state.lastStatus,
      mode: "live",
      scheduled,
      batchId: hasAuditEvents ? batchId : null,
      endpointSource: snapshot.endpoint.source,
      trajectoriesOk: snapshot.trajectoriesOk,
      trajectoriesWarning: snapshot.trajectoriesWarning,
      scanDurationMs: snapshot.scanDurationMs,
      summary,
      archived: archivedItems,
      markedStale,
      unmarkedStale,
      abortedPrecheck,
      quarantined: quarantinedItems,
      failed: failedItems,
      plan,
    };

    if (flags.json) {
      writeJson(payload);
    } else {
      writeLine(
        `[auto-archive] 正式执行完成 | batch=${payload.batchId || "-"} | 已归档=${archivedItems.length} | 隔离=${quarantinedItems.length} | 复核中止=${abortedPrecheck.length} | 失败=${failedItems.length} | 标宽限=${markedStale.length} | 清宽限=${unmarkedStale.length}`
      );
      if (archivedItems.length > 0) {
        for (const item of archivedItems) {
          writeLine(`  - 已归档: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reasonCode})`);
        }
      }
      if (quarantinedItems.length > 0) {
        for (const item of quarantinedItems) {
          writeLine(`  - 已隔离幽灵: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reason}: ${item.detail})`);
        }
      }
      if (abortedPrecheck.length > 0) {
        for (const item of abortedPrecheck) {
          writeLine(`  - 复核跳过: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reasonCode}: ${item.detail})`);
        }
      }
      if (failedItems.length > 0) {
        for (const item of failedItems) {
          writeLine(`  - 失败: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.stage}: ${item.error})`);
        }
      }
    }

    return failedItems.length > 0 ? 1 : 0;
  } finally {
    await lock.release();
  }
}

function checkManualArchiveProtection(conv, trajectory, { runtimeContext, force, olderThanMs, nowMs, activityClock }) {
  const id = conv.id;
  const annotations = conv.annotations || {};
  const metadata = conv.metadata || {};
  const convState = conv.state || {};

  if (annotations.archived === true) {
    return { reasonCode: "ALREADY_ARCHIVED", reason: "Conversation is already archived" };
  }
  if (typeof metadata.parentConversationId === "string" && metadata.parentConversationId.trim().length > 0) {
    return { reasonCode: "SUBAGENT_CHILD", reason: `Child/subagent conversation of ${metadata.parentConversationId}` };
  }

  // ALWAYS fail-closed even with --force
  if (
    (runtimeContext.currentConversationId && id === runtimeContext.currentConversationId) ||
    (runtimeContext.rootConversationId && id === runtimeContext.rootConversationId)
  ) {
    return { reasonCode: "CURRENT_CONVERSATION", reason: "Active current or root conversation" };
  }
  if (convState.runState !== "RUN_STATE_IDLE") {
    return {
      reasonCode: "RUN_STATE_NOT_IDLE",
      reason: `Run state is ${String(convState.runState ?? "UNKNOWN")} (fail-closed)`,
    };
  }
  if (trajectory && typeof trajectory === "object") {
    if (
      typeof trajectory.status === "string" &&
      trajectory.status.length > 0 &&
      trajectory.status !== "CASCADE_RUN_STATUS_IDLE"
    ) {
      return { reasonCode: "TRAJECTORY_NOT_IDLE", reason: `Trajectory status is ${trajectory.status}` };
    }
    if (trajectory.hasRunningSubagents === true) {
      return { reasonCode: "RUNNING_SUBAGENTS", reason: "Trajectory reports running subagents" };
    }
    const bgCount = Number(trajectory.backgroundTaskCount ?? 0);
    if (Number.isFinite(bgCount) && bgCount > 0) {
      return { reasonCode: "ACTIVE_BACKGROUND_TASKS", reason: `Trajectory reports ${bgCount} active background task(s)` };
    }
    if (trajectory.notFullyIdle === true) {
      return { reasonCode: "TRAJECTORY_NOT_IDLE", reason: "Trajectory reports notFullyIdle=true" };
    }
  }

  // Protected unless --force
  if (!force) {
    if (annotations.pinned === true) {
      return { reasonCode: "EXEMPT_PINNED", reason: "Pinned conversation is protected (pass --force to override)" };
    }
    if (annotations.starred === true) {
      return { reasonCode: "EXEMPT_STARRED", reason: "Starred conversation is protected (pass --force to override)" };
    }
    if (typeof annotations.conversationGroupId === "string" && annotations.conversationGroupId.trim().length > 0) {
      return { reasonCode: "EXEMPT_GROUPED", reason: "Grouped conversation is protected (pass --force to override)" };
    }
  }

  // Optional --older-than filter
  if (olderThanMs !== null) {
    const updateMs = parseTimestampMs(convState.updateTime);
    if (!Number.isFinite(updateMs)) {
      return { reasonCode: "INVALID_TIMESTAMP", reason: "Missing or invalid state.updateTime" };
    }
    let activityMs = updateMs;
    if (activityClock === "max_update_or_view") {
      const viewMs = parseTimestampMs(trajectory?.annotations?.lastUserViewTime);
      if (Number.isFinite(viewMs) && viewMs > activityMs) {
        activityMs = viewMs;
      }
    }
    if (nowMs - activityMs < olderThanMs) {
      return {
        reasonCode: "BELOW_THRESHOLD",
        reason: `Activity is newer than --older-than threshold`,
      };
    }
  }

  return null;
}

async function handleArchive(homeDir, flags) {
  const explicitIds = [];
  const seenIds = new Set();
  for (const rawId of flags.ids) {
    const trimmed = String(rawId ?? "").trim();
    if (!trimmed) {
      const msg = "--id 不能为空字符串";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    if (seenIds.has(trimmed)) continue;
    seenIds.add(trimmed);
    explicitIds.push(trimmed);
  }
  if ((flags.projects?.length ?? 0) > 1) {
    const msg = "archive 一次仅支持指定一个 --project";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }
  if (
    (flags.project !== null && String(flags.project).trim().length === 0) ||
    (flags.projects || []).some((p) => String(p ?? "").trim().length === 0)
  ) {
    const msg = "--project 不能为空字符串";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  const targetProject =
    typeof flags.project === "string" && flags.project.trim().length > 0
      ? flags.project.trim()
      : null;

  if (explicitIds.length === 0 && !targetProject) {
    const msg = "必须提供至少一个 --id <conversationId> 或 --project <projectId>";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  let olderThanMs = null;
  if (flags.olderThan !== null) {
    try {
      olderThanMs = parseDurationMs(flags.olderThan);
    } catch (err) {
      const msg = redactError(err);
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
  }

  let lock = null;
  if (!flags.dryRun) {
    lock = await acquireLock(homeDir);
    if (!lock.acquired) {
      const payload = {
        ok: false,
        status: "locked",
        action: "archive",
        holder: lock.holder || null,
      };
      if (flags.json) {
        writeJson(payload, process.stderr);
      } else {
        const pidText = lock.holder?.pid ? ` (PID ${lock.holder.pid})` : "";
        writeLine(`[auto-archive] 无法获取运行锁：另一个实例正在执行${pidText}。`, process.stderr);
      }
      return 2;
    }
  }

  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const { rules } = loadBestEffortRules(homeDir);
    const cachedState = await loadState(homeDir);
    const snapshot = await fetchSnapshot(rules, flags, { includeArchived: false });
    const convById = new Map(snapshot.conversations.map((c) => [c.id, c]));
    const runtimeContext = getRuntimeContext(flags.force);
    const activityClock = rules.defaults?.activityClock || "max_update_or_view";

    let resolvedTargetProject = targetProject;
    let projectResolution = null;
    if (targetProject) {
      const liveProjectsMap = buildLiveProjectsMap(snapshot.conversations, snapshot.trajectoriesById);
      const resolved = resolveProjectSelector(targetProject, {
        liveProjectsMap,
        knownProjectWorkspaces: cachedState.knownProjectWorkspaces,
      });
      if (!resolved.ok) {
        if (flags.json) {
          writeJson(
            { ok: false, error: resolved.error, candidates: resolved.candidates || [] },
            process.stderr,
          );
        } else {
          writeLine(`[auto-archive] ${resolved.error}`, process.stderr);
        }
        return 1;
      }
      resolvedTargetProject = resolved.projectId;
      projectResolution = resolved;
    }

    const selectedConvs = [];
    const selectedSeen = new Set();
    const skipped = [];
    const preQuarantined = [];

    // 1. Explicit --id targets
    for (const id of explicitIds) {
      let conv = convById.get(id);
      if (!conv) {
        // Fallback probe via GetConversation to distinguish archived vs 404 orphan
        try {
          conv = await snapshot.ls.getConversation(id);
          if (conv && typeof conv.id === "string") {
            convById.set(conv.id, conv);
          }
        } catch (err) {
          if (isNotFoundError(err)) {
            preQuarantined.push({
              id,
              title: "",
              projectId: OUTSIDE_OF_PROJECT,
              reason: "http_404_not_found",
              detail: redactError(err),
            });
            continue;
          }
          throw err;
        }
      }
      if (!conv || typeof conv.id !== "string") {
        skipped.push({
          id,
          title: "",
          projectId: OUTSIDE_OF_PROJECT,
          reasonCode: "NOT_FOUND",
          reason: "Conversation not found",
        });
        continue;
      }
      if (!selectedSeen.has(conv.id)) {
        selectedSeen.add(conv.id);
        selectedConvs.push(conv);
      }
    }

    // 2. Bulk --project targets
    if (resolvedTargetProject) {
      for (const conv of snapshot.conversations) {
        if (!conv || typeof conv.id !== "string") continue;
        if (typeof conv.metadata?.parentConversationId === "string" && conv.metadata.parentConversationId.trim().length > 0) {
          continue;
        }
        if (normalizeProjectId(conv) !== resolvedTargetProject) continue;
        if (!selectedSeen.has(conv.id)) {
          selectedSeen.add(conv.id);
          selectedConvs.push(conv);
        }
      }
    }

    const candidates = [];
    for (const conv of selectedConvs) {
      const id = conv.id;
      const title = conv.annotations?.title ?? "";
      const projectId = normalizeProjectId(conv);
      const trajectory = snapshot.trajectoriesById.get(id) ?? null;

      const blocked = checkManualArchiveProtection(conv, trajectory, {
        runtimeContext,
        force: Boolean(flags.force),
        olderThanMs,
        nowMs,
        activityClock,
      });

      if (blocked) {
        skipped.push({
          id,
          title,
          projectId,
          reasonCode: blocked.reasonCode,
          reason: blocked.reason,
        });
        continue;
      }

      const updateMs = parseTimestampMs(conv.state?.updateTime);
      const ageDays = Number.isFinite(updateMs)
        ? Number(((nowMs - updateMs) / MS_PER_DAY).toFixed(4))
        : null;

      candidates.push({
        id,
        title,
        projectId,
        updateTime: conv.state?.updateTime ?? null,
        activityMs: Number.isFinite(updateMs) ? updateMs : null,
        ageDays,
        reasonCode: targetProject && !seenIds.has(id) ? "MANUAL_PROJECT_ARCHIVE" : "MANUAL_ARCHIVE",
      });
    }

    if (flags.dryRun) {
      const payload = {
        ok: true,
        status: "dry_run",
        mode: "dry_run",
        action: "archive",
        ...(resolvedTargetProject
          ? {
              project: resolvedTargetProject,
              projectResolvedFrom: projectResolution?.resolvedFrom ?? "exact",
            }
          : {}),
        endpointSource: snapshot.endpoint.source,
        trajectoriesOk: snapshot.trajectoriesOk,
        trajectoriesWarning: snapshot.trajectoriesWarning,
        summary: {
          matchedCount: candidates.length + skipped.length + preQuarantined.length,
          toArchiveCount: candidates.length,
          skippedCount: skipped.length,
          quarantinedCount: preQuarantined.length,
        },
        toArchive: candidates,
        skipped,
        quarantined: preQuarantined,
      };
      if (flags.json) {
        writeJson(payload);
      } else {
        writeLine(
          `[auto-archive] 手动归档预览 (dry-run) | 待归档=${candidates.length} | 跳过=${skipped.length} | 缺失=${preQuarantined.length}`
        );
        for (const item of candidates) {
          writeLine(
            `  - 待归档: ${formatShortTitle(item.title, item.id)} [${item.id}] | project=${item.projectId} | age=${formatAgeDays(item.ageDays)}`
          );
        }
        for (const item of skipped) {
          writeLine(
            `  - 跳过: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reasonCode}: ${item.reason})`
          );
        }
        writeLine(`\n${SOFT_ARCHIVE_BOUNDARY_NOTE}`);
      }
      return 0;
    }

    // Live manual archive execution
    const state = await loadState(homeDir);
    pruneExpiredQuarantines(state, nowMs);
    if (snapshot.trajectoriesOk) {
      state.knownProjectWorkspaces = mergeKnownProjectWorkspaces(
        state.knownProjectWorkspaces,
        snapshot.conversations,
        snapshot.trajectoriesById,
      );
    }
    if (!state.archivedByPlugin || typeof state.archivedByPlugin !== "object") {
      state.archivedByPlugin = {};
    }
    if (!state.staleMarks || typeof state.staleMarks !== "object") {
      state.staleMarks = {};
    }
    if (!state.quarantinedIds || typeof state.quarantinedIds !== "object") {
      state.quarantinedIds = {};
    }

    const quarantineDays = rules.safety?.quarantineDays ?? 7;
    const batchId = generateBatchId(new Date(nowMs));
    const archivedItems = [];
    const abortedPrecheck = [];
    const quarantinedItems = [];
    const failedItems = [];

    for (const qItem of preQuarantined) {
      const q = upsertQuarantine(state, qItem.id, {
        nowMs,
        nowIso,
        quarantineDays,
        reason: qItem.reason,
        lastError: qItem.detail,
      });
      delete state.staleMarks[qItem.id];
      quarantinedItems.push({
        ...qItem,
        quarantined: q.quarantined,
        expiresAt: q.expiresAt,
      });
    }

    // Build effective TOCTOU exemptions for manual archive (only pin/star/group when !force)
    const manualRulesForFresh = {
      ...rules,
      exemptions: {
        pinned: !flags.force,
        starred: !flags.force,
        grouped: !flags.force,
        tags: [],
        titlePatterns: [],
      },
    };

    for (const candidate of candidates) {
      const { id, title, projectId } = candidate;
      const origConv = convById.get(id);

      try {
        if (rules.safety?.requireFreshCheck !== false) {
          const fresh = await snapshot.ls.getConversation(id);
          const abortReason = checkFreshPrecondition(fresh, candidate, origConv, manualRulesForFresh, {
            forceExemptions: Boolean(flags.force),
          });
          if (abortReason) {
            abortedPrecheck.push({
              id,
              title,
              projectId,
              reasonCode: "PRECHECK_CHANGED_ABORT",
              detail: abortReason,
            });
            continue;
          }
        }

        if (rules.safety?.requireChildCheck !== false) {
          const children = await snapshot.ls.listChildConversations(id);
          const activeChild = children.find((child) => child?.state?.runState !== "RUN_STATE_IDLE");
          if (activeChild) {
            abortedPrecheck.push({
              id,
              title,
              projectId,
              reasonCode: "PRECHECK_ACTIVE_CHILD_ABORT",
              detail: `Active child conversation ${activeChild.id ?? "unknown"} (${activeChild.state?.runState ?? "unknown"})`,
            });
            continue;
          }
        }

        const updated = await snapshot.ls.archiveConversation(id);
        if (updated?.annotations?.archived !== true) {
          const lastError = "UpdateConversation returned archived !== true";
          const q = upsertQuarantine(state, id, {
            nowMs,
            nowIso,
            quarantineDays,
            reason: "silent_noop",
            lastError,
          });
          delete state.staleMarks[id];
          quarantinedItems.push({
            id,
            title,
            projectId,
            reason: "silent_noop",
            quarantined: q.quarantined,
            expiresAt: q.expiresAt,
            detail: lastError,
          });
          continue;
        }

        archivedItems.push({
          id,
          title,
          projectId,
          reasonCode: candidate.reasonCode,
          ageDays: candidate.ageDays,
          activityTime: candidate.updateTime,
        });
        state.archivedByPlugin[id] = {
          archivedAt: nowIso,
          batchId,
          title,
          projectId,
        };
        delete state.staleMarks[id];
        delete state.quarantinedIds[id];
      } catch (err) {
        if (isNotFoundError(err)) {
          const lastError = redactError(err);
          const q = upsertQuarantine(state, id, {
            nowMs,
            nowIso,
            quarantineDays,
            reason: "http_404_not_found",
            lastError,
          });
          delete state.staleMarks[id];
          quarantinedItems.push({
            id,
            title,
            projectId,
            reason: "http_404_not_found",
            quarantined: q.quarantined,
            expiresAt: q.expiresAt,
            detail: lastError,
          });
        } else {
          failedItems.push({
            id,
            title,
            projectId,
            stage: "archive",
            error: redactError(err),
          });
        }
      }
    }

    const summary = {
      matchedCount: candidates.length + skipped.length + preQuarantined.length,
      archivedCount: archivedItems.length,
      skippedCount: skipped.length,
      abortedPrecheckCount: abortedPrecheck.length,
      quarantinedCount: quarantinedItems.length,
      failedCount: failedItems.length,
    };

    const hasAuditEvents =
      archivedItems.length > 0 || failedItems.length > 0 || quarantinedItems.length > 0;
    if (hasAuditEvents) {
      await appendAuditEntry(homeDir, {
        action: "archive",
        batchId,
        timestamp: nowIso,
        mode: "manual",
        scheduled: false,
        archived: archivedItems,
        abortedPrecheck,
        quarantined: quarantinedItems,
        failed: failedItems,
        summary,
      });
    }

    await saveState(homeDir, state);

    const payload = {
      ok: failedItems.length === 0,
      status: failedItems.length > 0 ? "completed_with_errors" : "ok",
      action: "archive",
      mode: "live",
      ...(resolvedTargetProject
        ? {
            project: resolvedTargetProject,
            projectResolvedFrom: projectResolution?.resolvedFrom ?? "exact",
          }
        : {}),
      batchId: hasAuditEvents ? batchId : null,
      endpointSource: snapshot.endpoint.source,
      trajectoriesOk: snapshot.trajectoriesOk,
      trajectoriesWarning: snapshot.trajectoriesWarning,
      summary,
      archived: archivedItems,
      skipped,
      abortedPrecheck,
      quarantined: quarantinedItems,
      failed: failedItems,
    };

    if (flags.json) {
      writeJson(payload);
    } else {
      writeLine(
        `[auto-archive] 手动归档完成 | batch=${payload.batchId || "-"} | 已归档=${archivedItems.length} | 跳过=${skipped.length} | 隔离=${quarantinedItems.length} | 复核中止=${abortedPrecheck.length} | 失败=${failedItems.length}`
      );
      for (const item of archivedItems) {
        writeLine(`  - 已归档: ${formatShortTitle(item.title, item.id)} [${item.id}]`);
      }
      for (const item of skipped) {
        writeLine(`  - 跳过: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reasonCode})`);
      }
      for (const item of quarantinedItems) {
        writeLine(`  - 已隔离幽灵: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reason}: ${item.detail})`);
      }
      for (const item of abortedPrecheck) {
        writeLine(`  - 复核跳过: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.reasonCode}: ${item.detail})`);
      }
      for (const item of failedItems) {
        writeLine(`  - 失败: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.error})`);
      }
    }

    return failedItems.length > 0 ? 1 : 0;
  } finally {
    if (lock) {
      await lock.release();
    }
  }
}

async function handleArchived(homeDir, flags) {
  let limit = 50;
  if (flags.limit !== null) {
    const parsed = Number(flags.limit);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      const msg = `--limit 必须为正整数，收到: ${flags.limit}`;
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    limit = parsed;
  }

  if ((flags.projects?.length ?? 0) > 1) {
    const msg = "archived 一次仅支持指定一个 --project";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }
  if (
    (flags.project !== null && String(flags.project).trim().length === 0) ||
    (flags.projects || []).some((p) => String(p ?? "").trim().length === 0)
  ) {
    const msg = "--project 不能为空字符串";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  const { rules } = loadBestEffortRules(homeDir);
  const { endpoint, ls } = await createEndpointClient(flags, {
    timeoutMs: rules?.safety?.rpcTimeoutMs,
  });
  const state = await loadState(homeDir);
  const archivedByPlugin =
    state?.archivedByPlugin && typeof state.archivedByPlugin === "object"
      ? state.archivedByPlugin
      : {};

  const allConversations = await ls.listAllConversations({ includeArchived: true });
  const archivedOnly = allConversations.filter(
    (conv) =>
      conv?.annotations?.archived === true &&
      !(
        typeof conv?.metadata?.parentConversationId === "string" &&
        conv.metadata.parentConversationId.trim().length > 0
      )
  );

  const rawProjectFilter =
    typeof flags.project === "string" && flags.project.trim().length > 0
      ? flags.project.trim()
      : null;
  let projectFilter = rawProjectFilter;

  if (rawProjectFilter) {
    let liveProjectsMap = buildLiveProjectsMap(allConversations, new Map());
    let resolved = resolveProjectSelector(rawProjectFilter, {
      liveProjectsMap,
      knownProjectWorkspaces: state.knownProjectWorkspaces,
    });
    if (
      ((!resolved.ok && resolved.notFound) ||
        (resolved.ok && resolved.resolvedFrom === "workspace")) &&
      rules?.safety?.enrichWithTrajectories !== false
    ) {
      const traj = await ls.getAllCascadeTrajectories();
      if (traj?.ok && traj.trajectoriesById instanceof Map) {
        liveProjectsMap = buildLiveProjectsMap(allConversations, traj.trajectoriesById);
        resolved = resolveProjectSelector(rawProjectFilter, {
          liveProjectsMap,
          knownProjectWorkspaces: state.knownProjectWorkspaces,
        });
      }
    }
    if (resolved.ok) {
      projectFilter = resolved.projectId;
    } else if (resolved.ambiguous) {
      if (flags.json) {
        writeJson(
          { ok: false, error: resolved.error, candidates: resolved.candidates || [] },
          process.stderr,
        );
      } else {
        writeLine(`[auto-archive] ${resolved.error}`, process.stderr);
      }
      return 1;
    }
  }
  const queryNeedle =
    typeof flags.query === "string" && flags.query.trim().length > 0
      ? flags.query.trim().toLowerCase()
      : null;

  const matched = [];
  for (const conv of archivedOnly) {
    const id = conv.id || "";
    const title = typeof conv.annotations?.title === "string" ? conv.annotations.title : "";
    const summary = typeof conv.state?.summary === "string" ? conv.state.summary : "";
    const projectId = normalizeProjectId(conv);

    if (projectFilter && projectId !== projectFilter) {
      continue;
    }
    if (queryNeedle) {
      const hit =
        id.toLowerCase().includes(queryNeedle) ||
        title.toLowerCase().includes(queryNeedle) ||
        summary.toLowerCase().includes(queryNeedle) ||
        projectId.toLowerCase().includes(queryNeedle);
      if (!hit) continue;
    }

    const pluginRec = Object.prototype.hasOwnProperty.call(archivedByPlugin, id)
      ? archivedByPlugin[id]
      : null;
    const updateTime = typeof conv.state?.updateTime === "string" ? conv.state.updateTime : null;
    const updateMs = parseTimestampMs(updateTime);

    matched.push({
      id,
      title,
      summary,
      projectId,
      updateTime,
      tags: normalizeTags(conv.annotations?.tags),
      pinned: conv.annotations?.pinned === true,
      starred: conv.annotations?.starred === true,
      archivedByPlugin: Boolean(pluginRec),
      batchId: pluginRec?.batchId ?? null,
      archivedAt: pluginRec?.archivedAt ?? null,
      _sortMs: Number.isFinite(updateMs) ? updateMs : -Infinity,
    });
  }

  matched.sort((a, b) => b._sortMs - a._sortMs || compareStringAsc(a.id, b.id));
  const totalMatched = matched.length;
  const items = matched.slice(0, limit).map(({ _sortMs, ...row }) => row);

  const payload = {
    ok: true,
    endpointSource: endpoint.source,
    totalArchived: archivedOnly.length,
    totalMatched,
    count: items.length,
    limit,
    query: flags.query || null,
    project: projectFilter,
    conversations: items,
  };

  if (flags.json) {
    writeJson(payload);
    return 0;
  }

  if (items.length === 0) {
    writeLine("[auto-archive] 未找到匹配的已归档对话。");
    return 0;
  }

  writeLine(
    `[auto-archive] 已归档对话列表 | 显示 ${items.length}/${totalMatched} 条（已归档总数=${archivedOnly.length}）:`
  );
  for (const item of items) {
    const sourceTag = item.archivedByPlugin
      ? `插件归档 batch=${item.batchId || "-"}`
      : "手动/外部归档";
    writeLine(
      `  - ${formatShortTitle(item.title, item.id)} [${item.id}] | project=${item.projectId} | updated=${item.updateTime || "-"} | ${sourceTag}`
    );
  }
  return 0;
}

async function handleProjects(homeDir, flags) {
  const { status: rulesStatus, rules } = loadBestEffortRules(homeDir);
  const state = await loadState(homeDir);
  const cachedWorkspaces =
    state?.knownProjectWorkspaces && typeof state.knownProjectWorkspaces === "object"
      ? state.knownProjectWorkspaces
      : {};
  const snapshot = await fetchSnapshot(rules, flags, { includeArchived: true });
  const agg = new Map();

  for (const conv of snapshot.conversations) {
    if (!conv || typeof conv.id !== "string" || conv.id.length === 0) continue;
    if (typeof conv.metadata?.parentConversationId === "string" && conv.metadata.parentConversationId.trim().length > 0) {
      continue;
    }

    const projectId = normalizeProjectId(conv);
    if (!agg.has(projectId)) {
      agg.set(projectId, {
        projectId,
        activeCount: 0,
        archivedCount: 0,
        pinnedCount: 0,
        workspaceSet: new Set(),
        latestActivityMs: -Infinity,
      });
    }
    const bucket = agg.get(projectId);
    if (conv.annotations?.archived === true) {
      bucket.archivedCount += 1;
    } else {
      bucket.activeCount += 1;
    }
    if (conv.annotations?.pinned === true) {
      bucket.pinnedCount += 1;
    }

    const trajectory = snapshot.trajectoriesById.get(conv.id) ?? null;
    for (const uri of extractWorkspaceUris(trajectory, conv)) {
      bucket.workspaceSet.add(uri);
    }

    const updateMs = parseTimestampMs(conv.state?.updateTime);
    if (Number.isFinite(updateMs) && updateMs > bucket.latestActivityMs) {
      bucket.latestActivityMs = updateMs;
    }
    const viewMs = parseTimestampMs(trajectory?.annotations?.lastUserViewTime);
    if (Number.isFinite(viewMs) && viewMs > bucket.latestActivityMs) {
      bucket.latestActivityMs = viewMs;
    }
  }

  const projectRows = [];
  for (const bucket of agg.values()) {
    if (
      bucket.projectId !== OUTSIDE_OF_PROJECT &&
      !FORBIDDEN_PATH_SEGMENTS.has(bucket.projectId) &&
      Object.prototype.hasOwnProperty.call(cachedWorkspaces, bucket.projectId) &&
      Array.isArray(cachedWorkspaces[bucket.projectId])
    ) {
      for (const uri of cachedWorkspaces[bucket.projectId]) {
        if (typeof uri === "string" && uri.trim().length > 0) {
          bucket.workspaceSet.add(uri.trim());
        }
      }
    }
    const workspaces = Array.from(bucket.workspaceSet).sort(compareStringAsc);
    let hasRuleOverride = false;
    if (rulesStatus !== "invalid") {
      const resolved = resolveProjectPolicy(rules, bucket.projectId, workspaces);
      hasRuleOverride = resolved.matchedScope !== "defaults";
    }
    projectRows.push({
      projectId: bucket.projectId,
      activeCount: bucket.activeCount,
      archivedCount: bucket.archivedCount,
      pinnedCount: bucket.pinnedCount,
      workspaces,
      latestActivityTime: Number.isFinite(bucket.latestActivityMs)
        ? new Date(bucket.latestActivityMs).toISOString()
        : null,
      hasRuleOverride,
    });
  }

  projectRows.sort((a, b) => b.activeCount - a.activeCount || compareStringAsc(a.projectId, b.projectId));

  const payload = {
    ok: true,
    endpointSource: snapshot.endpoint.source,
    trajectoriesOk: snapshot.trajectoriesOk,
    trajectoriesWarning: snapshot.trajectoriesWarning,
    count: projectRows.length,
    projects: projectRows,
  };

  if (flags.json) {
    writeJson(payload);
    return 0;
  }

  if (projectRows.length === 0) {
    writeLine("[auto-archive] 当前未发现任何顶级对话项目。");
    return 0;
  }

  writeLine(`[auto-archive] 项目汇总 (${projectRows.length} 个项目):`);
  for (const row of projectRows) {
    const wsText = row.workspaces.length > 0 ? ` | ws=${row.workspaces.join(", ")}` : "";
    const ruleText = row.hasRuleOverride ? " [有独立规则]" : "";
    writeLine(
      `  - ${row.projectId}${ruleText} | active=${row.activeCount} | archived=${row.archivedCount} | pinned=${row.pinnedCount} | latest=${row.latestActivityTime || "-"}${wsText}`
    );
  }
  return 0;
}

async function handleKeep(homeDir, flags) {
  const targetIds = [];
  const seen = new Set();
  for (const rawId of flags.ids) {
    const trimmed = String(rawId || "").trim();
    if (!trimmed) {
      const msg = "--id 不能为空字符串";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      targetIds.push(trimmed);
    }
  }

  const rawProjectSelectors = [];
  const seenRawProjects = new Set();
  for (const rawProj of flags.projects || []) {
    const trimmed = String(rawProj || "").trim();
    if (!trimmed) {
      const msg = "--project 不能为空字符串";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    if (!seenRawProjects.has(trimmed)) {
      seenRawProjects.add(trimmed);
      rawProjectSelectors.push(trimmed);
    }
  }

  if (targetIds.length === 0 && rawProjectSelectors.length === 0) {
    const msg =
      "用法: keep [--id <conversationId> ...] [--project <projectId|prefix|dir> ...] [--unkeep] [--json]";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  const loaded = await loadRules(homeDir);
  if (loaded.status === "invalid") {
    const payload = {
      ok: false,
      status: "invalid",
      path: loaded.path,
      errors: loaded.errors || ["Existing rules file is invalid; fix it before using keep"],
    };
    if (flags.json) {
      writeJson(payload, process.stderr);
    } else {
      writeLine(`[auto-archive] 现有规则文件无效，拒绝修改以避免覆盖: ${loaded.path}`, process.stderr);
      for (const err of payload.errors) {
        writeLine(`  - ${err}`, process.stderr);
      }
    }
    return 1;
  }

  const bootstrapped = loaded.status === "missing";
  const nextRules = bootstrapped ? createDefaultRules() : structuredClone(loaded.rules);
  const existing = Array.isArray(nextRules.exemptions?.conversationIds)
    ? [...nextRules.exemptions.conversationIds]
    : [];
  const existingProjects = Array.isArray(nextRules.exemptions?.projectIds)
    ? [...nextRules.exemptions.projectIds]
    : [];

  // Resolve --project selectors via local cache first, then optional best-effort LS lookup.
  const targetProjectIds = [];
  const seenResolvedProjects = new Set();
  const resolvedProjectsMeta = [];
  if (rawProjectSelectors.length > 0) {
    const localState = await loadState(homeDir);
    const extraExactIds = new Set(existingProjects);
    let lsLookupAttempted = false;
    let liveProjectsMap = null;

    for (const sel of rawProjectSelectors) {
      let resolved = resolveProjectSelector(sel, {
        liveProjectsMap: new Map(),
        knownProjectWorkspaces: localState.knownProjectWorkspaces,
        extraExactIds,
      });

      if (!resolved.ok && resolved.ambiguous) {
        if (flags.json) {
          writeJson(
            { ok: false, error: resolved.error, candidates: resolved.candidates || [] },
            process.stderr,
          );
        } else {
          writeLine(`[auto-archive] ${resolved.error}`, process.stderr);
        }
        return 1;
      }

      if (!resolved.ok && resolved.notFound) {
        if (!lsLookupAttempted) {
          lsLookupAttempted = true;
          try {
            const snapshot = await fetchSnapshot(nextRules, flags, { includeArchived: true });
            liveProjectsMap = buildLiveProjectsMap(snapshot.conversations, snapshot.trajectoriesById);
          } catch {
            liveProjectsMap = null;
          }
        }
        if (liveProjectsMap) {
          resolved = resolveProjectSelector(sel, {
            liveProjectsMap,
            knownProjectWorkspaces: localState.knownProjectWorkspaces,
            extraExactIds,
          });
          if (!resolved.ok && resolved.ambiguous) {
            if (flags.json) {
              writeJson(
                { ok: false, error: resolved.error, candidates: resolved.candidates || [] },
                process.stderr,
              );
            } else {
              writeLine(`[auto-archive] ${resolved.error}`, process.stderr);
            }
            return 1;
          }
        }
        if (!resolved.ok && resolved.notFound) {
          if (UUID_RE.test(sel) || sel === OUTSIDE_OF_PROJECT) {
            resolved = { ok: true, projectId: sel, resolvedFrom: "literal" };
          } else {
            const msg = liveProjectsMap
              ? `未找到匹配的项目 "${sel}"，请先运行 projects 查看持久 projectId UUID`
              : `未在本地缓存中找到匹配的项目 "${sel}"（且当前无法连接 Language Server），请先运行 projects / dry-run 或直接传入完整 projectId UUID`;
            if (flags.json) {
              writeJson({ ok: false, error: msg, candidates: [] }, process.stderr);
            } else {
              writeLine(`[auto-archive] ${msg}`, process.stderr);
            }
            return 1;
          }
        }
      }

      if (!seenResolvedProjects.has(resolved.projectId)) {
        seenResolvedProjects.add(resolved.projectId);
        targetProjectIds.push(resolved.projectId);
        resolvedProjectsMeta.push({
          selector: sel,
          projectId: resolved.projectId,
          resolvedFrom: resolved.resolvedFrom,
        });
      }
    }
  }

  const added = [];
  const removed = [];
  const unchanged = [];
  let updatedIds = existing;

  if (targetIds.length > 0) {
    if (flags.unkeep) {
      const existingSet = new Set(existing);
      const removeSet = new Set(targetIds);
      for (const id of targetIds) {
        if (existingSet.has(id)) {
          removed.push(id);
        } else {
          unchanged.push(id);
        }
      }
      updatedIds = existing.filter((id) => !removeSet.has(id));
    } else {
      const existingSet = new Set(existing);
      updatedIds = [...existing];
      for (const id of targetIds) {
        if (existingSet.has(id)) {
          unchanged.push(id);
        } else {
          updatedIds.push(id);
          existingSet.add(id);
          added.push(id);
        }
      }
    }
  }

  const addedProjects = [];
  const removedProjects = [];
  const unchangedProjects = [];
  let updatedProjectIds = existingProjects;

  if (targetProjectIds.length > 0) {
    if (flags.unkeep) {
      const existingProjSet = new Set(existingProjects);
      const removeProjSet = new Set(targetProjectIds);
      for (const pid of targetProjectIds) {
        if (existingProjSet.has(pid)) {
          removedProjects.push(pid);
        } else {
          unchangedProjects.push(pid);
        }
      }
      updatedProjectIds = existingProjects.filter((pid) => !removeProjSet.has(pid));
    } else {
      const existingProjSet = new Set(existingProjects);
      updatedProjectIds = [...existingProjects];
      for (const pid of targetProjectIds) {
        if (existingProjSet.has(pid)) {
          unchangedProjects.push(pid);
        } else {
          updatedProjectIds.push(pid);
          existingProjSet.add(pid);
          addedProjects.push(pid);
        }
      }
    }
  }

  nextRules.exemptions.conversationIds = updatedIds;
  nextRules.exemptions.projectIds = updatedProjectIds;
  const checked = validateRules(nextRules);
  if (!checked.ok) {
    const payload = {
      ok: false,
      path: loaded.path,
      errors: checked.errors,
    };
    if (flags.json) {
      writeJson(payload, process.stderr);
    } else {
      writeLine("[auto-archive] 修改未保存，规则校验失败:", process.stderr);
      for (const err of checked.errors) {
        writeLine(`  - ${err}`, process.stderr);
      }
    }
    return 1;
  }

  const clearedStaleMarks = [];
  if (!flags.unkeep && targetIds.length > 0) {
    const preState = await loadState(homeDir);
    const hasMatchingStaleMark = targetIds.some((id) =>
      Object.prototype.hasOwnProperty.call(preState.staleMarks || {}, id)
    );
    if (hasMatchingStaleMark) {
      const lock = await acquireLock(homeDir);
      if (!lock.acquired) {
        const payload = {
          ok: false,
          status: "locked",
          action: "keep",
          holder: lock.holder || null,
        };
        if (flags.json) {
          writeJson(payload, process.stderr);
        } else {
          const pidText = lock.holder?.pid ? ` (PID ${lock.holder.pid})` : "";
          writeLine(`[auto-archive] 无法获取运行锁：另一个实例正在执行${pidText}。`, process.stderr);
        }
        return 2;
      }
      try {
        await saveRules(homeDir, checked.rules);
        const lockedState = await loadState(homeDir);
        if (lockedState.staleMarks && typeof lockedState.staleMarks === "object") {
          for (const id of targetIds) {
            if (Object.prototype.hasOwnProperty.call(lockedState.staleMarks, id)) {
              delete lockedState.staleMarks[id];
              clearedStaleMarks.push(id);
            }
          }
        }
        if (clearedStaleMarks.length > 0) {
          await saveState(homeDir, lockedState);
        }
      } finally {
        await lock.release();
      }
    } else {
      await saveRules(homeDir, checked.rules);
    }
  } else {
    await saveRules(homeDir, checked.rules);
  }

  const payload = {
    ok: true,
    action: flags.unkeep ? "unkeep" : "keep",
    path: loaded.path,
    bootstrapped,
    ids: targetIds,
    added,
    removed,
    unchanged,
    clearedStaleMarks,
    conversationIds: checked.rules.exemptions.conversationIds,
    projects: targetProjectIds,
    resolvedProjects: resolvedProjectsMeta,
    addedProjects,
    removedProjects,
    unchangedProjects,
    projectIds: checked.rules.exemptions.projectIds,
  };

  if (flags.json) {
    writeJson(payload);
  } else {
    for (const meta of resolvedProjectsMeta) {
      if (meta.selector !== meta.projectId) {
        writeLine(`[auto-archive] 已解析项目 "${meta.selector}" -> ${meta.projectId} (${meta.resolvedFrom})`);
      }
    }
    if (flags.unkeep) {
      const parts = [];
      if (targetIds.length > 0) {
        parts.push(`移除 ${removed.length} 条会话（未在列表 ${unchanged.length} 条）`);
      }
      if (targetProjectIds.length > 0) {
        parts.push(`移除 ${removedProjects.length} 个项目（未在列表 ${unchangedProjects.length} 个）`);
      }
      writeLine(`[auto-archive] 已从永久豁免列表${parts.join("，")}: ${loaded.path}`);
    } else {
      const parts = [];
      if (targetIds.length > 0) {
        parts.push(`加入 ${added.length} 条会话（已存在 ${unchanged.length} 条）`);
      }
      if (targetProjectIds.length > 0) {
        parts.push(`加入 ${addedProjects.length} 个项目（已存在 ${unchangedProjects.length} 个）`);
      }
      writeLine(`[auto-archive] 已向永久豁免列表${parts.join("，")}: ${loaded.path}`);
    }
  }
  return 0;
}

async function handleUnarchive(homeDir, flags) {
  const explicitIds = [];
  const explicitSeen = new Set();
  for (const rawId of flags.ids) {
    const trimmed = String(rawId ?? "").trim();
    if (!trimmed) {
      const msg = "--id 不能为空字符串";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    if (!explicitSeen.has(trimmed)) {
      explicitSeen.add(trimmed);
      explicitIds.push(trimmed);
    }
  }

  const batchArg =
    typeof flags.batch === "string" && flags.batch.trim().length > 0
      ? flags.batch.trim()
      : null;
  if (flags.batch !== null && !batchArg) {
    const msg = "--batch 不能为空字符串";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  if (!batchArg && explicitIds.length === 0) {
    const msg = "必须提供 --batch <batchId|last> 或至少一个 --id <conversationId>";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  let lock = null;
  if (!flags.dryRun) {
    lock = await acquireLock(homeDir);
    if (!lock.acquired) {
      const payload = {
        ok: false,
        status: "locked",
        action: "unarchive",
        holder: lock.holder || null,
      };
      if (flags.json) {
        writeJson(payload, process.stderr);
      } else {
        const pidText = lock.holder?.pid ? ` (PID ${lock.holder.pid})` : "";
        writeLine(`[auto-archive] 无法获取运行锁：另一个实例正在执行${pidText}。`, process.stderr);
      }
      return 2;
    }
  }

  try {
    const targetIds = [];
    const seen = new Set();
    const titleById = new Map();
    let resolvedBatchId = null;

    if (batchArg) {
      const entries = await readAuditEntries(homeDir, { limit: 1000 });
      const archiveEntries = entries.filter(
        (entry) => entry && entry.action !== "unarchive" && Array.isArray(entry.archived) && entry.archived.length > 0
      );

      const matched = batchArg === "last"
        ? archiveEntries[0]
        : archiveEntries.find((entry) => entry.batchId === batchArg);

      if (!matched) {
        const msg = batchArg === "last"
          ? "未在 audit.jsonl 中找到可撤销的归档批次"
          : `未找到批次: ${batchArg}`;
        if (flags.json) {
          writeJson({ ok: false, error: msg }, process.stderr);
        } else {
          writeLine(`[auto-archive] ${msg}`, process.stderr);
        }
        return 1;
      }

      resolvedBatchId = matched.batchId || batchArg;
      for (const item of matched.archived) {
        const id = extractItemId(item);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        targetIds.push(id);
        if (item.title) titleById.set(id, item.title);
      }
    }

    for (const id of explicitIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      targetIds.push(id);
    }

    if (targetIds.length === 0) {
      const msg = "没有找到需要取消归档的会话 ID";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }

    if (flags.dryRun) {
      const payload = {
        ok: true,
        mode: "dry_run",
        action: "unarchive",
        batchId: resolvedBatchId,
        permanent: Boolean(flags.permanent),
        targets: targetIds.map((id) => ({ id, title: titleById.get(id) || "" })),
      };
      if (flags.json) {
        writeJson(payload);
      } else {
        writeLine(`[auto-archive] 撤销预览 (dry-run) | batch=${resolvedBatchId || "-"} | 数量=${targetIds.length}`);
        for (const target of payload.targets) {
          writeLine(`  - ${formatShortTitle(target.title, target.id)} [${target.id}]`);
        }
      }
      return 0;
    }

    const { rules } = loadBestEffortRules(homeDir);
    const { ls } = await createEndpointClient(flags, {
      timeoutMs: rules?.safety?.rpcTimeoutMs,
    });

    const state = await loadState(homeDir);
    if (!state.unarchivedWatermarks || typeof state.unarchivedWatermarks !== "object") {
      state.unarchivedWatermarks = {};
    }

    const nowIso = new Date().toISOString();
    const restored = [];
    const failed = [];

    for (const id of targetIds) {
      const title = titleById.get(id) || state.archivedByPlugin?.[id]?.title || "";
      try {
        await ls.unarchiveConversation(id);
        state.unarchivedWatermarks[id] = {
          unarchivedAt: nowIso,
          reason: "manual_unarchive",
          permanent: Boolean(flags.permanent),
        };
        if (state.archivedByPlugin && typeof state.archivedByPlugin === "object") {
          delete state.archivedByPlugin[id];
        }
        restored.push({ id, title });
      } catch (err) {
        failed.push({ id, title, error: redactError(err) });
      }
    }

    await appendAuditEntry(homeDir, {
      action: "unarchive",
      batchId: resolvedBatchId,
      timestamp: nowIso,
      permanent: Boolean(flags.permanent),
      restored,
      failed,
    });

    await saveState(homeDir, state);

    const payload = {
      ok: failed.length === 0,
      action: "unarchive",
      batchId: resolvedBatchId,
      timestamp: nowIso,
      permanent: Boolean(flags.permanent),
      restored,
      failed,
    };

    if (flags.json) {
      writeJson(payload);
    } else {
      writeLine(
        `[auto-archive] 取消归档完成 | batch=${resolvedBatchId || "-"} | 已恢复=${restored.length} | 失败=${failed.length}${flags.permanent ? " | 永久保护" : ""}`
      );
      for (const item of restored) {
        writeLine(`  - 已恢复: ${formatShortTitle(item.title, item.id)} [${item.id}]`);
      }
      for (const item of failed) {
        writeLine(`  - 恢复失败: ${formatShortTitle(item.title, item.id)} [${item.id}] (${item.error})`);
      }
    }

    return failed.length > 0 ? 1 : 0;
  } finally {
    if (lock) {
      await lock.release();
    }
  }
}

function computeScheduleHealth(activeRules, state, nowMs) {
  if (!activeRules) {
    return {
      status: "disabled",
      overdueMinutes: null,
      warning: "规则文件校验失败，后台定时清理已暂停（Fail-Closed）。请运行 rules validate 排查错误。",
    };
  }
  const intervalMinutes = activeRules.schedule?.intervalMinutes ?? 0;
  if (!activeRules.enabled || intervalMinutes <= 0) {
    return {
      status: "disabled",
      overdueMinutes: null,
      warning: null,
    };
  }

  const lastSweepMs = parseTimestampMs(state.lastScheduledSweepAt);
  if (!Number.isFinite(lastSweepMs)) {
    return {
      status: "never_ran",
      overdueMinutes: null,
      warning:
        "后台定时扫描尚未运行过（never_ran）。若内置 schedule Sidecar 未触发（例如 Windows 环境），请改用系统计划任务定时调用 run --scheduled。",
    };
  }

  const overdueThresholdMs = Math.max(intervalMinutes * 2, 90) * 60_000;
  const elapsedMs = nowMs - lastSweepMs;
  if (elapsedMs > overdueThresholdMs) {
    const overdueMinutes = Math.max(1, Math.ceil((elapsedMs - intervalMinutes * 60_000) / 60_000));
    return {
      status: "overdue",
      overdueMinutes,
      warning: `后台定时扫描已超期约 ${overdueMinutes} 分钟（上次: ${state.lastScheduledSweepAt}，间隔: ${intervalMinutes}m）。请检查 Sidecar 状态或配置系统计划任务调用 run --scheduled。`,
    };
  }

  return {
    status: "healthy",
    overdueMinutes: null,
    warning: null,
  };
}

function readTitleIndexFromLastPlan(lastPlanPath) {
  const map = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(lastPlanPath, "utf8"));
    for (const key of ["toArchive", "toMarkStale", "toUnmarkStale", "skipped"]) {
      const list = parsed?.[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const id = extractItemId(item);
        if (id && typeof item.title === "string" && item.title.length > 0 && !map.has(id)) {
          map.set(id, item.title);
        }
      }
    }
  } catch {
    // Best-effort lookup only.
  }
  return map;
}

async function handleStatus(homeDir, flags) {
  const nowMs = Date.now();
  const paths = getStorePaths(homeDir);
  const loaded = await loadRules(homeDir);
  const state = await loadState(homeDir);
  const recentAudit = await readAuditEntries(homeDir, { limit: 1 });
  const latestAudit = recentAudit[0] || null;

  const activeRules = loaded.status === "ok"
    ? loaded.rules
    : loaded.status === "missing"
      ? createDefaultRules()
      : null;

  const scheduleHealth = computeScheduleHealth(activeRules, state, nowMs);
  const titleIndex = readTitleIndexFromLastPlan(paths.lastPlanPath);

  const staleMarkItems = Object.entries(state.staleMarks || {})
    .map(([id, entry]) => ({
      id,
      markedAt: entry?.markedAt ?? null,
      staleTag: entry?.staleTag ?? null,
      title:
        (typeof entry?.title === "string" && entry.title.length > 0 ? entry.title : null) ||
        titleIndex.get(id) ||
        "",
    }))
    .sort((a, b) => compareStringAsc(String(a.markedAt || ""), String(b.markedAt || "")) || compareStringAsc(a.id, b.id));

  const activeQuarantines = Object.entries(state.quarantinedIds || {})
    .filter(([, entry]) => {
      const expMs = parseTimestampMs(entry?.expiresAt);
      return Number.isFinite(expMs) && nowMs < expMs;
    })
    .map(([id, entry]) => ({
      id,
      quarantinedAt: entry?.quarantinedAt ?? null,
      expiresAt: entry?.expiresAt ?? null,
      reason: entry?.reason ?? null,
      errorCount: entry?.errorCount ?? 1,
      lastError: entry?.lastError ?? null,
    }))
    .sort((a, b) => compareStringAsc(a.id, b.id));

  const counts = {
    archivedByPlugin: Object.keys(state.archivedByPlugin || {}).length,
    unarchivedWatermarks: Object.keys(state.unarchivedWatermarks || {}).length,
    staleMarks: staleMarkItems.length,
    quarantinedIds: activeQuarantines.length,
  };

  const lastScanDurationMs =
    typeof state.lastScanDurationMs === "number" && Number.isFinite(state.lastScanDurationMs)
      ? state.lastScanDurationMs
      : null;
  const consecutiveTimeouts =
    Number.isInteger(state.consecutiveTimeouts) && state.consecutiveTimeouts >= 0
      ? state.consecutiveTimeouts
      : 0;
  const backoffUntil = typeof state.backoffUntil === "string" ? state.backoffUntil : null;

  const warnings = [];
  if (scheduleHealth.warning) {
    warnings.push(scheduleHealth.warning);
  }
  if (lastScanDurationMs !== null && lastScanDurationMs > SLOW_SCAN_WARNING_MS) {
    warnings.push(
      `最近一次 LS 扫描耗时 ${lastScanDurationMs}ms（超过 ${SLOW_SCAN_WARNING_MS}ms），建议适当增大 schedule.intervalMinutes 或 safety.rpcTimeoutMs 以减轻大历史库负载。`
    );
  }
  const backoffMs = parseTimestampMs(backoffUntil);
  if (Number.isFinite(backoffMs) && nowMs < backoffMs) {
    warnings.push(`当前处于超时退避期（backoffUntil=${backoffUntil}，consecutiveTimeouts=${consecutiveTimeouts}）。`);
  }
  if (activeRules) {
    warnings.push(...collectRuleWarnings(activeRules));
  }

  const payload = {
    ok: loaded.status !== "invalid",
    paths,
    rules: {
      status: loaded.status,
      usingDefaults: loaded.status === "missing",
      errors: loaded.errors || [],
      enabled: activeRules ? activeRules.enabled : null,
      dryRun: activeRules ? activeRules.dryRun : null,
      intervalMinutes: activeRules ? activeRules.schedule.intervalMinutes : null,
    },
    scheduleHealth,
    state: {
      lastRunAt: state.lastRunAt ?? null,
      lastScheduledSweepAt: state.lastScheduledSweepAt ?? null,
      lastStatus: state.lastStatus ?? null,
      lastScanDurationMs,
      consecutiveTimeouts,
      backoffUntil,
      counts,
      staleMarks: staleMarkItems,
      quarantinedIds: activeQuarantines,
    },
    staleMarks: staleMarkItems,
    quarantinedIds: activeQuarantines,
    warnings,
    latestAudit,
  };

  if (flags.json) {
    writeJson(payload);
  } else {
    writeLine(`[auto-archive] 状态概览`);
    writeLine(`存储目录: ${paths.homeDir}`);
    writeLine(`规则文件: ${paths.rulesPath} (${loaded.status})`);
    if (loaded.status === "invalid") {
      for (const err of loaded.errors || []) {
        writeLine(`  - 校验错误: ${err}`);
      }
    } else if (activeRules) {
      writeLine(
        `规则摘要: enabled=${activeRules.enabled} | dryRun=${activeRules.dryRun} | intervalMinutes=${activeRules.schedule.intervalMinutes}${loaded.status === "missing" ? " (使用默认预览值)" : ""}`
      );
    }
    writeLine(
      `定时健康: ${scheduleHealth.status}${scheduleHealth.overdueMinutes !== null ? ` (超期 ${scheduleHealth.overdueMinutes}m)` : ""}`
    );
    writeLine(
      `最近运行: lastRunAt=${state.lastRunAt || "-"} | lastScheduledSweepAt=${state.lastScheduledSweepAt || "-"} | lastStatus=${state.lastStatus || "-"} | lastScanDurationMs=${lastScanDurationMs ?? "-"}`
    );
    if (consecutiveTimeouts > 0 || backoffUntil) {
      writeLine(
        `超时退避: consecutiveTimeouts=${consecutiveTimeouts} | backoffUntil=${backoffUntil || "-"}`
      );
    }
    writeLine(
      `本地记录: archivedByPlugin=${counts.archivedByPlugin} | unarchivedWatermarks=${counts.unarchivedWatermarks} | staleMarks=${counts.staleMarks} | quarantinedIds=${counts.quarantinedIds}`
    );
    if (staleMarkItems.length > 0) {
      writeLine("\n宽限期倒计时会话 (staleMarks):");
      for (const item of staleMarkItems) {
        writeLine(
          `  - ${formatShortTitle(item.title, item.id)} [${item.id}] | markedAt=${item.markedAt || "-"} | tag=${item.staleTag || "-"}`
        );
      }
      writeLine(`  ${TAG_VISIBILITY_NOTE}`);
    }
    if (activeQuarantines.length > 0) {
      writeLine("\n已隔离幽灵/静默跳过会话 (quarantinedIds):");
      for (const item of activeQuarantines) {
        writeLine(
          `  - [${item.id}] | reason=${item.reason || "-"} | errors=${item.errorCount} | expiresAt=${item.expiresAt || "-"}`
        );
      }
    }
    if (warnings.length > 0) {
      writeLine("\n告警:");
      for (const w of warnings) {
        writeLine(`  - ${w}`);
      }
    }
    if (latestAudit) {
      const action = latestAudit.action || "archive";
      const count = action === "unarchive"
        ? (latestAudit.restored?.length ?? 0)
        : (latestAudit.archived?.length ?? 0);
      writeLine(
        `最近审计: ${latestAudit.timestamp || "-"} | action=${action} | batch=${latestAudit.batchId || "-"} | count=${count}`
      );
    } else {
      writeLine("最近审计: 无记录");
    }
    writeLine(`\n${SOFT_ARCHIVE_BOUNDARY_NOTE}`);
  }

  return 0;
}

function parseSetValue(raw) {
  const trimmed = raw.trim();
  try {
    return JSON.parse(raw);
  } catch (err) {
    // Reject obvious malformed JSON literals (objects, arrays, unterminated strings)
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
      throw new Error(`Invalid JSON value "${raw}": ${err.message}`);
    }
    return raw;
  }
}

function assertSafeKey(key, label = "rule path segment") {
  if (typeof key !== "string" || key.length === 0) {
    throw new Error(`Invalid ${label}: "${String(key)}"`);
  }
  if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
    throw new Error(`Forbidden ${label}: "${key}"`);
  }
}

function applyProjectField(target, projectId, field, value) {
  assertSafeKey(projectId, "project key");
  assertSafeKey(field, "project field");
  if (target.projects === undefined) {
    target.projects = {};
  }
  if (target.projects === null || typeof target.projects !== "object" || Array.isArray(target.projects)) {
    throw new Error('Cannot traverse non-object path segment "projects"');
  }
  if (target.projects[projectId] === undefined) {
    target.projects[projectId] = {};
  }
  if (
    target.projects[projectId] === null ||
    typeof target.projects[projectId] !== "object" ||
    Array.isArray(target.projects[projectId])
  ) {
    throw new Error(`Cannot traverse non-object path segment "projects.${projectId}"`);
  }
  target.projects[projectId][field] = value;
}

function applyDotPath(target, dotPath, value) {
  const segments = dotPath.split(".");
  if (segments.length === 0 || segments.some((s) => s.length === 0)) {
    throw new Error(`Invalid rule path: "${dotPath}"`);
  }
  for (const seg of segments) {
    assertSafeKey(seg);
  }

  // Handle dotted project IDs under `projects.<projectId>.<field>` or `projects.<projectId>`
  if (segments[0] === "projects" && segments.length >= 3) {
    const lastSeg = segments[segments.length - 1];
    if (PROJECT_OVERRIDE_KEY_SET.has(lastSeg) || lastSeg === "exemptions") {
      const projectKey = segments.slice(1, -1).join(".");
      applyProjectField(target, projectKey, lastSeg, value);
      return;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const projectKey = segments.slice(1).join(".");
      assertSafeKey(projectKey, "project key");
      if (target.projects === undefined) {
        target.projects = {};
      }
      if (target.projects === null || typeof target.projects !== "object" || Array.isArray(target.projects)) {
        throw new Error('Cannot traverse non-object path segment "projects"');
      }
      target.projects[projectKey] = value;
      return;
    }
  }

  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i];
    if (cursor[key] === undefined) {
      cursor[key] = {};
    }
    if (cursor[key] === null || typeof cursor[key] !== "object" || Array.isArray(cursor[key])) {
      throw new Error(`Cannot traverse non-object path segment "${segments.slice(0, i + 1).join(".")}"`);
    }
    cursor = cursor[key];
  }
  cursor[segments[segments.length - 1]] = value;
}

async function handleRules(homeDir, args, flags) {
  const sub = args[0] || "show";

  if (sub === "init") {
    const result = await initRules(homeDir, { force: flags.force });
    const payload = {
      ok: true,
      created: result.created,
      path: result.path,
      rules: result.rules,
    };
    if (flags.json) {
      writeJson(payload);
    } else if (result.created) {
      writeLine(`[auto-archive] 已创建默认规则文件: ${result.path} (dryRun=true)`);
    } else {
      writeLine(`[auto-archive] 规则文件已存在: ${result.path}（如需覆盖请使用 --force）`);
    }
    return 0;
  }

  if (sub === "show") {
    const loaded = await loadRules(homeDir);
    const payload = {
      ok: loaded.status !== "invalid",
      status: loaded.status,
      path: loaded.path,
      usingDefaults: loaded.status === "missing",
      rules: loaded.status === "ok"
        ? loaded.rules
        : loaded.status === "missing"
          ? createDefaultRules()
          : null,
      errors: loaded.errors || [],
    };
    if (flags.json) {
      writeJson(payload, loaded.status === "invalid" ? process.stderr : process.stdout);
    } else if (loaded.status === "invalid") {
      writeLine(`[auto-archive] 规则文件无效: ${loaded.path}`, process.stderr);
      for (const err of payload.errors) {
        writeLine(`  - ${err}`, process.stderr);
      }
    } else {
      if (loaded.status === "missing") {
        writeLine(`[auto-archive] 规则文件不存在 (${loaded.path})，以下为默认规则参考:`);
      } else {
        writeLine(`[auto-archive] 当前规则 (${loaded.path}):`);
      }
      writeJson(payload.rules);
    }
    return loaded.status === "invalid" ? 1 : 0;
  }

  if (sub === "validate") {
    const loaded = await loadRules(homeDir);
    if (loaded.status === "ok") {
      const warnings = collectRuleWarnings(loaded.rules);
      const payload = { ok: true, status: "ok", path: loaded.path, warnings };
      if (flags.json) {
        writeJson(payload);
      } else {
        writeLine(`[auto-archive] 规则校验通过: ${loaded.path}`);
        if (warnings.length > 0) {
          writeLine("\n告警:");
          for (const w of warnings) {
            writeLine(`  - ${w}`);
          }
        }
      }
      return 0;
    }

    const errors = loaded.status === "missing"
      ? [`Rules file does not exist: ${loaded.path}`]
      : loaded.errors || ["Invalid rules file"];
    const payload = {
      ok: false,
      status: loaded.status,
      path: loaded.path,
      errors,
    };
    if (flags.json) {
      writeJson(payload, process.stderr);
    } else {
      writeLine(`[auto-archive] 规则校验失败 (${loaded.status}): ${loaded.path}`, process.stderr);
      for (const err of errors) {
        writeLine(`  - ${err}`, process.stderr);
      }
    }
    return 1;
  }

  if (sub === "set") {
    const disallowedFlags = [];
    if (flags.dryRun) disallowedFlags.push("--dry-run");
    if (flags.force) disallowedFlags.push("--force");
    if (flags.scheduled) disallowedFlags.push("--scheduled");
    if (flags.noSave) disallowedFlags.push("--no-save");
    if (flags.permanent) disallowedFlags.push("--permanent");
    if (flags.unkeep) disallowedFlags.push("--unkeep");
    if (flags.batch !== null) disallowedFlags.push("--batch");
    if (flags.ids.length > 0) disallowedFlags.push("--id");
    if (flags.limit !== null) disallowedFlags.push("--limit");
    if (flags.olderThan !== null) disallowedFlags.push("--older-than");
    if (flags.query !== null) disallowedFlags.push("--query");
    if (flags.target !== null) disallowedFlags.push("--target");
    if (flags.appDataDir !== null) disallowedFlags.push("--app-data-dir");
    if (disallowedFlags.length > 0) {
      const msg = `rules set 不支持以下选项: ${disallowedFlags.join(", ")}`;
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }

    const useProjectFlag = flags.project !== null;
    if (useProjectFlag && (flags.projects?.length ?? 0) > 1) {
      const msg = "rules set 一次仅支持指定一个 --project";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    const targetArg = args[1];
    const rawValue = args[2];
    if (
      args.length !== 3 ||
      !targetArg ||
      rawValue === undefined ||
      (useProjectFlag && flags.project.trim().length === 0)
    ) {
      const msg =
        args.length > 3
          ? `多余的参数: ${args.slice(3).join(" ")}。用法: rules set <dot.path> <jsonValue> 或 rules set --project <projectId> <field> <jsonValue>`
          : "用法: rules set <dot.path> <jsonValue> 或 rules set --project <projectId> <field> <jsonValue>";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }

    const loaded = await loadRules(homeDir);
    if (loaded.status === "invalid") {
      const payload = {
        ok: false,
        status: "invalid",
        path: loaded.path,
        errors: loaded.errors || ["Existing rules file is invalid; fix it before using rules set"],
      };
      if (flags.json) {
        writeJson(payload, process.stderr);
      } else {
        writeLine(`[auto-archive] 现有规则文件无效，拒绝修改以避免覆盖: ${loaded.path}`, process.stderr);
        for (const err of payload.errors) {
          writeLine(`  - ${err}`, process.stderr);
        }
      }
      return 1;
    }

    const baseRules = loaded.status === "ok"
      ? structuredClone(loaded.rules)
      : createDefaultRules();

    // Offline-only local cache resolution for `rules set --project <sel>`.
    let resolvedProjectId = useProjectFlag ? flags.project.trim() : null;
    let projectResolvedFrom = null;
    const rawProjectSelector = resolvedProjectId;
    if (useProjectFlag) {
      const existingProjects =
        baseRules.projects && typeof baseRules.projects === "object" ? baseRules.projects : {};
      const isExactRuleKey =
        resolvedProjectId === OUTSIDE_OF_PROJECT ||
        (!FORBIDDEN_PATH_SEGMENTS.has(resolvedProjectId) &&
          Object.prototype.hasOwnProperty.call(existingProjects, resolvedProjectId));
      if (!isExactRuleKey) {
        const localState = await loadState(homeDir);
        const res = resolveProjectSelector(resolvedProjectId, {
          liveProjectsMap: new Map(),
          knownProjectWorkspaces: localState.knownProjectWorkspaces,
          existingRuleProjects: existingProjects,
        });
        if (res.ok) {
          resolvedProjectId = res.projectId;
          projectResolvedFrom = res.resolvedFrom;
        } else if (res.ambiguous) {
          if (flags.json) {
            writeJson(
              { ok: false, error: res.error, candidates: res.candidates || [] },
              process.stderr,
            );
          } else {
            writeLine(`[auto-archive] ${res.error}`, process.stderr);
          }
          return 1;
        }
      } else {
        projectResolvedFrom = "exact";
      }
    }

    const displayKey = useProjectFlag
      ? `projects.${resolvedProjectId}.${targetArg}`
      : targetArg;

    let parsedValue;
    try {
      parsedValue = parseSetValue(rawValue);
      if (useProjectFlag) {
        applyProjectField(baseRules, resolvedProjectId, targetArg, parsedValue);
      } else {
        applyDotPath(baseRules, targetArg, parsedValue);
      }
    } catch (err) {
      const msg = redactError(err);
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] 参数错误: ${msg}`, process.stderr);
      }
      return 1;
    }

    const checked = validateRules(baseRules);
    if (!checked.ok) {
      const payload = {
        ok: false,
        path: loaded.path,
        key: displayKey,
        value: parsedValue,
        errors: checked.errors,
      };
      if (flags.json) {
        writeJson(payload, process.stderr);
      } else {
        writeLine(`[auto-archive] 修改未保存，规则校验失败:`, process.stderr);
        for (const err of checked.errors) {
          writeLine(`  - ${err}`, process.stderr);
        }
      }
      return 1;
    }

    await saveRules(homeDir, checked.rules);
    const payload = {
      ok: true,
      path: loaded.path,
      key: displayKey,
      value: parsedValue,
      ...(useProjectFlag
        ? {
            projectId: resolvedProjectId,
            ...(projectResolvedFrom ? { resolvedFrom: projectResolvedFrom } : {}),
            ...(rawProjectSelector !== resolvedProjectId ? { selector: rawProjectSelector } : {}),
          }
        : {}),
      rules: checked.rules,
    };
    if (flags.json) {
      writeJson(payload);
    } else {
      if (useProjectFlag && rawProjectSelector !== resolvedProjectId) {
        writeLine(
          `[auto-archive] 已解析项目 "${rawProjectSelector}" -> ${resolvedProjectId} (${projectResolvedFrom})`,
        );
      }
      writeLine(`[auto-archive] 已更新 ${displayKey} = ${JSON.stringify(parsedValue)} (${loaded.path})`);
    }
    return 0;
  }

  const msg = `未知 rules 子命令: ${sub}（支持 init | show | validate | set）`;
  if (flags.json) {
    writeJson({ ok: false, error: msg }, process.stderr);
  } else {
    writeLine(`[auto-archive] ${msg}`, process.stderr);
  }
  return 1;
}

async function handleAudit(homeDir, flags) {
  let limit = 20;
  if (flags.limit !== null) {
    const parsed = Number(flags.limit);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      const msg = `--limit 必须为正整数，收到: ${flags.limit}`;
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    limit = parsed;
  }

  const entries = await readAuditEntries(homeDir, { limit });
  if (flags.json) {
    writeJson({ ok: true, count: entries.length, entries });
    return 0;
  }

  if (entries.length === 0) {
    writeLine("[auto-archive] 暂无审计记录。");
    return 0;
  }

  writeLine(`[auto-archive] 最近 ${entries.length} 条审计记录:`);
  for (const entry of entries) {
    const action = entry.action || "archive";
    const batch = entry.batchId || "-";
    const ts = entry.timestamp || "-";
    if (action === "unarchive") {
      const restored = Array.isArray(entry.restored) ? entry.restored : [];
      const failed = Array.isArray(entry.failed) ? entry.failed : [];
      writeLine(`- ${ts} | action=unarchive | batch=${batch} | restored=${restored.length} | failed=${failed.length}`);
      for (const item of restored) {
        const id = extractItemId(item);
        writeLine(`    * ${formatShortTitle(item.title, id)} [${id}]`);
      }
    } else {
      const archived = Array.isArray(entry.archived) ? entry.archived : [];
      const aborted = Array.isArray(entry.abortedPrecheck) ? entry.abortedPrecheck : [];
      const quarantined = Array.isArray(entry.quarantined) ? entry.quarantined : [];
      const failed = Array.isArray(entry.failed) ? entry.failed : [];
      const qSuffix = quarantined.length > 0 ? ` | quarantined=${quarantined.length}` : "";
      writeLine(
        `- ${ts} | action=archive | batch=${batch} | archived=${archived.length} | aborted=${aborted.length}${qSuffix} | failed=${failed.length}`
      );
      for (const item of archived) {
        const id = extractItemId(item);
        writeLine(`    * ${formatShortTitle(item.title, id)} [${id}]`);
      }
    }
  }
  return 0;
}

function buildExplainHint({ id, decision, reasonCode, rankInBucket, keepRecent, projectedArchiveAfter }) {
  if (decision === "already_archived") {
    return `该会话已归档；如需恢复可在 AGY UI 中取消归档或执行 unarchive --id ${id}（默认一次解档即永久豁免）。`;
  }
  if (
    decision === "archive" ||
    decision === "mark_stale" ||
    reasonCode === REASON_CODES.GRACE_PENDING ||
    reasonCode === REASON_CODES.BLAST_RADIUS_CAPPED ||
    reasonCode === REASON_CODES.CIRCUIT_BREAKER_TRIPPED
  ) {
    return `在侧边栏 Pin 即可永久保活，或执行 keep --id ${id} 加入永久豁免。`;
  }
  if (reasonCode === REASON_CODES.BELOW_THRESHOLD) {
    if (projectedArchiveAfter) {
      return `在侧边栏 Pin 即可永久保活；若保持静默，预计在 ${projectedArchiveAfter} 后进入归档候选（或执行 keep --id ${id}）。`;
    }
    return `当前规则未设置按天数归档阈值，保持活跃；如需永久保留可在侧边栏 Pin 或执行 keep --id ${id}。`;
  }
  if (reasonCode === REASON_CODES.KEEP_RECENT_FLOOR) {
    return `当前受最近 ${keepRecent} 条保底保护（桶内第 ${rankInBucket} 位）；若需长期不随新对话移出保底区，建议在侧边栏 Pin 或执行 keep --id ${id}。`;
  }
  if (reasonCode === REASON_CODES.CURRENT_CONVERSATION) {
    return "当前正在进行中的会话始终受保护；结束并静默后将按所属项目规则重新评估。";
  }
  if (
    reasonCode === REASON_CODES.EXEMPT_PINNED ||
    reasonCode === REASON_CODES.EXEMPT_STARRED ||
    reasonCode === REASON_CODES.EXEMPT_GROUPED ||
    reasonCode === REASON_CODES.EXEMPT_CONVERSATION_ID ||
    reasonCode === REASON_CODES.EXEMPT_PROJECT_ID ||
    reasonCode === REASON_CODES.EXEMPT_TAG ||
    reasonCode === REASON_CODES.EXEMPT_TITLE_PATTERN ||
    reasonCode === REASON_CODES.UNARCHIVE_PERMANENT_HOLD ||
    reasonCode === REASON_CODES.PROJECT_RULE_DISABLED
  ) {
    return "该会话当前已受保护，不会被自动归档。";
  }
  return `在侧边栏 Pin 即可永久保活，或执行 keep --id ${id} 加入永久豁免。`;
}

async function handleExplain(homeDir, args, flags) {
  if (Array.isArray(args) && args.length > 0) {
    const msg = `explain 不接受多余的位置参数: ${args.join(" ")}。用法: explain [--id <convId> | --query <text>] [--limit N] [--json]`;
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  const disallowedFlags = [];
  if (flags.project !== null || (flags.projects?.length ?? 0) > 0) disallowedFlags.push("--project");
  if (flags.olderThan !== null) disallowedFlags.push("--older-than");
  if (flags.batch !== null) disallowedFlags.push("--batch");
  if (flags.force) disallowedFlags.push("--force");
  if (flags.dryRun) disallowedFlags.push("--dry-run");
  if (flags.scheduled) disallowedFlags.push("--scheduled");
  if (flags.unkeep) disallowedFlags.push("--unkeep");
  if (flags.permanent) disallowedFlags.push("--permanent");
  if (flags.noSave) disallowedFlags.push("--no-save");
  if (disallowedFlags.length > 0) {
    const msg = `explain 不支持以下选项: ${disallowedFlags.join(", ")}`;
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  let limit = 10;
  if (flags.limit !== null) {
    const parsed = Number(flags.limit);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      const msg = `--limit 必须为正整数，收到: ${flags.limit}`;
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    limit = parsed;
  }

  const explicitIds = [];
  const seenIds = new Set();
  for (const rawId of flags.ids) {
    const trimmed = String(rawId ?? "").trim();
    if (!trimmed) {
      const msg = "--id 不能为空字符串";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    if (!seenIds.has(trimmed)) {
      seenIds.add(trimmed);
      explicitIds.push(trimmed);
    }
  }

  if (flags.query !== null && String(flags.query).trim().length === 0) {
    const msg = "--query 不能为空字符串";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }
  const queryText = typeof flags.query === "string" ? flags.query.trim() : null;

  if (explicitIds.length > 0 && queryText !== null) {
    const msg = "--id 与 --query 不能同时指定";
    if (flags.json) {
      writeJson({ ok: false, error: msg }, process.stderr);
    } else {
      writeLine(`[auto-archive] ${msg}`, process.stderr);
    }
    return 1;
  }

  let selectorMode = "query";
  let targetIds = explicitIds;
  if (queryText === null && explicitIds.length === 0) {
    const envCurrentId = (process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
    if (!envCurrentId) {
      const msg =
        "用法: explain [--id <convId> | --query <text>] [--limit N] [--json]（未提供 --id/--query 时需设置 ANTIGRAVITY_CONVERSATION_ID）";
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    selectorMode = "current";
    targetIds = [envCurrentId];
  } else if (explicitIds.length > 0) {
    selectorMode = "id";
  }

  const loaded = await loadRules(homeDir);
  if (loaded.status === "invalid") {
    const payload = {
      ok: false,
      status: "invalid_rules",
      path: loaded.path,
      errors: loaded.errors || ["Invalid rules file"],
    };
    if (flags.json) {
      writeJson(payload, process.stderr);
    } else {
      writeLine(`[auto-archive] 规则校验失败（Fail-Closed）: ${loaded.path}`, process.stderr);
      for (const err of payload.errors) {
        writeLine(`  - ${err}`, process.stderr);
      }
    }
    return 1;
  }

  const usingDefaults = loaded.status === "missing";
  const rules = usingDefaults ? createDefaultRules() : loaded.rules;
  const state = await loadState(homeDir);
  const nowMs = Date.now();

  const snapshot = await fetchSnapshot(rules, flags, { includeArchived: true });
  const activeConversationsForWorkspaces = snapshot.conversations.filter(
    (conv) => conv?.annotations?.archived !== true,
  );
  const effectiveKnownWorkspaces = snapshot.trajectoriesOk
    ? mergeKnownProjectWorkspaces(
        state.knownProjectWorkspaces,
        activeConversationsForWorkspaces,
        snapshot.trajectoriesById,
      )
    : state.knownProjectWorkspaces || {};

  const effectiveState = {
    ...state,
    knownProjectWorkspaces: effectiveKnownWorkspaces,
  };

  const plan = evaluatePlan({
    conversations: snapshot.conversations,
    trajectoriesById: snapshot.trajectoriesById,
    rules,
    state: effectiveState,
    nowMs,
    runtimeContext: getRuntimeContext(false),
  });

  const planEntryById = new Map();
  for (const item of plan.toArchive || []) {
    const id = extractItemId(item);
    if (id && !planEntryById.has(id)) {
      planEntryById.set(id, { decision: "archive", item });
    }
  }
  for (const item of plan.toMarkStale || []) {
    const id = extractItemId(item);
    if (id && !planEntryById.has(id)) {
      planEntryById.set(id, { decision: "mark_stale", item });
    }
  }
  for (const item of plan.skipped || []) {
    const id = extractItemId(item);
    if (id && !planEntryById.has(id)) {
      const decision =
        item.reasonCode === REASON_CODES.ALREADY_ARCHIVED ? "already_archived" : "skip";
      planEntryById.set(id, { decision, item });
    }
  }

  const convById = new Map();
  for (const conv of snapshot.conversations) {
    if (conv && typeof conv.id === "string" && conv.id.length > 0) {
      convById.set(conv.id, conv);
    }
  }

  let matchedConvs = [];
  let totalMatched = 0;

  if (selectorMode === "query") {
    const needle = queryText.toLowerCase();
    const candidates = [];
    for (const conv of snapshot.conversations) {
      if (!conv || typeof conv.id !== "string" || conv.id.length === 0) continue;
      if (
        typeof conv.metadata?.parentConversationId === "string" &&
        conv.metadata.parentConversationId.trim().length > 0
      ) {
        continue;
      }
      const id = conv.id;
      const title = typeof conv.annotations?.title === "string" ? conv.annotations.title : "";
      const summary = typeof conv.state?.summary === "string" ? conv.state.summary : "";
      if (
        title.toLowerCase().includes(needle) ||
        summary.toLowerCase().includes(needle) ||
        id.toLowerCase().includes(needle)
      ) {
        const entry = planEntryById.get(id);
        const sortMs =
          typeof entry?.item?.activityMs === "number" && Number.isFinite(entry.item.activityMs)
            ? entry.item.activityMs
            : parseTimestampMs(conv.state?.updateTime);
        candidates.push({
          conv,
          sortMs: Number.isFinite(sortMs) ? sortMs : -Infinity,
        });
      }
    }
    candidates.sort((a, b) => b.sortMs - a.sortMs || compareStringAsc(a.conv.id, b.conv.id));
    totalMatched = candidates.length;
    matchedConvs = candidates.slice(0, limit).map((entry) => entry.conv);
  } else {
    const missingIds = [];
    for (const id of targetIds) {
      const conv = convById.get(id);
      if (!conv) {
        missingIds.push(id);
      } else {
        matchedConvs.push(conv);
      }
    }
    if (missingIds.length > 0) {
      const msg = `未找到会话: ${missingIds.join(", ")}`;
      if (flags.json) {
        writeJson({ ok: false, error: msg, missingIds }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
      }
      return 1;
    }
    totalMatched = matchedConvs.length;
  }

  const explainedItems = matchedConvs.map((conv) => {
    const id = conv.id;
    const title = typeof conv.annotations?.title === "string" ? conv.annotations.title : "";
    const projectId = normalizeProjectId(conv);
    const trajectory = snapshot.trajectoriesById.get(id) ?? null;
    const trajectoryLoaded = Boolean(trajectory);

    let workspaces = extractWorkspaceUris(trajectory, conv);
    if (
      workspaces.length === 0 &&
      projectId !== OUTSIDE_OF_PROJECT &&
      !FORBIDDEN_PATH_SEGMENTS.has(projectId) &&
      Object.prototype.hasOwnProperty.call(effectiveKnownWorkspaces, projectId) &&
      Array.isArray(effectiveKnownWorkspaces[projectId])
    ) {
      workspaces = [...effectiveKnownWorkspaces[projectId]];
    }

    const planEntry = planEntryById.get(id) || null;
    const planItem = planEntry?.item || {};
    const decision = planEntry?.decision || (conv.annotations?.archived === true ? "already_archived" : "skip");
    const reasonCode = planItem.reasonCode || "UNKNOWN";
    const reason = planItem.reason || "";
    const matchedScope = planItem.matchedScope ?? null;

    let activityTime = planItem.activityTime ?? null;
    let ageDays = typeof planItem.ageDays === "number" ? planItem.ageDays : null;
    if (activityTime === null) {
      const fallbackUpdateMs = parseTimestampMs(conv.state?.updateTime);
      if (Number.isFinite(fallbackUpdateMs)) {
        const policy = resolveProjectPolicy(rules, projectId, workspaces);
        let fallbackMs = fallbackUpdateMs;
        if (policy.activityClock === "max_update_or_view") {
          const viewMs = parseTimestampMs(trajectory?.annotations?.lastUserViewTime);
          if (Number.isFinite(viewMs) && viewMs > fallbackMs) {
            fallbackMs = viewMs;
          }
        }
        activityTime = new Date(fallbackMs).toISOString();
        ageDays = Number(((nowMs - fallbackMs) / MS_PER_DAY).toFixed(4));
      }
    }

    const lifespanMinutes =
      typeof planItem.lifespanMinutes === "number" ? planItem.lifespanMinutes : null;
    const rankInBucket =
      typeof planItem.rankInBucket === "number" ? planItem.rankInBucket : null;
    const keepRecent = typeof planItem.keepRecent === "number" ? planItem.keepRecent : null;
    const idleDaysThreshold =
      typeof planItem.idleDaysThreshold === "number" ? planItem.idleDaysThreshold : null;
    const remainingDays =
      typeof planItem.remainingDays === "number" ? planItem.remainingDays : null;
    const projectedArchiveAfter =
      remainingDays !== null && remainingDays > 0
        ? new Date(nowMs + remainingDays * MS_PER_DAY).toISOString()
        : null;

    const trajectoryWarning = trajectoryLoaded
      ? null
      : "当前会话轨迹未在 Language Server 缓存中加载，stepCount 与 lastUserViewTime 信号暂不可用。";

    const hint = buildExplainHint({
      id,
      decision,
      reasonCode,
      rankInBucket,
      keepRecent,
      projectedArchiveAfter,
    });

    return {
      id,
      title,
      projectId,
      workspaces,
      archived: conv.annotations?.archived === true,
      pinned: conv.annotations?.pinned === true,
      starred: conv.annotations?.starred === true,
      grouped:
        typeof conv.annotations?.conversationGroupId === "string" &&
        conv.annotations.conversationGroupId.trim().length > 0,
      activityTime,
      ageDays,
      lifespanMinutes,
      trajectoryLoaded,
      trajectoryWarning,
      decision,
      reasonCode,
      reason,
      matchedScope,
      rankInBucket,
      keepRecent,
      idleDaysThreshold,
      remainingDays,
      projectedArchiveAfter,
      hint,
    };
  });

  const payload = {
    ok: true,
    nowIso: plan.nowIso,
    usingDefaults,
    endpointSource: snapshot.endpoint.source,
    trajectoriesOk: snapshot.trajectoriesOk,
    trajectoriesWarning: snapshot.trajectoriesWarning,
    selector: {
      mode: selectorMode,
      query: queryText,
      ids: selectorMode === "query" ? [] : targetIds,
    },
    totalMatched,
    count: explainedItems.length,
    limit,
    items: explainedItems,
  };

  if (flags.json) {
    writeJson(payload);
    return 0;
  }

  if (explainedItems.length === 0) {
    writeLine(`[auto-archive] 未找到匹配 "${queryText}" 的会话。`);
    return 0;
  }

  writeLine(
    `[auto-archive] 策略解释 (只读) | 匹配 ${explainedItems.length}/${totalMatched} 条${usingDefaults ? " | 使用内置默认规则" : ""}`
  );
  for (const item of explainedItems) {
    const flagsText = [
      item.archived ? "archived" : "active",
      item.pinned ? "pinned" : null,
      item.starred ? "starred" : null,
      item.grouped ? "grouped" : null,
    ]
      .filter(Boolean)
      .join(", ");
    const lifespanText = item.lifespanMinutes !== null ? `${item.lifespanMinutes}m` : "-";
    const wsText = item.workspaces.length > 0 ? item.workspaces.join(", ") : "-";
    const bucketText =
      item.rankInBucket !== null
        ? `第 ${item.rankInBucket} 位 / keepRecent=${item.keepRecent ?? "-"}`
        : "-";
    const thresholdText = item.idleDaysThreshold !== null ? `${item.idleDaysThreshold}d` : "-";
    const remainingText =
      item.remainingDays === null
        ? "不受时间倒计时限制"
        : item.remainingDays === 0
          ? "0d (已到期)"
          : `${item.remainingDays.toFixed(1)}d (预计 ${item.projectedArchiveAfter})`;

    writeLine(`\n• ${formatShortTitle(item.title, item.id)} [${item.id}]`);
    writeLine(`  项目: ${item.projectId} | 工作区: ${wsText} | 状态: ${flagsText}`);
    writeLine(
      `  活跃: ${item.activityTime || "-"} (${formatAgeDays(item.ageDays)}) | 对话时长: ${lifespanText} | 轨迹缓存: ${item.trajectoryLoaded ? "已加载" : "未加载"}`
    );
    if (item.trajectoryWarning) {
      writeLine(`  注意: ${item.trajectoryWarning}`);
    }
    writeLine(
      `  判定: ${item.decision} | ${item.reasonCode} | scope=${item.matchedScope || "-"}`
    );
    writeLine(`  原因: ${item.reason}`);
    writeLine(
      `  桶位/阈值: ${bucketText} | idleDays=${thresholdText} | 剩余天数: ${remainingText}`
    );
    writeLine(`  建议: ${item.hint}`);
  }
  return 0;
}

async function main() {
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (command === "help" || flags.help) {
    printHelp();
    return 0;
  }

  const homeDir = resolveHomeDir(process.env);

  switch (command) {
    case "dry-run":
    case "preview":
      return handleDryRun(homeDir, flags);
    case "explain":
      return handleExplain(homeDir, args, flags);
    case "run":
      return handleRun(homeDir, flags);
    case "archive":
      return handleArchive(homeDir, flags);
    case "archived":
      return handleArchived(homeDir, flags);
    case "projects":
      return handleProjects(homeDir, flags);
    case "keep":
      return handleKeep(homeDir, flags);
    case "unarchive":
      return handleUnarchive(homeDir, flags);
    case "status":
      return handleStatus(homeDir, flags);
    case "rules":
      return handleRules(homeDir, args, flags);
    case "audit":
      return handleAudit(homeDir, flags);
    default: {
      const msg = `未知命令: ${command}`;
      if (flags.json) {
        writeJson({ ok: false, error: msg }, process.stderr);
      } else {
        writeLine(`[auto-archive] ${msg}`, process.stderr);
        printHelp();
      }
      return 1;
    }
  }
}

try {
  const exitCode = await main();
  process.exit(exitCode);
} catch (err) {
  const message = redactError(err);
  if (process.argv.includes("--json")) {
    writeJson({ ok: false, error: message }, process.stderr);
  } else {
    writeLine(`[auto-archive] 执行失败: ${message}`, process.stderr);
  }
  process.exit(1);
}
