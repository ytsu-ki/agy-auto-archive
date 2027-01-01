import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RULES_SCHEMA_VERSION,
  OUTSIDE_OF_PROJECT,
  PROJECT_OVERRIDE_KEYS,
  DEFAULT_RULES,
  createDefaultRules,
  validateRules,
  resolveProjectPolicy,
} from '../lib/rules.mjs';
import { REASON_CODES, evaluatePlan } from '../lib/policy.mjs';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2027-01-15T12:00:00.000Z');

function isoHoursAgo(hours) {
  return new Date(NOW_MS - hours * HOUR_MS).toISOString();
}

function isoDaysAgo(days) {
  return new Date(NOW_MS - days * DAY_MS).toISOString();
}

function makeConv(id, opts = {}) {
  const {
    projectId = 'proj-alpha',
    parentConversationId,
    createDaysAgo = 60,
    updateDaysAgo = 30,
    updateTime,
    title = `Chat ${id}`,
    summary = `Summary for ${id}`,
    pinned,
    starred,
    archived,
    conversationGroupId,
    tags,
    metadataTags,
  } = opts;
  const hasExplicitRunState = Object.prototype.hasOwnProperty.call(opts, 'runState');
  const runState = hasExplicitRunState ? opts.runState : 'RUN_STATE_IDLE';

  const metadata = {
    createTime: isoDaysAgo(createDaysAgo),
    projectId,
    rootConversationId: parentConversationId ? parentConversationId : id,
  };
  if (parentConversationId !== undefined) metadata.parentConversationId = parentConversationId;
  if (metadataTags !== undefined) metadata.tags = metadataTags;

  const annotations = {};
  if (title !== undefined) annotations.title = title;
  if (pinned !== undefined) annotations.pinned = pinned;
  if (starred !== undefined) annotations.starred = starred;
  if (archived !== undefined) annotations.archived = archived;
  if (conversationGroupId !== undefined) annotations.conversationGroupId = conversationGroupId;
  if (tags !== undefined) annotations.tags = tags;

  const state = {
    summary,
    updateTime: updateTime !== undefined ? updateTime : isoDaysAgo(updateDaysAgo),
  };
  if (runState !== undefined) state.runState = runState;

  return { id, metadata, annotations, state };
}

function makeRules(mutate) {
  const rules = createDefaultRules();
  rules.defaults.keepRecent = 0;
  rules.safety.minChatsForRatioCheck = 100; // disable circuit breaker unless specifically testing it
  if (mutate) mutate(rules);
  const res = validateRules(rules);
  assert.equal(res.ok, true, `Test helper rules invalid: ${JSON.stringify(res.errors)}`);
  return res.rules;
}

function findSkipped(plan, id) {
  return plan.skipped.find((item) => item.id === id);
}

// ============================================================================
// 1. validateRules Fail-Closed tests
// ============================================================================

test('validateRules accepts default rules and valid custom configurations', () => {
  assert.equal(RULES_SCHEMA_VERSION, 1);
  assert.equal(OUTSIDE_OF_PROJECT, 'outside-of-project');

  const defCheck = validateRules(DEFAULT_RULES);
  assert.equal(defCheck.ok, true, JSON.stringify(defCheck.errors));

  const cloned = createDefaultRules();
  cloned.defaults.idleDays = null;
  cloned.defaults.maxActive = 10;
  cloned.defaults.keepRecent = 0;
  cloned.defaults.activityClock = 'update_time';
  cloned.defaults.graceDays = 3;
  cloned.defaults.staleTag = 'custom:stale';
  cloned.defaults.includeTags = ['work'];
  cloned.defaults.titlePatterns = ['^temp:'];
  cloned.exemptions.titlePatterns = ['^\\[keep\\]'];
  cloned.unarchiveProtection = { mode: 'permanent', cooldownDays: 7 };
  cloned.safety.maxArchivePerRun = 50;
  cloned.safety.maxArchiveRatio = 1;
  cloned.safety.minChatsForRatioCheck = 10;
  cloned.schedule.intervalMinutes = 0;
  cloned.projects['custom-ws'] = {
    enabled: true,
    idleDays: 5,
    keepRecent: 2,
    maxActive: 8,
    graceDays: 1,
    workspacePattern: 'file:///Users/.*/sandbox',
    includeTags: ['scratch'],
    titlePatterns: ['^draft'],
  };

  const customCheck = validateRules(cloned);
  assert.equal(customCheck.ok, true, JSON.stringify(customCheck.errors));
  assert.equal(customCheck.rules.defaults.maxActive, 10);
});

test('validateRules rejects invalid inputs Fail-Closed', () => {
  const cases = [
    ['null input', null],
    ['array input', []],
    ['string input', '{}'],
    ['unknown top-level key', { ...createDefaultRules(), extraKey: true }],
    ['wrong schemaVersion (2)', { ...createDefaultRules(), schemaVersion: 2 }],
    ['wrong schemaVersion (string)', { ...createDefaultRules(), schemaVersion: '1' }],
    ['non-boolean dryRun', { ...createDefaultRules(), dryRun: 'true' }],
    ['non-boolean enabled', { ...createDefaultRules(), enabled: 1 }],
    ['unknown schedule key', { ...createDefaultRules(), schedule: { intervalMinutes: 30, cron: '* * * * *' } }],
    ['negative schedule intervalMinutes', { ...createDefaultRules(), schedule: { intervalMinutes: -5 } }],
    ['idleDays === 0', (() => { const r = createDefaultRules(); r.defaults.idleDays = 0; return r; })()],
    ['idleDays < 0', (() => { const r = createDefaultRules(); r.defaults.idleDays = -3; return r; })()],
    ['keepRecent < 0', (() => { const r = createDefaultRules(); r.defaults.keepRecent = -1; return r; })()],
    ['keepRecent float', (() => { const r = createDefaultRules(); r.defaults.keepRecent = 1.5; return r; })()],
    ['maxActive === 0', (() => { const r = createDefaultRules(); r.defaults.maxActive = 0; return r; })()],
    ['maxActive float', (() => { const r = createDefaultRules(); r.defaults.maxActive = 2.5; return r; })()],
    ['graceDays < 0', (() => { const r = createDefaultRules(); r.defaults.graceDays = -1; return r; })()],
    ['empty staleTag', (() => { const r = createDefaultRules(); r.defaults.staleTag = '   '; return r; })()],
    ['invalid activityClock', (() => { const r = createDefaultRules(); r.defaults.activityClock = 'create_time'; return r; })()],
    ['unknown defaults key', (() => { const r = createDefaultRules(); r.defaults.foo = 1; return r; })()],
    ['invalid regex in defaults.titlePatterns', (() => { const r = createDefaultRules(); r.defaults.titlePatterns = ['[unclosed']; return r; })()],
    ['unknown exemptions key', (() => { const r = createDefaultRules(); r.exemptions.extra = true; return r; })()],
    ['invalid regex in exemptions.titlePatterns', (() => { const r = createDefaultRules(); r.exemptions.titlePatterns = ['(unclosed']; return r; })()],
    ['invalid unarchiveProtection.mode', (() => { const r = createDefaultRules(); r.unarchiveProtection.mode = 'forever'; return r; })()],
    ['cooldownDays <= 0', (() => { const r = createDefaultRules(); r.unarchiveProtection.cooldownDays = 0; return r; })()],
    ['unknown unarchiveProtection key', (() => { const r = createDefaultRules(); r.unarchiveProtection.extra = 1; return r; })()],
    ['maxArchivePerRun <= 0', (() => { const r = createDefaultRules(); r.safety.maxArchivePerRun = 0; return r; })()],
    ['maxArchivePerRun float', (() => { const r = createDefaultRules(); r.safety.maxArchivePerRun = 3.5; return r; })()],
    ['maxArchiveRatio === 0', (() => { const r = createDefaultRules(); r.safety.maxArchiveRatio = 0; return r; })()],
    ['maxArchiveRatio > 1', (() => { const r = createDefaultRules(); r.safety.maxArchiveRatio = 1.05; return r; })()],
    ['minChatsForRatioCheck <= 0', (() => { const r = createDefaultRules(); r.safety.minChatsForRatioCheck = 0; return r; })()],
    ['unknown safety key', (() => { const r = createDefaultRules(); r.safety.skipLock = true; return r; })()],
    ['exemptions smuggled into projects', (() => {
      const r = createDefaultRules();
      r.projects['proj-a'] = { idleDays: 5, exemptions: { pinned: false } };
      return r;
    })()],
    ['unknown key in projects entry', (() => {
      const r = createDefaultRules();
      r.projects['proj-a'] = { idleDays: 5, deleteAfterDays: 30 };
      return r;
    })()],
    ['invalid workspacePattern regex', (() => {
      const r = createDefaultRules();
      r.projects['proj-a'] = { workspacePattern: '*invalid[' };
      return r;
    })()],
  ];

  for (const [label, input] of cases) {
    const res = validateRules(input);
    assert.equal(res.ok, false, `Expected failure for case: ${label}`);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0, `Expected non-empty errors for case: ${label}`);
  }
});

// ============================================================================
// 2. Proto3 3-state bools & Legal Hold / Explicit Deny
// ============================================================================

