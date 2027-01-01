export const RULES_SCHEMA_VERSION = 1;
export const OUTSIDE_OF_PROJECT = "outside-of-project";

const VALID_ACTIVITY_CLOCKS = new Set(["update_time", "max_update_or_view"]);
const VALID_UNARCHIVE_MODES = new Set(["cooldown", "permanent", "off"]);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "enabled",
  "dryRun",
  "schedule",
  "defaults",
  "exemptions",
  "unarchiveProtection",
  "safety",
  "projects",
  "quickRules",
]);

const SCHEDULE_KEYS = new Set(["intervalMinutes"]);

const DEFAULTS_KEYS = new Set([
  "idleDays",
  "keepRecent",
  "maxActive",
  "activityClock",
  "graceDays",
  "staleTag",
  "includeTags",
  "titlePatterns",
]);

const EXEMPTIONS_KEYS = new Set([
  "pinned",
  "starred",
  "grouped",
  "unread",
  "tags",
  "titlePatterns",
  "conversationIds",
  "projectIds",
]);

const UNARCHIVE_PROTECTION_KEYS = new Set(["mode", "cooldownDays"]);

const SAFETY_KEYS = new Set([
  "maxArchivePerRun",
  "maxArchiveRatio",
  "minChatsForRatioCheck",
  "requireChildCheck",
  "requireFreshCheck",
  "enrichWithTrajectories",
  "rpcTimeoutMs",
  "timeoutBackoffMultiplier",
  "quarantineDays",
]);

export const PROJECT_OVERRIDE_KEYS = Object.freeze(
  new Set([
    "enabled",
    "idleDays",
    "keepRecent",
    "maxActive",
    "activityClock",
    "graceDays",
    "staleTag",
    "includeTags",
    "titlePatterns",
    "workspacePattern",
  ]),
);

const QUICK_RULE_KEYS = new Set([
  "name",
  "enabled",
  "match",
  "idleHours",
  "idleDays",
  "keepRecent",
  "graceDays",
  "staleTag",
]);

const QUICK_RULE_MATCH_KEYS = new Set([
  "maxSteps",
  "maxLifespanMinutes",
  "emptyTitle",
  "tags",
  "titlePatterns",
  "projectIds",
]);

export const DEFAULT_RULES = Object.freeze({
  schemaVersion: RULES_SCHEMA_VERSION,
  enabled: true,
  dryRun: true,
  schedule: Object.freeze({
    intervalMinutes: 240,
  }),
  defaults: Object.freeze({
    idleDays: 30,
    keepRecent: 5,
    maxActive: null,
    activityClock: "max_update_or_view",
    graceDays: 0,
    staleTag: "auto-archive:stale",
    includeTags: Object.freeze([]),
    titlePatterns: Object.freeze([]),
  }),
  exemptions: Object.freeze({
    pinned: true,
    starred: true,
    grouped: true,
    unread: false,
    tags: Object.freeze(["keep", "no-archive"]),
    titlePatterns: Object.freeze([]),
    conversationIds: Object.freeze([]),
    projectIds: Object.freeze([]),
  }),
  unarchiveProtection: Object.freeze({
    mode: "permanent",
    cooldownDays: 14,
  }),
  safety: Object.freeze({
    maxArchivePerRun: 20,
    maxArchiveRatio: 0.8,
    minChatsForRatioCheck: 5,
    requireChildCheck: true,
    requireFreshCheck: true,
    enrichWithTrajectories: true,
    rpcTimeoutMs: 45000,
    timeoutBackoffMultiplier: 4,
    quarantineDays: 7,
  }),
  projects: Object.freeze({
    [OUTSIDE_OF_PROJECT]: Object.freeze({
      idleDays: 7,
      keepRecent: 3,
    }),
  }),
  quickRules: Object.freeze([]),
});

export function createDefaultRules() {
  return structuredClone(DEFAULT_RULES);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function checkUnknownKeys(obj, allowedKeys, prefix, errors) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowedKeys.has(key)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if ((prefix.startsWith("projects.") || prefix.startsWith("quickRules[")) && key === "exemptions") {
        errors.push(
          `Disallowed key "${path}": overrides and quickRules cannot declare exemptions or weaken global Legal Hold`,
        );
      } else {
        errors.push(`Unknown key "${path}"`);
      }
    }
  }
}

function validateBoolean(value, path, errors) {
  if (typeof value !== "boolean") {
    errors.push(`"${path}" must be a boolean`);
    return undefined;
  }
  return value;
}

