import { DEFAULT_RULES, OUTSIDE_OF_PROJECT, resolveProjectPolicy } from "./rules.mjs";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const FUTURE_SKEW_TOLERANCE_MS = 5 * 60_000;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const EMPTY_TITLE_RE = /^(untitled conversation|new conversation)$/i;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const REASON_CODES = Object.freeze({
  IDLE_TTL_EXCEEDED: "IDLE_TTL_EXCEEDED",
  MAX_ACTIVE_EXCEEDED: "MAX_ACTIVE_EXCEEDED",
  QUICK_RULE_MATCHED: "QUICK_RULE_MATCHED",
  GRACE_MARK_STALE: "GRACE_MARK_STALE",
  GRACE_EXPIRED_ARCHIVE: "GRACE_EXPIRED_ARCHIVE",
  GRACE_CLEARED_ACTIVE: "GRACE_CLEARED_ACTIVE",
  ALREADY_ARCHIVED: "ALREADY_ARCHIVED",
  SUBAGENT_CHILD: "SUBAGENT_CHILD",
  QUARANTINED_ORPHAN: "QUARANTINED_ORPHAN",
  CURRENT_CONVERSATION: "CURRENT_CONVERSATION",
  RUN_STATE_NOT_IDLE: "RUN_STATE_NOT_IDLE",
  TRAJECTORY_NOT_IDLE: "TRAJECTORY_NOT_IDLE",
  RUNNING_SUBAGENTS: "RUNNING_SUBAGENTS",
  ACTIVE_BACKGROUND_TASKS: "ACTIVE_BACKGROUND_TASKS",
  EXEMPT_PINNED: "EXEMPT_PINNED",
  EXEMPT_STARRED: "EXEMPT_STARRED",
  EXEMPT_GROUPED: "EXEMPT_GROUPED",
  EXEMPT_UNREAD: "EXEMPT_UNREAD",
  EXEMPT_TAG: "EXEMPT_TAG",
  EXEMPT_TITLE_PATTERN: "EXEMPT_TITLE_PATTERN",
  EXEMPT_CONVERSATION_ID: "EXEMPT_CONVERSATION_ID",
  EXEMPT_PROJECT_ID: "EXEMPT_PROJECT_ID",
  PROJECT_RULE_DISABLED: "PROJECT_RULE_DISABLED",
  UNARCHIVE_PERMANENT_HOLD: "UNARCHIVE_PERMANENT_HOLD",
  UNARCHIVE_COOLDOWN: "UNARCHIVE_COOLDOWN",
  INVALID_TIMESTAMP: "INVALID_TIMESTAMP",
  FUTURE_TIMESTAMP_SKEW: "FUTURE_TIMESTAMP_SKEW",
  FILTER_NOT_MATCHED: "FILTER_NOT_MATCHED",
  KEEP_RECENT_FLOOR: "KEEP_RECENT_FLOOR",
  BELOW_THRESHOLD: "BELOW_THRESHOLD",
  GRACE_PENDING: "GRACE_PENDING",
  BLAST_RADIUS_CAPPED: "BLAST_RADIUS_CAPPED",
  CIRCUIT_BREAKER_TRIPPED: "CIRCUIT_BREAKER_TRIPPED",
});

function parseTimestampMs(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!RFC3339_RE.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function getTrajectory(trajectoriesById, id) {
  if (!trajectoriesById) return null;
  if (trajectoriesById instanceof Map) {
    return trajectoriesById.get(id) ?? null;
  }
  if (typeof trajectoriesById === "object") {
    return Object.prototype.hasOwnProperty.call(trajectoriesById, id)
      ? trajectoriesById[id]
      : null;
  }
  return null;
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

function getCachedProjectWorkspaces(knownProjectWorkspaces, projectId) {
  if (
    !knownProjectWorkspaces ||
    typeof knownProjectWorkspaces !== "object" ||
    Array.isArray(knownProjectWorkspaces) ||
    typeof projectId !== "string" ||
    projectId.length === 0 ||
    projectId === OUTSIDE_OF_PROJECT ||
    FORBIDDEN_OBJECT_KEYS.has(projectId) ||
    !Object.prototype.hasOwnProperty.call(knownProjectWorkspaces, projectId)
  ) {
    return [];
  }
  const raw = knownProjectWorkspaces[projectId];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => typeof item === "string" && item.trim().length > 0);
}

function formatRemainingDays(remainingMs) {
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs)) return null;
  if (remainingMs <= 0) return 0;
  return Math.max(0.0001, Number((remainingMs / MS_PER_DAY).toFixed(4)));
}

function compilePatterns(patterns) {
  const compiled = [];
  if (!Array.isArray(patterns)) return compiled;
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length === 0) continue;
    try {
      compiled.push({ pattern, re: new RegExp(pattern, "i") });
    } catch {
      // Malformed regex should already be blocked by validateRules; ignore defensively here.
    }
  }
  return compiled;
}

function normalizeTagList(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const tag of tags) {
    if (typeof tag === "string" && tag.trim().length > 0) {
      out.push(tag.trim());
    }
  }
  return out;
}