test('evaluatePlan handles Proto3 3-state bools and pinned+archived co-occurrence', () => {
  const rules = makeRules();
  const conversations = [
    makeConv('pin-omitted', { updateDaysAgo: 30 }), // pinned omitted
    makeConv('pin-false', { updateDaysAgo: 30, pinned: false }), // explicit false
    makeConv('pin-true', { updateDaysAgo: 30, pinned: true }), // explicit true
    makeConv('pin-and-archived', { updateDaysAgo: 30, pinned: true, archived: true }),
    makeConv('archived-only', { updateDaysAgo: 30, archived: true }),
  ];

  const plan = evaluatePlan({ conversations, rules, nowMs: NOW_MS });

  assert.deepEqual(plan.toArchive.map((c) => c.id), ['pin-false', 'pin-omitted']);
  assert.equal(findSkipped(plan, 'pin-true')?.reasonCode, REASON_CODES.EXEMPT_PINNED);
  assert.equal(findSkipped(plan, 'pin-and-archived')?.reasonCode, REASON_CODES.ALREADY_ARCHIVED);
  assert.equal(findSkipped(plan, 'archived-only')?.reasonCode, REASON_CODES.ALREADY_ARCHIVED);
  // Active root count excludes already archived
  assert.equal(plan.summary.activeRootCount, 3);
});

test('Legal Hold / Explicit Deny overrides all archive rules and project overrides', () => {
  const rules = makeRules((r) => {
    r.exemptions.tags = ['keep', 'No-Archive'];
    r.exemptions.titlePatterns = ['^\\[HOLD\\]', 'production-incident'];
    r.exemptions.conversationIds = ['explicit-id'];
    r.exemptions.projectIds = ['exempt-proj'];
    r.projects[OUTSIDE_OF_PROJECT] = { idleDays: 1, keepRecent: 0 };
  });

  const conversations = [
    makeConv('curr-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90 }),
    makeConv('root-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90 }),
    makeConv('running-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, runState: 'RUN_STATE_RUNNING' }),
    makeConv('cancelling-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, runState: 'RUN_STATE_CANCELLING' }),
    makeConv('unknown-state', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, runState: 'RUN_STATE_FUTURE_ENUM' }),
    makeConv('missing-state', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, runState: undefined }),
    makeConv('pinned-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, pinned: true }),
    makeConv('starred-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, starred: true }),
    makeConv('grouped-conv', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, conversationGroupId: 'grp-1' }),
    makeConv('tag-annot', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, tags: ['KEEP'] }),
    makeConv('tag-meta', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, metadataTags: ['no-archive'] }),
    makeConv('title-match', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, title: '[HOLD] Architecture review' }),
    makeConv('summary-match', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90, summary: 'Investigating production-incident #42' }),
    makeConv('explicit-id', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90 }),
    makeConv('exempt-proj-chat', { projectId: 'exempt-proj', updateDaysAgo: 90 }),
    makeConv('should-archive', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 90 }),
  ];

  const plan = evaluatePlan({
    conversations,
    rules,
    nowMs: NOW_MS,
    runtimeContext: {
      currentConversationId: 'curr-conv',
      rootConversationId: 'root-conv',
    },
  });

  assert.deepEqual(plan.toArchive.map((c) => c.id), ['should-archive']);
  assert.equal(findSkipped(plan, 'curr-conv')?.reasonCode, REASON_CODES.CURRENT_CONVERSATION);
  assert.equal(findSkipped(plan, 'root-conv')?.reasonCode, REASON_CODES.CURRENT_CONVERSATION);
  assert.equal(findSkipped(plan, 'running-conv')?.reasonCode, REASON_CODES.RUN_STATE_NOT_IDLE);
  assert.equal(findSkipped(plan, 'cancelling-conv')?.reasonCode, REASON_CODES.RUN_STATE_NOT_IDLE);
  assert.equal(findSkipped(plan, 'unknown-state')?.reasonCode, REASON_CODES.RUN_STATE_NOT_IDLE);
  assert.equal(findSkipped(plan, 'missing-state')?.reasonCode, REASON_CODES.RUN_STATE_NOT_IDLE);
  assert.equal(findSkipped(plan, 'pinned-conv')?.reasonCode, REASON_CODES.EXEMPT_PINNED);
  assert.equal(findSkipped(plan, 'starred-conv')?.reasonCode, REASON_CODES.EXEMPT_STARRED);
  assert.equal(findSkipped(plan, 'grouped-conv')?.reasonCode, REASON_CODES.EXEMPT_GROUPED);
  assert.equal(findSkipped(plan, 'tag-annot')?.reasonCode, REASON_CODES.EXEMPT_TAG);
  assert.equal(findSkipped(plan, 'tag-meta')?.reasonCode, REASON_CODES.EXEMPT_TAG);
  assert.equal(findSkipped(plan, 'title-match')?.reasonCode, REASON_CODES.EXEMPT_TITLE_PATTERN);
  assert.equal(findSkipped(plan, 'summary-match')?.reasonCode, REASON_CODES.EXEMPT_TITLE_PATTERN);
  assert.equal(findSkipped(plan, 'explicit-id')?.reasonCode, REASON_CODES.EXEMPT_CONVERSATION_ID);
  assert.equal(findSkipped(plan, 'exempt-proj-chat')?.reasonCode, REASON_CODES.EXEMPT_PROJECT_ID);
});

// ============================================================================
// 3. Active parent blind spot & Subagent child exclusion
// ============================================================================

test('Active parent blind spot: RUN_STATE_IDLE + trajectory activity signals MUST be skipped', () => {
  const rules = makeRules();
  const conversations = [
    makeConv('traj-status-running', { updateDaysAgo: 40 }),
    makeConv('traj-not-fully-idle', { updateDaysAgo: 40 }),
    makeConv('traj-subagents', { updateDaysAgo: 40 }),
    makeConv('traj-bg-tasks', { updateDaysAgo: 40 }),
    makeConv('truly-idle', { updateDaysAgo: 40 }),
  ];

  const trajectoriesById = new Map([
    ['traj-status-running', { status: 'CASCADE_RUN_STATUS_RUNNING' }],
    ['traj-not-fully-idle', { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: true }],
    ['traj-subagents', { status: 'CASCADE_RUN_STATUS_IDLE', hasRunningSubagents: true }],
    ['traj-bg-tasks', { status: 'CASCADE_RUN_STATUS_IDLE', backgroundTaskCount: 2 }],
    ['truly-idle', { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, hasRunningSubagents: false, backgroundTaskCount: 0 }],
  ]);

  const plan = evaluatePlan({ conversations, trajectoriesById, rules, nowMs: NOW_MS });

  assert.deepEqual(plan.toArchive.map((c) => c.id), ['truly-idle']);
  assert.equal(findSkipped(plan, 'traj-status-running')?.reasonCode, REASON_CODES.TRAJECTORY_NOT_IDLE);
  assert.equal(findSkipped(plan, 'traj-not-fully-idle')?.reasonCode, REASON_CODES.TRAJECTORY_NOT_IDLE);
  assert.equal(findSkipped(plan, 'traj-subagents')?.reasonCode, REASON_CODES.RUNNING_SUBAGENTS);
  assert.equal(findSkipped(plan, 'traj-bg-tasks')?.reasonCode, REASON_CODES.ACTIVE_BACKGROUND_TASKS);
});

