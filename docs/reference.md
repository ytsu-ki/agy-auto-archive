# Auto Archive reference

English | [简体中文](reference.zh-CN.md) | [Back to README](../README.md)

This document lists the full `rules.json` schema, fast-lane rule examples, workspace cache behavior, CLI flags, scheduled execution details, and troubleshooting steps.

## Storage paths

- **Installed plugin directory.** `~/.gemini/config/plugins/auto-archive` is replaced when you reinstall or update the plugin.
- **User data directory.** `~/.gemini/config/auto-archive/` stores `rules.json`, `state.json`, `audit.jsonl`, `last-plan.json`, and `run.lock`. Set `AUTO_ARCHIVE_HOME` to override this directory for isolated testing.

## Full configuration schema

See [rules.example.json](../rules.example.json) for a full default config. Run `rules init` to create `rules.json` and `rules set` to edit individual keys.

| Key | Default | Behavior |
| --- | --- | --- |
| `schemaVersion` | `1` | Rule schema version, fixed at `1`. |
| `enabled` | `true` | Global switch. Setting `false` skips all scans. |
| `dryRun` | `true` | Plans without writing to the language server when `true`. |
| `schedule.intervalMinutes` | `240` | Minimum minutes between scheduled sweeps. Setting `0` pauses scheduled runs. |
| `defaults.idleDays` | `30` | Archives after this many idle days. Setting `null` disables age matching. |
| `defaults.keepRecent` | `5` | Keeps at least this many newest active root conversations per project bucket. |
| `defaults.maxActive` | `null` | Optional ceiling per project bucket. Setting `null` disables count limits. |
| `defaults.activityClock` | `"max_update_or_view"` | Idle clock source: `"update_time"` or `"max_update_or_view"`. |
| `defaults.graceDays` | `0` | Two-phase grace days. Setting `0` archives in one step; a positive value tags `staleTag` first. |
| `defaults.staleTag` | `"auto-archive:stale"` | Tag written during the grace window. |
| `defaults.includeTags` | `[]` | Restricts archiving to conversations carrying one of these tags when non-empty. |
| `defaults.titlePatterns` | `[]` | Restricts archiving to titles or summaries matching one of these regexes when non-empty. |
| `exemptions.pinned` | `true` | Exempts pinned conversations. |
| `exemptions.starred` | `true` | Exempts starred conversations. |
| `exemptions.grouped` | `true` | Exempts conversations assigned to a group. |
| `exemptions.unread` | `false` | Opt-in guard that exempts conversations where `lastUserViewTime` is earlier than `updateTime`. |
| `exemptions.tags` | `["keep", "no-archive"]` | Case-insensitive exempt tag list. |
| `exemptions.titlePatterns` | `[]` | Exempt regex list matched against title and summary. |
| `exemptions.conversationIds` | `[]` | Exempt conversation ID list, editable with `keep --id`. |
| `exemptions.projectIds` | `[]` | Exempt project ID list, editable with `keep --project`. |
| `unarchiveProtection.mode` | `"permanent"` | Unarchive handling: `"permanent"`, `"cooldown"`, or `"off"`. |
| `unarchiveProtection.cooldownDays` | `14` | Cooldown length in days when `mode` is `"cooldown"`. |
| `safety.maxArchivePerRun` | `20` | Maximum conversations archived in one run. |
| `safety.maxArchiveRatio` | `0.8` | Circuit breaker ratio threshold in `(0, 1]`. |
| `safety.minChatsForRatioCheck` | `5` | Minimum active root conversations before the ratio circuit breaker applies. |
| `safety.requireChildCheck` | `true` | Queries `parentConversationId` before archiving to skip parents with active children. |
| `safety.requireFreshCheck` | `true` | Calls `GetConversation` before archiving to abort if state changed mid-run. |
| `safety.enrichWithTrajectories` | `true` | Reads `GetAllCascadeTrajectories` for subagents, background tasks, step counts, and view times, degrading cleanly on error. |
| `safety.rpcTimeoutMs` | `45000` | Per-request timeout in milliseconds, from `1000` to `300000`. |
| `safety.timeoutBackoffMultiplier` | `4` | Multiplier applied to scheduled backoff after timeouts, capped at 24 hours. |
| `safety.quarantineDays` | `7` | Days to quarantine HTTP 404 or silent no-op conversations. Setting `0` disables quarantine. |
| `quickRules` | `[]` | Ordered archive-only fast-lane rules for short throwaway chats, empty ACP sessions, or automation runs. |
| `projects` | `{"outside-of-project": {"idleDays": 7, "keepRecent": 3}}` | Per-project overrides keyed by `projectId`, `"outside-of-project"`, or `workspacePattern`. Declaring `exemptions` inside `projects` is rejected. |

