# Auto Archive 完整参考

[English](reference.md) | 简体中文 | [返回 README](../README.zh-CN.md)

本文档提供完整的 `rules.json` 字段说明、快车道规则示例、工作区缓存机制、完整 CLI 参数、定时调度配置与排查方法。

## 目录约定

- **已安装插件目录。** `~/.gemini/config/plugins/auto-archive` 在重装或更新插件时会被整体覆盖。
- **用户数据目录。** `~/.gemini/config/auto-archive/` 存放 `rules.json`、`state.json`、`audit.jsonl`、`last-plan.json` 与 `run.lock`。可通过环境变量 `AUTO_ARCHIVE_HOME` 覆盖以便隔离测试。

## 完整配置字段（`rules.json`）

完整默认示例见 [rules.example.json](../rules.example.json)。可用 `rules init` 生成默认文件，并用 `rules set` 修改字段。

| 字段路径 | 默认值 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `1` | 规则结构版本（固定为 `1`） |
| `enabled` | `true` | 插件总开关；设为 `false` 跳过所有扫描 |
| `dryRun` | `true` | 为 `true` 时仅生成计划，不向宿主写入 |
| `schedule.intervalMinutes` | `240` | 定时扫描最小间隔（分钟）；设为 `0` 暂停后台定时执行 |
| `defaults.idleDays` | `30` | 静默超过该天数即满足归档条件；设为 `null` 关闭按天数触发 |
| `defaults.keepRecent` | `5` | 每个项目桶至少保留最近 N 条活跃根会话（保护下限） |
| `defaults.maxActive` | `null` | 每个项目桶最多保留 N 条活跃根会话；`null` 表示不限 |
| `defaults.activityClock` | `"max_update_or_view"` | 活跃时间基准：`update_time` 或 `max_update_or_view` |
| `defaults.graceDays` | `0` | 两阶段宽限期天数；`0` 为一步归档，`> 0` 时先打 `staleTag` 到期再归档 |
| `defaults.staleTag` | `"auto-archive:stale"` | 两阶段宽限期标签名 |
| `defaults.includeTags` | `[]` | 非空时仅对命中其中任一标签的对话生效 |
| `defaults.titlePatterns` | `[]` | 非空时仅对标题或摘要命中其中任一正则的对话生效 |
| `exemptions.pinned` | `true` | 豁免已置顶对话 |
| `exemptions.starred` | `true` | 豁免已星标对话 |
| `exemptions.grouped` | `true` | 豁免已加入分组的对话 |
| `exemptions.unread` | `false` | 可选未读保护：为 `true` 时若 `lastUserViewTime < updateTime` 则豁免 |
| `exemptions.tags` | `["keep", "no-archive"]` | 豁免标签列表（大小写不敏感） |
| `exemptions.titlePatterns` | `[]` | 豁免标题或摘要正则列表 |
| `exemptions.conversationIds` | `[]` | 豁免指定对话 ID 列表（可用 `keep --id` 管理） |
| `exemptions.projectIds` | `[]` | 豁免指定项目 ID 列表（可用 `keep --project` 管理） |
| `unarchiveProtection.mode` | `"permanent"` | 解档保护模式：`permanent`（默认）、`cooldown` 或 `off` |
| `unarchiveProtection.cooldownDays` | `14` | `cooldown` 模式下的冷却天数 |
| `safety.maxArchivePerRun` | `20` | 单轮最多归档条数 |
| `safety.maxArchiveRatio` | `0.8` | 熔断触发占比阈值（`(0, 1]`） |
| `safety.minChatsForRatioCheck` | `5` | 启用占比熔断所需的最少活跃根会话数 |
| `safety.requireChildCheck` | `true` | 归档前检查 `parentConversationId` 下是否存在活跃子会话 |
| `safety.requireFreshCheck` | `true` | 归档前调用 `GetConversation` 复核最新状态与时间 |
| `safety.enrichWithTrajectories` | `true` | 优先通过 `GetAllCascadeTrajectories` 补充后台任务/子代理/步数/查看时间信号（失败自动降级） |
| `safety.rpcTimeoutMs` | `45000` | 单次 RPC 请求超时毫秒数（`1000`–`300000`） |
| `safety.timeoutBackoffMultiplier` | `4` | 扫描超时后的退避倍率（`1`–`24`，单次最长退避 24 小时） |
| `safety.quarantineDays` | `7` | 404 幽灵或静默未生效会话的隔离天数；设为 `0` 关闭隔离 |
| `quickRules` | `[]` | 可选有序快车道规则数组（仅归档） |
| `projects` | `{"outside-of-project": {"idleDays": 7, "keepRecent": 3}}` | 按 `projectId`、`outside-of-project` 或 `workspacePattern` 覆盖保留策略；禁止声明 `exemptions` |

## 快车道规则（`quickRules`）

`quickRules` 在全部全局豁免及 `projects.<id>.enabled === false` 之后按声明顺序匹配第一条命中的规则，仅支持归档，每条规则需设置 `idleHours` 或 `idleDays` 二选一，且 `match` 至少包含一个有效条件（`maxLifespanMinutes`、`maxSteps`、`emptyTitle: true`、`tags`、`titlePatterns`、`projectIds`）：

