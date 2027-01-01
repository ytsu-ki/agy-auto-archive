import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { startFakeLs } from './fake-ls.mjs';
import { validateRules, createDefaultRules, DEFAULT_RULES } from '../lib/rules.mjs';
import { redactSecret, discoverEndpoint } from '../lib/ls-client.mjs';
import { acquireLock, loadState } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'auto-archive.mjs');
const RUN_SH_PATH = path.join(REPO_ROOT, 'sidecars', 'sweeper', 'run.sh');
const INSTALL_SH_PATH = path.join(REPO_ROOT, 'scripts', 'install-plugin.sh');

const DAY_MS = 86_400_000;

function isoDaysAgo(days) {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

function makeConv(id, {
  projectId = 'proj-main',
  parentConversationId,
  updateDaysAgo = 30,
  runState = 'RUN_STATE_IDLE',
  title = `Title ${id}`,
  summary = `Summary ${id}`,
  pinned,
  starred,
  archived,
  tags,
  createTime,
} = {}) {
  const metadata = {
    createTime: createTime !== undefined ? createTime : isoDaysAgo(Math.max(updateDaysAgo + 5, 40)),
    projectId,
    rootConversationId: parentConversationId || id,
  };
  if (parentConversationId) metadata.parentConversationId = parentConversationId;
  const annotations = { title };
  if (pinned !== undefined) annotations.pinned = pinned;
  if (starred !== undefined) annotations.starred = starred;
  if (archived !== undefined) annotations.archived = archived;
  if (tags !== undefined) annotations.tags = tags;
  return {
    id,
    metadata,
    annotations,
    state: {
      summary,
      runState,
      updateTime: isoDaysAgo(updateDaysAgo),
    },
  };
}

async function makeTempDir(prefix = 'auto-archive-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function runCli(args, { homeDir, ls, extraEnv = {} }) {
  const env = {
    ...process.env,
    AUTO_ARCHIVE_HOME: homeDir,
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    ANTIGRAVITY_CONVERSATION_ID: extraEnv.ANTIGRAVITY_CONVERSATION_ID ?? '',
    ANTIGRAVITY_ROOT_CONVERSATION_ID: extraEnv.ANTIGRAVITY_ROOT_CONVERSATION_ID ?? '',
    ...extraEnv,
  };

  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

async function writeRulesFile(homeDir, mutator) {
  const rules = createDefaultRules();
  rules.dryRun = false;
  rules.defaults.keepRecent = 0;
  rules.safety.minChatsForRatioCheck = 100;
  if (mutator) mutator(rules);
  await fs.mkdir(homeDir, { recursive: true });
  await fs.writeFile(path.join(homeDir, 'rules.json'), JSON.stringify(rules, null, 2) + '\n', 'utf8');
  return rules;
}

async function spawnAndWaitDeadPid() {
  const { stdout } = await execFileAsync(process.execPath, ['-e', 'console.log(process.pid)']);
  return Number.parseInt(stdout.trim(), 10);
}

// ============================================================================
// 1. rules.example.json validation
// ============================================================================

test('rules.example.json is valid JSON and passes strict validateRules', async () => {
  const raw = await fs.readFile(path.join(REPO_ROOT, 'rules.example.json'), 'utf8');
  const parsed = JSON.parse(raw);
  const res = validateRules(parsed);
  assert.equal(res.ok, true, `rules.example.json failed validateRules: ${JSON.stringify(res.errors)}`);
  assert.equal(res.rules.dryRun, true, 'rules.example.json must default to safe dryRun: true');
  assert.deepStrictEqual(parsed, JSON.parse(JSON.stringify(DEFAULT_RULES)), 'rules.example.json must mirror DEFAULT_RULES');
  assert.equal(parsed.defaults.idleDays, 30);
  assert.equal(parsed.unarchiveProtection.mode, 'permanent');
});

// ============================================================================
// 2. Missing rules.json bootstraps safe dryRun: true; malformed fails closed
// ============================================================================

test('Missing rules.json on run bootstraps safe dryRun: true and makes 0 archive writes', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('old-1', { updateDaysAgo: 45 }),
      makeConv('old-2', { updateDaysAgo: 50 }),
    ],
  });

  try {
    const res = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, `stderr: ${res.stderr}\nstdout: ${res.stdout}`);
    assert.equal(ls.updateCalls.length, 0, 'Must make 0 archive writes on missing rules bootstrap');
    assert.equal(ls.deleteCalls.length, 0);

    const rulesRaw = await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8');
    const rules = JSON.parse(rulesRaw);
    assert.equal(rules.dryRun, true);
    assert.equal(validateRules(rules).ok, true);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

test('Malformed rules.json (bad JSON or invalid schema) fails closed with non-zero exit and 0 writes', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('old-1', { updateDaysAgo: 45 })],
  });

  try {
    // Bad JSON syntax
    await fs.writeFile(path.join(homeDir, 'rules.json'), '{ "schemaVersion": 1, broken json', 'utf8');
    const badJsonRes = await runCli(['run', '--json'], { homeDir, ls });
    assert.notEqual(badJsonRes.code, 0, 'Bad JSON must exit non-zero');
    assert.equal(ls.updateCalls.length, 0);
    assert.equal(ls.deleteCalls.length, 0);

    const state1 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state1.lastStatus, 'paused_invalid_rules');

    // Invalid schema
    const badSchema = createDefaultRules();
    badSchema.dryRun = false;
    badSchema.defaults.idleDays = -10;
    await fs.writeFile(path.join(homeDir, 'rules.json'), JSON.stringify(badSchema), 'utf8');

    const badSchemaRes = await runCli(['run', '--json'], { homeDir, ls });
    assert.notEqual(badSchemaRes.code, 0, 'Invalid schema must exit non-zero');
    assert.equal(ls.updateCalls.length, 0);
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. dry-run vs run parity, non-monotonic pagination, unset field preservation, idempotency
// ============================================================================

test('dry-run matches live run identically across multi-page non-monotonic pagination and 2nd run is idempotent', async () => {
  const homeDir = await makeTempDir();
  // Intentionally non-monotonic order + maxServerPageSize: 2 to force 3 pages
  const ls = await startFakeLs({
    maxServerPageSize: 2,
    conversations: [
      makeConv('c-old-a', { updateDaysAgo: 30, title: 'Old A', tags: ['work'] }),
      makeConv('c-fresh', { updateDaysAgo: 1, title: 'Fresh Chat' }),
      makeConv('c-old-b', { updateDaysAgo: 45, title: 'Old B', tags: ['notes'] }),
      makeConv('c-pinned', { updateDaysAgo: 60, title: 'Pinned', pinned: true }),
      makeConv('c-old-c', { updateDaysAgo: 20, title: 'Old C' }),
    ],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.keepRecent = 1;
    });

    const dryRes = await runCli(['dry-run', '--json'], { homeDir, ls });
    assert.equal(dryRes.code, 0, dryRes.stderr);
    assert.equal(ls.updateCalls.length, 0);
    assert.ok(ls.listCalls.length >= 3, `Expected multi-page pagination (>=3 calls), got ${ls.listCalls.length}`);

    const dryJson = JSON.parse(dryRes.stdout);
    const dryPlan = dryJson.plan || dryJson;
    const expectedIds = dryPlan.toArchive.map((c) => c.id);
    assert.deepEqual(expectedIds, ['c-old-b', 'c-old-a', 'c-old-c']);

    // Live run
    ls.resetCallLogs();
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    assert.equal(ls.deleteCalls.length, 0);
    assert.deepEqual(
      ls.updateCalls.map((c) => c.body.conversationId),
      expectedIds,
    );

    // Unset fields preserved on archived conversations
    const archivedA = ls.getConversationState('c-old-a');
    assert.equal(archivedA.annotations.archived, true);
    assert.equal(archivedA.annotations.title, 'Old A');
    assert.deepEqual(archivedA.annotations.tags, ['work']);
    assert.equal(ls.getConversationState('c-pinned').annotations.archived, undefined);
    assert.equal(ls.getConversationState('c-fresh').annotations.archived, undefined);

    // Second run is strictly idempotent
    ls.resetCallLogs();
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.updateCalls.length, 0, '2nd run must archive 0 items');
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Scheduled interval gating
// ============================================================================

test('run --scheduled gates second immediate tick without hitting LS', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('fresh-1', { updateDaysAgo: 1 })],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.schedule.intervalMinutes = 60;
    });

    const tick1 = await runCli(['run', '--scheduled', '--json'], { homeDir, ls });
    assert.equal(tick1.code, 0, tick1.stderr);
    assert.ok(ls.listCalls.length >= 1, 'First scheduled tick should scan LS');

    ls.resetCallLogs();
    const tick2 = await runCli(['run', '--scheduled', '--json'], { homeDir, ls });
    assert.equal(tick2.code, 0, tick2.stderr);
    assert.equal(ls.calls.length, 0, 'Second immediate scheduled tick must skip without hitting LS');
    const out2 = JSON.parse(tick2.stdout);
    assert.equal(out2.status, 'interval_not_elapsed');
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Concurrency lockfile: active lock blocks, stale dead-PID lock reclaimed
// ============================================================================

test('Concurrency lockfile blocks active lock and reclaims stale dead-PID lock', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('old-1', { updateDaysAgo: 30 })],
  });

  try {
    await writeRulesFile(homeDir);
    const lockPath = path.join(homeDir, 'run.lock');

    // Active lock held by our live test process PID
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');

    const manualBlocked = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(manualBlocked.code, 2, `Manual run should exit 2 when locked; got ${manualBlocked.code}`);
    assert.equal(ls.calls.length, 0);

    const schedBlocked = await runCli(['run', '--scheduled', '--json'], { homeDir, ls });
    assert.equal(schedBlocked.code, 0, 'Scheduled run should exit 0 cleanly when locked');
    assert.equal(JSON.parse(schedBlocked.stdout).status, 'skipped_locked');
    assert.equal(ls.calls.length, 0);

    // Stale lock with guaranteed dead PID
    const deadPid = await spawnAndWaitDeadPid();
    await fs.writeFile(lockPath, JSON.stringify({ pid: deadPid, createdAt: Date.now() }), 'utf8');

    const reclaimed = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(reclaimed.code, 0, `Stale lock should be reclaimed; stderr: ${reclaimed.stderr}`);
    assert.equal(ls.updateCalls.length, 1);
    assert.equal(ls.getConversationState('old-1').annotations.archived, true);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Pre-archive TOCTOU guard
// ============================================================================

test('Pre-archive TOCTOU guard aborts archiving if conversation mutates before GetConversation', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('mutated-time', { updateDaysAgo: 40 }),
      makeConv('mutated-pinned', { updateDaysAgo: 38 }),
      makeConv('mutated-running', { updateDaysAgo: 36 }),
      makeConv('stable-chat', { updateDaysAgo: 35 }),
    ],
  });

  // Simulate mid-run mutations between ListConversations and GetConversation
  ls.onGetConversation((conv) => {
    if (conv.id === 'mutated-time') {
      conv.state.updateTime = new Date().toISOString();
    } else if (conv.id === 'mutated-pinned') {
      conv.annotations.pinned = true;
    } else if (conv.id === 'mutated-running') {
      conv.state.runState = 'RUN_STATE_RUNNING';
    }
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.safety.requireFreshCheck = true;
    });

    const res = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(ls.deleteCalls.length, 0);

    assert.equal(ls.getConversationState('mutated-time').annotations.archived, undefined, 'Time-bumped chat MUST NOT be archived');
    assert.equal(ls.getConversationState('mutated-pinned').annotations.archived, undefined, 'Newly pinned chat MUST NOT be archived');
    assert.equal(ls.getConversationState('mutated-running').annotations.archived, undefined, 'Newly running chat MUST NOT be archived');
    assert.equal(ls.getConversationState('stable-chat').annotations.archived, true, 'Unmodified candidate should still be archived');
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Pre-archive active-child guard even when GetAllCascadeTrajectories returns HTTP 500
// ============================================================================

test('Pre-archive active-child guard protects parent chat even when GetAllCascadeTrajectories fails with 500', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    trajectoriesFailure: { status: 500, message: 'Internal trajectories failure' },
    conversations: [
      makeConv('parent-with-active-child', { updateDaysAgo: 40, runState: 'RUN_STATE_IDLE' }),
      makeConv('parent-with-idle-child', { updateDaysAgo: 35, runState: 'RUN_STATE_IDLE' }),
    ],
    childrenByParent: {
      'parent-with-active-child': [
        makeConv('worker-running', { parentConversationId: 'parent-with-active-child', updateDaysAgo: 0, runState: 'RUN_STATE_RUNNING' }),
      ],
      'parent-with-idle-child': [
        makeConv('worker-idle', { parentConversationId: 'parent-with-idle-child', updateDaysAgo: 35, runState: 'RUN_STATE_IDLE' }),
      ],
    },
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.safety.enrichWithTrajectories = true;
      r.safety.requireChildCheck = true;
    });

    const res = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(ls.trajectoryCalls.length >= 1, 'Should attempt trajectory enrichment before falling back');
    assert.equal(ls.deleteCalls.length, 0);

    assert.equal(
      ls.getConversationState('parent-with-active-child').annotations.archived,
      undefined,
      'Parent with running child MUST be protected even when trajectories 500',
    );
    assert.equal(
      ls.getConversationState('parent-with-idle-child').annotations.archived,
      true,
      'Parent whose children are all idle should be archived',
    );
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. unarchive --batch last + re-archive protection
// ============================================================================

