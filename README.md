# auto-archive

Google Antigravity 的零依赖、规则可控、可逆对话软归档插件。仅通过 `ConversationService/UpdateConversation` 修改 `annotations.archived`（及可选宽限期 `annotations.tags`），不执行任何永久删除对话操作，不触碰底层 `.db`/`.pb`/`brain/` 存储。

> **能力边界说明**：本插件仅执行可逆软归档（隐藏侧边栏条目），保留完整本地记录，**不删除 `.db`/`brain/` 也不释放磁盘空间**。如需物理释放磁盘空间，请使用官方 `agy conversations clean` 或独立离线备份工具。

## 日常零负担 3 步习惯

无需手写复杂规则树，日常只需 3 个直觉动作：

1. **Pin 即永久保活**：在 Antigravity 侧边栏给重要对话点一下 **Pin**，即可永久豁免自动归档。
2. **一次解档 = 永久豁免**：默认 `unarchiveProtection.mode = "permanent"`，在 AGY UI 或 CLI 取消归档一次后该会话即终身保护，不会反复被收回。
3. **随时 `explain` 查规则**：执行 `/auto-archive explain`（默认当前会话，或 `--query <关键词>`）只读查看任意会话的命中规则、桶内排名、轨迹缓存状态与预计归档时间。

## 核心特性与安全边界

- **仅软归档（可逆）**：归档动作仅将对话设为 `archived: true`，随时可通过 `unarchive` 命令或界面恢复，并可通过 `archived` 命令按关键词/项目检索已归档历史。
- **默认空跑（`dryRun: true`）**：首次运行自动生成 `rules.json` 且默认开启 `dryRun: true`，确认预览结果后再手动切换为正式执行。
- **全局豁免优先（Explicit Deny / Legal Hold）**：以下会话拥有最高优先级保护，不可被项目覆盖规则或 `quickRules` 绕过：
  - 当前会话及其根会话（`ANTIGRAVITY_CONVERSATION_ID` / `ANTIGRAVITY_ROOT_CONVERSATION_ID`）
  - 非空闲会话（`runState !== "RUN_STATE_IDLE"`）、存在未完全空闲状态 / 运行中子代理 / 后台任务的父会话
  - 子代理会话（`parentConversationId` 非空）不纳入候选与保留计数
  - `pinned`、`starred`、已分组（`conversationGroupId` 非空）、可选未读保护（`exemptions.unread`）、豁免标签（默认 `keep`、`no-archive`）、豁免标题正则、豁免会话 ID / 项目 ID
- **归档前实时复核 & 写入后校验隔离**：每次写入前调用 `GetConversation` 复核最新状态与时间、调用 `ListConversations(parentConversationId)` 检查活跃子会话；写入后校验返回值 `annotations.archived === true`。若遇 404 幽灵会话或静默未生效（`silent_noop`），不写入 `archivedByPlugin`（避免误判为用户手动解档），并按 `safety.quarantineDays` 临时隔离。
- **大历史库友好与超时退避**：默认定时扫描间隔 `240` 分钟、RPC 超时 `45000ms`；若 `ListConversations` 超时，自动记录 `consecutiveTimeouts` 与退避窗口 `backoffUntil`，冷却期内 `--scheduled` 直接跳过不重复冲击 Language Server。
- **解档保护（Unarchive Protection）**：默认采用 `"permanent"` 模式（一次解档即永久豁免），检测被插件归档后又被用户手动恢复的对话并终身保护；同时也完整支持 `"cooldown"`（默认 14 天冷却）与 `"off"`。
- **项目禁用优先于快车道**：`projects.<id>.enabled === false` 在 `quickRules` 之前求值，显式禁用的项目绝不会被全局快车道规则绕过。
- **只读单点解释（`explain`）与工作区缓存**：提供严格只读的 `explain` 模拟解释器，并机会性在 `state.json` 缓存已观测到的 `knownProjectWorkspaces` 以缓解重启后轨迹逐出对 `workspacePattern` 与项目查询的影响。
- **爆炸半径上限与熔断器**：默认单轮最多归档 20 条（`maxArchivePerRun`），当活跃根会话不少于 5 条且候选占比超过 80%（`maxArchiveRatio`）时整轮熔断跳过。
- **Fail-Closed 配置校验**：`rules.json` 语法错误、含未知键或参数越界时直接暂停执行并报错，绝不静默回退到默认规则。
- **Desktop 与 CLI 双存储支持**：通过 `--target app|cli` 或 `--app-data-dir <path>` 分别对接 `~/.gemini/antigravity` 与 `~/.gemini/antigravity-cli`。
- **零后台 Token 消耗**：后台定时任务通过 `sidecars/sweeper`（`"builtin": "schedule"`）执行本地 Node 脚本，不启动常驻守护进程，不注册 MCP Server 或常驻 `AGENTS.md`。

