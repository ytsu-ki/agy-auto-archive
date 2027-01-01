import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const CONVERSATION_SERVICE = "product.v1.ConversationService";
const LANGUAGE_SERVER_SERVICE = "exa.language_server_pb.LanguageServerService";

export function redactSecret(text, secret) {
  let out = typeof text === "string" ? text : String(text ?? "");
  if (typeof secret !== "string" || secret.length === 0) {
    return out;
  }
  out = out.split(secret).join("[REDACTED]");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret && encoded.length > 0) {
    out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

function normalizeAddress(address) {
  const trimmed = String(address).trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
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

function readParentPid(pid) {
  if (process.platform === "win32") {
    return null;
  }
  try {
    const stdout = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const ppid = Number.parseInt(stdout.trim(), 10);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

function getAncestorPidChain(startPid, maxDepth = 16) {
  const chain = [];
  const seen = new Set();
  let current = Number(startPid);

  if (!Number.isInteger(current) || current <= 0) {
    return chain;
  }

  for (let depth = 0; depth < maxDepth; depth++) {
    if (seen.has(current) || current <= 1) break;
    seen.add(current);
    chain.push(current);

    let next = readParentPid(current);
    if (next === null && depth === 0 && current === process.pid && process.ppid > 1) {
      next = process.ppid;
    }
    if (next === null || next <= 1 || seen.has(next)) break;
    current = next;
  }

  return chain;
}

function isTimeoutError(err) {
  if (!err) return false;
  const name = err?.name || "";
  const causeName = err?.cause?.name || "";
  const msg = err?.message || "";
  const causeMsg = err?.cause?.message || "";
  const code = err?.code || err?.cause?.code || "";
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    causeName === "TimeoutError" ||
    causeName === "AbortError" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "ETIMEDOUT" ||
    /timed?\s*out/i.test(msg) ||
    /timed?\s*out/i.test(causeMsg)
  );
}

function unwrapConversation(res) {
  if (res && typeof res.id === "string") {
    return res;
  }
  return res?.conversation ?? res;
}

export function discoverEndpoint({ env = process.env, appDataDir, target, pid = process.pid } = {}) {
  const explicitAppDataDir =
    typeof appDataDir === "string" && appDataDir.trim().length > 0 ? appDataDir.trim() : null;

  let normalizedTarget = null;
  if (target !== undefined && target !== null) {
    if (typeof target !== "string") {
      throw new Error(`Invalid target "${String(target)}": expected "app" or "cli"`);
    }
    const trimmedTarget = target.trim();
    if (trimmedTarget.length > 0) {
      if (trimmedTarget !== "app" && trimmedTarget !== "cli") {
        throw new Error(`Invalid target "${trimmedTarget}": expected "app" or "cli"`);
      }
      normalizedTarget = trimmedTarget;
    }
  }

  const hasExplicitOverride = explicitAppDataDir !== null || normalizedTarget !== null;

  if (!hasExplicitOverride) {
    const envAddress =
      typeof env?.ANTIGRAVITY_LS_ADDRESS === "string" ? env.ANTIGRAVITY_LS_ADDRESS.trim() : "";
    const envToken =
      typeof env?.ANTIGRAVITY_CSRF_TOKEN === "string" ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : "";

    if (envAddress.length > 0 && envToken.length > 0) {
      return {
        address: normalizeAddress(envAddress),
        csrfToken: envToken,
        source: "env",
        target: "default",
        daemonDir: null,
      };
    }
  }

  const baseHome =
    (typeof env?.HOME === "string" && env.HOME.trim().length > 0 ? env.HOME.trim() : null) ||
    (typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim().length > 0
      ? env.USERPROFILE.trim()
      : null) ||
    os.homedir();

  let resolvedAppDataDir;
  if (explicitAppDataDir !== null) {
    resolvedAppDataDir = explicitAppDataDir;
  } else if (normalizedTarget === "cli") {
    resolvedAppDataDir = path.join(baseHome, ".gemini", "antigravity-cli");
  } else if (normalizedTarget === "app") {
    resolvedAppDataDir = path.join(baseHome, ".gemini", "antigravity");
  } else {
    resolvedAppDataDir =
      (typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string" &&
      env.ANTIGRAVITY_APP_DATA_DIR.trim().length > 0
        ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
        : null) ||
      (typeof env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR === "string" &&
      env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim().length > 0
        ? env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()
        : null) ||
      path.join(baseHome, ".gemini", "antigravity");
  }

  const daemonDir = path.join(resolvedAppDataDir, "daemon");
  const resultTarget = normalizedTarget || "default";
  let files = [];
  try {
    files = fs.readdirSync(daemonDir).filter((name) => /^hub_\d+\.json$/.test(name));
  } catch {
    throw new Error(
      `Antigravity Language Server endpoint unavailable: daemon directory "${daemonDir}" is unreadable`,
    );
  }

  const liveHubs = [];
  for (const filename of files) {
    const filePath = path.join(daemonDir, filename);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const hubPid = Number(parsed?.pid);
      const httpPort = Number(parsed?.httpPort);
      const csrfToken = typeof parsed?.csrfToken === "string" ? parsed.csrfToken.trim() : "";

      if (
        Number.isInteger(hubPid) &&
        hubPid > 0 &&
        Number.isInteger(httpPort) &&
        httpPort > 0 &&
        httpPort <= 65535 &&
        csrfToken.length > 0 &&
        isPidAlive(hubPid)
      ) {
        liveHubs.push({
          pid: hubPid,
          address: `http://127.0.0.1:${httpPort}`,
          csrfToken,
        });
      }
    } catch {
      // Ignore unreadable or malformed hub discovery files.
    }
  }

  if (liveHubs.length === 0) {
    throw new Error(
      `Antigravity Language Server endpoint unavailable: no live hub_*.json found in "${daemonDir}"`,
    );
  }

  const ancestors = getAncestorPidChain(pid);
  const hubByPid = new Map(liveHubs.map((hub) => [hub.pid, hub]));
  for (const ancestorPid of ancestors) {
    if (hubByPid.has(ancestorPid)) {
      const match = hubByPid.get(ancestorPid);
      return {
        address: match.address,
        csrfToken: match.csrfToken,
        source: "hub_file",
        target: resultTarget,
        daemonDir,
      };
    }
  }

  if (liveHubs.length === 1) {
    return {
      address: liveHubs[0].address,
      csrfToken: liveHubs[0].csrfToken,
      source: "hub_file",
      target: resultTarget,
      daemonDir,
    };
  }

  throw new Error(
    `Antigravity Language Server endpoint ambiguous: found ${liveHubs.length} live hubs in "${daemonDir}" and none matched ancestor PID chain for pid ${pid}; set ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN explicitly`,
  );
}

export function createLsClient({ address, csrfToken, timeoutMs = 45000, fetchImpl = fetch } = {}) {
  if (typeof address !== "string" || address.trim().length === 0) {
    throw new Error("createLsClient requires a non-empty address");
  }
  if (typeof csrfToken !== "string" || csrfToken.trim().length === 0) {
    throw new Error("createLsClient requires a non-empty csrfToken");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("createLsClient requires a fetch implementation");
  }

  const baseUrl = normalizeAddress(address);
  const token = csrfToken.trim();

  async function postJson({ service, method, body = {}, csrfHeader, connectProtocol = false }) {
    const url = `${baseUrl}/${service}/${method}`;
    const headers = {
      "Content-Type": "application/json",
      [csrfHeader]: token,
    };
    if (connectProtocol) {
      headers["Connect-Protocol-Version"] = "1";
    }

    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const safeMsg = redactSecret(err?.message || String(err), token);
      const wrapped = new Error(`RPC ${method} failed: ${safeMsg}`);
      wrapped.code = err?.code;
      if (isTimeoutError(err)) {
        wrapped.isTimeout = true;
      }
      throw wrapped;
    }

    let rawText = "";
    try {
      rawText = await response.text();
    } catch (err) {
      const safeMsg = redactSecret(err?.message || String(err), token);
      const wrapped = new Error(`RPC ${method} failed reading response body: ${safeMsg}`);
      wrapped.code = err?.code;
      if (isTimeoutError(err)) {
        wrapped.isTimeout = true;
      }
      throw wrapped;
    }

    let parsed = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const detail =
        (typeof parsed?.message === "string" && parsed.message.length > 0
          ? parsed.message
          : rawText.slice(0, 300)) || `HTTP ${response.status}`;
      const safeDetail = redactSecret(detail, token);
      const err = new Error(`RPC ${method} returned HTTP ${response.status}: ${safeDetail}`);
      err.status = response.status;
      if (parsed?.code !== undefined) err.code = parsed.code;
      throw err;
    }

    if (rawText.trim().length > 0 && parsed === null) {
      throw new Error(`RPC ${method} returned invalid JSON`);
    }

    return parsed ?? {};
  }

  async function paginateConversations(baseBody, maxPages) {
    const byId = new Map();
    const seenTokens = new Set();
    let pageToken = "";

    for (let page = 0; page < maxPages; page++) {
      const body = pageToken ? { ...baseBody, pageToken } : { ...baseBody };
      const res = await postJson({
        service: CONVERSATION_SERVICE,
        method: "ListConversations",
        body,
        csrfHeader: "x-antigravity-csrf-token",
        connectProtocol: true,
      });

      const items = Array.isArray(res?.conversations) ? res.conversations : [];
      for (const conv of items) {
        if (conv && typeof conv.id === "string" && conv.id.length > 0 && !byId.has(conv.id)) {
          byId.set(conv.id, conv);
        }
      }

      const nextToken = typeof res?.nextPageToken === "string" ? res.nextPageToken : "";
      if (!nextToken || seenTokens.has(nextToken)) {
        break;
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return Array.from(byId.values());
  }

  return {
    async listAllConversations({ includeArchived = false, pageSize = 100, maxPages = 100 } = {}) {
      return paginateConversations({ includeArchived, pageSize }, maxPages);
    },

    async listChildConversations(parentConversationId, { pageSize = 50, maxPages = 10 } = {}) {
      if (typeof parentConversationId !== "string" || parentConversationId.trim().length === 0) {
        throw new Error("listChildConversations requires a non-empty parentConversationId");
      }
      return paginateConversations(
        {
          parentConversationId: parentConversationId.trim(),
          includeArchived: false,
          pageSize,
        },
        maxPages,
      );
    },

    async getConversation(conversationId) {
      if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
        throw new Error("getConversation requires a non-empty conversationId");
      }
      const res = await postJson({
        service: CONVERSATION_SERVICE,
        method: "GetConversation",
        body: { conversationId: conversationId.trim() },
        csrfHeader: "x-antigravity-csrf-token",
        connectProtocol: true,
      });
      return unwrapConversation(res);
    },

    async archiveConversation(conversationId) {
      if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
        throw new Error("archiveConversation requires a non-empty conversationId");
      }
      const res = await postJson({
        service: CONVERSATION_SERVICE,
        method: "UpdateConversation",
        body: {
          conversationId: conversationId.trim(),
          annotations: { archived: true },
        },
        csrfHeader: "x-antigravity-csrf-token",
        connectProtocol: true,
      });
      return unwrapConversation(res);
    },

    async unarchiveConversation(conversationId) {
      if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
        throw new Error("unarchiveConversation requires a non-empty conversationId");
      }
      const res = await postJson({
        service: CONVERSATION_SERVICE,
        method: "UpdateConversation",
        body: {
          conversationId: conversationId.trim(),
          annotations: { archived: false },
        },
        csrfHeader: "x-antigravity-csrf-token",
        connectProtocol: true,
      });
      return unwrapConversation(res);
    },

    async updateConversationTags(conversationId, tags) {
      if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
        throw new Error("updateConversationTags requires a non-empty conversationId");
      }
      if (!Array.isArray(tags)) {
        throw new Error("updateConversationTags requires an array of tag strings");
      }
      const res = await postJson({
        service: CONVERSATION_SERVICE,
        method: "UpdateConversation",
        body: {
          conversationId: conversationId.trim(),
          annotations: { tags },
        },
        csrfHeader: "x-antigravity-csrf-token",
        connectProtocol: true,
      });
      return unwrapConversation(res);
    },

    async getAllCascadeTrajectories() {
      try {
        const res = await postJson({
          service: LANGUAGE_SERVER_SERVICE,
          method: "GetAllCascadeTrajectories",
          body: {},
          csrfHeader: "x-codeium-csrf-token",
          connectProtocol: false,
        });

        const trajectoriesById = new Map();
        const container = res?.trajectorySummaries ?? res?.trajectories ?? null;

        if (Array.isArray(container)) {
          for (const item of container) {
            const key = item?.cascadeId || item?.conversationId || item?.id;
            if (typeof key === "string" && key.length > 0) {
              trajectoriesById.set(key, item);
            }
          }
        } else if (container && typeof container === "object") {
          for (const [key, summary] of Object.entries(container)) {
            if (typeof key === "string" && key.length > 0 && summary && typeof summary === "object") {
              trajectoriesById.set(key, summary);
            }
          }
        }

        return { ok: true, trajectoriesById };
      } catch (err) {
        return {
          ok: false,
          error: redactSecret(err?.message || String(err), token),
          isTimeout: Boolean(err?.isTimeout),
        };
      }
    },
  };
}
