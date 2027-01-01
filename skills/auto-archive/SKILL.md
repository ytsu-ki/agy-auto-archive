---
name: auto-archive
description: >-
  Manage rule-based reversible conversation soft-archiving in Google Antigravity.
  Use when the user invokes /auto-archive or asks to preview idle conversations,
  explain why a chat will or will not be archived, configure auto-archive retention
  rules, archive/unarchive chats, search archived history, list project IDs,
  exempt a chat or project, check sweeper health, or inspect audit batches.
---

# Auto Archive

通过插件 CLI 执行可逆对话软归档（仅通过 `UpdateConversation` 修改 `annotations.archived` 与可选 `annotations.tags`）。

## 日常零负担 3 步习惯（推荐）

平时无需维护复杂规则，记住 3 个原生直觉动作即可：

1. **Pin 即保活**：在 Antigravity 侧边栏给重要对话点一下 **Pin**，即可永久豁免（跨重启持久，侧边栏直观可见）。
2. **解档一次 = 永久豁免**：默认 `unarchiveProtection.mode = "permanent"`；若某条历史会话被误收，在 AGY UI 或 CLI 取消归档一次，插件下次扫描会自动记录并终身不再自动归档。
3. **随时 `explain` 查安心**：不确定某条对话会不会被收、还有几天到期？运行 `explain`（默认查当前会话，或 `--query <关键词>` 免抄 UUID），只读给出命中规则、桶内排名与预计时间。

## 定位 CLI

相对当前 `SKILL.md` 解析 `../../scripts/auto-archive.mjs`；若为全局安装，回退至 `~/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs`。

下文用 `CLI` 指代该路径，通过 `node "$CLI" <subcommand> ...` 执行。所有与 Language Server 通信的命令均支持 `--target app|cli`（Desktop 与 CLI 守护进程切换）和 `--app-data-dir <path>`。

## 安全边界

1. **先预览再执行**：在关闭 `dryRun` 或执行正式归档前，先运行 `dry-run` 向用户展示待归档清单。
2. **仅可逆软归档**：本插件仅隐藏侧边栏条目，保留完整本地记录，**不删除 `.db`/`brain/` 也不释放磁盘空间**，严禁永久删除对话。
3. **不碰受保护宿主文件与凭据**：严禁读写宿主全局设置清单，严禁打印 `ANTIGRAVITY_CSRF_TOKEN`。
4. **尊重保护机制**：遇到 `CIRCUIT_BREAKER_TRIPPED`、`BLAST_RADIUS_CAPPED`、`paused_invalid_rules` 或 `timeout_backoff` 时，先汇报原因并在用户确认后再调整规则或传入 `--force`。

## 常用工作流

### 1. 解释单条会话策略与预览归档计划（只读）

```bash
# 严格只读解释当前会话（读取 $ANTIGRAVITY_CONVERSATION_ID，不写磁盘）
node "$CLI" explain

# 按标题/摘要关键词或 ID 解释任意会话（默认最多返回 10 条）
node "$CLI" explain --query "迁移"
node "$CLI" explain --id <conversationId> --json

# 预览全量归档计划
node "$CLI" dry-run
node "$CLI" dry-run --json
# 针对 agy CLI 独立存储预览：
node "$CLI" dry-run --target cli
```

- `explain` 严格只读（不写 `state.json` / `last-plan.json`），直接复用核心策略引擎，并显式标出 `trajectoryLoaded`（当轨迹未在 LS 缓存加载时提示 `stepCount`/`lastUserViewTime` 暂不可用）。
- 未创建 `rules.json` 时默认使用内置规则（`defaults.idleDays: 30`、`unarchiveProtection.mode: "permanent"`）预览，不写入磁盘。

### 2. 检查运行状态与定时健康度

```bash
node "$CLI" status
node "$CLI" status --json
node "$CLI" rules show
node "$CLI" rules validate
```

`status` 会展示 `scheduleHealth`（`healthy` / `overdue` / `never_ran` / `disabled`）、`lastScanDurationMs`、超时退避状态、`staleMarks` 宽限倒计时清单及已隔离幽灵计数（`quarantinedIds`）。若配置了 `workspacePattern`，`rules validate` 与 `status` 会输出非致命告警，建议优先绑定持久 `projectId` UUID。

### 3. 发现项目 UUID 与检索已归档对话