## 目录约定

- **插件代码目录**（只读部署单元）：`~/.gemini/config/plugins/auto-archive`
- **用户规则与运行状态目录**（独立于插件目录，重装/更新插件不丢失）：
  - 默认：`~/.gemini/config/auto-archive/`
  - 可通过环境变量 `AUTO_ARCHIVE_HOME` 覆盖（便于隔离测试）
  - 包含文件：`rules.json`、`state.json`、`audit.jsonl`、`last-plan.json`、`run.lock`

## 安装与校验

要求本机安装 Node.js >= 20。

仅打包并执行严格校验（不修改已安装插件）：

```bash
scripts/install-plugin.sh --check
```

打包、校验并安装到 `~/.gemini/config/plugins/auto-archive`：

```bash
scripts/install-plugin.sh
```

安装到指定目录（用于隔离测试）：

```bash
scripts/install-plugin.sh --dest /tmp/auto-archive-test
```

## 规则配置（`rules.json`）

完整示例见 [rules.example.json](rules.example.json)。可通过 `rules init` 生成默认配置，并用 `rules set` 修改字段。

| 字段路径 | 默认值 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `1` | 规则结构版本（固定为 `1`） |
| `enabled` | `true` | 插件总开关；设为 `false` 时跳过所有扫描 |
| `dryRun` | `true` | 为 `true` 时仅生成计划，不向宿主执行任何写入 |
| `schedule.intervalMinutes` | `240` | 定时扫描最小间隔（分钟）；设为 `0` 暂停后台定时执行 |
| `defaults.idleDays` | `30` | 静默超过该天数即满足归档条件；设为 `null` 关闭按天数触发 |
| `defaults.keepRecent` | `5` | 每个项目桶至少保留最近 N 条活跃根会话（保护下限） |
| `defaults.maxActive` | `null` | 每个项目桶最多保留 N 条活跃根会话（超出按最旧归档）；`null` 表示不限 |
| `defaults.activityClock` | `"max_update_or_view"` | 活跃时间基准：`update_time` 或 `max_update_or_view` |
| `defaults.graceDays` | `0` | 两阶段宽限期天数；`0` 为一步归档，`> 0` 时先打 `staleTag` 标签到期再归档 |
| `defaults.staleTag` | `"auto-archive:stale"` | 两阶段宽限期使用的标签名 |
| `defaults.includeTags` | `[]` | 非空时仅对命中其中任一标签的对话生效 |
| `defaults.titlePatterns` | `[]` | 非空时仅对标题/摘要命中其中任一正则的对话生效 |
| `exemptions.pinned` | `true` | 豁免已置顶对话 |
| `exemptions.starred` | `true` | 豁免已星标对话 |
| `exemptions.grouped` | `true` | 豁免已加入分组的对话 |
| `exemptions.unread` | `false` | 可选未读保护：为 `true` 时若 `lastUserViewTime < updateTime` 则豁免（默认关闭以避免 CLI 长期未读状态误伤） |
| `exemptions.tags` | `["keep", "no-archive"]` | 豁免标签列表（大小写不敏感） |
| `exemptions.titlePatterns` | `[]` | 豁免标题/摘要正则列表 |
| `exemptions.conversationIds` | `[]` | 豁免指定对话 ID 列表（可用 `keep --id` 管理） |
| `exemptions.projectIds` | `[]` | 豁免指定项目 ID 列表（可用 `keep --project` 管理） |
| `unarchiveProtection.mode` | `"permanent"` | 解档保护模式：`permanent`（默认，一次解档永久豁免）、`cooldown` 或 `off` |
| `unarchiveProtection.cooldownDays` | `14` | `cooldown` 模式下的冷却天数 |
| `safety.maxArchivePerRun` | `20` | 单轮最多归档条数 |
| `safety.maxArchiveRatio` | `0.8` | 熔断触发占比阈值（`(0, 1]`） |
| `safety.minChatsForRatioCheck` | `5` | 启用占比熔断所需的最少活跃根会话数 |
| `safety.requireChildCheck` | `true` | 归档前检查 `parentConversationId` 下是否存在活跃子会话 |
| `safety.requireFreshCheck` | `true` | 归档前调用 `GetConversation` 复核最新状态与时间 |
| `safety.enrichWithTrajectories` | `true` | 优先通过 `GetAllCascadeTrajectories` 补充后台任务/子代理/步数/查看时间信号（失败自动降级） |
| `safety.rpcTimeoutMs` | `45000` | 单次 RPC 请求超时时间（毫秒，`1000`–`300000`） |
| `safety.timeoutBackoffMultiplier` | `4` | 扫描超时后的退避倍率（`1`–`24`，单次最长退避 24 小时） |
| `safety.quarantineDays` | `7` | 404 幽灵或静默未生效会话的隔离天数；设为 `0` 关闭隔离 |
| `quickRules` | `[]` | 可选有序快车道规则数组（仅归档），用于对 `<5m` 随手短问询、空 ACP 幽灵或定时 Automation 对话设置短 TTL |
| `projects` | `{"outside-of-project": {"idleDays": 7, "keepRecent": 3}}` | 按 `projectId`（含非项目哨兵 `outside-of-project`）或 `workspacePattern` 正则覆盖保留策略；禁止在 `projects` 中声明 `exemptions` |