test('SUBAGENT_CHILD is excluded from candidates and does not consume keepRecent quota', () => {
  const rules = makeRules((r) => {
    r.defaults.keepRecent = 2;
    r.defaults.idleDays = 14;
  });

  const conversations = [
    // Two brand-new subagent children should NOT steal keepRecent slots from roots!
    makeConv('child-1', { parentConversationId: 'root-1', updateDaysAgo: 0.1 }),
    makeConv('child-2', { parentConversationId: 'root-1', updateDaysAgo: 0.2 }),
    makeConv('root-1', { updateDaysAgo: 20 }),
    makeConv('root-2', { updateDaysAgo: 25 }),
    makeConv('root-3', { updateDaysAgo: 30 }),
  ];

  const plan = evaluatePlan({ conversations, rules, nowMs: NOW_MS });

  assert.equal(findSkipped(plan, 'child-1')?.reasonCode, REASON_CODES.SUBAGENT_CHILD);
  assert.equal(findSkipped(plan, 'child-2')?.reasonCode, REASON_CODES.SUBAGENT_CHILD);
  assert.equal(plan.summary.activeRootCount, 3);
  assert.equal(findSkipped(plan, 'root-1')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.equal(findSkipped(plan, 'root-2')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.deepEqual(plan.toArchive.map((c) => c.id), ['root-3']);
});

// ============================================================================
// 4. Non-monotonic input order determinism
// ============================================================================

test('Non-monotonic input order produces identical ranking and decisions to sorted order', () => {
  const rules = makeRules((r) => {
    r.defaults.keepRecent = 2;
    r.defaults.idleDays = 10;
  });

  const sorted = [
    makeConv('c1', { updateDaysAgo: 5 }),
    makeConv('c2', { updateDaysAgo: 12 }),
    makeConv('c3', { updateDaysAgo: 18 }),
    makeConv('c4', { updateDaysAgo: 25 }),
    makeConv('c5', { updateDaysAgo: 40 }),
  ];
  const scrambled = [sorted[3], sorted[0], sorted[4], sorted[1], sorted[2]];

  const planSorted = evaluatePlan({ conversations: sorted, rules, nowMs: NOW_MS });
  const planScrambled = evaluatePlan({ conversations: scrambled, rules, nowMs: NOW_MS });

  assert.deepEqual(
    planScrambled.toArchive.map((c) => c.id),
    planSorted.toArchive.map((c) => c.id),
  );
  // Oldest-first archive order
  assert.deepEqual(planScrambled.toArchive.map((c) => c.id), ['c5', 'c4', 'c3']);
  assert.equal(findSkipped(planScrambled, 'c1')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.equal(findSkipped(planScrambled, 'c2')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
});

// ============================================================================
// 5. Hybrid retention, outside-of-project override, workspacePattern & filters
// ============================================================================

test('Hybrid retention: keepRecent floor, maxActive ceiling, outside-of-project override, workspacePattern', () => {
  const rules = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.defaults.keepRecent = 2;
    r.defaults.maxActive = 3;
    r.projects[OUTSIDE_OF_PROJECT] = { idleDays: 7, keepRecent: 1, maxActive: null };
    r.projects['ws-scratch'] = {
      workspacePattern: 'file:///Users/dev/scratch-',
      idleDays: 3,
      keepRecent: 0,
      maxActive: null,
    };
    r.projects['proj-disabled'] = { enabled: false };
    r.projects['proj-filtered'] = { idleDays: 5, keepRecent: 0, includeTags: ['ephemeral'] };
  });

  const conversations = [
    // proj-alpha: keepRecent=2, maxActive=3, idleDays=14
    makeConv('a1', { projectId: 'proj-alpha', updateDaysAgo: 1 }), // rank 0 -> KEEP_RECENT_FLOOR
    makeConv('a2', { projectId: 'proj-alpha', updateDaysAgo: 20 }), // rank 1 -> KEEP_RECENT_FLOOR (protected even >14d!)
    makeConv('a3', { projectId: 'proj-alpha', updateDaysAgo: 21 }), // rank 2 -> IDLE_TTL_EXCEEDED
    makeConv('a4', { projectId: 'proj-alpha', updateDaysAgo: 22 }), // rank 3 -> exceeds both, archived
    // proj-beta: all fresh (1-4d), maxActive=3 -> 4th item archived via MAX_ACTIVE_EXCEEDED!
    makeConv('b1', { projectId: 'proj-beta', updateDaysAgo: 1 }),
    makeConv('b2', { projectId: 'proj-beta', updateDaysAgo: 2 }),
    makeConv('b3', { projectId: 'proj-beta', updateDaysAgo: 3 }),
    makeConv('b4', { projectId: 'proj-beta', updateDaysAgo: 4 }),
    // outside-of-project: idleDays=7, keepRecent=1
    makeConv('o1', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 9 }), // KEEP_RECENT_FLOOR
    makeConv('o2', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 10 }), // archived (10d >= 7d)
    makeConv('o3-pin', { projectId: OUTSIDE_OF_PROJECT, updateDaysAgo: 10, pinned: true }), // Legal Hold still wins!
    // workspacePattern match (unknown projectId UUID, matched via trajectory workspace URI)
    makeConv('ws1', { projectId: 'uuid-ws-1', updateDaysAgo: 5 }), // 5d >= 3d -> archived
    // disabled project
    makeConv('d1', { projectId: 'proj-disabled', updateDaysAgo: 90 }),
    // includeTags filter
    makeConv('f-miss', { projectId: 'proj-filtered', updateDaysAgo: 10, tags: ['other'] }),
    makeConv('f-hit', { projectId: 'proj-filtered', updateDaysAgo: 10, tags: ['ephemeral'] }),
  ];

  const trajectoriesById = new Map([
    ['ws1', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/scratch-demo' }],
    }],
  ]);

  const resolvedWs = resolveProjectPolicy(rules, 'uuid-ws-1', ['file:///Users/dev/scratch-demo']);
  assert.equal(resolvedWs.idleDays, 3);

  const plan = evaluatePlan({ conversations, trajectoriesById, rules, nowMs: NOW_MS });
  const archiveMap = new Map(plan.toArchive.map((item) => [item.id, item]));

  assert.equal(findSkipped(plan, 'a2')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.ok(archiveMap.has('a3'));
  assert.ok(archiveMap.has('a4'));

  assert.equal(findSkipped(plan, 'b3')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(archiveMap.get('b4')?.reasonCode, REASON_CODES.MAX_ACTIVE_EXCEEDED);

  assert.equal(findSkipped(plan, 'o1')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.equal(archiveMap.get('o2')?.reasonCode, REASON_CODES.IDLE_TTL_EXCEEDED);
  assert.equal(findSkipped(plan, 'o3-pin')?.reasonCode, REASON_CODES.EXEMPT_PINNED);

  assert.equal(archiveMap.get('ws1')?.reasonCode, REASON_CODES.IDLE_TTL_EXCEEDED);
  assert.equal(findSkipped(plan, 'd1')?.reasonCode, REASON_CODES.PROJECT_RULE_DISABLED);
  assert.equal(findSkipped(plan, 'f-miss')?.reasonCode, REASON_CODES.FILTER_NOT_MATCHED);
  assert.equal(archiveMap.get('f-hit')?.reasonCode, REASON_CODES.IDLE_TTL_EXCEEDED);
});

// ============================================================================
// 6. activityClock: max_update_or_view vs update_time
// ============================================================================

test('activityClock: max_update_or_view protects chat with old updateTime but recent lastUserViewTime', () => {
  const conv = makeConv('viewed-recently', { updateDaysAgo: 30 });
  const trajectoriesById = new Map([
    ['viewed-recently', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: isoDaysAgo(2) },
    }],
  ]);

  const rulesMax = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.defaults.activityClock = 'max_update_or_view';
  });
  const planMax = evaluatePlan({ conversations: [conv], trajectoriesById, rules: rulesMax, nowMs: NOW_MS });
  assert.equal(planMax.toArchive.length, 0);
  assert.equal(findSkipped(planMax, 'viewed-recently')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);

  const rulesUpdate = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.defaults.activityClock = 'update_time';
  });
  const planUpdate = evaluatePlan({ conversations: [conv], trajectoriesById, rules: rulesUpdate, nowMs: NOW_MS });
  assert.deepEqual(planUpdate.toArchive.map((c) => c.id), ['viewed-recently']);
});

// ============================================================================
// 7. Invalid timestamp & future clock skew (>5m) Fail-Closed
// ============================================================================