test('unarchive --batch last restores archived chats, writes watermarks, and prevents re-archive', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('batch-a', { updateDaysAgo: 40 }),
      makeConv('batch-b', { updateDaysAgo: 35 }),
    ],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.unarchiveProtection = { mode: 'cooldown', cooldownDays: 14 };
    });

    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    assert.equal(ls.getConversationState('batch-a').annotations.archived, true);
    assert.equal(ls.getConversationState('batch-b').annotations.archived, true);

    ls.resetCallLogs();
    const undoRes = await runCli(['unarchive', '--batch', 'last', '--json'], { homeDir, ls });
    assert.equal(undoRes.code, 0, undoRes.stderr);
    assert.equal(ls.getConversationState('batch-a').annotations.archived, false);
    assert.equal(ls.getConversationState('batch-b').annotations.archived, false);

    const state = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.ok(state.unarchivedWatermarks['batch-a']?.unarchivedAt);
    assert.ok(state.unarchivedWatermarks['batch-b']?.unarchivedAt);

    // Subsequent run must NOT re-archive restored chats!
    ls.resetCallLogs();
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.updateCalls.length, 0, 'Restored chats must not be re-archived');
    assert.equal(ls.getConversationState('batch-a').annotations.archived, false);
    assert.equal(ls.getConversationState('batch-b').annotations.archived, false);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. rules set atomic update & validation
// ============================================================================

test('rules set updates valid keys atomically and rejects invalid keys without corrupting rules.json', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs();

  try {
    const initRes = await runCli(['rules', 'init'], { homeDir, ls });
    assert.equal(initRes.code, 0, initRes.stderr);

    const set1 = await runCli(['rules', 'set', 'defaults.idleDays', '7'], { homeDir, ls });
    assert.equal(set1.code, 0, set1.stderr);
    const set2 = await runCli(['rules', 'set', 'dryRun', 'false'], { homeDir, ls });
    assert.equal(set2.code, 0, set2.stderr);

    const beforeInvalid = await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8');
    const parsedBefore = JSON.parse(beforeInvalid);
    assert.equal(parsedBefore.defaults.idleDays, 7);
    assert.equal(parsedBefore.dryRun, false);

    // Invalid mutations must exit non-zero and leave rules.json intact
    const bad1 = await runCli(['rules', 'set', 'defaults.idleDays', '-3'], { homeDir, ls });
    assert.notEqual(bad1.code, 0);
    const bad2 = await runCli(['rules', 'set', 'unknownField', 'true'], { homeDir, ls });
    assert.notEqual(bad2.code, 0);
    const bad3 = await runCli(['rules', 'set', 'projects.outside-of-project.exemptions', '{"pinned":false}'], { homeDir, ls });
    assert.notEqual(bad3.code, 0);

    const afterInvalid = await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8');
    assert.equal(afterInvalid, beforeInvalid, 'Invalid rules set must not corrupt rules.json');
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. Minimal-PATH sidecar smoke test
// ============================================================================

test('sidecars/sweeper/run.sh --dry-run succeeds under minimal PATH', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('old-1', { updateDaysAgo: 40 })],
  });

  try {
    await writeRulesFile(homeDir);
    const { stdout, stderr } = await execFileAsync(
      '/usr/bin/env',
      [
        '-i',
        'PATH=/usr/bin:/bin',
        `HOME=${os.homedir()}`,
        `AUTO_ARCHIVE_HOME=${homeDir}`,
        `ANTIGRAVITY_LS_ADDRESS=${ls.address}`,
        `ANTIGRAVITY_CSRF_TOKEN=${ls.csrfToken}`,
        '/bin/sh',
        RUN_SH_PATH,
        '--dry-run',
        '--json',
      ],
      {
        cwd: path.dirname(RUN_SH_PATH),
        timeout: 15_000,
      },
    );

    const parsed = JSON.parse(stdout);
    assert.ok(parsed && typeof parsed === 'object', `Unexpected stdout: ${stdout}, stderr: ${stderr}`);
    assert.equal(ls.updateCalls.length, 0, 'Sidecar --dry-run must make 0 archive writes');
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 11. install-plugin.sh staging & agy plugin validate --strict --json
// ============================================================================

test('scripts/install-plugin.sh --dest <tmpdir> stages clean bundle without test/ and passes strict validation', async () => {
  const destDir = await makeTempDir('auto-archive-pkg-');
  try {
    const { stdout, stderr } = await execFileAsync('bash', [INSTALL_SH_PATH, '--dest', destDir], {
      cwd: REPO_ROOT,
      timeout: 30_000,
    });

    // Required files present
    for (const rel of [
      'plugin.json',
      'README.md',
      'rules.example.json',
      'lib/rules.mjs',
      'lib/policy.mjs',
      'lib/ls-client.mjs',
      'lib/store.mjs',
      'scripts/auto-archive.mjs',
      'sidecars/sweeper/sidecar.json',
      'sidecars/sweeper/run.sh',
      'skills/auto-archive/SKILL.md',
    ]) {
      await fs.access(path.join(destDir, rel));
    }

    // test/ and build/ must NOT be copied into the installed bundle
    await assert.rejects(() => fs.access(path.join(destDir, 'test')));
    await assert.rejects(() => fs.access(path.join(destDir, 'build')));

    // Validate installed bundle directly with agy plugin validate --strict --json
    const agyBin = path.join(os.homedir(), '.local', 'bin', 'agy');
    const agyCmd = await fs.access(agyBin).then(() => agyBin).catch(() => 'agy');
    const valRes = await execFileAsync(agyCmd, ['plugin', 'validate', '--strict', '--json', destDir], {
      cwd: REPO_ROOT,
      timeout: 30_000,
    });
    const report = JSON.parse(valRes.stdout);
    const findings = report.findings || report.errors || [];
    assert.equal(findings.length, 0, `Expected 0 validation findings, got: ${valRes.stdout}\ninstall stdout: ${stdout}\ninstall stderr: ${stderr}`);
  } finally {
    await fs.rm(destDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 12. Secret redaction across stdout, stderr, state.json, last-plan.json, audit.jsonl
// ============================================================================

test('CSRF token is strictly redacted from stdout, stderr, and all persisted files even on 401/500 errors', async () => {
  const SECRET = 'ULTRA_SECRET_CSRF_TOKEN_DO_NOT_LEAK_429183';
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    csrfToken: SECRET,
    conversations: [makeConv('old-1', { updateDaysAgo: 40 })],
  });

  async function assertNoSecretLeak(label, stdout, stderr) {
    assert.equal(stdout.includes(SECRET), false, `[${label}] CSRF leaked in stdout!`);
    assert.equal(stderr.includes(SECRET), false, `[${label}] CSRF leaked in stderr!`);
    for (const file of ['state.json', 'last-plan.json', 'audit.jsonl', 'rules.json']) {
      const p = path.join(homeDir, file);
      try {
        const content = await fs.readFile(p, 'utf8');
        assert.equal(content.includes(SECRET), false, `[${label}] CSRF leaked in ${file}!`);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
  }

  try {
    await writeRulesFile(homeDir);

    // 1. Forced 500 on trajectories (echoing secret) + forced 500 on UpdateConversation (echoing secret)
    ls.setTrajectoriesFailure({ status: 500, message: 'boom', echoSecret: true });
    ls.setEndpointFailure('/product.v1.ConversationService/UpdateConversation', {
      status: 500,
      message: 'update boom',
      echoSecret: true,
    });
    const res500 = await runCli(['run', '--json'], { homeDir, ls });
    await assertNoSecretLeak('500-update', res500.stdout, res500.stderr);

    // 2. Forced 401 on ListConversations (echoing secret)
    ls.setEndpointFailure('/product.v1.ConversationService/UpdateConversation', null);
    ls.setEndpointFailure('/product.v1.ConversationService/ListConversations', {
      status: 401,
      message: 'bad auth',
      echoSecret: true,
    });
    const res401 = await runCli(['run', '--json'], { homeDir, ls });
    assert.notEqual(res401.code, 0);
    await assertNoSecretLeak('401-list', res401.stdout, res401.stderr);

    // 3. Normal live run
    ls.setEndpointFailure('/product.v1.ConversationService/ListConversations', null);
    ls.setTrajectoriesFailure(null);
    const resOk = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(resOk.code, 0, resOk.stderr);
    await assertNoSecretLeak('normal-run', resOk.stdout, resOk.stderr);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 13. End-to-end Two-Phase Grace Period (stale tag mark / clear / archive) & status/audit CLI
// ============================================================================

test('Two-Phase Grace Period marks stale tag preserving existing tags, clears on renewal, and status/audit work', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('grace-target', { updateDaysAgo: 25, tags: ['existing-tag'] }),
      makeConv('grace-renewed', { updateDaysAgo: 1, tags: ['existing-tag', 'auto-archive:stale'] }),
    ],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.graceDays = 3;
      r.defaults.staleTag = 'auto-archive:stale';
    });

    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    assert.equal(ls.deleteCalls.length, 0);

    // grace-target gets staleTag appended without losing existing-tag and is NOT archived yet
    const targetAfter1 = ls.getConversationState('grace-target');
    assert.equal(targetAfter1.annotations.archived, undefined);
    assert.ok(targetAfter1.annotations.tags.includes('existing-tag'));
    assert.ok(targetAfter1.annotations.tags.includes('auto-archive:stale'));

    // grace-renewed has staleTag removed while keeping existing-tag
    const renewedAfter1 = ls.getConversationState('grace-renewed');
    assert.equal(renewedAfter1.annotations.archived, undefined);
    assert.ok(renewedAfter1.annotations.tags.includes('existing-tag'));
    assert.equal(renewedAfter1.annotations.tags.includes('auto-archive:stale'), false);

    // Backdate staleMarks in state.json to simulate 4 days elapsed -> 2nd run archives grace-target
    const statePath = path.join(homeDir, 'state.json');
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    state.staleMarks['grace-target'].markedAt = isoDaysAgo(4);
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');

    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.getConversationState('grace-target').annotations.archived, true);

    // status and audit subcommands succeed with valid JSON
    const statusRes = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.rules.enabled, true);
    assert.equal(statusJson.state.counts.archivedByPlugin, 1);
    assert.ok(statusJson.latestAudit, 'Expected latestAudit in status output');

    const auditRes = await runCli(['audit', '--limit', '10', '--json'], { homeDir, ls });
    assert.equal(auditRes.code, 0, auditRes.stderr);
    const auditJson = JSON.parse(auditRes.stdout);
    const entries = Array.isArray(auditJson) ? auditJson : auditJson.entries;
    assert.ok(Array.isArray(entries) && entries.length >= 1, `Expected audit entries, got: ${auditRes.stdout}`);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 14. ls-client discoverEndpoint / redactSecret & store acquireLock edge cases
// ============================================================================

test('ls-client redactSecret and discoverEndpoint Tier 1 / Tier 2 hub_file fallback', async () => {
  const secret = 'tok/with+special=chars&99';
  const redacted = redactSecret(`err ${secret} enc=${encodeURIComponent(secret)}`, secret);
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes(encodeURIComponent(secret)), false);

  // Tier 1: explicit env wins
  const envEp = discoverEndpoint({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43210', ANTIGRAVITY_CSRF_TOKEN: 'env-tok' },
  });
  assert.equal(envEp.source, 'env');
  assert.equal(envEp.address, 'http://127.0.0.1:43210');
  assert.equal(envEp.csrfToken, 'env-tok');

  // Tier 2: hub_*.json ancestor PID match & single-hub fallback
  const fakeAppData = await makeTempDir('auto-archive-appdata-');
  const daemonDir = path.join(fakeAppData, 'daemon');
  await fs.mkdir(daemonDir, { recursive: true });
  try {
    const deadPid = await spawnAndWaitDeadPid();
    await fs.writeFile(
      path.join(daemonDir, 'hub_11111.json'),
      JSON.stringify({ pid: deadPid, httpPort: 11111, csrfToken: 'dead-tok' }),
    );
    await fs.writeFile(
      path.join(daemonDir, 'hub_22222.json'),
      JSON.stringify({ pid: process.pid, httpPort: 22222, csrfToken: 'live-tok' }),
    );

    const hubEp = discoverEndpoint({ env: {}, appDataDir: fakeAppData, pid: process.pid });
    assert.equal(hubEp.source, 'hub_file');
    assert.equal(hubEp.address, 'http://127.0.0.1:22222');
    assert.equal(hubEp.csrfToken, 'live-tok');
  } finally {
    await fs.rm(fakeAppData, { recursive: true, force: true });
  }
});

test('store acquireLock reclaims age-expired lock and guards release ownership', async () => {
  const homeDir = await makeTempDir('auto-archive-lock-');
  try {
    const lockPath = path.join(homeDir, 'run.lock');
    // Write a lock held by live PID (ourselves) but timestamped 20 minutes ago
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAtMs: Date.now() - 20 * 60_000, nonce: 'old' }),
    );

    const lock = acquireLock(homeDir, { staleMs: 60_000 });
    assert.equal(lock.acquired, true, 'Expired lock should be reclaimed');
    const second = acquireLock(homeDir, { staleMs: 60_000 });
    assert.equal(second.acquired, false, 'Active non-expired lock must block');
    lock.release();

    const third = acquireLock(homeDir, { staleMs: 60_000 });
    assert.equal(third.acquired, true, 'Lock should be acquirable after release');
    third.release();
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 15. unarchive lock contention & finally release
// ============================================================================

test('unarchive acquires run.lock when live (exit 2 if locked, dry-run unaffected, releases on error & success)', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('lock-chat', { updateDaysAgo: 40 })],
  });

  try {
    await writeRulesFile(homeDir);

    // Archive one batch first
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    assert.equal(ls.getConversationState('lock-chat').annotations.archived, true);

    // Hold active lock via live test process PID
    const lockPath = path.join(homeDir, 'run.lock');
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');

    ls.resetCallLogs();
    // 1. Live unarchive must exit 2 with status: "locked" and make 0 LS calls
    const blocked = await runCli(['unarchive', '--batch', 'last', '--json'], { homeDir, ls });
    assert.equal(blocked.code, 2, `Expected exit 2 when locked, got ${blocked.code}; stderr=${blocked.stderr}`);
    const blockedJson = JSON.parse(blocked.stderr);
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.status, 'locked');
    assert.equal(blockedJson.action, 'unarchive');
    assert.equal(ls.calls.length, 0);

    // 2. Dry-run unarchive must remain read-only and exit 0 even while lock is held
    const dryUndo = await runCli(['unarchive', '--batch', 'last', '--dry-run', '--json'], { homeDir, ls });
    assert.equal(dryUndo.code, 0, dryUndo.stderr);
    const dryUndoJson = JSON.parse(dryUndo.stdout);
    assert.equal(dryUndoJson.ok, true);
    assert.equal(dryUndoJson.mode, 'dry_run');
    assert.equal(dryUndoJson.targets.length, 1);
    assert.equal(ls.calls.length, 0);

    // Release our artificial lock
    await fs.unlink(lockPath);

    // 3. Failed unarchive (unknown batch) must still release run.lock in finally
    const badBatch = await runCli(['unarchive', '--batch', 'batch-does-not-exist', '--json'], { homeDir, ls });
    assert.equal(badBatch.code, 1);
    await assert.rejects(() => fs.access(lockPath), 'run.lock must be released after failed unarchive');

    // 4. Live unarchive now succeeds and releases run.lock afterwards
    const restored = await runCli(['unarchive', '--batch', 'last', '--json'], { homeDir, ls });
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(ls.getConversationState('lock-chat').annotations.archived, false);
    await assert.rejects(() => fs.access(lockPath), 'run.lock must be released after successful unarchive');
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 16. P0-1: Silent no-op & 404 evicted ghost quarantine end-to-end
// ============================================================================

test('P0-1: live run quarantines silentNoopIds and notFoundIds without polluting archivedByPlugin or emitting false detectedUnarchives', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('ghost-noop', { updateDaysAgo: 40, title: 'Silent Noop Ghost' }),
      makeConv('ghost-404', { updateDaysAgo: 38, title: 'Evicted 404 Ghost' }),
      makeConv('normal-old', { updateDaysAgo: 35, title: 'Normal Old Chat' }),
    ],
    silentNoopIds: ['ghost-noop'],
    notFoundIds: ['ghost-404'],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.keepRecent = 0;
      r.safety.quarantineDays = 7;
    });

    // Run 1: normal-old archives; ghost-noop and ghost-404 are quarantined cleanly (exit 0)
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, `Expected exit 0 when only orphans quarantined; stderr=${run1.stderr}\nstdout=${run1.stdout}`);
    assert.equal(ls.deleteCalls.length, 0);

    assert.equal(ls.getConversationState('normal-old').annotations.archived, true);
    assert.notEqual(ls.getConversationState('ghost-noop').annotations.archived, true);

    const out1 = JSON.parse(run1.stdout);
    assert.equal(out1.summary.quarantinedCount, 2);
    assert.ok(Array.isArray(out1.quarantined) && out1.quarantined.length === 2);

    const state1 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.ok(state1.archivedByPlugin['normal-old']);
    assert.equal(state1.archivedByPlugin['ghost-noop'], undefined, 'silentNoopIds MUST NOT be written to archivedByPlugin');
    assert.equal(state1.archivedByPlugin['ghost-404'], undefined, 'notFoundIds MUST NOT be written to archivedByPlugin');
    assert.equal(state1.quarantinedIds['ghost-noop']?.reason, 'silent_noop');
    assert.equal(state1.quarantinedIds['ghost-404']?.reason, 'http_404_not_found');
    assert.ok(Date.parse(state1.quarantinedIds['ghost-noop'].expiresAt) > Date.now());
    assert.ok(Date.parse(state1.quarantinedIds['ghost-404'].expiresAt) > Date.now());

    // Run 2: quarantined IDs are skipped as QUARANTINED_ORPHAN with 0 UpdateConversation calls & 0 detectedUnarchives
    ls.resetCallLogs();
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.updateCalls.length, 0, '2nd run must make 0 UpdateConversation calls for quarantined orphans');
    assert.equal(ls.deleteCalls.length, 0);

    const out2 = JSON.parse(run2.stdout);
    const plan2 = out2.plan || out2;
    assert.equal(plan2.detectedUnarchives.length, 0, 'Must emit 0 false detectedUnarchives');
    const skipNoop = plan2.skipped.find((s) => s.id === 'ghost-noop');
    const skip404 = plan2.skipped.find((s) => s.id === 'ghost-404');
    assert.equal(skipNoop?.reasonCode, 'QUARANTINED_ORPHAN');
    assert.equal(skip404?.reasonCode, 'QUARANTINED_ORPHAN');

    // status surfaces quarantinedIds count
    const statusRes = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.state.counts.quarantinedIds, 2);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 17. P0-2: ListConversations timeout backoff & healthy recovery