function validatePositiveFinite(value, path, errors) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    errors.push(`"${path}" must be a finite number > 0`);
    return undefined;
  }
  return value;
}

function validateNonNegativeFinite(value, path, errors) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    errors.push(`"${path}" must be a finite number >= 0`);
    return undefined;
  }
  return value;
}

function validateNonNegativeInteger(value, path, errors) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    errors.push(`"${path}" must be a non-negative integer`);
    return undefined;
  }
  return value;
}

function validatePositiveInteger(value, path, errors) {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    errors.push(`"${path}" must be a positive integer`);
    return undefined;
  }
  return value;
}

function validateNonEmptyString(value, path, errors) {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`"${path}" must be a non-empty string`);
    return undefined;
  }
  return value.trim();
}

function validateRegexString(value, path, errors) {
  if (typeof value !== "string" || value.length === 0) {
    errors.push(`"${path}" must be a non-empty regex string`);
    return undefined;
  }
  try {
    // Validate regex compilation syntax (fail-closed on malformed pattern).
    new RegExp(value);
  } catch (err) {
    errors.push(`"${path}" has invalid regex "${value}": ${err.message}`);
    return undefined;
  }
  return value;
}

function validateStringArray(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`"${path}" must be an array of strings`);
    return undefined;
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = validateNonEmptyString(value[i], `${path}[${i}]`, errors);
    if (item !== undefined) out.push(item);
  }
  return out;
}

function validateRegexArray(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`"${path}" must be an array of regex strings`);
    return undefined;
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = validateRegexString(value[i], `${path}[${i}]`, errors);
    if (item !== undefined) out.push(item);
  }
  return out;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function validateRetentionFields(raw, prefix, isOverride, errors) {
  const base = isOverride ? {} : structuredClone(DEFAULT_RULES.defaults);

  if (hasOwn(raw, "idleDays")) {
    if (raw.idleDays === null) {
      base.idleDays = null;
    } else {
      const val = validatePositiveFinite(raw.idleDays, `${prefix}.idleDays`, errors);
      if (val !== undefined) base.idleDays = val;
    }
  }

  if (hasOwn(raw, "keepRecent")) {
    const val = validateNonNegativeInteger(raw.keepRecent, `${prefix}.keepRecent`, errors);
    if (val !== undefined) base.keepRecent = val;
  }

  if (hasOwn(raw, "maxActive")) {
    if (raw.maxActive === null) {
      base.maxActive = null;
    } else {
      const val = validatePositiveInteger(raw.maxActive, `${prefix}.maxActive`, errors);
      if (val !== undefined) base.maxActive = val;
    }
  }

  if (hasOwn(raw, "activityClock")) {
    if (typeof raw.activityClock !== "string" || !VALID_ACTIVITY_CLOCKS.has(raw.activityClock)) {
      errors.push(
        `"${prefix}.activityClock" must be one of: ${Array.from(VALID_ACTIVITY_CLOCKS).join(", ")}`,
      );
    } else {
      base.activityClock = raw.activityClock;
    }
  }

  if (hasOwn(raw, "graceDays")) {
    const val = validateNonNegativeFinite(raw.graceDays, `${prefix}.graceDays`, errors);
    if (val !== undefined) base.graceDays = val;
  }

  if (hasOwn(raw, "staleTag")) {
    const val = validateNonEmptyString(raw.staleTag, `${prefix}.staleTag`, errors);
    if (val !== undefined) base.staleTag = val;
  }

  if (hasOwn(raw, "includeTags")) {
    const val = validateStringArray(raw.includeTags, `${prefix}.includeTags`, errors);
    if (val !== undefined) base.includeTags = val;
  }

  if (hasOwn(raw, "titlePatterns")) {
    const val = validateRegexArray(raw.titlePatterns, `${prefix}.titlePatterns`, errors);
    if (val !== undefined) base.titlePatterns = val;
  }

  if (isOverride) {
    if (hasOwn(raw, "enabled")) {
      const val = validateBoolean(raw.enabled, `${prefix}.enabled`, errors);
      if (val !== undefined) base.enabled = val;
    }
    if (hasOwn(raw, "workspacePattern")) {
      const val = validateRegexString(
        raw.workspacePattern,
        `${prefix}.workspacePattern`,
        errors,
      );
      if (val !== undefined) base.workspacePattern = val;
    }
  }

  return base;
}