### 快车道规则（`quickRules`）配置示例

`quickRules` 在全部全局 Legal Hold 豁免及 `projects.<id>.enabled === false` 之后按声明顺序匹配第一条命中的规则，仅支持归档（不设 `action` 字段），每条规则需设置 `idleHours` 或 `idleDays` 二选一，且 `match` 至少包含一个有效条件（`maxSteps`、`maxLifespanMinutes`、`emptyTitle: true`、`tags`、`titlePatterns`、`projectIds`）：

- **`maxLifespanMinutes`（推荐，跨重启 100% 持久）**：按 `state.updateTime - metadata.createTime` 判断对话持续时长，适合快速归档 `< 5` 分钟的随手问询而保留深度长对话；若时间戳缺失、无效或差值为负，严格 Fail-Closed（返回不匹配）。
- **`maxSteps`**：依赖 `GetAllCascadeTrajectories` 返回的 `stepCount`（仅对最近活跃且留在 LS 内存中的会话可用）；轨迹未返回 `stepCount` 时严格 Fail-Closed（不匹配）。

可直接复制到 `rules.json` 的 `quickRules` 字段：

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

### 工作区缓存（`knownProjectWorkspaces`）与 `workspacePattern` 说明

`GetAllCascadeTrajectories` 仅保留当前 Language Server 进程生命周期内的活跃轨迹，Antigravity 重启后闲置老项目的 `trajectory.workspaces` 会从内存中逐出。为缓解这一退化：

- 每次 `run` / 实执行 `archive` 成功拉取轨迹时，插件会自动将观测到的 `projectId -> workspaceUris[]` 合并缓存至 `state.json` 的 `knownProjectWorkspaces`（只读命令如 `explain`、`status`、`projects`、`dry-run --no-save` 绝不写入 `state.json`）。
- 评估 `projects.<scope>.workspacePattern` 时，若实时轨迹未返回工作区，将自动回退使用 `state.knownProjectWorkspaces`。
- 尽管有本地缓存兜底，关键项目仍建议通过 `projects` / `keep --project` / `rules set --project` 绑定持久 `projectId` UUID；当规则中配置了 `workspacePattern` 时，`rules validate` 与 `status` 会输出非致命告警提醒。

### 宽限期标签可见性说明（`#212004`）

Antigravity App 侧边栏目前**不渲染 `annotations.tags`**（官方 `#212004` 已确认）。启用 `graceDays > 0` 后，已打上 `auto-archive:stale` 宽限标签的会话不会在 App 侧边栏显示标记，请通过 `status` 或 `dry-run` 查看具体宽限倒计时清单，需要永久保留的会话可直接执行 `keep --id <conversationId>`。

## CLI 命令参考

所有命令均通过 `node scripts/auto-archive.mjs <subcommand>` 执行，并支持 `--json` 输出结构化结果。所有与 Language Server 通信的命令（`dry-run`、`explain`、`run`、`archive`、`unarchive`、`archived`、`projects`）均支持 `--target <app|cli>` 与 `--app-data-dir <path>`。

### 策略解释（`explain`，严格只读）

```bash
# 不带参数时默认解释当前会话（读取 $ANTIGRAVITY_CONVERSATION_ID）
node scripts/auto-archive.mjs explain

# 按标题/摘要/ID 关键词检索并解释（默认最多 10 条，可用 --limit 调整）
node scripts/auto-archive.mjs explain --query "Check Local Memory Usage"
node scripts/auto-archive.mjs explain --id <conversationId> --json
```