// ============================================================================

test('P0-2: ListConversations timeout activates scheduled backoff with 0 LS calls and resets on healthy scan', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    listDelayMs: 2500,
    conversations: [makeConv('fresh-1', { updateDaysAgo: 1 })],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.schedule.intervalMinutes = 60;
      r.safety.rpcTimeoutMs = 1000;
      r.safety.timeoutBackoffMultiplier = 4;
    });

    // 1. Timeout on scheduled run records consecutiveTimeouts & backoffUntil
    const run1StartedMs = Date.now();
    const run1 = await runCli(['run', '--scheduled', '--json'], { homeDir, ls });
    assert.notEqual(run1.code, 0, 'Timed-out run should exit non-zero');

    const state1 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.ok(state1.consecutiveTimeouts >= 1, `Expected consecutiveTimeouts >= 1, got ${state1.consecutiveTimeouts}`);
    assert.ok(state1.backoffUntil && Date.parse(state1.backoffUntil) > Date.now(), 'Expected future backoffUntil');
    assert.equal(state1.lastStatus, 'timeout_backoff');
    // Round-3: timestamps computed AFTER the 1000ms RPC timeout, and backoff = 60m * 4 * 1 measured from that instant
    const lastRunMs = Date.parse(state1.lastRunAt);
    assert.ok(lastRunMs - run1StartedMs >= 900, `lastRunAt must use post-timeout timestamp (delta=${lastRunMs - run1StartedMs}ms)`);
    assert.equal(Date.parse(state1.backoffUntil) - lastRunMs, 60 * 60_000 * 4, 'backoffUntil must be lastRunAt + backoffMs');

    // 2. Immediate next scheduled run exits 0 with backoff_active and makes 0 LS calls
    ls.resetCallLogs();
    const run2 = await runCli(['run', '--scheduled', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, `Backoff-gated scheduled run must exit 0; stderr=${run2.stderr}`);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.status, 'backoff_active');
    assert.equal(ls.calls.length, 0, 'Backoff-gated scheduled run must make 0 LS calls');

    // 3. Subsequent healthy scan resets consecutiveTimeouts=0, clears backoffUntil, records lastScanDurationMs
    ls.setListDelayMs(0);
    const run3 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run3.code, 0, `Healthy scan should exit 0; stderr=${run3.stderr}`);

    const state3 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state3.consecutiveTimeouts, 0);
    assert.equal(state3.backoffUntil, null);
    assert.equal(typeof state3.lastScanDurationMs, 'number');
    assert.ok(state3.lastScanDurationMs >= 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 18. P1-4: archive --id & archive --project (lock, pinned/--force, running guard, undoable)
// ============================================================================

test('P1-4: archive --id & --project respect run.lock, protect pinned/running appropriately, and undo via unarchive --batch last', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('single-1', { projectId: 'proj-one', updateDaysAgo: 5, title: 'Single Target' }),
      makeConv('bulk-old', { projectId: 'proj-bulk', updateDaysAgo: 20, title: 'Bulk Old' }),
      makeConv('bulk-recent', { projectId: 'proj-bulk', updateDaysAgo: 1, title: 'Bulk Recent' }),
      makeConv('bulk-pinned', { projectId: 'proj-bulk', updateDaysAgo: 20, title: 'Bulk Pinned', pinned: true }),
      makeConv('bulk-running', { projectId: 'proj-bulk', updateDaysAgo: 20, title: 'Bulk Running', runState: 'RUN_STATE_RUNNING' }),
      makeConv('bulk-current', { projectId: 'proj-bulk', updateDaysAgo: 20, title: 'Bulk Current' }),
    ],
  });

  try {
    await writeRulesFile(homeDir);

    // Missing --id and --project -> exit 1
    const noTarget = await runCli(['archive', '--json'], { homeDir, ls });
    assert.equal(noTarget.code, 1);

    // Active run.lock blocks live archive (exit 2), allows --dry-run (exit 0)
    const lockPath = path.join(homeDir, 'run.lock');
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
    ls.resetCallLogs();
    const locked = await runCli(['archive', '--id', 'single-1', '--json'], { homeDir, ls });
    assert.equal(locked.code, 2, `Expected exit 2 when locked; got ${locked.code}, stderr=${locked.stderr}`);
    const lockedJson = JSON.parse(locked.stderr);
    assert.equal(lockedJson.status, 'locked');
    assert.equal(lockedJson.action, 'archive');
    assert.equal(ls.calls.length, 0);

    const dryLocked = await runCli(['archive', '--id', 'single-1', '--dry-run', '--json'], { homeDir, ls });
    assert.equal(dryLocked.code, 0, dryLocked.stderr);
    assert.equal(ls.updateCalls.length, 0);
    await fs.unlink(lockPath);

    // Archive by --id writes audit batch and is undoable via unarchive --batch last
    const archId = await runCli(['archive', '--id', 'single-1', '--json'], { homeDir, ls });
    assert.equal(archId.code, 0, archId.stderr);
    assert.equal(ls.getConversationState('single-1').annotations.archived, true);
    const undoId = await runCli(['unarchive', '--batch', 'last', '--json'], { homeDir, ls });
    assert.equal(undoId.code, 0, undoId.stderr);
    assert.equal(ls.getConversationState('single-1').annotations.archived, false);

    // Archive by --project with --older-than 10d without --force:
    // archives bulk-old; protects bulk-recent (<10d), bulk-pinned, bulk-running, bulk-current
    const archProj = await runCli(['archive', '--project', 'proj-bulk', '--older-than', '10d', '--json'], {
      homeDir,
      ls,
      extraEnv: { ANTIGRAVITY_CONVERSATION_ID: 'bulk-current' },
    });
    assert.equal(archProj.code, 0, archProj.stderr);
    assert.equal(ls.getConversationState('bulk-old').annotations.archived, true);
    assert.notEqual(ls.getConversationState('bulk-recent').annotations.archived, true);
    assert.notEqual(ls.getConversationState('bulk-pinned').annotations.archived, true);
    assert.notEqual(ls.getConversationState('bulk-running').annotations.archived, true);
    assert.notEqual(ls.getConversationState('bulk-current').annotations.archived, true);

    // Archive by --project with --force:
    // archives bulk-pinned & bulk-recent, STILL protects bulk-running and bulk-current!
    const archProjForce = await runCli(['archive', '--project', 'proj-bulk', '--force', '--json'], {
      homeDir,
      ls,
      extraEnv: { ANTIGRAVITY_CONVERSATION_ID: 'bulk-current' },
    });
    assert.equal(archProjForce.code, 0, archProjForce.stderr);
    assert.equal(ls.getConversationState('bulk-pinned').annotations.archived, true);
    assert.equal(ls.getConversationState('bulk-recent').annotations.archived, true);
    assert.notEqual(ls.getConversationState('bulk-running').annotations.archived, true, 'Running chat MUST stay protected even with --force');
    assert.notEqual(ls.getConversationState('bulk-current').annotations.archived, true, 'Current chat MUST stay protected even with --force');
    assert.equal(ls.deleteCalls.length, 0);

    // Undo the --force batch via unarchive --batch last
    const undoProj = await runCli(['unarchive', '--batch', 'last', '--json'], { homeDir, ls });
    assert.equal(undoProj.code, 0, undoProj.stderr);
    assert.equal(ls.getConversationState('bulk-pinned').annotations.archived, false);
    assert.equal(ls.getConversationState('bulk-recent').annotations.archived, false);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 19. P1-4: archived search & projects aggregation
// ============================================================================

test('P1-4: archived searches plugin+manual archived chats and projects aggregates counts & workspaces', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('arch-plugin', { projectId: 'proj-a', archived: true, title: 'Deploy Hotfix Alpha', updateDaysAgo: 2 }),
      makeConv('arch-manual', { projectId: 'proj-a', archived: true, title: 'Manual Deploy Notes', updateDaysAgo: 5 }),
      makeConv('arch-other', { projectId: 'proj-b', archived: true, title: 'Deploy Beta', updateDaysAgo: 1 }),
      makeConv('active-a1', { projectId: 'proj-a', archived: false, pinned: true, title: 'Deploy Active', updateDaysAgo: 1 }),
      makeConv('active-a2', { projectId: 'proj-a', archived: false, title: 'Other Active', updateDaysAgo: 3 }),
      makeConv('active-b1', { projectId: 'proj-b', archived: false, title: 'Beta Active', updateDaysAgo: 4 }),
    ],
    childrenByParent: {
      'active-a1': [
        makeConv('child-a1', { projectId: 'proj-a', parentConversationId: 'active-a1', updateDaysAgo: 1 }),
      ],
    },
    trajectories: {
      'active-a1': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/proj-a' }],
      },
    },
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.projects['proj-a'] = { idleDays: 30 };
    });

    // Mark arch-plugin in state.archivedByPlugin
    await fs.writeFile(
      path.join(homeDir, 'state.json'),
      JSON.stringify({
        version: 1,
        archivedByPlugin: {
          'arch-plugin': { archivedAt: isoDaysAgo(2), batchId: 'batch-xyz', title: 'Deploy Hotfix Alpha', projectId: 'proj-a' },
        },
        unarchivedWatermarks: {},
        staleMarks: {},
        quarantinedIds: {},
      }, null, 2),
      'utf8',
    );

    // 1. archived --query deploy --project proj-a --json
    const archRes = await runCli(['archived', '--query', 'deploy', '--project', 'proj-a', '--json'], { homeDir, ls });
    assert.equal(archRes.code, 0, archRes.stderr);
    const archJson = JSON.parse(archRes.stdout);
    const rows = Array.isArray(archJson) ? archJson : (archJson.items || archJson.conversations || archJson.archived);
    assert.ok(Array.isArray(rows), `Expected archived rows array, got: ${archRes.stdout}`);
    assert.deepEqual(rows.map((r) => r.id), ['arch-plugin', 'arch-manual']);
    assert.equal(rows[0].archivedByPlugin, true);
    assert.equal(rows[0].batchId, 'batch-xyz');
    assert.equal(rows[1].archivedByPlugin, false);

    // 2. projects --json
    const projRes = await runCli(['projects', '--json'], { homeDir, ls });
    assert.equal(projRes.code, 0, projRes.stderr);
    const projJson = JSON.parse(projRes.stdout);
    const projects = Array.isArray(projJson) ? projJson : projJson.projects;
    assert.ok(Array.isArray(projects) && projects.length === 2, `Expected 2 projects, got: ${projRes.stdout}`);
    assert.equal(projects[0].projectId, 'proj-a');
    assert.equal(projects[0].activeCount, 2);
    assert.equal(projects[0].archivedCount, 2);
    assert.equal(projects[0].pinnedCount, 1);
    assert.ok(projects[0].workspaces.includes('file:///Users/dev/proj-a'));
    assert.equal(projects[0].hasRuleOverride, true);
    assert.equal(projects[1].projectId, 'proj-b');
    assert.equal(projects[1].activeCount, 1);
    assert.equal(projects[1].archivedCount, 1);
    assert.equal(projects[1].pinnedCount, 0);
    assert.equal(projects[1].hasRuleOverride, false);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 20. P1-5: discoverEndpoint({ target: "cli", env }) & CLI --target cli