```bash
# 列出所有项目 UUID、工作区路径（合并已缓存工作区）与活跃/归档/置顶数
node "$CLI" projects
node "$CLI" projects --json

# 按关键词或项目（支持完整 UUID、唯一前缀或工作区目录名）检索已归档对话
node "$CLI" archived --query "重构" --limit 20
node "$CLI" archived --project <projectId|prefix|dir> --json
```

### 4. 手动归档与永久豁免

```bash
# 预览并按会话 ID 或项目（支持 UUID / 唯一前缀 / 目录名，遇歧义 Fail-Closed）手动软归档
node "$CLI" archive --id <conversationId> --dry-run
node "$CLI" archive --project <projectId|prefix|dir> --older-than 7d --dry-run
node "$CLI" archive --project <projectId|prefix|dir> --older-than 7d

# 一键将单条会话或整项目加入/移出永久豁免（写入 exemptions.conversationIds / exemptions.projectIds）
node "$CLI" keep --id <conversationId>
node "$CLI" keep --project <projectId|prefix|dir>
node "$CLI" keep --project <projectId|prefix|dir> --unkeep
```

手动 `archive` 默认保护置顶/星标/分组会话（`--force` 可覆盖），而当前会话、运行中对话及活跃子代理/后台任务**即使传入 `--force` 仍始终保护**。

### 5. 初始化与编辑规则

```bash
node "$CLI" rules init
node "$CLI" rules set dryRun false
node "$CLI" rules set defaults.idleDays 30
node "$CLI" rules set defaults.keepRecent 5
node "$CLI" rules set schedule.intervalMinutes 240

# 100% 离线修改项目规则：支持直接写 projectId（含 "."）或解析本地 state.json 已缓存的目录名/唯一前缀
node "$CLI" rules set --project my.app.v2 idleDays 7
node "$CLI" rules set --project outside-of-project idleDays 21

# 恢复冷却期解档保护（默认已是 permanent；如需 14 天冷却可显式切换）
node "$CLI" rules set unarchiveProtection.mode cooldown

# 按需为 Desktop 开启未读回复保护（CLI 存在未读标记残留问题，默认 false）
node "$CLI" rules set exemptions.unread true
```

#### 快车道规则（`quickRules`）配方

`quickRules` 仅做归档且位于全局 Legal Hold 与 `projects.<id>.enabled === false` 之后。推荐优先使用跨重启 100% 持久的 `maxLifespanMinutes`（基于 `updateTime - createTime`，缺失或负数时 Fail-Closed 不匹配），把随手短问询快速收掉，同时把普通长对话周期放宽到 21–30 天：

```bash
node "$CLI" rules set quickRules '[
  {
    "name": "short-outside-chats",
    "match": { "projectIds": ["outside-of-project"], "maxLifespanMinutes": 5 },
    "idleDays": 3,
    "keepRecent": 0
  },
  {
    "name": "empty-acp-ghosts",
    "match": { "maxSteps": 0, "emptyTitle": true },
    "idleHours": 1,
    "keepRecent": 0
  },
  {
    "name": "automation-runs",
    "match": { "tags": ["automation"] },
    "idleDays": 2,
    "keepRecent": 1
  }
]'
```

> 宽限期与缓存提示：
> - 若设置 `graceDays > 0`，Antigravity App 侧边栏目前不显示 `annotations.tags`（`#212004`），请通过 `status` / `explain` / `dry-run` 查看宽限倒计时，并用 `keep --id <id>` 或侧边栏 Pin 永久保留。
> - `projects.<scope>.workspacePattern` 依赖轨迹中的工作区路径；虽然插件会在 `state.json` 顺手缓存已见过的 `knownProjectWorkspaces` 以缓解重启后轨迹逐出，仍建议对关键项目使用 `keep --project` 或 `rules set --project` 绑定持久 `projectId` UUID。

### 6. 执行扫描、查看审计与撤销归档

```bash
node "$CLI" run
node "$CLI" run --dry-run
node "$CLI" audit --limit 10

# 撤销最近一次归档批次（含自动扫描或手动 archive 产生的批次）
node "$CLI" unarchive --batch last --dry-run
node "$CLI" unarchive --batch last
node "$CLI" unarchive --id <conversationId> --permanent
```

Windows 环境若内置 schedule Sidecar 未按预期触发（`status` 显示 `never_ran` 或 `overdue`），可改用 Windows 任务计划程序定时运行 `node <pluginDir>\scripts\auto-archive.mjs run --scheduled`。
