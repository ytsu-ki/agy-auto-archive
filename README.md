# Auto Archive

English | [简体中文](README.zh-CN.md)

Auto Archive is a zero-dependency plugin for Google Antigravity that archives idle conversations on a schedule. It calls `ConversationService/UpdateConversation` to set `annotations.archived` to `true`, and it never deletes conversations or edits local database files.

> Unofficial plugin, not affiliated with Google.

## Quick example

Preview what the next sweep will archive without changing anything:

```bash
$ node ~/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs dry-run
[auto-archive] 模式: dry-run | 时间: 2027-01-01T04:01:39.766Z
统计: 扫描=69 | 活跃根会话=69 | 待归档=20 | 待标宽限=0 | 待清宽限=0 | 跳过=49
已触发单轮上限截断 (BLAST_RADIUS_CAPPED): 额外 10 条顺延至后续批次。

待归档列表:
  - Fix Auth Middleware Timeout [a1b2c3d4-...] | project=outside-of-project | age=46.9d | reason=IDLE_TTL_EXCEEDED
  - Refactor Webhook Retry Queue [e5f6a7b8-...] | project=outside-of-project | age=44.9d | reason=IDLE_TTL_EXCEEDED
  ...
```

Inspect one specific conversation, or undo the latest archived batch in one command:

```bash
node ~/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs explain --query "Auth Middleware"
node ~/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs unarchive --batch last
```

## How it works in daily use

| What you do in Antigravity | What Auto Archive does |
| --- | --- |
| Pin a chat in the sidebar | Exempts that chat permanently. |
| Unarchive a chat once in the sidebar or CLI | Detects the restore and exempts that chat permanently by default. |
| Open an old chat or reply in a project | Refreshes its idle clock and keeps the newest 5 chats per project. |
| Do nothing | Soft-archives idle root chats after 30 days in projects, or 7 days outside projects, capped at 20 per sweep. |

## Install

Requires Node.js 20 or newer.

```bash
git clone https://github.com/ytsu-ki/agy-auto-archive.git
cd agy-auto-archive
scripts/install-plugin.sh
```

The installer validates the bundle with `agy plugin validate --strict --json` and copies it to `~/.gemini/config/plugins/auto-archive`.

First run stays in `dryRun: true` mode so nothing changes until you review the preview:

```bash
CLI="$HOME/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs"
node "$CLI" dry-run
node "$CLI" rules set dryRun false
```

Inside Antigravity, you can also run `/auto-archive` to preview, explain a chat, change rules, search archived chats, or undo a batch.

## Commands

```text
dry-run      Preview matching conversations without writing.
explain      Explain which rule applies to one conversation and how many days remain.
run          Run one sweep using rules.json.
archive      Archive specific conversation IDs or one project on demand.
archived     Search archived conversations by keyword or project.
projects     List project IDs, conversation counts, and cached workspace paths.
keep         Add or remove a conversation ID or project ID from permanent exemptions.
unarchive    Restore a batch by ID or restore the latest batch with --batch last.
rules        Initialize, print, validate, or update rules.json.
status       Show config validity, schedule health, scan duration, and local counters.
audit        Print recent archive and restore batches from audit.jsonl.
```

All commands accept `--json`. Commands that contact the language server accept `--target app`, `--target cli`, and `--app-data-dir <path>`.

## Privacy and safety boundaries

Auto Archive runs locally on `127.0.0.1` and sends no data off your machine.

- **Reads.** Calls `ConversationService/ListConversations`, `ConversationService/GetConversation`, and best-effort `LanguageServerService/GetAllCascadeTrajectories` on `127.0.0.1`.
- **Writes.** Calls `ConversationService/UpdateConversation` for `annotations.archived` and optional grace tags, and stores user rules and state in `~/.gemini/config/auto-archive/`.
- **Protects.** Always skips the current conversation, its root conversation, non-idle sessions, parents with running subagents or background tasks, subagent children, pinned chats, starred chats, grouped chats, and conversations restored from the archive. Re-checks each target before writing and quarantines HTTP 404 or silent no-op ghosts.
- **Never does.** Never calls `DeleteConversation`, never reads or edits `.db`, `.pb`, `brain/`, or `config.json`, never frees disk space, and spends zero model tokens in the background. Run `agy conversations clean` if you want to remove local disk files.

## Common rules

Edit `~/.gemini/config/auto-archive/rules.json` directly or through `rules set`. Invalid JSON or unknown keys pause the sweep instead of falling back to defaults.

| Key | Default | Effect |
| --- | --- | --- |
| `dryRun` | `true` | Plans without writing when `true`. |
| `schedule.intervalMinutes` | `240` | Minimum minutes between scheduled sweeps. Setting `0` pauses background runs. |
| `defaults.idleDays` | `30` | Idle days before archiving project conversations. |
| `defaults.keepRecent` | `5` | Minimum newest active root chats kept per project. |
| `projects.outside-of-project.idleDays` | `7` | Idle days for standalone conversations outside projects. |
| `unarchiveProtection.mode` | `"permanent"` | Unarchive policy: `"permanent"`, `"cooldown"`, or `"off"`. |
| `safety.maxArchivePerRun` | `20` | Maximum conversations archived in one run. |

For the full 32-key schema, `quickRules` examples, workspace cache behavior, Windows Task Scheduler setup, and troubleshooting, see [docs/reference.md](docs/reference.md).

## Development

```bash
node --test test/policy.test.mjs test/integration.test.mjs
scripts/install-plugin.sh --check
```

## License

[MIT](LICENSE)