// ============================================================================

test('P1-5: discoverEndpoint target=cli targets antigravity-cli/daemon even when ANTIGRAVITY_LS_ADDRESS is set', async () => {
  const fakeHome = await makeTempDir('auto-archive-target-home-');
  const homeDir = await makeTempDir('auto-archive-target-store-');
  const ls = await startFakeLs({
    conversations: [makeConv('cli-chat', { projectId: 'proj-cli', updateDaysAgo: 2 })],
  });

  try {
    const appDaemon = path.join(fakeHome, '.gemini', 'antigravity', 'daemon');
    const cliDaemon = path.join(fakeHome, '.gemini', 'antigravity-cli', 'daemon');
    await fs.mkdir(appDaemon, { recursive: true });
    await fs.mkdir(cliDaemon, { recursive: true });

    await fs.writeFile(
      path.join(appDaemon, 'hub_1001.json'),
      JSON.stringify({ pid: process.pid, httpPort: 10001, csrfToken: 'app-tok' }),
    );
    await fs.writeFile(
      path.join(cliDaemon, 'hub_2002.json'),
      JSON.stringify({ pid: process.pid, httpPort: ls.port, csrfToken: ls.csrfToken }),
    );

    const envWithLs = {
      HOME: fakeHome,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CSRF_TOKEN: 'env-tok-should-be-skipped',
    };

    const cliEp = discoverEndpoint({ target: 'cli', env: envWithLs, pid: process.pid });
    assert.equal(cliEp.source, 'hub_file');
    assert.equal(cliEp.target, 'cli');
    assert.equal(cliEp.address, `http://127.0.0.1:${ls.port}`);
    assert.equal(cliEp.csrfToken, ls.csrfToken);
    assert.equal(cliEp.daemonDir, cliDaemon);

    const appEp = discoverEndpoint({ target: 'app', env: envWithLs, pid: process.pid });
    assert.equal(appEp.source, 'hub_file');
    assert.equal(appEp.target, 'app');
    assert.equal(appEp.address, 'http://127.0.0.1:10001');
    assert.equal(appEp.csrfToken, 'app-tok');
    assert.equal(appEp.daemonDir, appDaemon);

    // Invalid target throws
    assert.throws(() => discoverEndpoint({ target: 'invalid', env: envWithLs }));

    // Default (no target/appDataDir) preserves Tier 1 env precedence
    const defaultEp = discoverEndpoint({ env: envWithLs, pid: process.pid });
    assert.equal(defaultEp.source, 'env');
    assert.equal(defaultEp.target, 'default');
    assert.equal(defaultEp.address, 'http://127.0.0.1:9999');

    // End-to-end CLI --target cli uses cliDaemon even with unreachable ANTIGRAVITY_LS_ADDRESS
    const cliRes = await runCli(['projects', '--target', 'cli', '--json'], {
      homeDir,
      ls,
      extraEnv: {
        HOME: fakeHome,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        ANTIGRAVITY_CSRF_TOKEN: 'bogus-token',
      },
    });
    assert.equal(cliRes.code, 0, `CLI --target cli failed: stderr=${cliRes.stderr}\nstdout=${cliRes.stdout}`);
    const projJson = JSON.parse(cliRes.stdout);
    const projects = Array.isArray(projJson) ? projJson : projJson.projects;
    assert.equal(projects[0].projectId, 'proj-cli');
  } finally {
    await ls.close();
    await fs.rm(fakeHome, { recursive: true, force: true });
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 21. P1-6 & P2-9: status scheduleHealth across disabled / never_ran / overdue / healthy
// ============================================================================

test('P1-6: status --json reports scheduleHealth accurately across disabled, never_ran, overdue, and healthy', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs();

  try {
    const statePath = path.join(homeDir, 'state.json');

    // 1. disabled
    await writeRulesFile(homeDir, (r) => {
      r.enabled = false;
      r.schedule.intervalMinutes = 60;
    });
    let res = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).scheduleHealth.status, 'disabled');

    // 2. never_ran
    await writeRulesFile(homeDir, (r) => {
      r.enabled = true;
      r.schedule.intervalMinutes = 60;
    });
    await fs.writeFile(statePath, JSON.stringify({ version: 1, lastScheduledSweepAt: null }, null, 2), 'utf8');
    res = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    const neverRan = JSON.parse(res.stdout).scheduleHealth;
    assert.equal(neverRan.status, 'never_ran');
    assert.ok(typeof neverRan.warning === 'string' && neverRan.warning.length > 0);

    // 3. overdue (interval 60m -> threshold max(120, 90) = 120m; last run 5h ago)
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        lastScheduledSweepAt: new Date(Date.now() - 5 * 3_600_000).toISOString(),
      }, null, 2),
      'utf8',
    );
    res = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    const overdue = JSON.parse(res.stdout).scheduleHealth;
    assert.equal(overdue.status, 'overdue');
    assert.ok(typeof overdue.overdueMinutes === 'number' && overdue.overdueMinutes > 0);
    assert.ok(typeof overdue.warning === 'string' && overdue.warning.length > 0);

    // 4. healthy (last run 10m ago)
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        lastScheduledSweepAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      }, null, 2),
      'utf8',
    );
    res = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    const healthy = JSON.parse(res.stdout).scheduleHealth;
    assert.equal(healthy.status, 'healthy');
    assert.equal(healthy.warning, null);

    // Human text status includes soft-archive boundary notice (P2-9)
    const humanStatus = await runCli(['status'], { homeDir, ls });
    assert.equal(humanStatus.code, 0, humanStatus.stderr);
    assert.ok(humanStatus.stdout.includes('软归档'), `Expected soft-archive notice in status output: ${humanStatus.stdout}`);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 22. P2-7: rules set dotted project keys
// ============================================================================

test('P2-7: rules set handles dotted project IDs via --project flag and dot-path without splitting errors', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs();

  try {
    const initRes = await runCli(['rules', 'init'], { homeDir, ls });
    assert.equal(initRes.code, 0, initRes.stderr);

    const set1 = await runCli(['rules', 'set', '--project', 'my.app.v2', 'idleDays', '5'], { homeDir, ls });
    assert.equal(set1.code, 0, `rules set --project failed: stderr=${set1.stderr}\nstdout=${set1.stdout}`);

    const set2 = await runCli(['rules', 'set', 'projects.my.app.v2.keepRecent', '2'], { homeDir, ls });
    assert.equal(set2.code, 0, `rules set dotted path failed: stderr=${set2.stderr}\nstdout=${set2.stdout}`);

    const set3 = await runCli(['rules', 'set', 'projects.com.example.tool', '{"idleDays":10,"keepRecent":1}'], { homeDir, ls });
    assert.equal(set3.code, 0, `rules set dotted whole object failed: stderr=${set3.stderr}\nstdout=${set3.stdout}`);

    const saved = JSON.parse(await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8'));
    assert.equal(validateRules(saved).ok, true);
    assert.equal(saved.projects['my.app.v2']?.idleDays, 5);
    assert.equal(saved.projects['my.app.v2']?.keepRecent, 2);
    assert.deepEqual(saved.projects['com.example.tool'], { idleDays: 10, keepRecent: 1 });
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 23. P2-8 & P1-3: keep --id / --unkeep, status staleMarks list, and quickRules dry-run via fake-ls stepCount
// ============================================================================

test('P2-8 & P1-3: keep adds/removes permanent exemption, status surfaces staleMarks list, and dry-run evaluates quickRules stepCount', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('acp-ghost', { title: '', summary: '', updateDaysAgo: 0.1 }), // ~2.4h old
      makeConv('acp-unknown-steps', { title: '', summary: '', updateDaysAgo: 0.1 }),
    ],
    trajectories: {
      'acp-ghost': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 },
      'acp-unknown-steps': { status: 'CASCADE_RUN_STATUS_IDLE' }, // stepCount missing -> fail-closed
    },
  });

  try {
    // keep on fresh homeDir bootstraps rules.json and adds exemptions
    const keep1 = await runCli(['keep', '--id', 'keep-a', '--id', 'keep-b', '--json'], { homeDir, ls });
    assert.equal(keep1.code, 0, `keep failed: stderr=${keep1.stderr}\nstdout=${keep1.stdout}`);

    let saved = JSON.parse(await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8'));
    assert.equal(validateRules(saved).ok, true);
    assert.deepEqual(saved.exemptions.conversationIds, ['keep-a', 'keep-b']);

    // Idempotent duplicate add
    const keepDup = await runCli(['keep', '--id', 'keep-a', '--json'], { homeDir, ls });
    assert.equal(keepDup.code, 0, keepDup.stderr);
    saved = JSON.parse(await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8'));
    assert.deepEqual(saved.exemptions.conversationIds, ['keep-a', 'keep-b']);

    // --unkeep removes keep-a, keeps keep-b
    const unkeep = await runCli(['keep', '--id', 'keep-a', '--unkeep', '--json'], { homeDir, ls });
    assert.equal(unkeep.code, 0, unkeep.stderr);
    saved = JSON.parse(await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8'));
    assert.equal(validateRules(saved).ok, true);
    assert.deepEqual(saved.exemptions.conversationIds, ['keep-b']);

    // status surfaces staleMarks item list
    await fs.writeFile(
      path.join(homeDir, 'state.json'),
      JSON.stringify({
        version: 1,
        staleMarks: {
          'grace-chat-1': {
            markedAt: isoDaysAgo(1),
            staleTag: 'auto-archive:stale',
            title: 'Waiting Grace Chat',
          },
        },
      }, null, 2),
      'utf8',
    );
    const statusRes = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    const staleList = statusJson.staleMarks || statusJson.state?.staleMarks;
    assert.ok(Array.isArray(staleList) && staleList.length === 1, `Expected staleMarks item list in status: ${statusRes.stdout}`);
    assert.equal(staleList[0].id, 'grace-chat-1');
    assert.equal(staleList[0].staleTag, 'auto-archive:stale');
    assert.equal(staleList[0].title, 'Waiting Grace Chat');

    // End-to-end quickRules dry-run using fake-ls trajectory stepCount
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.keepRecent = 0;
      r.quickRules = [
        {
          name: 'acp-empty-ghosts',
          match: { maxSteps: 0, emptyTitle: true },
          idleHours: 1,
        },
      ];
    });
    const dryRes = await runCli(['dry-run', '--json'], { homeDir, ls });
    assert.equal(dryRes.code, 0, dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout);
    const dryPlan = dryJson.plan || dryJson;
    assert.deepEqual(dryPlan.toArchive.map((c) => c.id), ['acp-ghost']);
    assert.equal(dryPlan.toArchive[0].reasonCode, 'QUICK_RULE_MATCHED');
    assert.equal(dryPlan.toArchive[0].quickRuleName, 'acp-empty-ghosts');
    assert.equal(ls.updateCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 24. MAJOR-1: graceDays > 0 with 404 orphan quarantines in mark/unmark stages
// ============================================================================

test('MAJOR-1: graceDays > 0 with notFoundIds quarantines on sweep 1 and skips cleanly as QUARANTINED_ORPHAN on sweep 2', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('grace-404', { updateDaysAgo: 25, title: 'Grace 404 Ghost' }),
    ],
    notFoundIds: ['grace-404'],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.graceDays = 3;
      r.defaults.keepRecent = 0;
      r.safety.quarantineDays = 7;
    });

    // Sweep 1: Step 7b (toMarkStale) encounters 404 -> quarantined cleanly, exit 0
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, `Expected exit 0 on grace mark 404; stderr=${run1.stderr}\nstdout=${run1.stdout}`);
    const out1 = JSON.parse(run1.stdout);
    assert.equal(out1.summary.quarantinedCount, 1);
    assert.equal(out1.summary.failedCount, 0);

    const state1 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state1.quarantinedIds['grace-404']?.reason, 'http_404_not_found');
    assert.equal(state1.staleMarks['grace-404'], undefined);

    // Sweep 2: skipped cleanly as QUARANTINED_ORPHAN with 0 UpdateConversation calls
    ls.resetCallLogs();
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.updateCalls.length, 0);
    const out2 = JSON.parse(run2.stdout);
    const skip2 = (out2.plan || out2).skipped.find((s) => s.id === 'grace-404');
    assert.equal(skip2?.reasonCode, 'QUARANTINED_ORPHAN');

    // Step 7a (toUnmarkStale) encountering 404 also quarantines and deletes staleMarks[id]
    ls.setConversations([
      makeConv('unmark-404', { updateDaysAgo: 1, tags: ['auto-archive:stale'], title: 'Unmark 404 Ghost' }),
    ]);
    ls.setNotFoundIds(['unmark-404']);
    state1.staleMarks['unmark-404'] = { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale', title: 'Unmark 404 Ghost' };
    await fs.writeFile(path.join(homeDir, 'state.json'), JSON.stringify(state1, null, 2), 'utf8');

    const run3 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run3.code, 0, `Expected exit 0 on unmark 404; stderr=${run3.stderr}\nstdout=${run3.stdout}`);
    const out3 = JSON.parse(run3.stdout);
    assert.equal(out3.summary.quarantinedCount, 1);
    assert.equal(out3.summary.failedCount, 0);

    const state3 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state3.quarantinedIds['unmark-404']?.reason, 'http_404_not_found');
    assert.equal(state3.staleMarks['unmark-404'], undefined);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 25. MAJOR-2: keep --id clears state.staleMarks; handleRun prunes obsolete staleMarks