- 严格只读：绝不写入 `state.json` / `last-plan.json`，绝不修改宿主状态。
- 直接复用核心 `evaluatePlan` 引擎，输出 `decision`、`reasonCode`、`matchedScope`、`lifespanMinutes`、`trajectoryLoaded`、`rankInBucket`、`keepRecent`、`idleDaysThreshold`、`remainingDays`、`projectedArchiveAfter` 与一行中文操作建议。
- 当 `trajectoryLoaded === false` 时显式提示 `stepCount` 与 `lastUserViewTime` 暂不可用。

### 预览计划（只读）

```bash
node scripts/auto-archive.mjs dry-run
node scripts/auto-archive.mjs preview --json
node scripts/auto-archive.mjs dry-run --target cli
node scripts/auto-archive.mjs dry-run --no-save
```

### 执行扫描

```bash
node scripts/auto-archive.mjs run
node scripts/auto-archive.mjs run --dry-run
node scripts/auto-archive.mjs run --scheduled
node scripts/auto-archive.mjs run --force
```

- `--scheduled`：由 Sidecar 或系统计划任务定时调用；遇并发锁返回 `skipped_locked`（退出码 `0`），超时退避期内返回 `backoff_active`（退出码 `0`），并受 `schedule.intervalMinutes` 门控。
- `--force`：绕过单轮上限（`maxArchivePerRun`）与占比熔断（`maxArchiveRatio`），但**不绕过**任何 Legal Hold 豁免或实时活跃复核。

### 手动按需归档（`archive`）

```bash
# 按会话 ID 预览或执行归档
node scripts/auto-archive.mjs archive --id <conversationId> --dry-run
node scripts/auto-archive.mjs archive --id <id1> --id <id2>

# 按项目（支持完整 projectId、>=6 位唯一前缀或工作区目录名，遇歧义 Fail-Closed）批量归档
node scripts/auto-archive.mjs archive --project <projectId|prefix|dir> --older-than 7d --dry-run
node scripts/auto-archive.mjs archive --project <projectId|prefix|dir> --older-than 7d
```

- 写入与 `run` 相同的 `audit.jsonl` 批次记录，可随时通过 `unarchive --batch last` 撤销。
- 当前会话、运行中对话及活跃子代理/后台任务**即使传入 `--force` 仍始终保护**；置顶/星标/分组会话默认保护，仅在显式传入 `--force` 时放行。

### 检索已归档对话（`archived`）与发现项目（`projects`）

```bash
# 检索已归档对话（含手动归档），标注是否由插件归档及批次号
node scripts/auto-archive.mjs archived --limit 30
node scripts/auto-archive.mjs archived --query "migration" --project <projectId|prefix|dir> --json

# 聚合列出所有项目 UUID、活跃/归档/置顶数、工作区路径（合并已缓存工作区）与规则覆盖状态
node scripts/auto-archive.mjs projects
node scripts/auto-archive.mjs projects --target cli --json
```

### 一键永久豁免（`keep`）

```bash
# 将单条会话或整项目加入 rules.json 的永久豁免列表（若 rules.json 不存在则自动安全初始化）
node scripts/auto-archive.mjs keep --id <conversationId>
node scripts/auto-archive.mjs keep --project <projectId|prefix|dir>

# 从永久豁免列表中移除
node scripts/auto-archive.mjs keep --id <conversationId> --unkeep
node scripts/auto-archive.mjs keep --project <projectId|prefix|dir> --unkeep
```

`keep --project` 优先通过本地 `state.json` 的 `knownProjectWorkspaces` 将目录名或 `>=6` 位前缀安全解析为持久 `projectId` UUID（缓存未命中时可选只读查询 LS，遇多项目歧义时 Fail-Closed 退出码 `1`）。

### 规则管理

```bash
node scripts/auto-archive.mjs rules init [--force]
node scripts/auto-archive.mjs rules show [--json]
node scripts/auto-archive.mjs rules validate [--json]
node scripts/auto-archive.mjs rules set dryRun false
node scripts/auto-archive.mjs rules set defaults.idleDays 30
node scripts/auto-archive.mjs rules set exemptions.unread true
node scripts/auto-archive.mjs rules set projects.outside-of-project.idleDays 21

# 100% 离线修改项目规则：支持含 "." 的 projectId，也可解析本地缓存的目录名/唯一前缀为持久 UUID
node scripts/auto-archive.mjs rules set --project my.app.v2 idleDays 7
node scripts/auto-archive.mjs rules set --project <cached-dir-or-prefix> idleDays 14
```