## Fast-lane rules

`quickRules` runs after all global exemptions and after `projects.<id>.enabled` checks. Each entry is archive-only, takes either `idleHours` or `idleDays`, and requires at least one matcher in `match`: `maxLifespanMinutes`, `maxSteps`, `emptyTitle`, `tags`, `titlePatterns`, or `projectIds`.

- **`maxLifespanMinutes` persists across restarts.** It compares `state.updateTime` minus `metadata.createTime` from `ListConversations`. If either timestamp is missing, invalid, or inverted, the matcher returns `false`.
- **`maxSteps` depends on loaded trajectories.** It reads `stepCount` from `GetAllCascadeTrajectories`, which only holds sessions active since the last language server start. When `stepCount` is absent, the matcher returns `false`.

Example `quickRules` block for `rules.json`:

```json
{
  "quickRules": [
    {
      "name": "short-outside-chats",
      "match": {
        "projectIds": ["outside-of-project"],
        "maxLifespanMinutes": 5
      },
      "idleDays": 3,
      "keepRecent": 0
    },
    {
      "name": "empty-acp-ghosts",
      "match": {
        "maxSteps": 0,
        "emptyTitle": true
      },
      "idleHours": 1,
      "keepRecent": 0
    },
    {
      "name": "automation-runs",
      "match": {
        "tags": ["automation"]
      },
      "idleDays": 2,
      "keepRecent": 1
    }
  ]
}
```

## Workspace cache and tag visibility

`GetAllCascadeTrajectories` only keeps trajectories from the current language server process, so idle projects lose `trajectory.workspaces` after a restart. On each live `run` or `archive` call, Auto Archive merges observed project workspace URIs into `knownProjectWorkspaces` in `state.json`. Read-only commands never write `state.json`.

When `projects.<scope>.workspacePattern` evaluates an idle project whose live trajectory is absent, it falls back to `knownProjectWorkspaces`. Bind critical projects to their `projectId` UUID via `projects`, `keep --project`, or `rules set --project`. Both `rules validate` and `status` warn whenever a rule relies on `workspacePattern`.

The Antigravity desktop sidebar does not render `annotations.tags`. When `graceDays` is greater than `0`, check `status` or `dry-run` to see which conversations are in the grace window, and run `keep --id <conversationId>` to keep any of them permanently.

## Full CLI reference

Run all commands with `node scripts/auto-archive.mjs <subcommand>`. Every command supports `--json`. Commands that contact the language server support `--target app`, `--target cli`, and `--app-data-dir <path>`.