// ============================================================================

test('MAJOR-2: keep --id immediately clears state.staleMarks and handleRun prunes manually-archived/pinned/exempted staleMarks', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('still-pending', { updateDaysAgo: 25, tags: ['auto-archive:stale'], title: 'Still Pending' }),
      makeConv('manually-archived', { updateDaysAgo: 25, archived: true, title: 'Manually Archived' }),
      makeConv('newly-pinned', { updateDaysAgo: 25, pinned: true, title: 'Newly Pinned' }),
      makeConv('kept-chat', { updateDaysAgo: 25, tags: ['auto-archive:stale'], title: 'Kept Chat' }),
    ],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.graceDays = 3;
      r.defaults.keepRecent = 0;
    });

    const statePath = path.join(homeDir, 'state.json');
    const markedAt = isoDaysAgo(1);
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        staleMarks: {
          'still-pending': { markedAt, staleTag: 'auto-archive:stale', title: 'Still Pending' },
          'manually-archived': { markedAt, staleTag: 'auto-archive:stale', title: 'Manually Archived' },
          'newly-pinned': { markedAt, staleTag: 'auto-archive:stale', title: 'Newly Pinned' },
          'kept-chat': { markedAt, staleTag: 'auto-archive:stale', title: 'Kept Chat' },
          'vanished-chat': { markedAt, staleTag: 'auto-archive:stale', title: 'Vanished Chat' },
        },
      }, null, 2),
      'utf8',
    );

    // 1. keep --id respects run.lock when clearing staleMarks
    const lockPath = path.join(homeDir, 'run.lock');
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
    const keepLocked = await runCli(['keep', '--id', 'kept-chat', '--json'], { homeDir, ls });
    assert.equal(keepLocked.code, 2, `Expected exit 2 when run.lock held during keep staleMarks cleanup; got ${keepLocked.code}`);
    await fs.unlink(lockPath);

    // 2. keep --id removes kept-chat from state.staleMarks and status.staleMarks immediately
    const keepRes = await runCli(['keep', '--id', 'kept-chat', '--json'], { homeDir, ls });
    assert.equal(keepRes.code, 0, keepRes.stderr);

    const statusAfterKeep = JSON.parse((await runCli(['status', '--json'], { homeDir, ls })).stdout);
    const staleIdsAfterKeep = (statusAfterKeep.staleMarks || []).map((s) => s.id);
    assert.equal(staleIdsAfterKeep.includes('kept-chat'), false, 'kept-chat must be immediately removed from status.staleMarks');
    assert.equal(staleIdsAfterKeep.includes('still-pending'), true);

    // Even if ID is already in rules.exemptions.conversationIds, keep --id still cleans a lingering staleMark
    const stateReAdded = JSON.parse(await fs.readFile(statePath, 'utf8'));
    stateReAdded.staleMarks['kept-chat'] = { markedAt, staleTag: 'auto-archive:stale', title: 'Kept Chat' };
    await fs.writeFile(statePath, JSON.stringify(stateReAdded, null, 2), 'utf8');
    const keepAgain = await runCli(['keep', '--id', 'kept-chat', '--json'], { homeDir, ls });
    assert.equal(keepAgain.code, 0, keepAgain.stderr);
    const stateAfterKeepAgain = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(stateAfterKeepAgain.staleMarks['kept-chat'], undefined);

    // 3. Live run prunes manually-archived, newly-pinned, vanished-chat from state.staleMarks while keeping still-pending
    const runRes = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(runRes.code, 0, runRes.stderr);

    const stateAfterRun = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.deepEqual(Object.keys(stateAfterRun.staleMarks), ['still-pending']);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 26. MAJOR-3: archived & projects BOTH exclude archived/active subagent children
// ============================================================================

test('MAJOR-3: archived --json and projects --json both exclude subagent children with parentConversationId', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    includeChildrenInRootList: true,
    conversations: [
      makeConv('root-active', { projectId: 'proj-x', archived: false, title: 'Root Active', updateDaysAgo: 1 }),
      makeConv('root-archived', { projectId: 'proj-x', archived: true, title: 'Root Archived', updateDaysAgo: 2 }),
      makeConv('child-active', { projectId: 'proj-x', parentConversationId: 'root-active', archived: false, title: 'Child Active', updateDaysAgo: 1 }),
      makeConv('child-archived', { projectId: 'proj-x', parentConversationId: 'root-active', archived: true, title: 'Child Archived', updateDaysAgo: 1 }),
    ],
  });

  try {
    const archRes = await runCli(['archived', '--json'], { homeDir, ls });
    assert.equal(archRes.code, 0, archRes.stderr);
    const archJson = JSON.parse(archRes.stdout);
    const archRows = Array.isArray(archJson) ? archJson : (archJson.items || archJson.archived || archJson.conversations);
    assert.deepEqual(archRows.map((r) => r.id), ['root-archived']);

    const projRes = await runCli(['projects', '--json'], { homeDir, ls });
    assert.equal(projRes.code, 0, projRes.stderr);
    const projJson = JSON.parse(projRes.stdout);
    const projects = Array.isArray(projJson) ? projJson : projJson.projects;
    assert.equal(projects.length, 1);
    assert.equal(projects[0].projectId, 'proj-x');
    assert.equal(projects[0].activeCount, 1);
    assert.equal(projects[0].archivedCount, 1);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 27. MINOR-2: unarchive clears archivedByPlugin; successful archive clears quarantinedIds
// ============================================================================

test('MINOR-2: unarchive removes archivedByPlugin (manual re-archive reports archivedByPlugin=false) and archive clears quarantinedIds', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('chat-cycle', { projectId: 'proj-m2', updateDaysAgo: 40, title: 'Cycle Chat' }),
      makeConv('chat-manual-unarch', { projectId: 'proj-m2', updateDaysAgo: 40, title: 'Detected Unarch Chat' }),
      makeConv('chat-quarantined', { projectId: 'proj-m2', updateDaysAgo: 40, title: 'Recovered Orphan' }),
    ],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.keepRecent = 0;
    });

    // 1. Archive chat-cycle via live run
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    const state1 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.ok(state1.archivedByPlugin['chat-cycle']);

    // 2. Unarchive chat-cycle -> archivedByPlugin['chat-cycle'] removed
    const undo = await runCli(['unarchive', '--id', 'chat-cycle', '--json'], { homeDir, ls });
    assert.equal(undo.code, 0, undo.stderr);
    const state2 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state2.archivedByPlugin['chat-cycle'], undefined);

    // 3. Simulate manual re-archive -> archived --json reports archivedByPlugin: false
    ls.mutateConversation('chat-cycle', (c) => {
      c.annotations.archived = true;
    });
    const archList = await runCli(['archived', '--query', 'Cycle Chat', '--json'], { homeDir, ls });
    assert.equal(archList.code, 0, archList.stderr);
    const archJson = JSON.parse(archList.stdout);
    const rows = Array.isArray(archJson) ? archJson : (archJson.items || archJson.archived || archJson.conversations);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'chat-cycle');
    assert.equal(rows[0].archivedByPlugin, false);

    // 4. Detected user unarchive also deletes state.archivedByPlugin[id]
    ls.mutateConversation('chat-manual-unarch', (c) => {
      c.annotations.archived = false;
    });
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    const state3 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state3.archivedByPlugin['chat-manual-unarch'], undefined);
    assert.ok(state3.unarchivedWatermarks['chat-manual-unarch']?.unarchivedAt);

    // 5. Manual archive --id succeeding on previously quarantined ID clears state.quarantinedIds[id]
    ls.mutateConversation('chat-quarantined', (c) => {
      c.annotations.archived = false;
    });
    state3.quarantinedIds['chat-quarantined'] = {
      quarantinedAt: isoDaysAgo(1),
      expiresAt: new Date(Date.now() + 6 * DAY_MS).toISOString(),
      reason: 'silent_noop',
      errorCount: 1,
      lastError: 'previous noop',
    };
    await fs.writeFile(path.join(homeDir, 'state.json'), JSON.stringify(state3, null, 2), 'utf8');

    const manualArch = await runCli(['archive', '--id', 'chat-quarantined', '--json'], { homeDir, ls });
    assert.equal(manualArch.code, 0, manualArch.stderr);
    assert.equal(ls.getConversationState('chat-quarantined').annotations.archived, true);
    const state4 = JSON.parse(await fs.readFile(path.join(homeDir, 'state.json'), 'utf8'));
    assert.equal(state4.quarantinedIds['chat-quarantined'], undefined);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 28. MINOR-3: Strict CLI flag validation (--target invalid, rules set --typo, blank unarchive --id)
// ============================================================================