### 查看状态与审计记录

```bash
node scripts/auto-archive.mjs status [--json]
node scripts/auto-archive.mjs audit --limit 20 [--json]
```

`status` 输出包含 `scheduleHealth`（定时扫描健康状态：`healthy` / `overdue` / `never_ran` / `disabled`）、`lastScanDurationMs`（超 10 秒提示告警）、超时退避信息、`staleMarks` 宽限倒计时清单及 `quarantinedIds` 隔离幽灵汇总。

### 批次撤销（取消归档）

```bash
# 撤销最近一次归档批次
node scripts/auto-archive.mjs unarchive --batch last

# 撤销指定批次
node scripts/auto-archive.mjs unarchive --batch batch-20270101T010203-ab12

# 恢复指定对话并设置永久豁免
node scripts/auto-archive.mjs unarchive --id <conversationId> --permanent

# 预览待恢复列表
node scripts/auto-archive.mjs unarchive --batch last --dry-run
```

## `/auto-archive` 技能与后台定时调度

- **交互控制面**：安装后可在 Antigravity 中直接使用 `/auto-archive` 预览计划、修改规则、手动归档、检索已归档对话、查看项目列表、检查状态或执行批次撤销。
- **macOS / Linux 后台定时**：`sidecars/sweeper/sidecar.json` 使用 `"builtin": "schedule"`，每 30 分钟按 UTC 心跳拉起 `sidecars/sweeper/run.sh`，由引擎内部根据 `rules.json` 的 `schedule.intervalMinutes` 决定是否扫描。
- **Windows 计划任务回退方案**：`sidecars/sweeper/run.sh` 依赖 `/bin/sh`，且部分 Windows 版本上内置 schedule Sidecar 可能静默未注册（`status` 中 `scheduleHealth.status` 显示 `never_ran` 或 `overdue`）。Windows 用户可直接使用系统任务计划程序（Task Scheduler）定时调用 Node 脚本（`lib/ls-client.mjs` 已兼容 Windows，跳过 Unix `ps`）：

```powershell
# 每小时触发一次（由 rules.json 内的 schedule.intervalMinutes 控频）
schtasks /Create /TN "AntigravityAutoArchive" /SC HOURLY /TR "node \"%USERPROFILE%\.gemini\config\plugins\auto-archive\scripts\auto-archive.mjs\" run --scheduled" /F
```

## 常见问题排查

- **`paused_invalid_rules`**：`rules.json` 存在语法或字段错误，运行 `node scripts/auto-archive.mjs rules validate` 查看具体错误并修正。
- **`timeout_backoff` / `backoff_active`**：大历史库下 `ListConversations` 超时触发退避冷却，请先通过 `status` 查看 `lastScanDurationMs` 与 `backoffUntil`，适当调大 `safety.rpcTimeoutMs`（如 `60000`–`120000`）与 `schedule.intervalMinutes`。
- **`scheduleHealth: never_ran / overdue`**：内置 Sidecar 未运行或长时间未触发，检查插件是否已启用；Windows 环境请按上文改用任务计划程序调用 `run --scheduled`。
- **`QUARANTINED_ORPHAN` / `quarantinedIds`**：旧幽灵会话返回 HTTP 404 或 `UpdateConversation` 静默未生效，插件已自动按 `safety.quarantineDays` 隔离跳过，避免每轮空转报错或误触发解档保护。
- **`CIRCUIT_BREAKER_TRIPPED`**：本轮待归档数量占活跃根会话比例超过 `safety.maxArchiveRatio`，先用 `dry-run` 核对规则阈值，确认无误后再放宽阈值或使用 `run --force`。
- **`BLAST_RADIUS_CAPPED`**：待归档数超过 `safety.maxArchivePerRun`，插件已按最旧优先分批归档配额内条目，剩余条目将在后续批次继续处理。
- **Sidecar 未找到 `node`**：`sidecars/sweeper/run.sh` 会依次探测 `AUTO_ARCHIVE_NODE`、`PATH`、Homebrew、`/usr/local/bin`、MacPorts、Volta、fnm 与 nvm；如使用自定义安装路径，可通过环境变量 `AUTO_ARCHIVE_NODE` 指定 Node >= 20 可执行文件路径。