```bash
# Explain one conversation without creating any files
node scripts/auto-archive.mjs explain
node scripts/auto-archive.mjs explain --query "Auth Middleware"
node scripts/auto-archive.mjs explain --id <conversationId> --json

# Preview and execute sweeps
node scripts/auto-archive.mjs dry-run --no-save
node scripts/auto-archive.mjs run
node scripts/auto-archive.mjs run --dry-run
node scripts/auto-archive.mjs run --scheduled
node scripts/auto-archive.mjs run --force

# Archive on demand, search archived history, and discover project IDs
node scripts/auto-archive.mjs archive --id <conversationId> --dry-run
node scripts/auto-archive.mjs archive --project <projectId|prefix|dir> --older-than 7d --dry-run
node scripts/auto-archive.mjs archive --project <projectId|prefix|dir> --older-than 7d
node scripts/auto-archive.mjs archived --limit 30
node scripts/auto-archive.mjs archived --query "migration" --project <projectId|prefix|dir> --json
node scripts/auto-archive.mjs projects --json

# Manage permanent exemptions, rules, status, audit, and batch undo
node scripts/auto-archive.mjs keep --id <conversationId>
node scripts/auto-archive.mjs keep --project <projectId|prefix|dir>
node scripts/auto-archive.mjs keep --id <conversationId> --unkeep
node scripts/auto-archive.mjs rules init [--force]
node scripts/auto-archive.mjs rules show [--json]
node scripts/auto-archive.mjs rules validate [--json]
node scripts/auto-archive.mjs rules set dryRun false
node scripts/auto-archive.mjs rules set defaults.idleDays 30
node scripts/auto-archive.mjs rules set --project my.app.v2 idleDays 7
node scripts/auto-archive.mjs status [--json]
node scripts/auto-archive.mjs audit --limit 20 [--json]
node scripts/auto-archive.mjs unarchive --batch last
node scripts/auto-archive.mjs unarchive --batch <batchId>
node scripts/auto-archive.mjs unarchive --id <conversationId> --permanent
node scripts/auto-archive.mjs unarchive --batch last --dry-run
```

`--project` accepts a full `projectId`, a unique prefix of at least 6 characters, or a unique workspace folder name. Ambiguous matches exit with code `1` and make no changes. `--force` bypasses `maxArchivePerRun` and `maxArchiveRatio`, but never bypasses global exemptions or active-session checks.

## Scheduled runs

- **macOS and Linux.** `sidecars/sweeper/sidecar.json` uses `"builtin": "schedule"` on a 30-minute UTC heartbeat to run `sidecars/sweeper/run.sh`. The script checks `schedule.intervalMinutes` in `rules.json` and exits with code `0` without calling the language server when the interval has not elapsed.
- **Windows.** `sidecars/sweeper/run.sh` requires `/bin/sh`, and some Windows builds do not register schedule sidecars. Use Windows Task Scheduler to run the Node.js script directly. On Windows, `lib/ls-client.mjs` skips Unix `ps`. Example command:

```powershell
schtasks /Create /TN "AntigravityAutoArchive" /SC HOURLY /TR "node \"%USERPROFILE%\.gemini\config\plugins\auto-archive\scripts\auto-archive.mjs\" run --scheduled" /F
```

## Troubleshooting

- **`paused_invalid_rules`.** Run `node scripts/auto-archive.mjs rules validate` to list syntax or schema errors in `rules.json`.
- **`timeout_backoff` or `backoff_active`.** Inspect `lastScanDurationMs` and `backoffUntil` in `status`, then raise `safety.rpcTimeoutMs` or `schedule.intervalMinutes`.
- **`scheduleHealth` is `never_ran` or `overdue`.** Verify the plugin is enabled in Antigravity, or use Windows Task Scheduler on Windows.
- **`QUARANTINED_ORPHAN`.** The conversation returned HTTP 404 or ignored `UpdateConversation`, so Auto Archive skips it for `safety.quarantineDays` days.
- **`CIRCUIT_BREAKER_TRIPPED`.** Inspect the preview with `dry-run` before loosening `safety.maxArchiveRatio` or passing `run --force`.
- **`BLAST_RADIUS_CAPPED`.** The run archived the oldest `safety.maxArchivePerRun` conversations; later runs process the rest.
- **Node.js not found in the sidecar.** `sidecars/sweeper/run.sh` checks `AUTO_ARCHIVE_NODE`, `PATH`, Homebrew, `/usr/local/bin`, MacPorts, Volta, fnm, and nvm. Set `AUTO_ARCHIVE_NODE` to a Node.js 20 or newer binary if you use another path.