test('MINOR-3: --target invalid exits 1, rules set unknown trailing flag exits 1, and blank unarchive --id exits 1 with 0 LS calls', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs();

  try {
    await runCli(['rules', 'init'], { homeDir, ls });
    const beforeRules = await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8');

    // 1. No subcommand + --target invalid must exit 1 (not print help with exit 0)
    const badTarget = await runCli(['--target', 'invalid'], { homeDir, ls });
    assert.equal(badTarget.code, 1, `Expected exit 1 for --target invalid; got ${badTarget.code}, stdout=${badTarget.stdout}, stderr=${badTarget.stderr}`);

    // 2. Trailing unknown flag on rules set must exit 1 and NOT mutate rules.json
    const badRulesFlag = await runCli(['rules', 'set', 'defaults.idleDays', '7', '--typo'], { homeDir, ls });
    assert.equal(badRulesFlag.code, 1, `Expected exit 1 for rules set --typo; got ${badRulesFlag.code}`);
    assert.match(`${badRulesFlag.stderr} ${badRulesFlag.stdout}`, /unknown option|--typo/i);
    const afterRules = await fs.readFile(path.join(homeDir, 'rules.json'), 'utf8');
    assert.equal(afterRules, beforeRules, 'rules set with unknown flag must not modify rules.json');

    // Valid trailing --json flag on rules set still works
    const validRulesFlag = await runCli(['rules', 'set', 'defaults.idleDays', '9', '--json'], { homeDir, ls });
    assert.equal(validRulesFlag.code, 0, validRulesFlag.stderr);

    // 3. Blank/whitespace-only --id on unarchive exits 1 with 0 LS calls
    ls.resetCallLogs();
    const blankUnarchive = await runCli(['unarchive', '--id', '   ', '--json'], { homeDir, ls });
    assert.equal(blankUnarchive.code, 1, `Expected exit 1 for blank unarchive --id; got ${blankUnarchive.code}`);
    assert.equal(ls.calls.length, 0, 'Blank unarchive --id must make 0 LS calls');
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 29. Round-2 MAJOR-1: graceDays > 0 preserves staleMarks across BLAST_RADIUS_CAPPED & CIRCUIT_BREAKER_TRIPPED
// ============================================================================

test('Round-2 MAJOR-1: graceDays > 0 preserves staleMarks for BLAST_RADIUS_CAPPED and CIRCUIT_BREAKER_TRIPPED items', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('cap-oldest', { updateDaysAgo: 40, tags: ['auto-archive:stale'], title: 'Cap Oldest' }),
      makeConv('cap-second', { updateDaysAgo: 30, tags: ['auto-archive:stale'], title: 'Cap Second' }),
    ],
  });

  try {
    const statePath = path.join(homeDir, 'state.json');

    // Part A: BLAST_RADIUS_CAPPED preserves cap-second staleMark so immediate 2nd run archives it
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.graceDays = 3;
      r.defaults.keepRecent = 0;
      r.safety.maxArchivePerRun = 1;
      r.safety.minChatsForRatioCheck = 100;
    });
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        staleMarks: {
          'cap-oldest': { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale', title: 'Cap Oldest' },
          'cap-second': { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale', title: 'Cap Second' },
        },
      }, null, 2),
      'utf8',
    );

    const capRun1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(capRun1.code, 0, capRun1.stderr);
    assert.equal(ls.getConversationState('cap-oldest').annotations.archived, true);
    assert.notEqual(ls.getConversationState('cap-second').annotations.archived, true);
    const stateAfterCap1 = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(stateAfterCap1.staleMarks['cap-oldest'], undefined);
    assert.ok(stateAfterCap1.staleMarks['cap-second']?.markedAt, 'Capped grace item MUST retain staleMark');

    const capRun2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(capRun2.code, 0, capRun2.stderr);
    assert.equal(ls.getConversationState('cap-second').annotations.archived, true, '2nd run must archive previously capped grace item immediately');

    // Part B: CIRCUIT_BREAKER_TRIPPED preserves all staleMarks so immediate run --force archives all
    const cbIds = ['cb-1', 'cb-2', 'cb-3', 'cb-4', 'cb-5'];
    ls.setConversations(
      cbIds.map((id, i) => makeConv(id, { updateDaysAgo: 30 + i, tags: ['auto-archive:stale'], title: `CB ${id}` })),
    );
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.graceDays = 3;
      r.defaults.keepRecent = 0;
      r.safety.maxArchivePerRun = 20;
      r.safety.maxArchiveRatio = 0.8;
      r.safety.minChatsForRatioCheck = 5;
    });
    const cbStaleMarks = {};
    for (const id of cbIds) {
      cbStaleMarks[id] = { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale', title: `CB ${id}` };
    }
    await fs.writeFile(statePath, JSON.stringify({ version: 1, staleMarks: cbStaleMarks }, null, 2), 'utf8');

    const cbRun1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(cbRun1.code, 0, cbRun1.stderr);
    const cbOut1 = JSON.parse(cbRun1.stdout);
    assert.equal(cbOut1.plan.summary.circuitBreakerTripped, true);
    assert.equal(cbOut1.archived.length, 0);
    const stateAfterCb1 = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.deepEqual(Object.keys(stateAfterCb1.staleMarks).sort(), cbIds, 'Circuit-breaker tripped items MUST retain staleMarks');

    const cbRunForce = await runCli(['run', '--force', '--json'], { homeDir, ls });
    assert.equal(cbRunForce.code, 0, cbRunForce.stderr);
    for (const id of cbIds) {
      assert.equal(ls.getConversationState(id).annotations.archived, true, `run --force must archive tripped item ${id} immediately`);
    }
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 30. Round-2 MINOR-1: silent_noop clears state.staleMarks[id] in run and archive --id
// ============================================================================

test('Round-2 MINOR-1: silent_noop clears state.staleMarks[id] in both live run and manual archive --id', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('noop-run', { updateDaysAgo: 30, tags: ['auto-archive:stale'], title: 'Noop Run' }),
      makeConv('noop-manual', { updateDaysAgo: 30, tags: ['auto-archive:stale'], title: 'Noop Manual' }),
    ],
    silentNoopIds: ['noop-run', 'noop-manual'],
  });

  try {
    const statePath = path.join(homeDir, 'state.json');
    await writeRulesFile(homeDir, (r) => {
      r.defaults.idleDays = 14;
      r.defaults.graceDays = 3;
      r.defaults.keepRecent = 0;
      r.safety.quarantineDays = 7;
    });

    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        staleMarks: {
          'noop-run': { markedAt: isoDaysAgo(5), staleTag: 'auto-archive:stale', title: 'Noop Run' },
          'noop-manual': { markedAt: isoDaysAgo(1), staleTag: 'auto-archive:stale', title: 'Noop Manual' },
        },
      }, null, 2),
      'utf8',
    );

    // 1. Live run hits silent_noop on noop-run -> quarantined & staleMarks['noop-run'] cleared
    const runRes = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(runRes.code, 0, runRes.stderr);
    const state1 = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(state1.quarantinedIds['noop-run']?.reason, 'silent_noop');
    assert.equal(state1.staleMarks['noop-run'], undefined, 'live run silent_noop must delete staleMarks[id]');
    assert.ok(state1.staleMarks['noop-manual'], 'noop-manual is still grace-pending before manual archive');

    // 2. Manual archive --id hits silent_noop on noop-manual -> quarantined & staleMarks['noop-manual'] cleared
    const archRes = await runCli(['archive', '--id', 'noop-manual', '--json'], { homeDir, ls });
    assert.equal(archRes.code, 0, archRes.stderr);
    const state2 = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(state2.quarantinedIds['noop-manual']?.reason, 'silent_noop');
    assert.equal(state2.staleMarks['noop-manual'], undefined, 'manual archive silent_noop must delete staleMarks[id]');
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 31. Round-2 MINOR-2: rules set rejects extra trailing args & inapplicable flags
// ============================================================================

test('Round-2 MINOR-2: rules set strictly rejects extra trailing args and inapplicable flags with 0 mutations', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs();

  try {
    await runCli(['rules', 'init'], { homeDir, ls });
    const rulesPath = path.join(homeDir, 'rules.json');
    const beforeRules = await fs.readFile(rulesPath, 'utf8');

    const badInvocations = [
      ['rules', 'set', '--project', 'my.app.v2', 'idleDays', '7', 'keepRecent', '2'],
      ['rules', 'set', 'defaults.idleDays', '7', 'extraArg'],
      ['rules', 'set', 'dryRun', 'false', '--dry-run'],
      ['rules', 'set', 'dryRun', 'false', '--force'],
      ['rules', 'set', 'dryRun', 'false', '--scheduled'],
      ['rules', 'set', 'dryRun', 'false', '--target', 'cli'],
    ];

    for (const argv of badInvocations) {
      const res = await runCli(argv, { homeDir, ls });
      assert.equal(res.code, 1, `Expected exit 1 for "${argv.join(' ')}", got ${res.code}; stdout=${res.stdout} stderr=${res.stderr}`);
      const afterRules = await fs.readFile(rulesPath, 'utf8');
      assert.equal(afterRules, beforeRules, `"${argv.join(' ')}" must not mutate rules.json`);
    }

    // Valid rules set with --project and --json still succeeds
    const okRes = await runCli(['rules', 'set', '--project', 'my.app.v2', 'idleDays', '7', '--json'], { homeDir, ls });
    assert.equal(okRes.code, 0, okRes.stderr);
    const saved = JSON.parse(await fs.readFile(rulesPath, 'utf8'));
    assert.equal(saved.projects['my.app.v2']?.idleDays, 7);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});



// ============================================================================
// Flexibility upgrade (#47) integration regression tests
// ============================================================================

const UUID_ALPHA = 'abcdef01-1111-4111-8111-111111111111';
const UUID_BETA = 'abcdef02-2222-4222-8222-222222222222';
const UUID_SHARED_ONE = 'c0ffee00-3333-4333-8333-333333333333';
const UUID_SHARED_TWO = 'dec0de00-4444-4444-8444-444444444444';
const WS_ALPHA = 'file:///Users/dev/alpha-app';
const WS_BETA = 'file:///Users/dev/beta-app';
const WS_SHARED_ONE = 'file:///Users/dev/shared-app-one';
const WS_SHARED_TWO = 'file:///Users/dev/shared-app-two';

function wsTrajectory(uri) {
  return { status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: uri }] };
}

async function readJsonFile(p) {
  return JSON.parse(await fs.readFile(p, 'utf8'));
}

async function writeStateFile(homeDir, state) {
  await fs.mkdir(homeDir, { recursive: true });
  await fs.writeFile(path.join(homeDir, 'state.json'), JSON.stringify({ version: 1, ...state }, null, 2), 'utf8');
}

const CACHED_PROJECT_WORKSPACES = {
  [UUID_ALPHA]: [WS_ALPHA],
  [UUID_BETA]: [WS_BETA],
  [UUID_SHARED_ONE]: [WS_SHARED_ONE],
  [UUID_SHARED_TWO]: [WS_SHARED_TWO],
};

// ============================================================================
// 32. #1 Safer defaults end-to-end: rules init + permanent UI-unarchive hold
// ============================================================================

test('Flex #1: rules init writes idleDays=30 + permanent mode; UI-unarchived chat is never re-archived even 60d later', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('ui-chat', { updateDaysAgo: 45, title: 'UI Chat' })],
  });

  try {
    const initHome = await makeTempDir();
    try {
      const initRes = await runCli(['rules', 'init'], { homeDir: initHome, ls });
      assert.equal(initRes.code, 0, initRes.stderr);
      const initRules = await readJsonFile(path.join(initHome, 'rules.json'));
      assert.equal(initRules.defaults.idleDays, 30);
      assert.equal(initRules.unarchiveProtection.mode, 'permanent');
    } finally {
      await fs.rm(initHome, { recursive: true, force: true });
    }

    await writeRulesFile(homeDir); // default unarchiveProtection (permanent)
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    assert.equal(ls.getConversationState('ui-chat').annotations.archived, true);

    // User unarchives in AGY UI (no plugin involvement)
    ls.mutateConversation('ui-chat', (c) => { c.annotations.archived = false; });
    ls.resetCallLogs();
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.updateCalls.length, 0, 'Detected UI unarchive must not be re-archived');
    const plan2 = JSON.parse(run2.stdout).plan;
    assert.equal(plan2.skipped.find((s) => s.id === 'ui-chat')?.reasonCode, 'UNARCHIVE_PERMANENT_HOLD');

    // Simulate 60 days passing since the detected unarchive
    const statePath = path.join(homeDir, 'state.json');
    const state = await readJsonFile(statePath);
    assert.ok(state.unarchivedWatermarks['ui-chat']?.unarchivedAt);
    state.unarchivedWatermarks['ui-chat'].unarchivedAt = isoDaysAgo(60);
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');

    ls.resetCallLogs();
    const run3 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run3.code, 0, run3.stderr);
    assert.equal(ls.updateCalls.length, 0, 'Permanent hold must survive 60+ days');
    assert.notEqual(ls.getConversationState('ui-chat').annotations.archived, true);
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 33. #2 Rule Shadowing + #3 maxLifespanMinutes end-to-end live run
// ============================================================================

test('Flex #2/#3: disabled project blocks quickRules in live run; maxLifespanMinutes fast-archives only shallow chats', async () => {
  const homeDir = await makeTempDir();
  const shallowUpdateMs = Date.now() - 0.2 * DAY_MS;
  const shallowCreate = new Date(shallowUpdateMs - 2 * 60_000).toISOString();
  const ls = await startFakeLs({
    conversations: [
      makeConv('frozen-auto', { projectId: 'proj-frozen', tags: ['automation'], updateDaysAgo: 5 }),
      makeConv('frozen-shallow', { projectId: 'proj-frozen', updateDaysAgo: 0.2, createTime: shallowCreate }),
      makeConv('open-auto', { projectId: 'proj-main', tags: ['automation'], updateDaysAgo: 5 }),
      makeConv('shallow-e2e', { projectId: 'proj-main', updateDaysAgo: 0.2, createTime: shallowCreate }),
      makeConv('deep-e2e', { projectId: 'proj-main', updateDaysAgo: 0.2 }),
    ],
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.projects['proj-frozen'] = { enabled: false };
      r.quickRules = [
        { name: 'automation', match: { tags: ['automation'] }, idleHours: 1 },
        { name: 'shallow', match: { maxLifespanMinutes: 5 }, idleHours: 1 },
      ];
    });

    const res = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(ls.updateCalls.map((c) => c.body.conversationId).sort(), ['open-auto', 'shallow-e2e']);
    assert.equal(ls.getConversationState('frozen-auto').annotations.archived, undefined);
    assert.equal(ls.getConversationState('frozen-shallow').annotations.archived, undefined);
    assert.equal(ls.getConversationState('deep-e2e').annotations.archived, undefined);

    const plan = JSON.parse(res.stdout).plan;
    assert.equal(plan.skipped.find((s) => s.id === 'frozen-auto')?.reasonCode, 'PROJECT_RULE_DISABLED');
    assert.equal(plan.skipped.find((s) => s.id === 'frozen-shallow')?.reasonCode, 'PROJECT_RULE_DISABLED');
    assert.equal(plan.skipped.find((s) => s.id === 'deep-e2e')?.reasonCode, 'BELOW_THRESHOLD');
    const shallowItem = plan.toArchive.find((i) => i.id === 'shallow-e2e');
    assert.equal(shallowItem?.quickRuleName, 'shallow');
    assert.ok(Math.abs(shallowItem.lifespanMinutes - 2) < 0.05, `lifespanMinutes ~2, got ${shallowItem.lifespanMinutes}`);
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 34. #4 knownProjectWorkspaces cache survives LS restart (0 trajectories) + warnings
// ============================================================================

test('Flex #4: knownProjectWorkspaces persisted on healthy run; workspacePattern still matches after LS restart; read-only cmds never write state', async () => {
  const homeDir = await makeTempDir();
  const controlHome = await makeTempDir();
  const W = '5c2a7c00-5555-4555-8555-555555555555';
  const WS = 'file:///Users/dev/scratch-demo';
  const ls = await startFakeLs({
    conversations: [makeConv('ws-chat', { projectId: W, updateDaysAgo: 1 })],
    trajectories: { 'ws-chat': wsTrajectory(WS) },
  });
  const rulesMutator = (r) => {
    r.projects['scratch-scope'] = { workspacePattern: 'scratch-demo', idleDays: 3 };
  };

  try {
    await writeRulesFile(homeDir, rulesMutator);
    await writeRulesFile(controlHome, rulesMutator);
    const statePath = path.join(homeDir, 'state.json');

    // dry-run --no-save is read-only: no state.json created
    const dry0 = await runCli(['dry-run', '--no-save', '--json'], { homeDir, ls });
    assert.equal(dry0.code, 0, dry0.stderr);
    await assert.rejects(() => fs.access(statePath), 'dry-run --no-save must not write state.json');

    // Healthy run populates the cache (chat is fresh -> not archived)
    const run1 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run1.code, 0, run1.stderr);
    assert.equal(ls.updateCalls.length, 0);
    const state1 = await readJsonFile(statePath);
    assert.deepEqual(state1.knownProjectWorkspaces, { [W]: [WS] });

    // LS restart: trajectories evicted (0 summaries) and chat now idle 5d
    ls.setTrajectories({});
    ls.mutateConversation('ws-chat', (c) => { c.state.updateTime = isoDaysAgo(5); });

    // Control home without cache: default 30d policy -> no archive
    const ctrl = await runCli(['dry-run', '--json'], { homeDir: controlHome, ls });
    assert.equal(ctrl.code, 0, ctrl.stderr);
    const ctrlPlan = JSON.parse(ctrl.stdout).plan || JSON.parse(ctrl.stdout);
    assert.equal(ctrlPlan.toArchive.length, 0, 'Without cache workspacePattern cannot match post-restart');

    // projects is read-only yet shows cached workspaces for the now trajectory-less project
    const stateBeforeProjects = await fs.readFile(statePath, 'utf8');
    const projRes = await runCli(['projects', '--json'], { homeDir, ls });
    assert.equal(projRes.code, 0, projRes.stderr);
    const projJson = JSON.parse(projRes.stdout);
    const projects = Array.isArray(projJson) ? projJson : projJson.projects;
    const wProject = projects.find((p) => p.projectId === W);
    assert.ok(wProject?.workspaces.includes(WS), `projects must merge cached workspaces: ${projRes.stdout}`);
    assert.equal(await fs.readFile(statePath, 'utf8'), stateBeforeProjects, 'projects must not write state.json');

    // Live run with cache: workspacePattern scope (idleDays 3) still applies
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.getConversationState('ws-chat').annotations.archived, true);
    const archivedItem = JSON.parse(run2.stdout).plan.toArchive.find((i) => i.id === 'ws-chat');
    assert.equal(archivedItem?.matchedScope, 'scratch-scope');
    assert.equal(archivedItem?.trajectoryLoaded, false);
    const state2 = await readJsonFile(statePath);
    assert.deepEqual(state2.knownProjectWorkspaces, { [W]: [WS] }, 'Cache must be retained when trajectories are empty');

    // rules validate / status emit workspacePattern warnings
    const validateRes = await runCli(['rules', 'validate', '--json'], { homeDir, ls });
    assert.equal(validateRes.code, 0, validateRes.stderr);
    const vJson = JSON.parse(validateRes.stdout);
    assert.ok(Array.isArray(vJson.warnings) && vJson.warnings.some((w) => w.includes('workspacePattern')), validateRes.stdout);
    const statusRes = await runCli(['status', '--json'], { homeDir, ls });
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const sJson = JSON.parse(statusRes.stdout);
    assert.ok(sJson.warnings.some((w) => w.includes('workspacePattern')), statusRes.stdout);

    // No workspacePattern -> no warning
    await writeRulesFile(controlHome);
    const cleanValidate = JSON.parse((await runCli(['rules', 'validate', '--json'], { homeDir: controlHome, ls })).stdout);
    assert.deepEqual(cleanValidate.warnings, []);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
    await fs.rm(controlHome, { recursive: true, force: true });
  }
});