test('Invalid timestamp and future clock skew (>5m) fail closed', () => {
  const rules = makeRules((r) => {
    r.defaults.idleDays = 14;
  });

  const conversations = [
    makeConv('missing-ts', { updateTime: '' }),
    makeConv('garbage-ts', { updateTime: 'not-a-date' }),
    makeConv('future-skew', { updateTime: new Date(NOW_MS + 10 * 60_000).toISOString() }),
    makeConv('minor-drift', { updateTime: new Date(NOW_MS + 2 * 60_000).toISOString() }),
  ];

  const plan = evaluatePlan({ conversations, rules, nowMs: NOW_MS });

  assert.equal(plan.toArchive.length, 0);
  assert.equal(findSkipped(plan, 'missing-ts')?.reasonCode, REASON_CODES.INVALID_TIMESTAMP);
  assert.equal(findSkipped(plan, 'garbage-ts')?.reasonCode, REASON_CODES.INVALID_TIMESTAMP);
  assert.equal(findSkipped(plan, 'future-skew')?.reasonCode, REASON_CODES.FUTURE_TIMESTAMP_SKEW);
  assert.equal(findSkipped(plan, 'minor-drift')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
});

// ============================================================================
// 8. Optional Two-Phase Grace Period (graceDays > 0)
// ============================================================================

test('Two-Phase Grace Period: mark stale -> pending -> renew clears tag -> expired archives', () => {
  const rules = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.defaults.graceDays = 3;
    r.defaults.staleTag = 'auto-archive:stale';
  });

  const conversations = [
    makeConv('phase1-mark', { updateDaysAgo: 20 }),
    makeConv('phase2-pending', { updateDaysAgo: 20, tags: ['auto-archive:stale'] }),
    makeConv('phase3-expired', { updateDaysAgo: 20, tags: ['auto-archive:stale'] }),
    makeConv('renewed-active', { updateDaysAgo: 1, tags: ['auto-archive:stale', 'other'] }),
  ];

  const state = {
    staleMarks: {
      'phase2-pending': { markedAt: isoDaysAgo(1), staleTag: 'auto-archive:stale' },
      'phase3-expired': { markedAt: isoDaysAgo(4), staleTag: 'auto-archive:stale' },
      'renewed-active': { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale' },
    },
  };

  const plan = evaluatePlan({ conversations, rules, state, nowMs: NOW_MS });

  assert.deepEqual(plan.toMarkStale.map((c) => c.id), ['phase1-mark']);
  assert.equal(plan.toMarkStale[0].reasonCode, REASON_CODES.GRACE_MARK_STALE);

  assert.equal(findSkipped(plan, 'phase2-pending')?.reasonCode, REASON_CODES.GRACE_PENDING);

  assert.deepEqual(plan.toArchive.map((c) => c.id), ['phase3-expired']);
  assert.equal(plan.toArchive[0].reasonCode, REASON_CODES.GRACE_EXPIRED_ARCHIVE);

  assert.deepEqual(plan.toUnmarkStale.map((c) => c.id), ['renewed-active']);
  assert.equal(plan.toUnmarkStale[0].reasonCode, REASON_CODES.GRACE_CLEARED_ACTIVE);

  // Renewed activity AFTER markedAt while still exceeding threshold (e.g. maxActive=0 / old enough) resets grace mark
  const rulesMaxActive = makeRules((r) => {
    r.defaults.idleDays = null;
    r.defaults.maxActive = 1;
    r.defaults.keepRecent = 0;
    r.defaults.graceDays = 3;
  });
  const planReMark = evaluatePlan({
    conversations: [
      makeConv('newest', { updateDaysAgo: 0.5 }),
      makeConv('touched-after-mark', { updateDaysAgo: 2, tags: ['auto-archive:stale'] }),
    ],
    rules: rulesMaxActive,
    state: {
      staleMarks: {
        // Marked 5 days ago (would have expired), EXCEPT activity happened 2 days ago (after markedAt!)
        'touched-after-mark': { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale' },
      },
    },
    nowMs: NOW_MS,
  });
  assert.equal(planReMark.toArchive.length, 0);
  assert.deepEqual(planReMark.toMarkStale.map((c) => c.id), ['touched-after-mark']);
});

// ============================================================================
// 9. Unarchive protection (detection, cooldown, permanent)
// ============================================================================

test('Unarchive protection detects user unarchive and enforces cooldown vs permanent hold', () => {
  const conv = makeConv('revived-chat', { updateDaysAgo: 45 });

  // Case A: First detection from state.archivedByPlugin -> emits detectedUnarchives + cooldown skip
  const rulesCooldown = makeRules((r) => {
    r.unarchiveProtection = { mode: 'cooldown', cooldownDays: 14 };
  });
  const stateArchived = {
    archivedByPlugin: {
      'revived-chat': { archivedAt: isoDaysAgo(10), batchId: 'batch-1' },
    },
    unarchivedWatermarks: {},
  };

  const planDetected = evaluatePlan({ conversations: [conv], rules: rulesCooldown, state: stateArchived, nowMs: NOW_MS });
  assert.equal(planDetected.toArchive.length, 0);
  assert.equal(planDetected.detectedUnarchives.length, 1);
  assert.equal(planDetected.detectedUnarchives[0].id, 'revived-chat');
  assert.equal(findSkipped(planDetected, 'revived-chat')?.reasonCode, REASON_CODES.UNARCHIVE_COOLDOWN);

  // Case B: Cooldown expired -> eligible to archive again
  const stateExpiredCooldown = {
    archivedByPlugin: {
      'revived-chat': { archivedAt: isoDaysAgo(30), batchId: 'batch-1' },
    },
    unarchivedWatermarks: {
      'revived-chat': { unarchivedAt: isoDaysAgo(20), reason: 'detected_unarchive' },
    },
  };
  const planExpired = evaluatePlan({ conversations: [conv], rules: rulesCooldown, state: stateExpiredCooldown, nowMs: NOW_MS });
  assert.equal(planExpired.detectedUnarchives.length, 0);
  assert.deepEqual(planExpired.toArchive.map((c) => c.id), ['revived-chat']);

  // Case B2: Newer trajectory archivalStatusTimestamp extends cooldown
  const trajNewerUnarchive = new Map([
    ['revived-chat', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { archivalStatusTimestamp: isoDaysAgo(2) },
    }],
  ]);
  const planArchivalTs = evaluatePlan({
    conversations: [conv],
    trajectoriesById: trajNewerUnarchive,
    rules: rulesCooldown,
    state: stateExpiredCooldown,
    nowMs: NOW_MS,
  });
  assert.equal(planArchivalTs.toArchive.length, 0);
  assert.equal(findSkipped(planArchivalTs, 'revived-chat')?.reasonCode, REASON_CODES.UNARCHIVE_COOLDOWN);

  // Case C: Permanent mode -> stays skipped even after 20 days
  const rulesPermanent = makeRules((r) => {
    r.unarchiveProtection = { mode: 'permanent', cooldownDays: 14 };
  });
  const planPermanent = evaluatePlan({ conversations: [conv], rules: rulesPermanent, state: stateExpiredCooldown, nowMs: NOW_MS });
  assert.equal(planPermanent.toArchive.length, 0);
  assert.equal(findSkipped(planPermanent, 'revived-chat')?.reasonCode, REASON_CODES.UNARCHIVE_PERMANENT_HOLD);
});

// ============================================================================
// 10. Blast-Radius Cap & Circuit Breaker (+ --force bypass)
// ============================================================================

test('Blast-Radius Cap keeps oldest-first within maxArchivePerRun and --force bypasses', () => {
  const rules = makeRules((r) => {
    r.defaults.idleDays = 14; // explicit: default idleDays is now 30
    r.safety.maxArchivePerRun = 2;
    r.safety.minChatsForRatioCheck = 100;
  });

  const conversations = [
    makeConv('c-15d', { updateDaysAgo: 15 }),
    makeConv('c-40d', { updateDaysAgo: 40 }),
    makeConv('c-25d', { updateDaysAgo: 25 }),
    makeConv('c-30d', { updateDaysAgo: 30 }),
  ];

  const capped = evaluatePlan({ conversations, rules, nowMs: NOW_MS });
  assert.deepEqual(capped.toArchive.map((c) => c.id), ['c-40d', 'c-30d']);
  assert.equal(capped.summary.cappedCount, 2);
  assert.equal(findSkipped(capped, 'c-25d')?.reasonCode, REASON_CODES.BLAST_RADIUS_CAPPED);
  assert.equal(findSkipped(capped, 'c-15d')?.reasonCode, REASON_CODES.BLAST_RADIUS_CAPPED);

  const forced = evaluatePlan({ conversations, rules, nowMs: NOW_MS, runtimeContext: { force: true } });
  assert.deepEqual(forced.toArchive.map((c) => c.id), ['c-40d', 'c-30d', 'c-25d', 'c-15d']);
  assert.equal(forced.summary.cappedCount, 0);
});

test('Circuit Breaker trips when candidate ratio exceeds maxArchiveRatio and --force bypasses', () => {
  const rules = makeRules((r) => {
    r.defaults.idleDays = 14; // explicit: default idleDays is now 30
    r.safety.maxArchivePerRun = 20;
    r.safety.maxArchiveRatio = 0.8;
    r.safety.minChatsForRatioCheck = 5;
  });

  // 5 active roots, 5 stale => ratio 1.0 > 0.8 => trip!
  const conversations = [
    makeConv('s1', { updateDaysAgo: 20 }),
    makeConv('s2', { updateDaysAgo: 25 }),
    makeConv('s3', { updateDaysAgo: 30 }),
    makeConv('s4', { updateDaysAgo: 35 }),
    makeConv('s5', { updateDaysAgo: 40 }),
  ];

  const tripped = evaluatePlan({ conversations, rules, nowMs: NOW_MS });
  assert.equal(tripped.summary.circuitBreakerTripped, true);
  assert.equal(tripped.toArchive.length, 0);
  for (const c of conversations) {
    assert.equal(findSkipped(tripped, c.id)?.reasonCode, REASON_CODES.CIRCUIT_BREAKER_TRIPPED);
  }

  // Below minChatsForRatioCheck (4 < 5): should NOT trip
  const smallSet = evaluatePlan({ conversations: conversations.slice(0, 4), rules, nowMs: NOW_MS });
  assert.equal(smallSet.summary.circuitBreakerTripped, false);
  assert.equal(smallSet.toArchive.length, 4);

  // --force bypasses circuit breaker
  const forced = evaluatePlan({ conversations, rules, nowMs: NOW_MS, runtimeContext: { force: true } });
  assert.equal(forced.summary.circuitBreakerTripped, false);
  assert.equal(forced.toArchive.length, 5);
});

// ============================================================================
// 11. Legacy v1 backward compatibility & updated DEFAULT_RULES / PROJECT_OVERRIDE_KEYS
// ============================================================================

test('Legacy v1 rules omitting new optional fields pass validateRules and receive defaults', () => {
  assert.equal(DEFAULT_RULES.schedule.intervalMinutes, 240);
  assert.equal(DEFAULT_RULES.exemptions.unread, false);
  assert.equal(DEFAULT_RULES.safety.rpcTimeoutMs, 45000);
  assert.equal(DEFAULT_RULES.safety.timeoutBackoffMultiplier, 4);
  assert.equal(DEFAULT_RULES.safety.quarantineDays, 7);
  assert.deepEqual(DEFAULT_RULES.quickRules, []);

  // PROJECT_OVERRIDE_KEYS exported as frozen Set or Array
  const overrideKeySet = PROJECT_OVERRIDE_KEYS instanceof Set
    ? PROJECT_OVERRIDE_KEYS
    : new Set(PROJECT_OVERRIDE_KEYS);
  assert.ok(overrideKeySet.has('idleDays'));
  assert.ok(overrideKeySet.has('keepRecent'));
  assert.ok(overrideKeySet.has('maxActive'));
  assert.ok(overrideKeySet.has('workspacePattern'));
  assert.equal(overrideKeySet.has('exemptions'), false);

  // Strictly legacy v1 payload omitting all newly added fields
  const legacyV1 = {
    schemaVersion: 1,
    enabled: true,
    dryRun: false,
    schedule: { intervalMinutes: 60 },
    defaults: {
      idleDays: 14,
      keepRecent: 5,
      maxActive: null,
      activityClock: 'max_update_or_view',
      graceDays: 0,
      staleTag: 'auto-archive:stale',
      includeTags: [],
      titlePatterns: [],
    },
    exemptions: {
      pinned: true,
      starred: true,
      grouped: true,
      tags: ['keep', 'no-archive'],
      titlePatterns: [],
      conversationIds: [],
      projectIds: [],
    },
    unarchiveProtection: { mode: 'cooldown', cooldownDays: 14 },
    safety: {
      maxArchivePerRun: 20,
      maxArchiveRatio: 0.8,
      minChatsForRatioCheck: 5,
      requireChildCheck: true,
      requireFreshCheck: true,
      enrichWithTrajectories: true,
    },
    projects: {
      [OUTSIDE_OF_PROJECT]: { idleDays: 7, keepRecent: 3 },
    },
  };

  const res = validateRules(legacyV1);
  assert.equal(res.ok, true, `Legacy v1 failed validation: ${JSON.stringify(res.errors)}`);
  assert.equal(res.rules.schedule.intervalMinutes, 60);
  assert.equal(res.rules.exemptions.unread, false);
  assert.equal(res.rules.safety.rpcTimeoutMs, 45000);
  assert.equal(res.rules.safety.timeoutBackoffMultiplier, 4);
  assert.equal(res.rules.safety.quarantineDays, 7);
  assert.deepEqual(res.rules.quickRules, []);
});