- **`maxLifespanMinutes`（跨重启 100% 持久）。** 按 `state.updateTime - metadata.createTime` 判断对话持续时长；时间戳缺失、无效或倒挂时严格返回 `false`。
- **`maxSteps`（依赖实时轨迹缓存）。** 读取 `GetAllCascadeTrajectories` 的 `stepCount`；轨迹未返回 `stepCount` 时严格返回 `false`。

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

## 工作区缓存与标签可见性

`GetAllCascadeTrajectories` 仅保留当前 Language Server 进程生命周期内的活跃轨迹，Antigravity 重启后闲置老项目的 `trajectory.workspaces` 会从内存中逐出。每次实际执行 `run` 或 `archive` 时，插件会将观测到的 `projectId -> workspaceUris[]` 合并写入 `state.json` 的 `knownProjectWorkspaces`（只读命令绝不写入 `state.json`）。

评估 `projects.<scope>.workspacePattern` 时，若实时轨迹缺失会自动回退到本地缓存。关键项目仍建议通过 `projects`、`keep --project` 或 `rules set --project` 绑定持久 `projectId` UUID；当规则中存在 `workspacePattern` 时，`rules validate` 与 `status` 会输出非致命提示。

Antigravity 桌面端侧边栏不渲染 `annotations.tags`。启用 `graceDays > 0` 后，请通过 `status` 或 `dry-run` 查看宽限倒计时清单，并可用 `keep --id <conversationId>` 永久保留。

## 完整 CLI 参考

所有命令通过 `node scripts/auto-archive.mjs <subcommand>` 执行，均支持 `--json`；与 Language Server 通信的命令均支持 `--target app`、`--target cli` 与 `--app-data-dir <path>`。

```bash
# 只读单条解释（不写任何文件）
node scripts/auto-archive.mjs explain
node scripts/auto-archive.mjs explain --query "Auth Middleware"
node scripts/auto-archive.mjs explain --id <conversationId> --json

# 预览与执行扫描
node scripts/auto-archive.mjs dry-run --no-save
node scripts/auto-archive.mjs run
node scripts/auto-archive.mjs run --dry-run
node scripts/auto-archive.mjs run --scheduled
node scripts/auto-archive.mjs run --force

# 按需归档、检索已归档、列出项目
node scripts/auto-archive.mjs archive --id <conversationId> --dry-run
node scripts/auto-archive.mjs archive --project <projectId|prefix|dir> --older-than 7d --dry-run
node scripts/auto-archive.mjs archive --project <projectId|prefix|dir> --older-than 7d
node scripts/auto-archive.mjs archived --limit 30
node scripts/auto-archive.mjs archived --query "migration" --project <projectId|prefix|dir> --json
node scripts/auto-archive.mjs projects --json

# 永久豁免、规则管理、状态审计与批次撤销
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

`--project` 支持完整 `projectId`、至少 6 位唯一前缀或唯一工作区目录名，遇歧义直接报错（退出码 `1`）不做修改。`--force` 仅绕过单轮上限与占比熔断，绝不绕过全局豁免或活跃复核。

## 后台定时调度

- **macOS 与 Linux。** `sidecars/sweeper/sidecar.json` 使用 `"builtin": "schedule"`，每 30 分钟按 UTC 心跳运行 `sidecars/sweeper/run.sh`，由脚本读取 `rules.json` 的 `schedule.intervalMinutes` 控频，未到间隔直接退出码 `0`。
- **Windows。** `sidecars/sweeper/run.sh` 依赖 `/bin/sh`，且部分 Windows 版本内置 schedule Sidecar 可能静默未注册。可直接使用 Windows 任务计划程序调用 Node.js 脚本（`lib/ls-client.mjs` 在 Windows 下会自动跳过 Unix `ps`）：

```powershell
schtasks /Create /TN "AntigravityAutoArchive" /SC HOURLY /TR "node \"%USERPROFILE%\.gemini\config\plugins\auto-archive\scripts\auto-archive.mjs\" run --scheduled" /F
```

## 常见问题排查

- **`paused_invalid_rules`。** 运行 `node scripts/auto-archive.mjs rules validate` 检查 `rules.json` 的语法或字段错误。
- **`timeout_backoff` 或 `backoff_active`。** 查看 `status` 中的 `lastScanDurationMs` 与 `backoffUntil`，适当调大 `safety.rpcTimeoutMs` 与 `schedule.intervalMinutes`。
- **`scheduleHealth` 为 `never_ran` 或 `overdue`。** 检查插件是否已启用；Windows 环境改用任务计划程序调用 `run --scheduled`。
- **`QUARANTINED_ORPHAN`。** 该会话返回 HTTP 404 或 `UpdateConversation` 静默未生效，插件按 `safety.quarantineDays` 临时隔离跳过。
- **`CIRCUIT_BREAKER_TRIPPED`。** 先用 `dry-run` 核对规则阈值，确认无误后再调整 `safety.maxArchiveRatio` 或执行 `run --force`。
- **`BLAST_RADIUS_CAPPED`。** 本轮已按最旧优先归档 `safety.maxArchivePerRun` 条，剩余条目将在后续批次继续处理。
- **Sidecar 未找到 `node`。** `sidecars/sweeper/run.sh` 依次探测 `AUTO_ARCHIVE_NODE`、`PATH`、Homebrew、`/usr/local/bin`、MacPorts、Volta、fnm 与 nvm；也可通过 `AUTO_ARCHIVE_NODE` 指定 Node.js 20 以上路径。