// ============================================================================
// 35. #5 explain: --query / --id / default current id, strictly read-only
// ============================================================================

test('Flex #5: explain --query/--id/default current conversation returns full decision metadata and creates 0 files', async () => {
  const emptyHome = await makeTempDir();
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('exp-target', { title: 'Check Local Memory Usage', updateDaysAgo: 10 }),
      makeConv('exp-old', { title: 'check local memory usage (old)', updateDaysAgo: 40 }),
      makeConv('exp-pinned', { title: 'Check Local Memory Usage pinned', updateDaysAgo: 50, pinned: true }),
      makeConv('exp-archived', { title: 'Check Local Memory Usage archived', updateDaysAgo: 60, archived: true }),
      makeConv('exp-unrelated', { title: 'Unrelated', updateDaysAgo: 3 }),
    ],
    trajectories: { 'exp-old': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 4 } },
  });

  try {
    // 1. Fresh AUTO_ARCHIVE_HOME: explain creates 0 files
    const fresh = await runCli(['explain', '--query', 'Check Local Memory Usage', '--json'], { homeDir: emptyHome, ls });
    assert.equal(fresh.code, 0, fresh.stderr);
    const freshJson = JSON.parse(fresh.stdout);
    assert.equal(freshJson.ok, true);
    assert.equal(freshJson.usingDefaults, true);
    assert.equal(freshJson.totalMatched, 4);
    assert.deepEqual(await fs.readdir(emptyHome), [], 'explain must not create any files');

    // 2. With rules (keepRecent 0, idleDays 30)
    await writeRulesFile(homeDir);
    const q = await runCli(['explain', '--query', 'check local memory', '--json'], { homeDir, ls });
    assert.equal(q.code, 0, q.stderr);
    const qJson = JSON.parse(q.stdout);
    assert.equal(qJson.usingDefaults, false);
    assert.deepEqual(qJson.items.map((i) => i.id), ['exp-target', 'exp-old', 'exp-pinned', 'exp-archived'], 'newest-first');
    const byId = new Map(qJson.items.map((i) => [i.id, i]));

    const target = byId.get('exp-target');
    for (const key of [
      'id', 'title', 'projectId', 'workspaces', 'archived', 'pinned', 'starred', 'grouped', 'activityTime', 'ageDays',
      'lifespanMinutes', 'trajectoryLoaded', 'decision', 'reasonCode', 'reason', 'matchedScope', 'rankInBucket',
      'keepRecent', 'idleDaysThreshold', 'remainingDays', 'projectedArchiveAfter', 'hint',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(target, key), `explain item missing "${key}"`);
    }
    assert.equal(target.decision, 'skip');
    assert.equal(target.reasonCode, 'BELOW_THRESHOLD');
    assert.equal(target.projectId, 'proj-main');
    assert.equal(target.idleDaysThreshold, 30);
    assert.equal(target.keepRecent, 0);
    assert.equal(typeof target.rankInBucket, 'number');
    assert.ok(Math.abs(target.remainingDays - 20) < 0.05, `remainingDays ~20, got ${target.remainingDays}`);
    const projectedMs = Date.parse(target.projectedArchiveAfter);
    assert.ok(Math.abs(projectedMs - (Date.now() + 20 * DAY_MS)) < 0.1 * DAY_MS, target.projectedArchiveAfter);
    assert.equal(typeof target.lifespanMinutes, 'number');
    assert.equal(target.trajectoryLoaded, false);
    assert.ok(typeof target.trajectoryWarning === 'string' && target.trajectoryWarning.length > 0);
    assert.ok(typeof target.hint === 'string' && target.hint.length > 0);

    const old = byId.get('exp-old');
    assert.equal(old.decision, 'archive');
    assert.equal(old.reasonCode, 'IDLE_TTL_EXCEEDED');
    assert.equal(old.remainingDays, 0);
    assert.equal(old.projectedArchiveAfter, null);
    assert.equal(old.trajectoryLoaded, true);

    const pinned = byId.get('exp-pinned');
    assert.equal(pinned.decision, 'skip');
    assert.equal(pinned.reasonCode, 'EXEMPT_PINNED');
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.remainingDays, null);
    assert.equal(pinned.projectedArchiveAfter, null);

    const archived = byId.get('exp-archived');
    assert.equal(archived.decision, 'already_archived');
    assert.equal(archived.archived, true);

    // --limit caps items but reports totalMatched
    const limited = JSON.parse((await runCli(['explain', '--query', 'check local memory', '--limit', '2', '--json'], { homeDir, ls })).stdout);
    assert.equal(limited.count, 2);
    assert.equal(limited.totalMatched, 4);

    // 3. --id exact lookup; unknown id exits 1
    const byIdRes = await runCli(['explain', '--id', 'exp-old', '--json'], { homeDir, ls });
    assert.equal(byIdRes.code, 0, byIdRes.stderr);
    assert.deepEqual(JSON.parse(byIdRes.stdout).items.map((i) => i.id), ['exp-old']);
    const missing = await runCli(['explain', '--id', 'does-not-exist', '--json'], { homeDir, ls });
    assert.equal(missing.code, 1);

    // 4. No flags -> defaults to $ANTIGRAVITY_CONVERSATION_ID
    const current = await runCli(['explain', '--json'], {
      homeDir,
      ls,
      extraEnv: { ANTIGRAVITY_CONVERSATION_ID: 'exp-target' },
    });
    assert.equal(current.code, 0, current.stderr);
    const currentJson = JSON.parse(current.stdout);
    assert.equal(currentJson.selector.mode, 'current');
    assert.deepEqual(currentJson.items.map((i) => i.id), ['exp-target']);
    assert.equal(currentJson.items[0].reasonCode, 'CURRENT_CONVERSATION');

    // No flags and no env -> usage error exit 1
    const noTarget = await runCli(['explain', '--json'], { homeDir, ls });
    assert.equal(noTarget.code, 1);

    // Human-readable output
    const human = await runCli(['explain', '--id', 'exp-target'], { homeDir, ls });
    assert.equal(human.code, 0, human.stderr);
    assert.ok(human.stdout.includes('判定') && human.stdout.includes('exp-target'), human.stdout);

    // Strictly read-only: only the pre-existing rules.json remains, 0 mutations
    assert.deepEqual(await fs.readdir(homeDir), ['rules.json']);
    assert.equal(ls.updateCalls.length, 0);
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(emptyHome, { recursive: true, force: true });
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 36. #4 Safe archive --project resolution (dir-name / uuid-prefix / ambiguity fail-closed) + blank --project
// ============================================================================