// ============================================================================
// 12. validateRules strict validation for quickRules, safety timeouts/quarantine, unread
// ============================================================================

test('validateRules accepts valid quickRules & new safety/exemptions fields and rejects invalid ones', () => {
  const valid = createDefaultRules();
  valid.exemptions.unread = true;
  valid.safety.rpcTimeoutMs = 1000;
  valid.safety.timeoutBackoffMultiplier = 1;
  valid.safety.quarantineDays = 0;
  valid.quickRules = [
    {
      name: 'acp-empty-ghosts',
      match: { maxSteps: 0, emptyTitle: true },
      idleHours: 1,
    },
    {
      name: 'automation-runs',
      enabled: true,
      match: { tags: ['automation'], projectIds: [OUTSIDE_OF_PROJECT] },
      idleDays: 2,
      keepRecent: 1,
      graceDays: 1,
      staleTag: 'auto:stale',
    },
    {
      name: 'disabled-cron',
      enabled: false,
      match: { titlePatterns: ['^\\[cron\\]'] },
      idleHours: 6,
    },
  ];

  const validRes = validateRules(valid);
  assert.equal(validRes.ok, true, JSON.stringify(validRes.errors));
  assert.equal(validRes.rules.quickRules.length, 3);
  assert.equal(validRes.rules.quickRules[0].enabled, true);
  assert.equal(validRes.rules.quickRules[0].keepRecent, 0);
  assert.equal(validRes.rules.quickRules[0].graceDays, 0);
  assert.equal(validRes.rules.quickRules[0].staleTag, valid.defaults.staleTag);
  assert.equal(validRes.rules.safety.quarantineDays, 0);

  // Upper boundary checks
  const upper = createDefaultRules();
  upper.safety.rpcTimeoutMs = 300000;
  upper.safety.timeoutBackoffMultiplier = 24;
  assert.equal(validateRules(upper).ok, true);

  const invalidCases = [
    ['exemptions.unread non-boolean string', (() => { const r = createDefaultRules(); r.exemptions.unread = 'true'; return r; })()],
    ['exemptions.unread non-boolean number', (() => { const r = createDefaultRules(); r.exemptions.unread = 1; return r; })()],
    ['rpcTimeoutMs < 1000', (() => { const r = createDefaultRules(); r.safety.rpcTimeoutMs = 999; return r; })()],
    ['rpcTimeoutMs > 300000', (() => { const r = createDefaultRules(); r.safety.rpcTimeoutMs = 300001; return r; })()],
    ['rpcTimeoutMs float', (() => { const r = createDefaultRules(); r.safety.rpcTimeoutMs = 1500.5; return r; })()],
    ['rpcTimeoutMs string', (() => { const r = createDefaultRules(); r.safety.rpcTimeoutMs = '45000'; return r; })()],
    ['timeoutBackoffMultiplier < 1', (() => { const r = createDefaultRules(); r.safety.timeoutBackoffMultiplier = 0.5; return r; })()],
    ['timeoutBackoffMultiplier > 24', (() => { const r = createDefaultRules(); r.safety.timeoutBackoffMultiplier = 24.5; return r; })()],
    ['timeoutBackoffMultiplier string', (() => { const r = createDefaultRules(); r.safety.timeoutBackoffMultiplier = '4'; return r; })()],
    ['quarantineDays < 0', (() => { const r = createDefaultRules(); r.safety.quarantineDays = -1; return r; })()],
    ['quarantineDays string', (() => { const r = createDefaultRules(); r.safety.quarantineDays = '7'; return r; })()],
    ['quickRules not array', (() => { const r = createDefaultRules(); r.quickRules = {}; return r; })()],
    ['quickRules non-object item', (() => { const r = createDefaultRules(); r.quickRules = ['bad']; return r; })()],
    ['quickRules missing name', (() => { const r = createDefaultRules(); r.quickRules = [{ match: { maxSteps: 0 }, idleHours: 1 }]; return r; })()],
    ['quickRules empty name', (() => { const r = createDefaultRules(); r.quickRules = [{ name: '   ', match: { maxSteps: 0 }, idleHours: 1 }]; return r; })()],
    ['quickRules duplicate names', (() => {
      const r = createDefaultRules();
      r.quickRules = [
        { name: 'dup-rule', match: { maxSteps: 0 }, idleHours: 1 },
        { name: 'dup-rule', match: { emptyTitle: true }, idleDays: 1 },
      ];
      return r;
    })()],
    ['quickRules unknown key', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 1, extra: true }];
      return r;
    })()],
    ['quickRules smuggled exemptions', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 1, exemptions: { pinned: false } }];
      return r;
    })()],
    ['quickRules non-boolean enabled', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', enabled: 'true', match: { maxSteps: 0 }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules missing match', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', idleHours: 1 }];
      return r;
    })()],
    ['quickRules empty match {}', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: {}, idleHours: 1 }];
      return r;
    })()],
    ['quickRules match with only emptyTitle:false', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { emptyTitle: false }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules match with only empty arrays', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { tags: [], titlePatterns: [], projectIds: [] }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules unknown key in match', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0, foo: 1 }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules negative maxSteps', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: -1 }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules float maxSteps', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 1.5 }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules invalid regex in match.titlePatterns', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { titlePatterns: ['[unclosed'] }, idleHours: 1 }];
      return r;
    })()],
    ['quickRules both idleHours and idleDays omitted', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 } }];
      return r;
    })()],
    ['quickRules both idleHours and idleDays null', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: null, idleDays: null }];
      return r;
    })()],
    ['quickRules both idleHours and idleDays set simultaneously', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 1, idleDays: 2 }];
      return r;
    })()],
    ['quickRules idleHours <= 0', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 0 }];
      return r;
    })()],
    ['quickRules idleDays <= 0', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleDays: -1 }];
      return r;
    })()],
    ['quickRules keepRecent negative', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 1, keepRecent: -1 }];
      return r;
    })()],
    ['quickRules graceDays negative', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 1, graceDays: -1 }];
      return r;
    })()],
    ['quickRules empty staleTag', (() => {
      const r = createDefaultRules();
      r.quickRules = [{ name: 'r1', match: { maxSteps: 0 }, idleHours: 1, staleTag: '  ' }];
      return r;
    })()],
  ];

  for (const [label, input] of invalidCases) {
    const res = validateRules(input);
    assert.equal(res.ok, false, `Expected failure for case: ${label}`);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0, `Expected non-empty errors for case: ${label}`);
  }
});

// ============================================================================
// 13. P0-1 Quarantine guard (QUARANTINED_ORPHAN)
// ============================================================================

test('P0-1: Active quarantinedIds skips as QUARANTINED_ORPHAN without emitting detectedUnarchives; expired resumes normal evaluation', () => {
  assert.equal(REASON_CODES.QUARANTINED_ORPHAN, 'QUARANTINED_ORPHAN');
  const rules = makeRules((r) => {
    r.defaults.idleDays = 14;
  });

  const conversations = [
    makeConv('q-active', { updateDaysAgo: 40 }),
    makeConv('q-expired', { updateDaysAgo: 40 }),
  ];

  const state = {
    // Even if q-active were previously in archivedByPlugin, quarantine must suppress false detectedUnarchives
    archivedByPlugin: {
      'q-active': { archivedAt: isoDaysAgo(10), batchId: 'b-old' },
    },
    quarantinedIds: {
      'q-active': {
        quarantinedAt: isoDaysAgo(1),
        expiresAt: new Date(NOW_MS + 6 * DAY_MS).toISOString(),
        reason: 'silent_noop',
        errorCount: 1,
        lastError: 'UpdateConversation returned archived !== true',
      },
      'q-expired': {
        quarantinedAt: isoDaysAgo(10),
        expiresAt: isoDaysAgo(2),
        reason: 'http_404_not_found',
        errorCount: 1,
        lastError: 'HTTP 404',
      },
    },
  };

  const plan = evaluatePlan({ conversations, rules, state, nowMs: NOW_MS });

  const activeSkip = findSkipped(plan, 'q-active');
  assert.equal(activeSkip?.reasonCode, REASON_CODES.QUARANTINED_ORPHAN);
  const detailText = `${activeSkip?.reasonDetail || ''} ${activeSkip?.reason || ''}`;
  assert.ok(detailText.includes('silent_noop'), `Expected quarantine reason detail to cite silent_noop, got: ${detailText}`);
  assert.equal(plan.detectedUnarchives.length, 0, 'Quarantined ID must NOT emit detectedUnarchives');

  // Expired quarantine entry is evaluated normally and archived
  assert.deepEqual(plan.toArchive.map((c) => c.id), ['q-expired']);
});

// ============================================================================
// 14. P1-3 quickRules fast-lane archiving, fail-closed maxSteps & Legal Hold precedence
// ============================================================================