function compareStringAsc(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function addTagIfMissing(tags, tagToAdd) {
  const lower = tagToAdd.toLowerCase();
  if (tags.some((t) => t.toLowerCase() === lower)) {
    return [...tags];
  }
  return [...tags, tagToAdd];
}

function removeTagCaseInsensitive(tags, tagToRemove) {
  const lower = tagToRemove.toLowerCase();
  return tags.filter((t) => t.toLowerCase() !== lower);
}

function makeBaseItem({
  id,
  title,
  projectId,
  matchedScope = null,
  updateTime = null,
  activityMs = null,
  nowMs,
  rankInProject = null,
  rankInBucket = null,
  keepRecent = null,
  idleDaysThreshold = null,
  remainingDays = null,
  lifespanMinutes = null,
  trajectoryLoaded = false,
}) {
  const hasActivity = typeof activityMs === "number" && Number.isFinite(activityMs);
  return {
    id,
    title,
    projectId,
    matchedScope,
    updateTime,
    activityTime: hasActivity ? new Date(activityMs).toISOString() : null,
    activityMs: hasActivity ? activityMs : null,
    ageDays: hasActivity ? Number(((nowMs - activityMs) / MS_PER_DAY).toFixed(4)) : null,
    lifespanMinutes,
    trajectoryLoaded: Boolean(trajectoryLoaded),
    rankInProject,
    rankInBucket,
    keepRecent,
    idleDaysThreshold,
    remainingDays,
  };
}

function compileQuickRules(rawQuickRules, defaultStaleTag) {
  if (!Array.isArray(rawQuickRules)) return [];
  const compiled = [];
  for (const rule of rawQuickRules) {
    if (!rule || typeof rule !== "object" || rule.enabled === false) continue;
    const name = typeof rule.name === "string" ? rule.name.trim() : "";
    const match = rule.match && typeof rule.match === "object" ? rule.match : null;
    if (!name || !match) continue;

    const projectIds = normalizeTagList(match.projectIds);
    const projectIdSet = projectIds.length > 0 ? new Set(projectIds) : null;
    const tagsLower = normalizeTagList(match.tags).map((t) => t.toLowerCase());
    const tagSetLower = tagsLower.length > 0 ? new Set(tagsLower) : null;
    const titleRegexes = compilePatterns(match.titlePatterns);
    const emptyTitle = match.emptyTitle === true;
    const hasMaxSteps =
      typeof match.maxSteps === "number" && Number.isInteger(match.maxSteps) && match.maxSteps >= 0;
    const maxSteps = hasMaxSteps ? match.maxSteps : undefined;
    const hasMaxLifespanMinutes =
      typeof match.maxLifespanMinutes === "number" &&
      Number.isFinite(match.maxLifespanMinutes) &&
      match.maxLifespanMinutes > 0;
    const maxLifespanMinutes = hasMaxLifespanMinutes ? match.maxLifespanMinutes : undefined;

    const hasActiveCriteria =
      hasMaxSteps ||
      hasMaxLifespanMinutes ||
      emptyTitle ||
      projectIdSet !== null ||
      tagSetLower !== null ||
      titleRegexes.length > 0;
    if (!hasActiveCriteria) continue;

    const idleHours =
      typeof rule.idleHours === "number" && Number.isFinite(rule.idleHours) && rule.idleHours > 0
        ? rule.idleHours
        : null;
    const idleDays =
      typeof rule.idleDays === "number" && Number.isFinite(rule.idleDays) && rule.idleDays > 0
        ? rule.idleDays
        : null;
    const thresholdMs =
      idleHours !== null
        ? idleHours * MS_PER_HOUR
        : idleDays !== null
          ? idleDays * MS_PER_DAY
          : null;
    if (thresholdMs === null) continue;

    compiled.push({
      name,
      matchedScope: `quickRule:${name}`,
      projectIdSet,
      tagSetLower,
      titleRegexes,
      emptyTitle,
      maxSteps,
      maxLifespanMinutes,
      idleHours,
      idleDays,
      thresholdMs,
      keepRecent:
        typeof rule.keepRecent === "number" && Number.isInteger(rule.keepRecent) && rule.keepRecent >= 0
          ? rule.keepRecent
          : 0,
      graceDays:
        typeof rule.graceDays === "number" && Number.isFinite(rule.graceDays) && rule.graceDays >= 0
          ? rule.graceDays
          : 0,
      staleTag:
        typeof rule.staleTag === "string" && rule.staleTag.trim().length > 0
          ? rule.staleTag.trim()
          : defaultStaleTag,
    });
  }
  return compiled;
}

function matchesQuickRule(
  compiledRule,
  { projectId, allTagsLower, title, summary, trajectory, convState, lifespanMs },
) {
  if (compiledRule.projectIdSet && !compiledRule.projectIdSet.has(projectId)) {
    return false;
  }

  if (compiledRule.tagSetLower) {
    let tagMatched = false;
    for (const tag of allTagsLower) {
      if (compiledRule.tagSetLower.has(tag)) {
        tagMatched = true;
        break;
      }
    }
    if (!tagMatched) return false;
  }

  if (compiledRule.titleRegexes.length > 0) {
    const titleMatched = compiledRule.titleRegexes.some(
      ({ re }) => re.test(title) || re.test(summary),
    );
    if (!titleMatched) return false;
  }

  if (compiledRule.emptyTitle) {
    const trimmedTitle = title.trim();
    const isEmptyTitle = trimmedTitle === "" || EMPTY_TITLE_RE.test(trimmedTitle);
    if (!isEmptyTitle || summary.trim() !== "") {
      return false;
    }
  }

  if (compiledRule.maxSteps !== undefined) {
    const rawStepCount = trajectory?.stepCount ?? convState?.stepCount;
    if (
      typeof rawStepCount !== "number" ||
      !Number.isInteger(rawStepCount) ||
      rawStepCount < 0 ||
      rawStepCount > compiledRule.maxSteps
    ) {
      return false;
    }
  }

  if (compiledRule.maxLifespanMinutes !== undefined) {
    if (
      typeof lifespanMs !== "number" ||
      !Number.isFinite(lifespanMs) ||
      lifespanMs < 0 ||
      lifespanMs > compiledRule.maxLifespanMinutes * MS_PER_MINUTE
    ) {
      return false;
    }
  }

  return true;
}

export function evaluatePlan({
  conversations = [],
  trajectoriesById = new Map(),
  rules,
  state = {},
  nowMs = Date.now(),
  runtimeContext = {},
}) {
  if (!rules || typeof rules !== "object") {
    throw new Error("evaluatePlan requires a valid rules object");
  }
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new Error("evaluatePlan requires a finite nowMs timestamp");
  }

  const nowIso = new Date(nowMs).toISOString();
  const exemptions = rules.exemptions ?? DEFAULT_RULES.exemptions;
  const unarchiveProtection = rules.unarchiveProtection ?? DEFAULT_RULES.unarchiveProtection;
  const safety = rules.safety ?? DEFAULT_RULES.safety;

  const archivedByPlugin =
    state?.archivedByPlugin && typeof state.archivedByPlugin === "object"
      ? state.archivedByPlugin
      : {};
  const unarchivedWatermarks =
    state?.unarchivedWatermarks && typeof state.unarchivedWatermarks === "object"
      ? state.unarchivedWatermarks
      : {};
  const staleMarks =
    state?.staleMarks && typeof state.staleMarks === "object" ? state.staleMarks : {};
  const quarantinedIds =
    state?.quarantinedIds && typeof state.quarantinedIds === "object"
      ? state.quarantinedIds
      : {};
  const knownProjectWorkspaces =
    state?.knownProjectWorkspaces && typeof state.knownProjectWorkspaces === "object"
      ? state.knownProjectWorkspaces
      : {};

  const currentConversationId =
    typeof runtimeContext?.currentConversationId === "string" &&
    runtimeContext.currentConversationId.trim().length > 0
      ? runtimeContext.currentConversationId.trim()
      : null;
  const rootConversationId =
    typeof runtimeContext?.rootConversationId === "string" &&
    runtimeContext.rootConversationId.trim().length > 0
      ? runtimeContext.rootConversationId.trim()
      : null;
  const force = runtimeContext?.force === true;

  const exemptTagsLower = new Set(normalizeTagList(exemptions.tags).map((t) => t.toLowerCase()));
  const exemptTitleRegexes = compilePatterns(exemptions.titlePatterns);
  const exemptConversationIds = new Set(normalizeTagList(exemptions.conversationIds));
  const exemptProjectIds = new Set(normalizeTagList(exemptions.projectIds));

  const defaultStaleTag =
    typeof rules.defaults?.staleTag === "string" && rules.defaults.staleTag.trim().length > 0
      ? rules.defaults.staleTag.trim()
      : DEFAULT_RULES.defaults.staleTag;
  const compiledQuickRules = compileQuickRules(rules.quickRules, defaultStaleTag);

  const skipped = [];
  const detectedUnarchives = [];
  const toMarkStale = [];
  const toUnmarkStale = [];
  const buckets = new Map();
  const quickRuleBuckets = new Map();

  let totalScanned = 0;
  let activeRootCount = 0;

  for (const conv of conversations) {
    if (!conv || typeof conv.id !== "string" || conv.id.trim().length === 0) {
      continue;
    }
    totalScanned += 1;

    const id = conv.id;
    const annotations = conv.annotations && typeof conv.annotations === "object" ? conv.annotations : {};
    const metadata = conv.metadata && typeof conv.metadata === "object" ? conv.metadata : {};
    const convState = conv.state && typeof conv.state === "object" ? conv.state : {};

    const isArchived = annotations.archived === true;
    const isPinned = annotations.pinned === true;
    const isStarred = annotations.starred === true;
    const isGrouped =
      typeof annotations.conversationGroupId === "string" &&
      annotations.conversationGroupId.trim().length > 0;
    const parentConversationId =
      typeof metadata.parentConversationId === "string" ? metadata.parentConversationId.trim() : "";
    const projectId =
      typeof metadata.projectId === "string" && metadata.projectId.trim().length > 0
        ? metadata.projectId.trim()
        : OUTSIDE_OF_PROJECT;
    const title = typeof annotations.title === "string" ? annotations.title : "";
    const summary = typeof convState.summary === "string" ? convState.summary : "";
    const createTime = typeof metadata.createTime === "string" ? metadata.createTime : null;
    const updateTime = typeof convState.updateTime === "string" ? convState.updateTime : null;
    const createMs = parseTimestampMs(createTime);
    const rawUpdateMs = parseTimestampMs(updateTime);
    const lifespanMs =
      createMs !== null && rawUpdateMs !== null && rawUpdateMs >= createMs
        ? rawUpdateMs - createMs
        : null;
    const lifespanMinutes =
      lifespanMs !== null ? Number((lifespanMs / MS_PER_MINUTE).toFixed(2)) : null;

    const trajectory = getTrajectory(trajectoriesById, id);
    const trajectoryLoaded = Boolean(trajectory);

    const annotationTags = normalizeTagList(annotations.tags);
    const metadataTags = normalizeTagList(metadata.tags);
    const allTagsLower = new Set(
      [...annotationTags, ...metadataTags].map((t) => t.toLowerCase()),
    );

    const baseInfo = () =>
      makeBaseItem({
        id,
        title,
        projectId,
        updateTime,
        nowMs,
        lifespanMinutes,
        trajectoryLoaded,
      });

    // 1. Skip already archived & subagent child conversations.
    if (isArchived) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.ALREADY_ARCHIVED,
        reason: "Conversation is already archived",
      });
      continue;
    }

    if (parentConversationId.length > 0) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.SUBAGENT_CHILD,
        reason: `Child/subagent conversation of ${parentConversationId}`,
      });
      continue;
    }

    activeRootCount += 1;

    // 1b. Quarantine guard (P0-1): skip active quarantined orphans without emitting detectedUnarchives.
    const quarantineEntry = Object.prototype.hasOwnProperty.call(quarantinedIds, id)
      ? quarantinedIds[id]
      : null;
    if (quarantineEntry && typeof quarantineEntry === "object") {
      const expiresAtMs = parseTimestampMs(quarantineEntry.expiresAt);
      if (expiresAtMs !== null && nowMs < expiresAtMs) {
        const qReason =
          typeof quarantineEntry.reason === "string" && quarantineEntry.reason.trim().length > 0
            ? quarantineEntry.reason.trim()
            : "quarantined_orphan";
        const detail = `Quarantined until ${quarantineEntry.expiresAt} (${qReason})`;
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.QUARANTINED_ORPHAN,
          reason: detail,
          reasonDetail: detail,
          quarantineReason: qReason,
          expiresAt: quarantineEntry.expiresAt,
        });
        continue;
      }
    }

    let workspaceUris = extractWorkspaceUris(trajectory, conv);
    if (workspaceUris.length === 0 && projectId !== OUTSIDE_OF_PROJECT) {
      workspaceUris = getCachedProjectWorkspaces(knownProjectWorkspaces, projectId);
    }

    // 2. Detect user unarchive of previously plugin-archived conversations.
    const archivedRecord = Object.prototype.hasOwnProperty.call(archivedByPlugin, id)
      ? archivedByPlugin[id]
      : null;
    const existingWatermark = Object.prototype.hasOwnProperty.call(unarchivedWatermarks, id)
      ? unarchivedWatermarks[id]
      : null;

    const archivedAtMs = parseTimestampMs(archivedRecord?.archivedAt);
    const existingUnarchivedMs = parseTimestampMs(existingWatermark?.unarchivedAt);

    let justDetectedUnarchive = false;
    if (archivedRecord) {
      const alreadyRecorded =
        existingWatermark !== null &&
        (archivedAtMs === null ||
          (existingUnarchivedMs !== null && existingUnarchivedMs >= archivedAtMs));

      if (!alreadyRecorded) {
        justDetectedUnarchive = true;
        detectedUnarchives.push({
          id,
          title,
          projectId,
          unarchivedAt: nowIso,
          previousArchivedAt: archivedRecord.archivedAt ?? null,
          reason: "detected_user_unarchive",
        });
      }
    }

    // 3. Explicit Deny / Legal Hold layer (highest precedence).
    if (id === currentConversationId || id === rootConversationId) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.CURRENT_CONVERSATION,
        reason: "Active current or root conversation",
      });
      continue;
    }

    if (convState.runState !== "RUN_STATE_IDLE") {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.RUN_STATE_NOT_IDLE,
        reason: `Run state is ${String(convState.runState ?? "UNKNOWN")} (fail-closed)`,
      });
      continue;
    }

    if (trajectory && typeof trajectory === "object") {
      if (
        typeof trajectory.status === "string" &&
        trajectory.status.length > 0 &&
        trajectory.status !== "CASCADE_RUN_STATUS_IDLE"
      ) {
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.TRAJECTORY_NOT_IDLE,
          reason: `Trajectory status is ${trajectory.status}`,
        });
        continue;
      }

      if (trajectory.hasRunningSubagents === true) {
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.RUNNING_SUBAGENTS,
          reason: "Trajectory reports running subagents",
        });
        continue;
      }

      const bgCount = Number(trajectory.backgroundTaskCount ?? 0);
      if (Number.isFinite(bgCount) && bgCount > 0) {
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.ACTIVE_BACKGROUND_TASKS,
          reason: `Trajectory reports ${bgCount} active background task(s)`,
        });
        continue;
      }

      if (trajectory.notFullyIdle === true) {
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.TRAJECTORY_NOT_IDLE,
          reason: "Trajectory reports notFullyIdle=true",
        });
        continue;
      }
    }

    if (exemptions.pinned === true && isPinned) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_PINNED,
        reason: "Pinned conversation is exempt",
      });
      continue;
    }

    if (exemptions.starred === true && isStarred) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_STARRED,
        reason: "Starred conversation is exempt",
      });
      continue;
    }

    if (exemptions.grouped === true && isGrouped) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_GROUPED,
        reason: "Grouped conversation is exempt",
      });
      continue;
    }

    if (exemptConversationIds.has(id)) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_CONVERSATION_ID,
        reason: "Conversation ID is explicitly exempt",
      });
      continue;
    }

    if (exemptProjectIds.has(projectId)) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_PROJECT_ID,
        reason: `Project "${projectId}" is explicitly exempt`,
      });
      continue;
    }

    let matchedExemptTag = null;
    for (const tag of allTagsLower) {
      if (exemptTagsLower.has(tag)) {
        matchedExemptTag = tag;
        break;
      }
    }
    if (matchedExemptTag !== null) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_TAG,
        reason: `Matched exempt tag "${matchedExemptTag}"`,
      });
      continue;
    }

    let matchedExemptPattern = null;
    for (const { pattern, re } of exemptTitleRegexes) {
      if (re.test(title) || re.test(summary)) {
        matchedExemptPattern = pattern;
        break;
      }
    }
    if (matchedExemptPattern !== null) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.EXEMPT_TITLE_PATTERN,
        reason: `Matched exempt title pattern /${matchedExemptPattern}/`,
      });
      continue;
    }

    // Opt-in unread protection (P2-9): skip when lastUserViewTime < updateTime.
    if (exemptions.unread === true) {
      const viewMs = parseTimestampMs(trajectory?.annotations?.lastUserViewTime);
      const convUpdateMs = parseTimestampMs(updateTime);
      if (viewMs !== null && convUpdateMs !== null && viewMs < convUpdateMs) {
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.EXEMPT_UNREAD,
          reason: "Conversation has unread updates (lastUserViewTime < updateTime)",
        });
        continue;
      }
    }

    // Unarchive protection (permanent hold or cooldown).
    const hasUnarchiveHistory = existingWatermark !== null || justDetectedUnarchive;
    const explicitPermanent = existingWatermark?.permanent === true;
    const protectionMode = unarchiveProtection.mode ?? DEFAULT_RULES.unarchiveProtection.mode;
    const cooldownDays = unarchiveProtection.cooldownDays ?? DEFAULT_RULES.unarchiveProtection.cooldownDays;

    if (explicitPermanent || (protectionMode === "permanent" && hasUnarchiveHistory)) {
      skipped.push({
        ...baseInfo(),
        reasonCode: REASON_CODES.UNARCHIVE_PERMANENT_HOLD,
        reason: "Protected permanently after unarchive",
      });
      continue;
    }

    if (protectionMode === "cooldown") {
      const trajArchivalMs = parseTimestampMs(trajectory?.annotations?.archivalStatusTimestamp);
      let effectiveUnarchivedMs = null;

      if (justDetectedUnarchive) {
        effectiveUnarchivedMs = nowMs;
      }
      if (
        existingUnarchivedMs !== null &&
        (effectiveUnarchivedMs === null || existingUnarchivedMs > effectiveUnarchivedMs)
      ) {
        effectiveUnarchivedMs = existingUnarchivedMs;
      }
      if (
        trajArchivalMs !== null &&
        trajArchivalMs <= nowMs + FUTURE_SKEW_TOLERANCE_MS &&
        (effectiveUnarchivedMs === null || trajArchivalMs > effectiveUnarchivedMs)
      ) {
        effectiveUnarchivedMs = trajArchivalMs;
      }

      if (
        effectiveUnarchivedMs !== null &&
        effectiveUnarchivedMs + cooldownDays * MS_PER_DAY > nowMs
      ) {
        skipped.push({
          ...baseInfo(),
          reasonCode: REASON_CODES.UNARCHIVE_COOLDOWN,
          reason: `Within ${cooldownDays}-day unarchive cooldown window`,
        });
        continue;
      }
    }

    // 4. Resolve policy and validate timestamps / activity clock.
    const policy = resolveProjectPolicy(rules, projectId, workspaceUris);

    const updateMs = rawUpdateMs;
    if (updateMs === null) {
      skipped.push({
        ...makeBaseItem({
          id,
          title,
          projectId,
          matchedScope: policy.matchedScope,
          updateTime,
          nowMs,
          lifespanMinutes,
          trajectoryLoaded,
        }),
        reasonCode: REASON_CODES.INVALID_TIMESTAMP,
        reason: "Missing or invalid state.updateTime timestamp",
      });
      continue;
    }

    let activityMs = updateMs;
    if (policy.activityClock === "max_update_or_view") {
      const viewMs = parseTimestampMs(trajectory?.annotations?.lastUserViewTime);
      if (viewMs !== null && viewMs > activityMs) {
        activityMs = viewMs;
      }
    }

    if (activityMs > nowMs + FUTURE_SKEW_TOLERANCE_MS) {
      skipped.push({
        ...makeBaseItem({
          id,
          title,
          projectId,
          matchedScope: policy.matchedScope,
          updateTime,
          activityMs,
          nowMs,
          lifespanMinutes,
          trajectoryLoaded,
        }),
        reasonCode: REASON_CODES.FUTURE_TIMESTAMP_SKEW,
        reason: "Activity timestamp exceeds future clock skew tolerance",
      });
      continue;
    }

    // 4a. Project enablement guard (MUST run before quickRules to prevent Rule Shadowing #6).
    if (policy.enabled === false) {
      skipped.push({
        ...makeBaseItem({
          id,
          title,
          projectId,
          matchedScope: policy.matchedScope,
          updateTime,
          activityMs,
          nowMs,
          lifespanMinutes,
          trajectoryLoaded,
        }),
        reasonCode: REASON_CODES.PROJECT_RULE_DISABLED,
        reason: `Auto-archive disabled for scope "${policy.matchedScope}"`,
      });
      continue;
    }

    // 4b. Fast-lane quickRules evaluation (P1-3): first matching enabled rule wins.
    let matchedQuickRule = null;
    for (const qRule of compiledQuickRules) {
      if (
        matchesQuickRule(qRule, {
          projectId,
          allTagsLower,
          title,
          summary,
          trajectory,
          convState,
          lifespanMs,
        })
      ) {
        matchedQuickRule = qRule;
        break;
      }
    }
    if (matchedQuickRule !== null) {
      if (!quickRuleBuckets.has(matchedQuickRule.name)) {
        quickRuleBuckets.set(matchedQuickRule.name, { rule: matchedQuickRule, items: [] });
      }
      quickRuleBuckets.get(matchedQuickRule.name).items.push({
        id,
        title,
        projectId,
        updateTime,
        activityMs,
        lifespanMinutes,
        trajectoryLoaded,
        annotationTags,
        allTagsLower,
      });
      continue;
    }

    // 5. Project inclusion filters.
    if (policy.includeTags.length > 0) {
      const includeLower = new Set(policy.includeTags.map((t) => t.toLowerCase()));
      const matchedTag = Array.from(allTagsLower).some((t) => includeLower.has(t));
      if (!matchedTag) {
        skipped.push({
          ...makeBaseItem({
            id,
            title,
            projectId,
            matchedScope: policy.matchedScope,
            updateTime,
            activityMs,
            nowMs,
            lifespanMinutes,
            trajectoryLoaded,
          }),
          reasonCode: REASON_CODES.FILTER_NOT_MATCHED,
          reason: `None of includeTags [${policy.includeTags.join(", ")}] matched`,
        });
        continue;
      }
    }

    if (policy.titlePatterns.length > 0) {
      const includeRegexes = compilePatterns(policy.titlePatterns);
      const matchedTitle = includeRegexes.some(({ re }) => re.test(title) || re.test(summary));
      if (!matchedTitle) {
        skipped.push({
          ...makeBaseItem({
            id,
            title,
            projectId,
            matchedScope: policy.matchedScope,
            updateTime,
            activityMs,
            nowMs,
            lifespanMinutes,
            trajectoryLoaded,
          }),
          reasonCode: REASON_CODES.FILTER_NOT_MATCHED,
          reason: "Title/summary did not match any configured titlePatterns",
        });
        continue;
      }
    }

    // Eligible for per-project bucketed ranking.
    if (!buckets.has(projectId)) {
      buckets.set(projectId, []);
    }
    buckets.get(projectId).push({
      id,
      title,
      projectId,
      updateTime,
      activityMs,
      lifespanMinutes,
      trajectoryLoaded,
      annotationTags,
      allTagsLower,
      policy,
    });
  }

  // 6. Bucket evaluation: deterministic sort DESC by activityMs, tie-break ASC by id.
  const archiveCandidates = [];

  // 6a. QuickRule fast-lane buckets (evaluated in declared order).
  for (const qRule of compiledQuickRules) {
    const bucket = quickRuleBuckets.get(qRule.name);
    if (!bucket || bucket.items.length === 0) continue;
    const { items } = bucket;
    items.sort((a, b) => b.activityMs - a.activityMs || compareStringAsc(a.id, b.id));

    const staleTagLower = qRule.staleTag.toLowerCase();
    const qIdleDaysThreshold = Number((qRule.thresholdMs / MS_PER_DAY).toFixed(4));
    for (let rank = 0; rank < items.length; rank++) {
      const item = items[rank];
      const hasStaleTag = item.annotationTags.some((t) => t.toLowerCase() === staleTagLower);
      const base = {
        ...makeBaseItem({
          id: item.id,
          title: item.title,
          projectId: item.projectId,
          matchedScope: qRule.matchedScope,
          updateTime: item.updateTime,
          activityMs: item.activityMs,
          nowMs,
          rankInProject: rank,
          rankInBucket: rank + 1,
          keepRecent: qRule.keepRecent,
          idleDaysThreshold: qIdleDaysThreshold,
          remainingDays: null,
          lifespanMinutes: item.lifespanMinutes,
          trajectoryLoaded: item.trajectoryLoaded,
        }),
        quickRuleName: qRule.name,
      };

      if (rank < qRule.keepRecent) {
        skipped.push({
          ...base,
          remainingDays: null,
          reasonCode: REASON_CODES.KEEP_RECENT_FLOOR,
          reason: `Protected by quickRule "${qRule.name}" keepRecent floor (rank ${rank + 1}/${qRule.keepRecent})`,
        });
        if (hasStaleTag) {
          toUnmarkStale.push({
            ...base,
            remainingDays: null,
            reasonCode: REASON_CODES.GRACE_CLEARED_ACTIVE,
            reason: `Conversation returned within quickRule "${qRule.name}" keepRecent floor; clearing stale tag "${qRule.staleTag}"`,
            staleTag: qRule.staleTag,
            currentTags: [...item.annotationTags],
            nextTags: removeTagCaseInsensitive(item.annotationTags, qRule.staleTag),
          });
        }
        continue;
      }

      const ageMs = nowMs - item.activityMs;
      if (ageMs < qRule.thresholdMs) {
        const remainingMs = Math.max(0, qRule.thresholdMs - ageMs) + qRule.graceDays * MS_PER_DAY;
        const remainingDays = formatRemainingDays(remainingMs);
        skipped.push({
          ...base,
          remainingDays,
          reasonCode: REASON_CODES.BELOW_THRESHOLD,
          reason: `Below quickRule "${qRule.name}" idle threshold`,
        });
        if (hasStaleTag) {
          toUnmarkStale.push({
            ...base,
            remainingDays,
            reasonCode: REASON_CODES.GRACE_CLEARED_ACTIVE,
            reason: `Conversation activity reset below quickRule "${qRule.name}" threshold; clearing stale tag "${qRule.staleTag}"`,
            staleTag: qRule.staleTag,
            currentTags: [...item.annotationTags],
            nextTags: removeTagCaseInsensitive(item.annotationTags, qRule.staleTag),
          });
        }
        continue;
      }

      const matchedConditions = [qRule.idleHours !== null ? "idleHours" : "idleDays"];

      if (qRule.graceDays > 0) {
        const mark = Object.prototype.hasOwnProperty.call(staleMarks, item.id)
          ? staleMarks[item.id]
          : null;
        const markedAtMs = parseTimestampMs(mark?.markedAt);

        if (markedAtMs === null || item.activityMs > markedAtMs) {
          toMarkStale.push({
            ...base,
            remainingDays: formatRemainingDays(qRule.graceDays * MS_PER_DAY),
            reasonCode: REASON_CODES.GRACE_MARK_STALE,
            reason: `Quick rule "${qRule.name}" matched; marking stale for ${qRule.graceDays}-day grace period`,
            matchedConditions,
            staleTag: qRule.staleTag,
            currentTags: [...item.annotationTags],
            nextTags: addTagIfMissing(item.annotationTags, qRule.staleTag),
          });
          continue;
        }

        if (nowMs - markedAtMs < qRule.graceDays * MS_PER_DAY) {
          const graceRemainingMs = Math.max(0, qRule.graceDays * MS_PER_DAY - (nowMs - markedAtMs));
          skipped.push({
            ...base,
            remainingDays: formatRemainingDays(graceRemainingMs),
            reasonCode: REASON_CODES.GRACE_PENDING,
            reason: `Quick rule "${qRule.name}" stale mark active since ${mark.markedAt}; waiting for ${qRule.graceDays}-day grace period`,
            staleTag: qRule.staleTag,
            markedAt: mark.markedAt,
          });
          continue;
        }

        archiveCandidates.push({
          ...base,
          remainingDays: 0,
          reasonCode: REASON_CODES.QUICK_RULE_MATCHED,
          reason: `Quick rule "${qRule.name}" grace period (${qRule.graceDays}d) expired since ${mark.markedAt}`,
          matchedConditions,
          staleTag: qRule.staleTag,
          markedAt: mark.markedAt,
        });
        continue;
      }

      const reason =
        qRule.idleHours !== null
          ? `Quick rule "${qRule.name}" matched (idle ${(ageMs / MS_PER_HOUR).toFixed(1)}h >= ${qRule.idleHours}h)`
          : `Quick rule "${qRule.name}" matched (idle ${base.ageDays}d >= ${qRule.idleDays}d)`;

      archiveCandidates.push({
        ...base,
        remainingDays: 0,
        reasonCode: REASON_CODES.QUICK_RULE_MATCHED,
        reason,
        matchedConditions,
      });
    }
  }

  // 6b. Per-project default buckets.
  const sortedBucketKeys = Array.from(buckets.keys()).sort(compareStringAsc);
  for (const bucketKey of sortedBucketKeys) {
    const items = buckets.get(bucketKey);
    items.sort((a, b) => b.activityMs - a.activityMs || compareStringAsc(a.id, b.id));

    for (let rank = 0; rank < items.length; rank++) {
      const item = items[rank];
      const { policy } = item;
      const staleTagLower = policy.staleTag.toLowerCase();
      const hasStaleTag = item.annotationTags.some((t) => t.toLowerCase() === staleTagLower);

      const base = makeBaseItem({
        id: item.id,
        title: item.title,
        projectId: item.projectId,
        matchedScope: policy.matchedScope,
        updateTime: item.updateTime,
        activityMs: item.activityMs,
        nowMs,
        rankInProject: rank,
        rankInBucket: rank + 1,
        keepRecent: policy.keepRecent,
        idleDaysThreshold: policy.idleDays,
        remainingDays: null,
        lifespanMinutes: item.lifespanMinutes,
        trajectoryLoaded: item.trajectoryLoaded,
      });

      // Keep-recent protection floor.
      if (rank < policy.keepRecent) {
        skipped.push({
          ...base,
          remainingDays: null,
          reasonCode: REASON_CODES.KEEP_RECENT_FLOOR,
          reason: `Protected by keepRecent floor (rank ${rank + 1}/${policy.keepRecent})`,
        });
        if (hasStaleTag) {
          toUnmarkStale.push({
            ...base,
            remainingDays: null,
            reasonCode: REASON_CODES.GRACE_CLEARED_ACTIVE,
            reason: `Conversation returned within keepRecent floor; clearing stale tag "${policy.staleTag}"`,
            staleTag: policy.staleTag,
            currentTags: [...item.annotationTags],
            nextTags: removeTagCaseInsensitive(item.annotationTags, policy.staleTag),
          });
        }
        continue;
      }

      const ageMs = nowMs - item.activityMs;
      const idleMatched = policy.idleDays !== null && ageMs >= policy.idleDays * MS_PER_DAY;
      const maxActiveMatched = policy.maxActive !== null && rank >= policy.maxActive;

      if (!idleMatched && !maxActiveMatched) {
        const remainingDays =
          policy.idleDays !== null
            ? formatRemainingDays(
                Math.max(0, policy.idleDays * MS_PER_DAY - ageMs) + policy.graceDays * MS_PER_DAY,
              )
            : null;
        skipped.push({
          ...base,
          remainingDays,
          reasonCode: REASON_CODES.BELOW_THRESHOLD,
          reason: "Below idleDays and maxActive thresholds",
        });
        if (hasStaleTag) {
          toUnmarkStale.push({
            ...base,
            remainingDays,
            reasonCode: REASON_CODES.GRACE_CLEARED_ACTIVE,
            reason: `Conversation activity reset below threshold; clearing stale tag "${policy.staleTag}"`,
            staleTag: policy.staleTag,
            currentTags: [...item.annotationTags],
            nextTags: removeTagCaseInsensitive(item.annotationTags, policy.staleTag),
          });
        }
        continue;
      }

      const matchedConditions = [];
      if (idleMatched) matchedConditions.push("idleDays");
      if (maxActiveMatched) matchedConditions.push("maxActive");

      // Optional two-phase grace period.
      if (policy.graceDays > 0) {
        const mark = Object.prototype.hasOwnProperty.call(staleMarks, item.id)
          ? staleMarks[item.id]
          : null;
        const markedAtMs = parseTimestampMs(mark?.markedAt);

        if (markedAtMs === null || item.activityMs > markedAtMs) {
          toMarkStale.push({
            ...base,
            remainingDays: formatRemainingDays(policy.graceDays * MS_PER_DAY),
            reasonCode: REASON_CODES.GRACE_MARK_STALE,
            reason: `Threshold matched (${matchedConditions.join("+")}); marking stale for ${policy.graceDays}-day grace period`,
            matchedConditions,
            staleTag: policy.staleTag,
            currentTags: [...item.annotationTags],
            nextTags: addTagIfMissing(item.annotationTags, policy.staleTag),
          });
          continue;
        }

        if (nowMs - markedAtMs < policy.graceDays * MS_PER_DAY) {
          const graceRemainingMs = Math.max(0, policy.graceDays * MS_PER_DAY - (nowMs - markedAtMs));
          skipped.push({
            ...base,
            remainingDays: formatRemainingDays(graceRemainingMs),
            reasonCode: REASON_CODES.GRACE_PENDING,
            reason: `Stale mark active since ${mark.markedAt}; waiting for ${policy.graceDays}-day grace period`,
            staleTag: policy.staleTag,
            markedAt: mark.markedAt,
          });
          continue;
        }

        archiveCandidates.push({
          ...base,
          remainingDays: 0,
          reasonCode: REASON_CODES.GRACE_EXPIRED_ARCHIVE,
          reason: `Grace period (${policy.graceDays}d) expired since ${mark.markedAt}`,
          matchedConditions,
          staleTag: policy.staleTag,
          markedAt: mark.markedAt,
        });
        continue;
      }

      // Direct soft-archive candidate (graceDays === 0).
      const reasonCode = idleMatched
        ? REASON_CODES.IDLE_TTL_EXCEEDED
        : REASON_CODES.MAX_ACTIVE_EXCEEDED;
      const reason = idleMatched
        ? `Idle ${base.ageDays}d >= ${policy.idleDays}d (${policy.matchedScope})`
        : `Active rank ${rank + 1} > maxActive ${policy.maxActive} (${policy.matchedScope})`;

      archiveCandidates.push({
        ...base,
        remainingDays: 0,
        reasonCode,
        reason,
        matchedConditions,
      });
    }
  }

  // 7. Sort archive candidates ASC by activityMs (oldest first, tie-break ASC by id).
  archiveCandidates.sort(
    (a, b) => a.activityMs - b.activityMs || compareStringAsc(a.id, b.id),
  );

  // 8. Circuit breaker & Blast-Radius Cap.
  const minChats = safety.minChatsForRatioCheck ?? DEFAULT_RULES.safety.minChatsForRatioCheck;
  const maxRatio = safety.maxArchiveRatio ?? DEFAULT_RULES.safety.maxArchiveRatio;
  const maxPerRun = safety.maxArchivePerRun ?? DEFAULT_RULES.safety.maxArchivePerRun;

  let circuitBreakerTripped = false;
  let cappedCount = 0;
  let toArchive = [];

  if (
    !force &&
    archiveCandidates.length > 0 &&
    activeRootCount >= minChats &&
    archiveCandidates.length / activeRootCount > maxRatio + 1e-12
  ) {
    circuitBreakerTripped = true;
    const ratioPct = ((archiveCandidates.length / activeRootCount) * 100).toFixed(1);
    const limitPct = (maxRatio * 100).toFixed(1);
    for (const candidate of archiveCandidates) {
      skipped.push({
        ...candidate,
        originalReasonCode: candidate.reasonCode,
        reasonCode: REASON_CODES.CIRCUIT_BREAKER_TRIPPED,
        reason: `Circuit breaker tripped: ${archiveCandidates.length}/${activeRootCount} (${ratioPct}%) > maxArchiveRatio ${limitPct}%`,
      });
    }
    toArchive = [];
  } else if (!force && archiveCandidates.length > maxPerRun) {
    toArchive = archiveCandidates.slice(0, maxPerRun);
    const overflow = archiveCandidates.slice(maxPerRun);
    cappedCount = overflow.length;
    for (const candidate of overflow) {
      skipped.push({
        ...candidate,
        originalReasonCode: candidate.reasonCode,
        reasonCode: REASON_CODES.BLAST_RADIUS_CAPPED,
        reason: `Capped by maxArchivePerRun=${maxPerRun}`,
      });
    }
  } else {
    toArchive = archiveCandidates;
  }

  return {
    nowIso,
    summary: {
      totalScanned,
      activeRootCount,
      toArchiveCount: toArchive.length,
      toMarkStaleCount: toMarkStale.length,
      toUnmarkStaleCount: toUnmarkStale.length,
      skippedCount: skipped.length,
      cappedCount,
      circuitBreakerTripped,
      detectedUnarchiveCount: detectedUnarchives.length,
    },
    toArchive,
    toMarkStale,
    toUnmarkStale,
    skipped,
    detectedUnarchives,
  };
}