test('Flex #4: archive --project resolves dir-name & uuid-prefix to durable projectId; ambiguous/notFound fail closed with 0 mutations', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('alpha-old', { projectId: UUID_ALPHA, updateDaysAgo: 20 }),
      makeConv('beta-old', { projectId: UUID_BETA, updateDaysAgo: 20 }),
      makeConv('shared-one-old', { projectId: UUID_SHARED_ONE, updateDaysAgo: 20 }),
      makeConv('shared-two-old', { projectId: UUID_SHARED_TWO, updateDaysAgo: 20 }),
    ],
    trajectories: {
      'alpha-old': wsTrajectory(WS_ALPHA),
      'beta-old': wsTrajectory(WS_BETA),
      'shared-one-old': wsTrajectory(WS_SHARED_ONE),
      'shared-two-old': wsTrajectory(WS_SHARED_TWO),
    },
  });

  try {
    await writeRulesFile(homeDir);

    // Blank --project rejected even with --id: exit 1, 0 LS calls (archive + archived)
    ls.resetCallLogs();
    const blank = await runCli(['archive', '--id', 'conv-1', '--project', '   ', '--json'], { homeDir, ls });
    assert.equal(blank.code, 1, `blank --project must exit 1; got ${blank.code}`);
    const blankArchived = await runCli(['archived', '--project', '   ', '--json'], { homeDir, ls });
    assert.equal(blankArchived.code, 1);
    assert.equal(ls.calls.length, 0, 'Blank --project must make 0 LS calls');

    // Ambiguous uuid prefix (6 chars) / ambiguous dir-name / notFound -> exit 1, 0 UpdateConversation
    for (const sel of ['abcdef', 'shared-app', 'no-such-project-dir']) {
      const res = await runCli(['archive', '--project', sel, '--force', '--json'], { homeDir, ls });
      assert.equal(res.code, 1, `archive --project ${sel} must fail closed; got ${res.code} stdout=${res.stdout}`);
    }
    const ambiguous = await runCli(['archive', '--project', 'abcdef', '--json'], { homeDir, ls });
    const ambJson = JSON.parse(ambiguous.stderr);
    assert.deepEqual([...ambJson.candidates].sort(), [UUID_ALPHA, UUID_BETA]);
    assert.equal(ls.updateCalls.length, 0, 'Ambiguous/notFound selectors must make 0 mutations');

    // Unique dir-name -> UUID_ALPHA
    const byDir = await runCli(['archive', '--project', 'alpha-app', '--older-than', '10d', '--json'], { homeDir, ls });
    assert.equal(byDir.code, 0, byDir.stderr);
    assert.equal(ls.getConversationState('alpha-old').annotations.archived, true);
    assert.notEqual(ls.getConversationState('beta-old').annotations.archived, true);

    // Unique uuid prefix -> UUID_BETA
    const byPrefix = await runCli(['archive', '--project', 'ABCDEF02', '--older-than', '10d', '--json'], { homeDir, ls });
    assert.equal(byPrefix.code, 0, byPrefix.stderr);
    assert.equal(ls.getConversationState('beta-old').annotations.archived, true);
    assert.notEqual(ls.getConversationState('shared-one-old').annotations.archived, true);
    assert.notEqual(ls.getConversationState('shared-two-old').annotations.archived, true);

    // Live archive persisted the observed workspace cache
    const state = await readJsonFile(path.join(homeDir, 'state.json'));
    assert.deepEqual(state.knownProjectWorkspaces[UUID_ALPHA], [WS_ALPHA]);
    assert.deepEqual(state.knownProjectWorkspaces[UUID_SHARED_ONE], [WS_SHARED_ONE]);
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 37. #4 Offline rules set --project + keep --project / --unkeep
// ============================================================================

test('Flex #4: rules set --project stays offline (literal or cached UUID); keep --project adds/removes durable projectIds', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('live-only', { projectId: UUID_BETA, updateDaysAgo: 1 })],
  });

  try {
    await runCli(['rules', 'init'], { homeDir, ls });
    await writeStateFile(homeDir, { knownProjectWorkspaces: CACHED_PROJECT_WORKSPACES });
    const rulesPath = path.join(homeDir, 'rules.json');

    ls.resetCallLogs();
    // Literal dotted id not in cache stays literal
    const lit = await runCli(['rules', 'set', '--project', 'my.app.v2', 'idleDays', '5', '--json'], { homeDir, ls });
    assert.equal(lit.code, 0, lit.stderr);
    // Cached dir-name resolves to durable UUID
    const dir = await runCli(['rules', 'set', '--project', 'alpha-app', 'idleDays', '10', '--json'], { homeDir, ls });
    assert.equal(dir.code, 0, dir.stderr);
    assert.ok(dir.stdout.includes(UUID_ALPHA), `rules set must report resolved UUID: ${dir.stdout}`);
    // Cached uuid prefix resolves
    const pre = await runCli(['rules', 'set', '--project', 'abcdef02', 'keepRecent', '2', '--json'], { homeDir, ls });
    assert.equal(pre.code, 0, pre.stderr);

    let saved = await readJsonFile(rulesPath);
    assert.equal(validateRules(saved).ok, true);
    assert.equal(saved.projects['my.app.v2']?.idleDays, 5);
    assert.equal(saved.projects[UUID_ALPHA]?.idleDays, 10);
    assert.equal(saved.projects[UUID_BETA]?.keepRecent, 2);
    assert.equal(saved.projects['alpha-app'], undefined, 'dir-name must not be stored as a literal scope key');
    assert.equal(saved.projects.abcdef02, undefined);

    // Ambiguous cached match fails closed without mutating rules.json
    const beforeAmbiguous = await fs.readFile(rulesPath, 'utf8');
    const amb = await runCli(['rules', 'set', '--project', 'shared-app', 'idleDays', '3'], { homeDir, ls });
    assert.equal(amb.code, 1);
    assert.equal(await fs.readFile(rulesPath, 'utf8'), beforeAmbiguous);
    assert.equal(ls.calls.length, 0, 'rules set --project must stay 100% offline');

    // keep --project via cache: 0 LS calls
    const keepDir = await runCli(['keep', '--project', 'alpha-app', '--json'], { homeDir, ls });
    assert.equal(keepDir.code, 0, keepDir.stderr);
    const keepUuid = await runCli(['keep', '--project', UUID_SHARED_ONE, '--project', 'outside-of-project', '--json'], { homeDir, ls });
    assert.equal(keepUuid.code, 0, keepUuid.stderr);
    assert.equal(ls.calls.length, 0, 'Cached keep --project must not hit LS');
    saved = await readJsonFile(rulesPath);
    assert.equal(validateRules(saved).ok, true);
    assert.deepEqual([...saved.exemptions.projectIds].sort(), [UUID_ALPHA, UUID_SHARED_ONE, 'outside-of-project'].sort());

    // Ambiguous keep --project fails closed
    const beforeKeepAmb = await fs.readFile(rulesPath, 'utf8');
    const keepAmb = await runCli(['keep', '--project', 'abcdef', '--json'], { homeDir, ls });
    assert.equal(keepAmb.code, 1);
    assert.equal(await fs.readFile(rulesPath, 'utf8'), beforeKeepAmb);

    // Not in cache, non-UUID, not found live -> fail closed
    const keepUnknown = await runCli(['keep', '--project', 'totally-unknown-dir', '--json'], { homeDir, ls });
    assert.equal(keepUnknown.code, 1);
    assert.equal(await fs.readFile(rulesPath, 'utf8'), beforeKeepAmb);

    // Literal UUID not in cache is accepted
    const literalUuid = '12345678-1234-4234-8234-123456789abc';
    const keepLiteral = await runCli(['keep', '--project', literalUuid, '--json'], { homeDir, ls });
    assert.equal(keepLiteral.code, 0, keepLiteral.stderr);
    saved = await readJsonFile(rulesPath);
    assert.ok(saved.exemptions.projectIds.includes(literalUuid));

    // --unkeep removes durable id resolved from dir-name
    const unkeep = await runCli(['keep', '--project', 'alpha-app', '--unkeep', '--json'], { homeDir, ls });
    assert.equal(unkeep.code, 0, unkeep.stderr);
    saved = await readJsonFile(rulesPath);
    assert.equal(validateRules(saved).ok, true);
    assert.equal(saved.exemptions.projectIds.includes(UUID_ALPHA), false);
    assert.ok(saved.exemptions.projectIds.includes(UUID_SHARED_ONE));
    assert.equal(ls.updateCalls.length, 0);
    assert.equal(ls.deleteCalls.length, 0);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 38. Round-4 Audit Fixes: MAJOR-1, MAJOR-2, MAJOR-3, MINOR-1, MINOR-2, MINOR-3, MINOR-4
// ============================================================================

test('Audit MAJOR-1: keep/archive/archived resolve workspace dir to durable UUID even when rules.projects has same alias; unknown alias fails closed', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('a-active', { projectId: UUID_ALPHA, updateDaysAgo: 20, title: 'Alpha Active' }),
      makeConv('a-archived', { projectId: UUID_ALPHA, archived: true, updateDaysAgo: 30, title: 'Alpha Archived' }),
    ],
    trajectories: { 'a-active': wsTrajectory(WS_ALPHA) },
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.projects['alpha-app'] = { workspacePattern: 'alpha-app', idleDays: 5 };
      r.projects['scratch-scope'] = { workspacePattern: 'scratch-demo', idleDays: 3 };
    });
    await writeStateFile(homeDir, { knownProjectWorkspaces: { [UUID_ALPHA]: [WS_ALPHA] } });
    const rulesPath = path.join(homeDir, 'rules.json');

    // keep --project alpha-app must resolve to UUID_ALPHA (NOT rule alias 'alpha-app')
    const keepAlpha = await runCli(['keep', '--project', 'alpha-app', '--json'], { homeDir, ls });
    assert.equal(keepAlpha.code, 0, keepAlpha.stderr);
    const saved = await readJsonFile(rulesPath);
    assert.deepEqual(saved.exemptions.projectIds, [UUID_ALPHA]);
    assert.equal(saved.exemptions.projectIds.includes('alpha-app'), false);

    // keep --project scratch-scope (only a workspacePattern rule alias) must fail closed
    const beforeBad = await fs.readFile(rulesPath, 'utf8');
    const keepAlias = await runCli(['keep', '--project', 'scratch-scope', '--json'], { homeDir, ls });
    assert.equal(keepAlias.code, 1, `Expected fail-closed exit 1 for scratch-scope alias, got ${keepAlias.code}`);
    assert.equal(await fs.readFile(rulesPath, 'utf8'), beforeBad);

    // archive --project alpha-app resolves to UUID_ALPHA and archives a-active
    const archRes = await runCli(['archive', '--project', 'alpha-app', '--older-than', '10d', '--json'], { homeDir, ls });
    assert.equal(archRes.code, 0, archRes.stderr);
    assert.equal(ls.getConversationState('a-active').annotations.archived, true);

    // archived --project alpha-app resolves to UUID_ALPHA and returns both archived chats
    const listArch = await runCli(['archived', '--project', 'alpha-app', '--json'], { homeDir, ls });
    assert.equal(listArch.code, 0, listArch.stderr);
    const archJson = JSON.parse(listArch.stdout);
    const rows = Array.isArray(archJson) ? archJson : (archJson.items || archJson.conversations || archJson.archived);
    assert.deepEqual(rows.map((r) => r.id).sort(), ['a-active', 'a-archived']);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

test('Audit MAJOR-2: UI-detected unarchive under mode=permanent does NOT stamp permanent=true, allowing later mode=off/cooldown switch', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [makeConv('m2-chat', { updateDaysAgo: 45, title: 'Mode Switch Chat' })],
  });

  try {
    await writeRulesFile(homeDir); // defaults to unarchiveProtection.mode = 'permanent'
    assert.equal((await runCli(['run', '--json'], { homeDir, ls })).code, 0);
    assert.equal(ls.getConversationState('m2-chat').annotations.archived, true);

    // User unarchives in UI -> detected and held under mode=permanent, watermark.permanent stays false
    ls.mutateConversation('m2-chat', (c) => { c.annotations.archived = false; });
    const run2 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run2.code, 0, run2.stderr);
    assert.equal(ls.getConversationState('m2-chat').annotations.archived, false);

    const statePath = path.join(homeDir, 'state.json');
    const state = await readJsonFile(statePath);
    assert.equal(state.unarchivedWatermarks['m2-chat']?.permanent, false, 'UI-detected unarchive must not stamp permanent:true');

    // Switch mode to 'off' -> chat becomes archivable again
    await writeRulesFile(homeDir, (r) => { r.unarchiveProtection.mode = 'off'; });
    const run3 = await runCli(['run', '--json'], { homeDir, ls });
    assert.equal(run3.code, 0, run3.stderr);
    assert.equal(ls.getConversationState('m2-chat').annotations.archived, true);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

test('Audit MAJOR-3: archived --project fetches trajectories on cache workspace hit and fails closed on live-project ambiguity', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('s1-arch', { projectId: UUID_SHARED_ONE, archived: true, updateDaysAgo: 10, title: 'Shared 1 Arch' }),
      makeConv('s2-live', { projectId: UUID_SHARED_TWO, archived: false, updateDaysAgo: 1, title: 'Shared 2 Live' }),
    ],
    trajectories: { 's2-live': wsTrajectory(WS_SHARED_TWO) },
  });

  try {
    await writeRulesFile(homeDir);
    // Only UUID_SHARED_ONE is cached locally; UUID_SHARED_TWO exists only via live trajectories
    await writeStateFile(homeDir, { knownProjectWorkspaces: { [UUID_SHARED_ONE]: [WS_SHARED_ONE] } });
    ls.resetCallLogs();

    const res = await runCli(['archived', '--project', 'shared-app', '--json'], { homeDir, ls });
    assert.equal(res.code, 1, `Expected ambiguous exit 1, got ${res.code}; stdout=${res.stdout}`);
    assert.ok(ls.trajectoryCalls.length >= 1, 'archived --project must fetch live trajectories on workspace cache hit');
    const errJson = JSON.parse(res.stderr);
    assert.deepEqual([...errJson.candidates].sort(), [UUID_SHARED_ONE, UUID_SHARED_TWO]);
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

test('Audit MINOR-1/2/3/4: strict explain/archive/archived CLI args, explain active-only workspace parity, and normalizeState skips outside-of-project', async () => {
  const homeDir = await makeTempDir();
  const ls = await startFakeLs({
    conversations: [
      makeConv('arch-with-ws', { projectId: UUID_ALPHA, archived: true, updateDaysAgo: 5, title: 'Archived With WS' }),
      makeConv('act-no-ws', { projectId: UUID_ALPHA, archived: false, updateDaysAgo: 5, title: 'Active No WS' }),
    ],
    trajectories: { 'arch-with-ws': wsTrajectory(WS_ALPHA) },
  });

  try {
    await writeRulesFile(homeDir, (r) => {
      r.projects['alpha-ws'] = { workspacePattern: 'alpha-app', idleDays: 3 };
    });

    // MINOR-1: explain rejects extra positional args & inapplicable flags with 0 LS calls
    ls.resetCallLogs();
    const badExplainInvocations = [
      ['explain', '--id', 'act-no-ws', 'extra-pos', '--json'],
      ['explain', '--id', 'act-no-ws', '--project', UUID_ALPHA, '--json'],
      ['explain', '--id', 'act-no-ws', '--older-than', '5d', '--json'],
      ['explain', '--id', 'act-no-ws', '--batch', 'last', '--json'],
      ['explain', '--id', 'act-no-ws', '--force', '--json'],
      ['explain', '--id', 'act-no-ws', '--dry-run', '--json'],
      ['explain', '--id', 'act-no-ws', '--scheduled', '--json'],
      ['explain', '--id', 'act-no-ws', '--unkeep', '--json'],
      ['explain', '--id', 'act-no-ws', '--permanent', '--json'],
      ['explain', '--id', 'act-no-ws', '--no-save', '--json'],
    ];
    for (const argv of badExplainInvocations) {
      const res = await runCli(argv, { homeDir, ls });
      assert.equal(res.code, 1, `Expected exit 1 for "${argv.join(' ')}", got ${res.code}`);
    }

    // MINOR-2: archive & archived reject multiple --project flags or any blank entry with 0 LS calls
    const badProjInvocations = [
      ['archive', '--project', UUID_ALPHA, '--project', UUID_BETA, '--json'],
      ['archive', '--project', UUID_ALPHA, '--project', '   ', '--json'],
      ['archived', '--project', UUID_ALPHA, '--project', UUID_BETA, '--json'],
      ['archived', '--project', '   ', '--project', UUID_ALPHA, '--json'],
    ];
    for (const argv of badProjInvocations) {
      const res = await runCli(argv, { homeDir, ls });
      assert.equal(res.code, 1, `Expected exit 1 for "${argv.join(' ')}", got ${res.code}`);
    }
    assert.equal(ls.calls.length, 0, 'MINOR-1/2 rejections must make 0 LS calls');

    // MINOR-3: explain ignores archived conversation trajectories when merging effectiveKnownWorkspaces (parity with dry-run)
    const dryRes = await runCli(['dry-run', '--no-save', '--json'], { homeDir, ls });
    assert.equal(dryRes.code, 0, dryRes.stderr);
    const dryPlan = JSON.parse(dryRes.stdout).plan || JSON.parse(dryRes.stdout);
    assert.equal(dryPlan.toArchive.length, 0);
    assert.equal(dryPlan.skipped.find((s) => s.id === 'act-no-ws')?.reasonCode, 'BELOW_THRESHOLD');

    const expRes = await runCli(['explain', '--id', 'act-no-ws', '--json'], { homeDir, ls });
    assert.equal(expRes.code, 0, expRes.stderr);
    const expItem = JSON.parse(expRes.stdout).items[0];
    assert.equal(expItem.decision, 'skip');
    assert.equal(expItem.reasonCode, 'BELOW_THRESHOLD');
    assert.equal(expItem.idleDaysThreshold, 30);

    // MINOR-4: loadState / normalizeState strips outside-of-project from knownProjectWorkspaces
    await writeStateFile(homeDir, {
      knownProjectWorkspaces: {
        'outside-of-project': ['file:///tmp/bad'],
        '  outside-of-project  ': ['file:///tmp/bad2'],
        [UUID_ALPHA]: [WS_ALPHA],
      },
    });
    const norm = loadState(homeDir);
    assert.deepEqual(norm.knownProjectWorkspaces, { [UUID_ALPHA]: [WS_ALPHA] });
  } finally {
    await ls.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});