test('P1-3: quickRules fast-archives ACP 0-step empty ghosts (fail-closed on missing stepCount), respects automation keepRecent, and yields to Legal Hold', () => {
  assert.equal(REASON_CODES.QUICK_RULE_MATCHED, 'QUICK_RULE_MATCHED');

  const rules = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.defaults.keepRecent = 0;
    r.quickRules = [
      {
        name: 'acp-empty-ghosts',
        match: { maxSteps: 0, emptyTitle: true },
        idleHours: 1,
        keepRecent: 0,
      },
      {
        name: 'automation-runs',
        match: { tags: ['automation'] },
        idleDays: 2,
        keepRecent: 1,
      },
      {
        name: 'disabled-rule',
        enabled: false,
        match: { titlePatterns: ['^SHOULD_NOT_FIRE'] },
        idleHours: 1,
      },
    ];
  });

  const conversations = [
    // ACP empty ghost candidates
    makeConv('acp-empty', { title: '', summary: '', updateTime: isoHoursAgo(2) }),
    makeConv('acp-untitled', { title: 'Untitled conversation', summary: '', updateTime: isoHoursAgo(2.5) }),
    makeConv('acp-new-conv', { title: 'New Conversation', summary: '', updateTime: isoHoursAgo(3) }),
    makeConv('acp-too-fresh', { title: '', summary: '', updateTime: isoHoursAgo(0.5) }),
    makeConv('acp-has-steps', { title: '', summary: '', updateTime: isoHoursAgo(5) }),
    makeConv('acp-missing-stepcount', { title: '', summary: '', updateTime: isoHoursAgo(5) }),
    makeConv('acp-no-trajectory', { title: '', summary: '', updateTime: isoHoursAgo(5) }),
    makeConv('acp-non-empty-title', { title: 'Real task', summary: '', updateTime: isoHoursAgo(5) }),
    makeConv('acp-non-empty-summary', { title: '', summary: 'Has summary', updateTime: isoHoursAgo(5) }),

    // Automation quickRule candidates (idleDays: 2, keepRecent: 1)
    makeConv('auto-newest', { title: 'Daily check 1', tags: ['Automation'], updateDaysAgo: 3 }),
    makeConv('auto-older', { title: 'Daily check 2', tags: ['automation'], updateDaysAgo: 4 }),
    makeConv('auto-oldest', { title: 'Daily check 3', metadataTags: ['automation'], updateDaysAgo: 5 }),
    makeConv('normal-proj-chat', { title: 'Normal chat', updateDaysAgo: 5 }),

    // Disabled quickRule should not fire
    makeConv('disabled-rule-chat', { title: 'SHOULD_NOT_FIRE', updateTime: isoHoursAgo(5) }),

    // Legal Hold MUST override quickRules!
    makeConv('hold-pinned', { title: '', summary: '', updateTime: isoHoursAgo(6), pinned: true }),
    makeConv('hold-subagents', { title: '', summary: '', updateTime: isoHoursAgo(6) }),
    makeConv('hold-running', { title: '', summary: '', updateTime: isoHoursAgo(6), runState: 'RUN_STATE_RUNNING' }),
    makeConv('hold-current', { title: '', summary: '', updateTime: isoHoursAgo(6) }),
    makeConv('hold-tag', { title: '', summary: '', updateTime: isoHoursAgo(6), tags: ['keep'] }),
  ];

  const trajectoriesById = new Map([
    ['acp-empty', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['acp-untitled', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['acp-new-conv', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['acp-too-fresh', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['acp-has-steps', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1 }],
    ['acp-missing-stepcount', { status: 'CASCADE_RUN_STATUS_IDLE' }], // stepCount intentionally omitted!
    ['acp-non-empty-title', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['acp-non-empty-summary', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['hold-pinned', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['hold-subagents', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0, hasRunningSubagents: true }],
    ['hold-running', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['hold-current', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
    ['hold-tag', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 }],
  ]);

  const plan = evaluatePlan({
    conversations,
    trajectoriesById,
    rules,
    nowMs: NOW_MS,
    runtimeContext: { currentConversationId: 'hold-current' },
  });

  const archiveMap = new Map(plan.toArchive.map((item) => [item.id, item]));

  // Expected quickRule archive set (sorted oldest-first)
  assert.deepEqual(
    plan.toArchive.map((c) => c.id),
    ['auto-oldest', 'auto-older', 'acp-new-conv', 'acp-untitled', 'acp-empty'],
  );

  for (const id of ['acp-empty', 'acp-untitled', 'acp-new-conv']) {
    const item = archiveMap.get(id);
    assert.equal(item.reasonCode, REASON_CODES.QUICK_RULE_MATCHED);
    assert.equal(item.matchedScope, 'quickRule:acp-empty-ghosts');
    assert.equal(item.quickRuleName, 'acp-empty-ghosts');
  }

  for (const id of ['auto-older', 'auto-oldest']) {
    const item = archiveMap.get(id);
    assert.equal(item.reasonCode, REASON_CODES.QUICK_RULE_MATCHED);
    assert.equal(item.matchedScope, 'quickRule:automation-runs');
    assert.equal(item.quickRuleName, 'automation-runs');
  }

  // Fail-closed & boundary checks
  assert.equal(findSkipped(plan, 'acp-too-fresh')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'acp-has-steps')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'acp-missing-stepcount')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'acp-no-trajectory')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'acp-non-empty-title')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'acp-non-empty-summary')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'auto-newest')?.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.equal(findSkipped(plan, 'normal-proj-chat')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(plan, 'disabled-rule-chat')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);

  // Legal Hold ALWAYS overrides quickRules
  assert.equal(findSkipped(plan, 'hold-pinned')?.reasonCode, REASON_CODES.EXEMPT_PINNED);
  assert.equal(findSkipped(plan, 'hold-subagents')?.reasonCode, REASON_CODES.RUNNING_SUBAGENTS);
  assert.equal(findSkipped(plan, 'hold-running')?.reasonCode, REASON_CODES.RUN_STATE_NOT_IDLE);
  assert.equal(findSkipped(plan, 'hold-current')?.reasonCode, REASON_CODES.CURRENT_CONVERSATION);
  assert.equal(findSkipped(plan, 'hold-tag')?.reasonCode, REASON_CODES.EXEMPT_TAG);

  // Blast-Radius Cap applies across combined quickRules + normal project candidates (oldest-first)
  const cappedRules = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.defaults.keepRecent = 0;
    r.safety.maxArchivePerRun = 2;
    r.quickRules = [
      { name: 'fast-auto', match: { tags: ['automation'] }, idleDays: 2, keepRecent: 0 },
    ];
  });
  const capPlan = evaluatePlan({
    conversations: [
      makeConv('normal-oldest', { updateDaysAgo: 30 }),
      makeConv('quick-middle', { tags: ['automation'], updateDaysAgo: 10 }),
      makeConv('quick-newest', { tags: ['automation'], updateDaysAgo: 5 }),
    ],
    rules: cappedRules,
    nowMs: NOW_MS,
  });
  assert.deepEqual(capPlan.toArchive.map((c) => c.id), ['normal-oldest', 'quick-middle']);
  assert.equal(capPlan.summary.cappedCount, 1);
  assert.equal(findSkipped(capPlan, 'quick-newest')?.reasonCode, REASON_CODES.BLAST_RADIUS_CAPPED);

  // quickRules with graceDays > 0 marks stale first instead of immediately archiving
  const graceQuickRules = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.quickRules = [
      { name: 'grace-auto', match: { tags: ['automation'] }, idleDays: 2, graceDays: 3 },
    ];
  });
  const gracePlan = evaluatePlan({
    conversations: [makeConv('auto-grace', { tags: ['automation'], updateDaysAgo: 5 })],
    rules: graceQuickRules,
    nowMs: NOW_MS,
  });
  assert.equal(gracePlan.toArchive.length, 0);
  assert.deepEqual(gracePlan.toMarkStale.map((c) => c.id), ['auto-grace']);
});

// ============================================================================
// 15. P2-9 exemptions.unread protection
// ============================================================================

test('P2-9: exemptions.unread protects chats with lastUserViewTime < updateTime and defaults to off', () => {
  assert.equal(REASON_CODES.EXEMPT_UNREAD, 'EXEMPT_UNREAD');

  const conversations = [
    makeConv('unread-chat', { updateDaysAgo: 20 }),
    makeConv('read-equal', { updateDaysAgo: 20 }),
    makeConv('read-after', { updateDaysAgo: 25 }),
    makeConv('no-view-time', { updateDaysAgo: 20 }),
    makeConv('no-trajectory', { updateDaysAgo: 20 }),
  ];

  const trajectoriesById = new Map([
    ['unread-chat', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: isoDaysAgo(25) }, // viewed BEFORE last update
    }],
    ['read-equal', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: isoDaysAgo(20) }, // viewed AT last update
    }],
    ['read-after', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: isoDaysAgo(18) }, // viewed AFTER last update (still > 14d idle)
    }],
    ['no-view-time', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: {},
    }],
  ]);

  // Enabled: unread-chat is protected; others archive normally
  const rulesUnreadOn = makeRules((r) => {
    r.defaults.idleDays = 14;
    r.exemptions.unread = true;
  });
  const planOn = evaluatePlan({ conversations, trajectoriesById, rules: rulesUnreadOn, nowMs: NOW_MS });
  assert.equal(findSkipped(planOn, 'unread-chat')?.reasonCode, REASON_CODES.EXEMPT_UNREAD);
  assert.deepEqual(
    planOn.toArchive.map((c) => c.id).sort(),
    ['no-trajectory', 'no-view-time', 'read-after', 'read-equal'],
  );

  // Disabled (default): unread-chat is NOT blocked
  const rulesUnreadOff = makeRules((r) => {
    r.defaults.idleDays = 14;
    // keep default r.exemptions.unread === false
  });
  assert.equal(rulesUnreadOff.exemptions.unread, false);
  const planOff = evaluatePlan({ conversations, trajectoriesById, rules: rulesUnreadOff, nowMs: NOW_MS });
  assert.equal(findSkipped(planOff, 'unread-chat'), undefined);
  assert.deepEqual(
    planOff.toArchive.map((c) => c.id).sort(),
    ['no-trajectory', 'no-view-time', 'read-after', 'read-equal', 'unread-chat'],
  );
});

