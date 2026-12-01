# rsq-cli

日事清命令行工具，为用户和 AI Agent 提供任务、项目、流程、OKR、复盘、绩效、文档等业务操作。

[![Release](https://img.shields.io/github/v/release/rishiqing/rsq-cli?include_prereleases&label=release)](https://github.com/rishiqing/rsq-cli/releases)
[![CI](https://github.com/rishiqing/rsq-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/rishiqing/rsq-cli/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

[安装](#安装) · [登录](#登录) · [快速开始](#快速开始) · [Agent 使用](#agent-使用) · [更新](#更新) · [版本发布](https://github.com/rishiqing/rsq-cli/releases)

## 安装

macOS / Linux：

```sh
curl -fsSL https://raw.githubusercontent.com/rishiqing/rsq-cli/main/scripts/install.sh | sh
```

Windows（PowerShell）：

```powershell
irm https://raw.githubusercontent.com/rishiqing/rsq-cli/main/scripts/install.ps1 | iex
```

安装包自带运行时，无需预装 Node.js。支持 macOS、Linux、Windows 的 x64 和 ARM64；Linux 需要 glibc。

也可以在 [Releases](https://github.com/rishiqing/rsq-cli/releases) 下载对应平台的安装包，查看版本更新和 SHA256 校验文件。

## 登录

```sh
rsq login
```

按提示选择登录方式，也可以直接指定：

```sh
# 日事清账号密码登录：在终端按提示输入
rsq login --method password

# 企业微信登录：打开浏览器扫码
rsq login --method wecom

# 钉钉登录：打开浏览器扫码
rsq login --method dingtalk

# 飞书登录：打开浏览器扫码
rsq login --method feishu

# WPS 企业版登录：打开浏览器授权
rsq login --method wps

# 查看当前账号和公司
rsq whoami

# 退出登录
rsq logout
```

登录支持：

- [x] 日事清账号密码
- [x] 企业微信
- [x] 钉钉
- [x] 飞书
- [x] WPS 企业版

使用多个账号时，通过 `--profile` 保存和选择会话。CLI 遵循当前账号的组织和资源权限。

## 快速开始

```sh
# 查看帮助
rsq --help

# 发现业务模块、操作和参数
rsq schema
rsq schema task
rsq schema "task get"

# 查询任务
rsq task get --id '<任务ID>'

# 读取任务详情、字段、评论和媒体目录
rsq task context read --task-id '<任务ID>'
```

| 业务 | 发现命令 |
| --- | --- |
| 任务与日程 | `rsq schema task` |
| 任务评论 @ | `rsq schema 'task mention watch'` |
| 项目、项目集与项目模板 | `rsq schema project` |
| 独立流程配置与审批 | `rsq schema workflow` |
| 项目流程模块 | `rsq schema 'project workflow'` |
| 跨入口查找流程与导出 Excel | `rsq workflow find --name '流程名称'`、`rsq schema 'workflow export'`、`rsq schema 'export watch'` |
| 接收各业务导出的原文件 | `rsq export watch --output ./exports` |
| OKR、行动与执行台 | `rsq schema okr`、`rsq schema action`、`rsq schema execution` |
| 复盘与绩效 | `rsq schema replay`、`rsq schema appraisal` |
| 文档与数据表 | `rsq schema doc`、`rsq schema datasheet` |
| 文件与交付物 | `rsq schema file`、`rsq schema 'file download'`、`rsq schema deliverable` |
| 统计与组织管理 | `rsq schema statistics`、`rsq schema organization`、`rsq schema contact` |

复杂参数通过 `--input request.json` 或 `--input -` 传入。写操作可先使用 `--dry-run` 查看计划；删除等需要确认的操作，非交互执行时使用 `--yes`。

更多示例见[使用指南](docs/usage.md)。

## Agent 使用

提供结构化 JSON 输出、逐级 Schema 和随包 [Skill](skills/rsq-cli/SKILL.md)。Agent 可先查询当前身份，再通过 Schema 发现所需资源、参数与操作影响：

```sh
rsq whoami
rsq schema
rsq schema project
rsq schema "project template create"
```

Schema 返回当前安装的 Skill 路径。操作前获取资源上下文，执行后使用查询命令核对结果。

## 使用统计与故障排查

使用统计默认开启，从首次执行已登记的命令开始生效，交互终端、脚本和 Agent 均无需确认。同一份 CLI 配置下的所有 profile 共用开关。已有的关闭选择在升级后继续生效。

```sh
rsq telemetry status
rsq telemetry enable
rsq telemetry disable
```

开启统计时，日事清接收随机安装编号、每次执行的随机编号、CLI 版本、已登记命令名称、开始时间、耗时、结果和标准错误码。部分命令还记录登录方式、查询的 Schema 命令、流程动作或成功保存的文件数。执行编号会随自有业务请求发送，报错时可将编号提供给支持人员。命令参数、输入内容、文件名、资源 ID、Cookie 和登录凭证均不写入统计事件。

已登录事件由日事清验证当前会话后归入相应企业。匿名事件单独发送。服务接收端为 `mcp.rishiqing.com`。离线命令（如 `schema`、`auth status` 和 `--dry-run`）只暂存本机，后续联网执行时每次最多补发 20 条。本机队列最多保留 200 条，超过 7 天的事件在下次处理时清理。发送统计时，匿名请求最多等待 400 毫秒，已登录请求最多等待 2 秒。上报超时会保留队列，业务命令照常返回。

设置环境变量 `DO_NOT_TRACK=1` 可临时暂停记录、补发和执行编号传递，首次运行时也不会创建安装编号。`rsq telemetry disable` 会关闭统计并清除本机队列和安装编号。使用 `rsq telemetry enable` 恢复统计后，下次有统计的命令会生成新的编号。

## 更新

使用官方脚本安装的 rsq 会在联网命令执行时后台检查更新，同一安装最多每小时检查一次。下载并校验成功后，下一次执行 rsq 会使用新版。检查和安装失败时继续用现有版本。设置 `RSQ_NO_AUTO_UPDATE=1` 可暂停后台更新。

也可以立即检查并安装更新。

```sh
rsq upgrade
```

有新版本时自动升级；没有更新时直接结束，无需确认或额外参数。

查看版本或回滚到上次安装：

```sh
rsq upgrade --list
rsq upgrade --rollback --yes
```

回滚后，后台更新会等到有比回滚前更高的版本。升级与回滚保留已有登录会话。版本更新和安装包见 [Releases](https://github.com/rishiqing/rsq-cli/releases)。

使用代理时，支持 `HTTP_PROXY`、`HTTPS_PROXY` 及对应小写变量；`NO_PROXY` / `no_proxy` 指定直连主机。同名变量同时存在时，小写优先。升级遇到临时网络故障会自动重试，失败时保留当前安装。

## 开发

需要 Node.js 22：

```sh
npm ci
npm test
```

## 许可证

[Apache-2.0](LICENSE)
