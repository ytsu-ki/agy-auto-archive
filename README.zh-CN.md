# Auto Archive

[English](README.md) | 简体中文

面向 Google Antigravity 的零依赖定时会话软归档插件。仅调用 `ConversationService/UpdateConversation` 将 `annotations.archived` 设为 `true`，绝不删除对话，也不修改本地数据库或 `brain/` 文件。

> 非官方插件，与 Google 无关联。

## 快速示例

不改动任何会话，先预览下一轮会归档哪些旧对话：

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

单条排查某对话的规则与剩余天数，或一行撤销最近整批归档：

```bash
node ~/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs explain --query "Auth Middleware"
node ~/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs unarchive --batch last
```

## 日常使用方式

| 你在 Antigravity 里的操作 | Auto Archive 的行为 |
| --- | --- |
| 在侧边栏 Pin 置顶一条会话 | 永久豁免自动归档。 |
| 在侧边栏或 CLI 手动取消归档一次 | 自动感知并默认永久豁免，不再反复归档。 |
| 打开查看旧会话或在项目里继续对话 | 刷新活跃计时，并按项目保底保留最近 5 条。 |
| 什么都不做 | 项目会话闲置 30 天、非项目会话闲置 7 天后软归档，单轮上限 20 条。 |

## 安装与启用

需要 Node.js 20 或更高版本。

```bash
git clone https://github.com/ytsu-ki/agy-auto-archive.git
cd agy-auto-archive
scripts/install-plugin.sh
```

安装脚本会通过 `agy plugin validate --strict --json` 严格校验，并将插件安装到 `~/.gemini/config/plugins/auto-archive`。

首次安装默认 `dryRun: true`（只预览不写入），确认预览无误后再开启正式执行：

```bash
CLI="$HOME/.gemini/config/plugins/auto-archive/scripts/auto-archive.mjs"
node "$CLI" dry-run
node "$CLI" rules set dryRun false
```

安装后也可以在 Antigravity 内直接调用 `/auto-archive` 完成预览、单条解释、改规则、检索已归档或撤回批次。

## 常用命令

```text
dry-run      只读预览下一轮待归档列表，不写入宿主。
explain      只读解释单条会话命中的规则、排位与剩余天数。
run          按 rules.json 执行一轮扫描与归档。
archive      按会话 ID 或项目按需手动归档。
archived     按关键词或项目检索已归档对话。
projects     列出所有项目 ID、会话数与缓存的工作区路径。
keep         将单条会话或整项目加入或移出永久豁免列表。
unarchive    按批次号恢复归档，或用 --batch last 撤销最近一批。
rules        初始化、查看、校验或修改 rules.json。
status       查看规则状态、定时健康度、扫描耗时与本地计数。
audit        查看 audit.jsonl 中最近的归档与恢复批次。
```

所有命令均支持 `--json`；与 Language Server 通信的命令均支持 `--target app`、`--target cli` 与 `--app-data-dir <path>`。

## 隐私与安全边界

Auto Archive 仅在本地 `127.0.0.1` 运行，不向外发送任何数据。

- **读取。** 调用本地 `ConversationService/ListConversations`、`ConversationService/GetConversation`，以及可降级的 `LanguageServerService/GetAllCascadeTrajectories`。
- **写入。** 仅调用 `ConversationService/UpdateConversation` 修改 `annotations.archived`（及可选宽限标签），并在 `~/.gemini/config/auto-archive/` 保存用户规则与状态。
- **保护。** 始终跳过当前会话、根会话、非空闲会话、含运行中子代理或后台任务的父会话、子代理会话、置顶/星标/分组会话及曾手动解档的会话；写入前实时复核，遇到 404 或静默未生效幽灵自动隔离。
- **绝不做。** 绝不调用 `DeleteConversation`，绝不读写 `.db`、`.pb`、`brain/` 或 `config.json`，不释放磁盘空间，后台定时零模型 Token 消耗。如需物理释放磁盘空间，请使用官方 `agy conversations clean`。

## 常用配置

可直接编辑 `~/.gemini/config/auto-archive/rules.json` 或用 `rules set` 修改。配置存在语法错误或未知字段时会直接暂停扫描，绝不静默回退默认值。

| 字段路径 | 默认值 | 说明 |
| --- | --- | --- |
| `dryRun` | `true` | 为 `true` 时仅生成预览，不执行写入。 |
| `schedule.intervalMinutes` | `240` | 定时扫描最小间隔分钟数；设为 `0` 暂停后台扫描。 |
| `defaults.idleDays` | `30` | 项目会话闲置多少天后归档。 |
| `defaults.keepRecent` | `5` | 每个项目至少保留最近多少条活跃根会话。 |
| `projects.outside-of-project.idleDays` | `7` | 非项目零散对话的闲置天数。 |
| `unarchiveProtection.mode` | `"permanent"` | 解档保护模式：`permanent`、`cooldown` 或 `off`。 |
| `safety.maxArchivePerRun` | `20` | 单轮最多归档条数。 |

完整 32 项配置字段、`quickRules` 快车道示例、工作区缓存说明、Windows 任务计划回退方案与排查指南见 [docs/reference.zh-CN.md](docs/reference.zh-CN.md)。

## 开发与测试

```bash
node --test test/policy.test.mjs test/integration.test.mjs
scripts/install-plugin.sh --check
```

## 许可证

[MIT](LICENSE)