// ============================================================================
// 16. MINOR-1: Prototype-pollution scope keys rejected Fail-Closed in projects
// ============================================================================

test('MINOR-1: validateRules rejects __proto__, constructor, and prototype as projects scope keys', () => {
  for (const dangerousKey of ['__proto__', 'constructor', 'prototype']) {
    const raw = JSON.parse(`{"schemaVersion":1,"projects":{"${dangerousKey}":{"idleDays":5}}}`);
    const res = validateRules(raw);
    assert.equal(res.ok, false, `Expected validateRules to reject projects.${dangerousKey}`);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0);
  }
  assert.equal(({}).idleDays, undefined, 'Object.prototype must not be polluted');
});

// ============================================================================
// 17. Flexibility upgrade #1: Safer defaults (idleDays 30, permanent unarchive hold)
// ============================================================================

test('Safer defaults: idleDays=30 and unarchiveProtection.mode=permanent; UI-detected unarchive stays held 30+ days later', () => {
  assert.equal(DEFAULT_RULES.defaults.idleDays, 30);
  assert.equal(DEFAULT_RULES.unarchiveProtection.mode, 'permanent');
  const fresh = createDefaultRules();
  assert.equal(fresh.defaults.idleDays, 30);
  assert.equal(fresh.unarchiveProtection.mode, 'permanent');
  assert.equal(fresh.unarchiveProtection.cooldownDays, 14);

  // Default idleDays=30 boundary (keepRecent forced to 0 by makeRules)
  const rules = makeRules();
  const boundary = evaluatePlan({
    conversations: [makeConv('d29', { updateDaysAgo: 29 }), makeConv('d31', { updateDaysAgo: 31 })],
    rules,
    nowMs: NOW_MS,
  });
  assert.deepEqual(boundary.toArchive.map((c) => c.id), ['d31']);
  assert.equal(findSkipped(boundary, 'd29')?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(findSkipped(boundary, 'd29')?.idleDaysThreshold, 30);

  // First detection of a UI unarchive (plugin archived 45d ago, now active again)
  const conv = makeConv('ui-revived', { updateDaysAgo: 60 });
  const detect = evaluatePlan({
    conversations: [conv],
    rules,
    state: {
      archivedByPlugin: { 'ui-revived': { archivedAt: isoDaysAgo(45), batchId: 'batch-old' } },
      unarchivedWatermarks: {},
    },
    nowMs: NOW_MS,
  });
  assert.equal(detect.toArchive.length, 0);
  assert.deepEqual(detect.detectedUnarchives.map((d) => d.id), ['ui-revived']);
  const detectSkip = findSkipped(detect, 'ui-revived');
  assert.equal(detectSkip?.reasonCode, REASON_CODES.UNARCHIVE_PERMANENT_HOLD);
  assert.equal(detectSkip?.remainingDays, null, 'Permanent hold has no countdown');

  // 40 days after the watermark was recorded (well past any 14d cooldown) -> still held by default
  const stateLater = {
    archivedByPlugin: {},
    unarchivedWatermarks: { 'ui-revived': { unarchivedAt: isoDaysAgo(40), reason: 'detected_unarchive' } },
  };
  const later = evaluatePlan({ conversations: [conv], rules, state: stateLater, nowMs: NOW_MS });
  assert.equal(later.toArchive.length, 0);
  assert.equal(later.detectedUnarchives.length, 0);
  assert.equal(findSkipped(later, 'ui-revived')?.reasonCode, REASON_CODES.UNARCHIVE_PERMANENT_HOLD);

  // Explicit cooldown / off remain fully supported
  const cooldown = evaluatePlan({
    conversations: [conv],
    rules: makeRules((r) => { r.unarchiveProtection = { mode: 'cooldown', cooldownDays: 14 }; }),
    state: stateLater,
    nowMs: NOW_MS,
  });
  assert.deepEqual(cooldown.toArchive.map((c) => c.id), ['ui-revived']);
  const off = evaluatePlan({
    conversations: [conv],
    rules: makeRules((r) => { r.unarchiveProtection = { mode: 'off', cooldownDays: 14 }; }),
    state: stateLater,
    nowMs: NOW_MS,
  });
  assert.deepEqual(off.toArchive.map((c) => c.id), ['ui-revived']);

  // Legacy v1 config omitting unarchiveProtection / quickRules validates and inherits permanent default
  const legacy = validateRules({
    schemaVersion: 1,
    enabled: true,
    dryRun: true,
    defaults: { idleDays: 14, keepRecent: 5 },
  });
  assert.equal(legacy.ok, true, JSON.stringify(legacy.errors));
  assert.equal(legacy.rules.unarchiveProtection.mode, 'permanent');
  assert.equal(legacy.rules.defaults.idleDays, 14, 'Explicit legacy idleDays must be preserved');
  assert.deepEqual(legacy.rules.quickRules, []);

  // Legacy config explicitly pinning cooldown keeps cooldown
  const legacyCooldown = validateRules({ schemaVersion: 1, unarchiveProtection: { mode: 'cooldown', cooldownDays: 7 } });
  assert.equal(legacyCooldown.ok, true, JSON.stringify(legacyCooldown.errors));
  assert.equal(legacyCooldown.rules.unarchiveProtection.mode, 'cooldown');
  assert.equal(legacyCooldown.rules.unarchiveProtection.cooldownDays, 7);
});

// ============================================================================
// 18. Flexibility upgrade #2: Rule Shadowing fix (#6) - disabled project blocks quickRules
// ============================================================================

test('Rule Shadowing #6: projects.<id>.enabled=false blocks quickRules (tags, projectIds, cached workspacePattern)', () => {
  const rules = makeRules((r) => {
    r.projects['proj-frozen'] = { enabled: false };
    r.projects['ws-frozen'] = { workspacePattern: 'frozen-ws', enabled: false };
    r.quickRules = [
      { name: 'automation', match: { tags: ['automation'] }, idleHours: 1 },
      { name: 'frozen-target', match: { projectIds: ['proj-frozen'] }, idleHours: 1 },
    ];
  });

  const conversations = [
    makeConv('frozen-auto', { projectId: 'proj-frozen', tags: ['automation'], updateDaysAgo: 5 }),
    makeConv('frozen-by-id', { projectId: 'proj-frozen', updateDaysAgo: 5 }),
    makeConv('frozen-ws-auto', { projectId: 'uuid-frozen-ws', tags: ['automation'], updateDaysAgo: 5 }),
    makeConv('open-auto', { projectId: 'proj-alpha', tags: ['automation'], updateDaysAgo: 5 }),
  ];

  const plan = evaluatePlan({
    conversations,
    rules,
    // No trajectory for frozen-ws-auto: disabled scope resolved only via cached workspaces
    state: { knownProjectWorkspaces: { 'uuid-frozen-ws': ['file:///Users/dev/frozen-ws'] } },
    nowMs: NOW_MS,
  });

  assert.deepEqual(plan.toArchive.map((c) => c.id), ['open-auto']);
  assert.equal(plan.toArchive[0].reasonCode, REASON_CODES.QUICK_RULE_MATCHED);
  for (const id of ['frozen-auto', 'frozen-by-id', 'frozen-ws-auto']) {
    const s = findSkipped(plan, id);
    assert.equal(s?.reasonCode, REASON_CODES.PROJECT_RULE_DISABLED, `${id} must be blocked by disabled project`);
    assert.equal(s?.remainingDays, null);
  }
  assert.equal(findSkipped(plan, 'frozen-ws-auto')?.matchedScope, 'ws-frozen');
  assert.equal(plan.toMarkStale.length, 0);
});

// ============================================================================
// 19. Flexibility upgrade #3: quickRules[].match.maxLifespanMinutes (fail-closed)
// ============================================================================

function withCreateTime(conv, createTime) {
  if (createTime === undefined) {
    delete conv.metadata.createTime;
  } else {
    conv.metadata.createTime = createTime;
  }
  return conv;
}

test('maxLifespanMinutes: shallow chats match, long-lived skipped, missing/invalid/negative lifespan fails closed', () => {
  const rules = makeRules((r) => {
    r.quickRules = [{ name: 'shallow-chats', match: { maxLifespanMinutes: 5 }, idleHours: 1 }];
  });

  const ts = (hoursAgo, plusMinutes = 0) => new Date(NOW_MS - hoursAgo * HOUR_MS + plusMinutes * 60_000).toISOString();
  const conversations = [
    withCreateTime(makeConv('shallow-3m', { updateTime: ts(3) }), ts(3, -3)),
    withCreateTime(makeConv('boundary-5m', { updateTime: ts(2) }), ts(2, -5)),
    withCreateTime(makeConv('deep-5m30s', { updateTime: ts(2) }), ts(2, -5.5)),
    withCreateTime(makeConv('deep-2h', { updateTime: ts(2) }), ts(4)),
    withCreateTime(makeConv('missing-create', { updateTime: ts(2) }), undefined),
    withCreateTime(makeConv('garbage-create', { updateTime: ts(2) }), 'not-a-date'),
    withCreateTime(makeConv('negative-lifespan', { updateTime: ts(2) }), ts(2, +10)),
    withCreateTime(makeConv('shallow-too-fresh', { updateTime: ts(0.5) }), ts(0.5, -1)),
    withCreateTime(makeConv('shallow-pinned', { updateTime: ts(3), pinned: true }), ts(3, -1)),
  ];
  const trajectoriesById = new Map([['shallow-3m', { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 2 }]]);

  const plan = evaluatePlan({ conversations, trajectoriesById, rules, nowMs: NOW_MS });
  const archiveMap = new Map(plan.toArchive.map((i) => [i.id, i]));

  assert.deepEqual([...archiveMap.keys()].sort(), ['boundary-5m', 'shallow-3m']);
  for (const id of ['boundary-5m', 'shallow-3m']) {
    assert.equal(archiveMap.get(id).reasonCode, REASON_CODES.QUICK_RULE_MATCHED);
    assert.equal(archiveMap.get(id).quickRuleName, 'shallow-chats');
    assert.equal(archiveMap.get(id).remainingDays, 0);
  }
  assert.equal(archiveMap.get('shallow-3m').lifespanMinutes, 3);
  assert.equal(archiveMap.get('shallow-3m').trajectoryLoaded, true);
  assert.equal(archiveMap.get('boundary-5m').lifespanMinutes, 5);
  assert.equal(archiveMap.get('boundary-5m').trajectoryLoaded, false);

  // Long-lived / fail-closed cases fall through to normal 30d policy -> BELOW_THRESHOLD
  const expectations = {
    'deep-5m30s': 5.5,
    'deep-2h': 120,
    'missing-create': null,
    'garbage-create': null,
    'negative-lifespan': null,
  };
  for (const [id, lifespan] of Object.entries(expectations)) {
    const s = findSkipped(plan, id);
    assert.equal(s?.reasonCode, REASON_CODES.BELOW_THRESHOLD, `${id} must not match maxLifespanMinutes`);
    assert.equal(s?.lifespanMinutes, lifespan, `${id} lifespanMinutes`);
    assert.equal(s?.trajectoryLoaded, false);
  }
  // Still below quickRule idleHours -> BELOW_THRESHOLD within quickRule bucket
  const tooFresh = findSkipped(plan, 'shallow-too-fresh');
  assert.equal(tooFresh?.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(tooFresh?.matchedScope, 'quickRule:shallow-chats');
  assert.ok(tooFresh?.remainingDays > 0);
  // Legal Hold still wins
  assert.equal(findSkipped(plan, 'shallow-pinned')?.reasonCode, REASON_CODES.EXEMPT_PINNED);

  // Combined criteria are AND-ed: shallow but titled chat does not match emptyTitle rule
  const andRules = makeRules((r) => {
    r.quickRules = [{ name: 'shallow-empty', match: { maxLifespanMinutes: 5, emptyTitle: true }, idleHours: 1 }];
  });
  const andPlan = evaluatePlan({
    conversations: [
      withCreateTime(makeConv('titled', { updateTime: ts(3) }), ts(3, -1)),
      withCreateTime(makeConv('empty', { updateTime: ts(3), title: '', summary: '' }), ts(3, -1)),
    ],
    rules: andRules,
    nowMs: NOW_MS,
  });
  assert.deepEqual(andPlan.toArchive.map((c) => c.id), ['empty']);
});

test('validateRules: maxLifespanMinutes must be positive finite; quickRules stay archive-only (action rejected)', () => {
  const okCases = [5, 0.5, 1440];
  for (const v of okCases) {
    const r = createDefaultRules();
    r.quickRules = [{ name: 'shallow', match: { maxLifespanMinutes: v }, idleHours: 1 }];
    const res = validateRules(r);
    assert.equal(res.ok, true, `maxLifespanMinutes=${v} should be valid: ${JSON.stringify(res.errors)}`);
    assert.equal(res.rules.quickRules[0].match.maxLifespanMinutes, v);
  }

  const badCases = [
    ['zero', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['string', '5'],
    ['boolean', true],
  ];
  for (const [label, v] of badCases) {
    const r = createDefaultRules();
    r.quickRules = [{ name: 'shallow', match: { maxLifespanMinutes: v }, idleHours: 1 }];
    const res = validateRules(r);
    assert.equal(res.ok, false, `maxLifespanMinutes ${label} must be rejected`);
    assert.ok(res.errors.length > 0);
  }

  for (const action of ['keep', 'archive']) {
    const r = createDefaultRules();
    r.quickRules = [{ name: 'shallow', action, match: { maxLifespanMinutes: 5 }, idleHours: 1 }];
    assert.equal(validateRules(r).ok, false, `quickRules action="${action}" must be rejected`);
  }
});

// ============================================================================
// 20. Flexibility upgrade #4: state.knownProjectWorkspaces fallback for workspacePattern
// ============================================================================

test('knownProjectWorkspaces: cached workspaces keep workspacePattern matching when trajectory is absent; live trajectory wins', () => {
  const rules = makeRules((r) => {
    r.projects['scratch-scope'] = { workspacePattern: 'scratch-demo', idleDays: 3 };
  });
  const conv = makeConv('ws-chat', { projectId: 'uuid-scratch', updateDaysAgo: 5 });
  const cacheState = { knownProjectWorkspaces: { 'uuid-scratch': ['file:///Users/dev/scratch-demo'] } };

  // No trajectory, no cache -> falls back to default 30d policy
  const noCache = evaluatePlan({ conversations: [conv], rules, nowMs: NOW_MS });
  assert.equal(noCache.toArchive.length, 0);
  assert.equal(findSkipped(noCache, 'ws-chat')?.idleDaysThreshold, 30);

  // No trajectory (post-restart) but cached workspace -> project scope still applies
  const withCache = evaluatePlan({ conversations: [conv], rules, state: cacheState, nowMs: NOW_MS });
  assert.deepEqual(withCache.toArchive.map((c) => c.id), ['ws-chat']);
  assert.equal(withCache.toArchive[0].reasonCode, REASON_CODES.IDLE_TTL_EXCEEDED);
  assert.equal(withCache.toArchive[0].matchedScope, 'scratch-scope');
  assert.equal(withCache.toArchive[0].idleDaysThreshold, 3);
  assert.equal(withCache.toArchive[0].trajectoryLoaded, false);

  // Live trajectory with different workspace takes precedence over stale cache
  const live = evaluatePlan({
    conversations: [conv],
    trajectoriesById: new Map([['ws-chat', {
      status: 'CASCADE_RUN_STATUS_IDLE',
      workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/other-repo' }],
    }]]),
    rules,
    state: cacheState,
    nowMs: NOW_MS,
  });
  assert.equal(live.toArchive.length, 0);
  assert.equal(findSkipped(live, 'ws-chat')?.idleDaysThreshold, 30);
  assert.equal(findSkipped(live, 'ws-chat')?.trajectoryLoaded, true);

  // Malformed cache is ignored safely
  const malformed = evaluatePlan({
    conversations: [conv],
    rules,
    state: { knownProjectWorkspaces: { 'uuid-scratch': 'file:///Users/dev/scratch-demo' } },
    nowMs: NOW_MS,
  });
  assert.equal(malformed.toArchive.length, 0);
});

// ============================================================================
// 21. Flexibility upgrade #5: explain metadata on evaluated items
// ============================================================================

test('evaluatePlan exposes rankInBucket, keepRecent, idleDaysThreshold, remainingDays, lifespanMinutes, trajectoryLoaded', () => {
  const rules = makeRules((r) => {
    r.defaults.keepRecent = 1;
    r.defaults.idleDays = 10;
  });
  const conversations = [
    makeConv('m1', { updateDaysAgo: 2 }),
    makeConv('m2', { updateDaysAgo: 4 }),
    makeConv('m3', { updateDaysAgo: 20, createDaysAgo: 20.5 }),
    makeConv('m-pin', { updateDaysAgo: 50, pinned: true }),
  ];
  const trajectoriesById = new Map([['m3', { status: 'CASCADE_RUN_STATUS_IDLE' }]]);
  const plan = evaluatePlan({ conversations, trajectoriesById, rules, nowMs: NOW_MS });

  const m1 = findSkipped(plan, 'm1');
  assert.equal(m1.reasonCode, REASON_CODES.KEEP_RECENT_FLOOR);
  assert.equal(m1.rankInBucket, 1);
  assert.equal(m1.keepRecent, 1);
  assert.equal(m1.idleDaysThreshold, 10);
  assert.equal(m1.remainingDays, null);
  assert.equal(m1.trajectoryLoaded, false);

  const m2 = findSkipped(plan, 'm2');
  assert.equal(m2.reasonCode, REASON_CODES.BELOW_THRESHOLD);
  assert.equal(m2.rankInBucket, 2);
  assert.ok(Math.abs(m2.remainingDays - 6) < 0.01, `Expected ~6 remainingDays, got ${m2.remainingDays}`);

  const m3 = plan.toArchive.find((i) => i.id === 'm3');
  assert.ok(m3, 'm3 should be archived');
  assert.equal(m3.rankInBucket, 3);
  assert.equal(m3.remainingDays, 0);
  assert.equal(m3.trajectoryLoaded, true);
  assert.equal(m3.lifespanMinutes, 720);

  const pin = findSkipped(plan, 'm-pin');
  assert.equal(pin.reasonCode, REASON_CODES.EXEMPT_PINNED);
  assert.equal(pin.remainingDays, null);
  assert.equal(pin.rankInBucket, null);
});