export function validateRules(raw) {
  const errors = [];

  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["Rules must be a plain JSON object"] };
  }

  checkUnknownKeys(raw, TOP_LEVEL_KEYS, "", errors);

  if (raw.schemaVersion !== RULES_SCHEMA_VERSION) {
    errors.push(`"schemaVersion" must be ${RULES_SCHEMA_VERSION}`);
  }

  const normalized = {
    schemaVersion: RULES_SCHEMA_VERSION,
    enabled: DEFAULT_RULES.enabled,
    dryRun: DEFAULT_RULES.dryRun,
    schedule: structuredClone(DEFAULT_RULES.schedule),
    defaults: structuredClone(DEFAULT_RULES.defaults),
    exemptions: structuredClone(DEFAULT_RULES.exemptions),
    unarchiveProtection: structuredClone(DEFAULT_RULES.unarchiveProtection),
    safety: structuredClone(DEFAULT_RULES.safety),
    projects: {},
    quickRules: [],
  };

  if (hasOwn(raw, "enabled")) {
    const val = validateBoolean(raw.enabled, "enabled", errors);
    if (val !== undefined) normalized.enabled = val;
  }

  if (hasOwn(raw, "dryRun")) {
    const val = validateBoolean(raw.dryRun, "dryRun", errors);
    if (val !== undefined) normalized.dryRun = val;
  }

  if (hasOwn(raw, "schedule")) {
    if (!isPlainObject(raw.schedule)) {
      errors.push('"schedule" must be a plain object');
    } else {
      checkUnknownKeys(raw.schedule, SCHEDULE_KEYS, "schedule", errors);
      if (hasOwn(raw.schedule, "intervalMinutes")) {
        const val = validateNonNegativeFinite(
          raw.schedule.intervalMinutes,
          "schedule.intervalMinutes",
          errors,
        );
        if (val !== undefined) normalized.schedule.intervalMinutes = val;
      }
    }
  }

  if (hasOwn(raw, "defaults")) {
    if (!isPlainObject(raw.defaults)) {
      errors.push('"defaults" must be a plain object');
    } else {
      checkUnknownKeys(raw.defaults, DEFAULTS_KEYS, "defaults", errors);
      normalized.defaults = validateRetentionFields(raw.defaults, "defaults", false, errors);
    }
  }

  if (hasOwn(raw, "exemptions")) {
    if (!isPlainObject(raw.exemptions)) {
      errors.push('"exemptions" must be a plain object');
    } else {
      checkUnknownKeys(raw.exemptions, EXEMPTIONS_KEYS, "exemptions", errors);
      const ex = raw.exemptions;
      if (hasOwn(ex, "pinned")) {
        const val = validateBoolean(ex.pinned, "exemptions.pinned", errors);
        if (val !== undefined) normalized.exemptions.pinned = val;
      }
      if (hasOwn(ex, "starred")) {
        const val = validateBoolean(ex.starred, "exemptions.starred", errors);
        if (val !== undefined) normalized.exemptions.starred = val;
      }
      if (hasOwn(ex, "grouped")) {
        const val = validateBoolean(ex.grouped, "exemptions.grouped", errors);
        if (val !== undefined) normalized.exemptions.grouped = val;
      }
      if (hasOwn(ex, "unread")) {
        const val = validateBoolean(ex.unread, "exemptions.unread", errors);
        if (val !== undefined) normalized.exemptions.unread = val;
      }
      if (hasOwn(ex, "tags")) {
        const val = validateStringArray(ex.tags, "exemptions.tags", errors);
        if (val !== undefined) normalized.exemptions.tags = val;
      }
      if (hasOwn(ex, "titlePatterns")) {
        const val = validateRegexArray(ex.titlePatterns, "exemptions.titlePatterns", errors);
        if (val !== undefined) normalized.exemptions.titlePatterns = val;
      }
      if (hasOwn(ex, "conversationIds")) {
        const val = validateStringArray(ex.conversationIds, "exemptions.conversationIds", errors);
        if (val !== undefined) normalized.exemptions.conversationIds = val;
      }
      if (hasOwn(ex, "projectIds")) {
        const val = validateStringArray(ex.projectIds, "exemptions.projectIds", errors);
        if (val !== undefined) normalized.exemptions.projectIds = val;
      }
    }
  }

  if (hasOwn(raw, "unarchiveProtection")) {
    if (!isPlainObject(raw.unarchiveProtection)) {
      errors.push('"unarchiveProtection" must be a plain object');
    } else {
      checkUnknownKeys(
        raw.unarchiveProtection,
        UNARCHIVE_PROTECTION_KEYS,
        "unarchiveProtection",
        errors,
      );
      const up = raw.unarchiveProtection;
      if (hasOwn(up, "mode")) {
        if (typeof up.mode !== "string" || !VALID_UNARCHIVE_MODES.has(up.mode)) {
          errors.push(
            `"unarchiveProtection.mode" must be one of: ${Array.from(VALID_UNARCHIVE_MODES).join(", ")}`,
          );
        } else {
          normalized.unarchiveProtection.mode = up.mode;
        }
      }
      if (hasOwn(up, "cooldownDays")) {
        const val = validatePositiveFinite(
          up.cooldownDays,
          "unarchiveProtection.cooldownDays",
          errors,
        );
        if (val !== undefined) normalized.unarchiveProtection.cooldownDays = val;
      }
    }
  }

  if (hasOwn(raw, "safety")) {
    if (!isPlainObject(raw.safety)) {
      errors.push('"safety" must be a plain object');
    } else {
      checkUnknownKeys(raw.safety, SAFETY_KEYS, "safety", errors);
      const sf = raw.safety;
      if (hasOwn(sf, "maxArchivePerRun")) {
        const val = validatePositiveInteger(sf.maxArchivePerRun, "safety.maxArchivePerRun", errors);
        if (val !== undefined) normalized.safety.maxArchivePerRun = val;
      }
      if (hasOwn(sf, "maxArchiveRatio")) {
        const r = sf.maxArchiveRatio;
        if (typeof r !== "number" || !Number.isFinite(r) || r <= 0 || r > 1) {
          errors.push('"safety.maxArchiveRatio" must be a finite number in (0, 1]');
        } else {
          normalized.safety.maxArchiveRatio = r;
        }
      }
      if (hasOwn(sf, "minChatsForRatioCheck")) {
        const val = validatePositiveInteger(
          sf.minChatsForRatioCheck,
          "safety.minChatsForRatioCheck",
          errors,
        );
        if (val !== undefined) normalized.safety.minChatsForRatioCheck = val;
      }
      if (hasOwn(sf, "requireChildCheck")) {
        const val = validateBoolean(sf.requireChildCheck, "safety.requireChildCheck", errors);
        if (val !== undefined) normalized.safety.requireChildCheck = val;
      }
      if (hasOwn(sf, "requireFreshCheck")) {
        const val = validateBoolean(sf.requireFreshCheck, "safety.requireFreshCheck", errors);
        if (val !== undefined) normalized.safety.requireFreshCheck = val;
      }
      if (hasOwn(sf, "enrichWithTrajectories")) {
        const val = validateBoolean(
          sf.enrichWithTrajectories,
          "safety.enrichWithTrajectories",
          errors,
        );
        if (val !== undefined) normalized.safety.enrichWithTrajectories = val;
      }
      if (hasOwn(sf, "rpcTimeoutMs")) {
        const t = sf.rpcTimeoutMs;
        if (typeof t !== "number" || !Number.isInteger(t) || t < 1000 || t > 300000) {
          errors.push('"safety.rpcTimeoutMs" must be an integer between 1000 and 300000');
        } else {
          normalized.safety.rpcTimeoutMs = t;
        }
      }
      if (hasOwn(sf, "timeoutBackoffMultiplier")) {
        const m = sf.timeoutBackoffMultiplier;
        if (typeof m !== "number" || !Number.isFinite(m) || m < 1 || m > 24) {
          errors.push('"safety.timeoutBackoffMultiplier" must be a finite number between 1 and 24');
        } else {
          normalized.safety.timeoutBackoffMultiplier = m;
        }
      }
      if (hasOwn(sf, "quarantineDays")) {
        const val = validateNonNegativeFinite(sf.quarantineDays, "safety.quarantineDays", errors);
        if (val !== undefined) normalized.safety.quarantineDays = val;
      }
    }
  }

  if (hasOwn(raw, "projects")) {
    if (!isPlainObject(raw.projects)) {
      errors.push('"projects" must be a plain object');
    } else {
      for (const scopeKey of Object.getOwnPropertyNames(raw.projects)) {
        if (scopeKey.trim().length === 0) {
          errors.push('"projects" cannot contain an empty scope key');
          continue;
        }
        if (FORBIDDEN_OBJECT_KEYS.has(scopeKey) || FORBIDDEN_OBJECT_KEYS.has(scopeKey.trim())) {
          errors.push(
            `Disallowed key "projects.${scopeKey}": prototype-polluting scope key is forbidden`,
          );
          continue;
        }
        const entry = raw.projects[scopeKey];
        const entryPrefix = `projects.${scopeKey}`;
        if (!isPlainObject(entry)) {
          errors.push(`"${entryPrefix}" must be a plain object`);
          continue;
        }
        checkUnknownKeys(entry, PROJECT_OVERRIDE_KEYS, entryPrefix, errors);
        Object.defineProperty(normalized.projects, scopeKey, {
          value: validateRetentionFields(entry, entryPrefix, true, errors),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }

  if (hasOwn(raw, "quickRules")) {
    if (!Array.isArray(raw.quickRules)) {
      errors.push('"quickRules" must be an array');
    } else {
      const seenNames = new Set();
      for (let i = 0; i < raw.quickRules.length; i++) {
        const entry = raw.quickRules[i];
        const entryPrefix = `quickRules[${i}]`;
        if (!isPlainObject(entry)) {
          errors.push(`"${entryPrefix}" must be a plain object`);
          continue;
        }
        checkUnknownKeys(entry, QUICK_RULE_KEYS, entryPrefix, errors);

        let name;
        if (!hasOwn(entry, "name")) {
          errors.push(`"${entryPrefix}.name" is required`);
        } else {
          name = validateNonEmptyString(entry.name, `${entryPrefix}.name`, errors);
          if (name !== undefined) {
            if (seenNames.has(name)) {
              errors.push(`Duplicate quickRules name "${name}" at "${entryPrefix}.name"`);
            } else {
              seenNames.add(name);
            }
          }
        }

        let enabled = true;
        if (hasOwn(entry, "enabled")) {
          const val = validateBoolean(entry.enabled, `${entryPrefix}.enabled`, errors);
          if (val !== undefined) enabled = val;
        }

        let idleHours = null;
        const idleHoursProvided = hasOwn(entry, "idleHours") && entry.idleHours !== null;
        if (idleHoursProvided) {
          const val = validatePositiveFinite(entry.idleHours, `${entryPrefix}.idleHours`, errors);
          if (val !== undefined) idleHours = val;
        }

        let idleDays = null;
        const idleDaysProvided = hasOwn(entry, "idleDays") && entry.idleDays !== null;
        if (idleDaysProvided) {
          const val = validatePositiveFinite(entry.idleDays, `${entryPrefix}.idleDays`, errors);
          if (val !== undefined) idleDays = val;
        }

        if (!idleHoursProvided && !idleDaysProvided) {
          errors.push(`"${entryPrefix}" must specify either idleHours or idleDays`);
        } else if (idleHoursProvided && idleDaysProvided) {
          errors.push(`"${entryPrefix}" cannot specify both idleHours and idleDays simultaneously`);
        }

        let keepRecent = 0;
        if (hasOwn(entry, "keepRecent")) {
          const val = validateNonNegativeInteger(
            entry.keepRecent,
            `${entryPrefix}.keepRecent`,
            errors,
          );
          if (val !== undefined) keepRecent = val;
        }

        let graceDays = 0;
        if (hasOwn(entry, "graceDays")) {
          const val = validateNonNegativeFinite(
            entry.graceDays,
            `${entryPrefix}.graceDays`,
            errors,
          );
          if (val !== undefined) graceDays = val;
        }

        let staleTag = normalized.defaults.staleTag;
        if (hasOwn(entry, "staleTag")) {
          const val = validateNonEmptyString(entry.staleTag, `${entryPrefix}.staleTag`, errors);
          if (val !== undefined) staleTag = val;
        }

        const normalizedMatch = {};
        if (!hasOwn(entry, "match") || !isPlainObject(entry.match)) {
          errors.push(`"${entryPrefix}.match" must be a plain object`);
        } else {
          const matchPrefix = `${entryPrefix}.match`;
          const m = entry.match;
          checkUnknownKeys(m, QUICK_RULE_MATCH_KEYS, matchPrefix, errors);

          if (hasOwn(m, "maxSteps")) {
            const val = validateNonNegativeInteger(m.maxSteps, `${matchPrefix}.maxSteps`, errors);
            if (val !== undefined) normalizedMatch.maxSteps = val;
          }
          if (hasOwn(m, "maxLifespanMinutes")) {
            const val = validatePositiveFinite(
              m.maxLifespanMinutes,
              `${matchPrefix}.maxLifespanMinutes`,
              errors,
            );
            if (val !== undefined) normalizedMatch.maxLifespanMinutes = val;
          }
          if (hasOwn(m, "emptyTitle")) {
            const val = validateBoolean(m.emptyTitle, `${matchPrefix}.emptyTitle`, errors);
            if (val !== undefined) normalizedMatch.emptyTitle = val;
          }
          if (hasOwn(m, "tags")) {
            const val = validateStringArray(m.tags, `${matchPrefix}.tags`, errors);
            if (val !== undefined) normalizedMatch.tags = val;
          }
          if (hasOwn(m, "titlePatterns")) {
            const val = validateRegexArray(m.titlePatterns, `${matchPrefix}.titlePatterns`, errors);
            if (val !== undefined) normalizedMatch.titlePatterns = val;
          }
          if (hasOwn(m, "projectIds")) {
            const val = validateStringArray(m.projectIds, `${matchPrefix}.projectIds`, errors);
            if (val !== undefined) normalizedMatch.projectIds = val;
          }

          const hasActiveCriteria =
            normalizedMatch.maxSteps !== undefined ||
            normalizedMatch.maxLifespanMinutes !== undefined ||
            normalizedMatch.emptyTitle === true ||
            (Array.isArray(normalizedMatch.tags) && normalizedMatch.tags.length > 0) ||
            (Array.isArray(normalizedMatch.titlePatterns) && normalizedMatch.titlePatterns.length > 0) ||
            (Array.isArray(normalizedMatch.projectIds) && normalizedMatch.projectIds.length > 0);
          if (!hasActiveCriteria) {
            errors.push(
              `"${matchPrefix}" must define at least one active criterion (maxSteps, maxLifespanMinutes, emptyTitle: true, tags, titlePatterns, or projectIds)`,
            );
          }
        }

        normalized.quickRules.push({
          name: name ?? "",
          enabled,
          match: normalizedMatch,
          idleHours,
          idleDays,
          keepRecent,
          graceDays,
          staleTag,
        });
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, rules: normalized };
}

function normalizeWorkspaceUriList(workspaceUris) {
  if (!Array.isArray(workspaceUris)) return [];
  const uris = [];
  for (const item of workspaceUris) {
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

export function resolveProjectPolicy(rules, projectId, workspaceUris = []) {
  const defaults = rules?.defaults ?? DEFAULT_RULES.defaults;
  const projects = rules?.projects && typeof rules.projects === "object" ? rules.projects : {};

  const effectiveProjectId =
    typeof projectId === "string" && projectId.trim().length > 0
      ? projectId.trim()
      : OUTSIDE_OF_PROJECT;

  let override = null;
  let matchedScope = "defaults";

  if (
    !FORBIDDEN_OBJECT_KEYS.has(effectiveProjectId) &&
    Object.prototype.hasOwnProperty.call(projects, effectiveProjectId)
  ) {
    override = projects[effectiveProjectId];
    matchedScope = effectiveProjectId;
  } else {
    const uris = normalizeWorkspaceUriList(workspaceUris);
    if (uris.length > 0) {
      for (const [scopeKey, entry] of Object.entries(projects)) {
        if (!entry || typeof entry.workspacePattern !== "string" || entry.workspacePattern.length === 0) {
          continue;
        }
        let re;
        try {
          re = new RegExp(entry.workspacePattern, "i");
        } catch {
          continue;
        }
        if (uris.some((uri) => re.test(uri))) {
          override = entry;
          matchedScope = scopeKey;
          break;
        }
      }
    }
  }

  const pick = (field, fallback) => {
    if (override && hasOwn(override, field)) {
      return override[field];
    }
    if (hasOwn(defaults, field)) {
      return defaults[field];
    }
    return fallback;
  };

  return {
    enabled: override && hasOwn(override, "enabled") ? override.enabled : true,
    idleDays: pick("idleDays", DEFAULT_RULES.defaults.idleDays),
    keepRecent: pick("keepRecent", DEFAULT_RULES.defaults.keepRecent),
    maxActive: pick("maxActive", DEFAULT_RULES.defaults.maxActive),
    activityClock: pick("activityClock", DEFAULT_RULES.defaults.activityClock),
    graceDays: pick("graceDays", DEFAULT_RULES.defaults.graceDays),
    staleTag: pick("staleTag", DEFAULT_RULES.defaults.staleTag),
    includeTags: [...pick("includeTags", [])],
    titlePatterns: [...pick("titlePatterns", [])],
    matchedScope,
  };
}
