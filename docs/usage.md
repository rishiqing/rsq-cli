# 使用示例

先登录，再确认实际用户和公司：

```sh
rsq login --profile work
rsq whoami --profile work
rsq organization list --profile work
```

用 `rsq organization access inspect --profile work` 查看当前公司在登录应用中的套餐、人数和功能。输出的 `.result.state` 中，`mainApp` 标明产品，`usersCount` 是已用人数，`userLimit` 是席位上限。WPS 项目管理入口使用 `wps_plan` 套餐。业务命令检查同一份权益，席位刚好用满时可继续使用已开通的功能，超过上限或套餐到期时会拦截业务操作。

所有业务从 Schema 发现：

```sh
rsq schema
rsq schema project
rsq schema 'project template'
rsq schema 'project workflow'
rsq schema workflow
rsq schema replay
rsq schema datasheet
```

完整命令名、参数和复杂 JSON 结构以叶子 Schema 为准。不要猜选项、资源 ID、字段类型或模板上下文。`--input -` 从标准输入读取 JSON，`--input request.json` 读取文件。先用 `--dry-run` 离线检查写操作计划，再执行并读取结果。

```sh
rsq schema 'task get'
rsq task get --id '<任务ID>' --profile work
```

普通项目和项目模板分别选择命令。流程配置和流程执行也分别发现。先通过列表、上下文命令获取目标，再创建、编辑或推进状态；模板应用后核对实际创建的资源。写入失败时检查 `completedSteps`、`resources`、`failedStep`、`writeOutcome`，用读取命令核实结果。

## 读取 JSON 结果

业务编排命令成功时，stdout 的 JSON 顶层包含 `command`、`completedSteps`、`resources` 和 `result`。叶子 Schema 的 `resultSchema` 对应 `.result` 内的业务数据。直接接口命令按自己的响应 Schema 读取。脚本先检查 CLI 的退出码，失败时从 stderr 查看错误。`--dry-run` 的计划由顶层的 `dryRun: true` 标记。

## 任务详情、附件和评论 @

```sh
rsq task context read --task-id '<任务ID>'
rsq file download --file-id '<文件ID>' --output ./原视频.mp4
rsq --profile work --format ndjson task mention watch
```

`task context read` 返回任务、字段、评论及 `media` 目录。`--project-id` 可指定项目入口。`--exclude-details` 省略任务正文及其中的媒体，字段和评论保持完整。

从 `media` 取得 `fileId` 后，`file download` 按文件权限保存原件，使用新的输出路径。`file download-url` 返回有权限的临时下载地址，请避免把地址写入普通日志。

`task mention watch` 以 `connected` 事件报告开始监听，用 NDJSON 输出在线送达的评论 @。按 Ctrl+C 停止。

## 原文件导出

先启动 `rsq export watch --output ./exports`。看到 `listening` 后，用同一 profile 在另一终端发起业务导出。

发起前按业务模块检查公司状态、套餐、角色和实际资源权限。流程会自动识别项目内流程或独立流程。接收进程使用当前登录账号收取其导出通知。

| 业务 | 发起命令示例 |
| --- | --- |
| 项目、任务模块、卡片与项目集 | `rsq schema 'project tasks export'`、`rsq schema 'project module tasks export'`、`rsq schema 'project card tasks export'`、`rsq schema 'project collection tasks export'` |
| 甘特图 | `rsq schema 'project schedule export'` |
| 公司、项目与流程统计 | `rsq schema statistics`、`rsq schema 'workflow statistics'` |
| OKR、指标和行动 | `rsq schema 'okr cycles objectives export'`、`rsq schema 'okr statistics'`、`rsq schema 'okr indicator'`、`rsq schema 'action tasks export'` |
| 绩效 | `rsq schema 'appraisal reports export'`、`rsq schema 'appraisal assessments export'` |
| 复盘 | `rsq schema 'replay entry export'`、`rsq schema 'replay collection entries export'`、`rsq schema 'replay statistics export'` |
| AI 使用记录 | `rsq schema 'ai usage export'` |

各业务命令调用网页使用的导出接口。通过对应 Schema 的关联命令获取项目、报表、视图和其他资源标识。`.result.status` 为 `accepted` 时继续等待接收进程的 `file` 事件，`output` 给出已保存文件的路径。文件按账号接收，同名文件追加编号。

## 项目流程和独立流程

只有流程名称时，先用 `workflow find`。`.result.items` 中的匹配项分别标出应用和已发起实例，并给出实际归属和 `target`。应用结果包含 `exportTarget`。名称重合时，按项目、应用、实例或创建时间辨认具体对象。查找支持 `--application-id` 和 `--process-id`。

```sh
rsq --format json workflow find --name '供应商审核' | jq -e '.result.items'

# 先在一个终端启动接收进程
rsq export watch --output ./exports

# 看到 listening 后，在另一个终端用同一 profile 发起
rsq workflow export --name '供应商审核'
rsq workflow export --application-id '<应用ID>' --form-name '基本信息'
```

网页导出按应用和筛选条件发起。`--instance-name` 按流程标题做包含匹配，`--status` 和 `--created-between` 进一步筛选实例。`--form-name` 或 `--form-id` 可指定表单列。省略表单选择时使用当前账号在网页保存的导出字段。

`.result.status` 为 `accepted` 说明流程服务已受理，`.result.exportId` 是受理标识。接收进程通过 HTTP 长轮询收取当前账号的在线通知并保存原文件，包括从网页发起的导出。文件保存后输出一行 NDJSON，`type` 为 `file`，`output` 为本地路径，`bytes` 为文件大小。原文件名相同时追加编号。每个账号启动一个接收进程，文件事件按账号接收，无法对应某一次发起。按 Ctrl+C 停止接收。断线或未运行期间的通知无法补收。

项目里的流程模块用 `project workflow`。先从项目取得 `projectId`，再从模块目录取得 `applicationId`。CLI 校验项目流程功能及实际模块归属。

```sh
rsq project workflow modules list --project-id '<项目ID>'
rsq project workflow configuration inspect --project-id '<项目ID>' --application-id '<应用ID>'
rsq project workflow form records list --project-id '<项目ID>' --application-id '<应用ID>' --form-id '<表单ID>'
rsq project workflow instance inspect --project-id '<项目ID>' --process-id '<实例ID>'
```

`form describe` 查看字段定义，`form records list` 查看实例中已填写的值。项目记录按可见实例分页，即使某页没有匹配表单，也按 `pagination.nextPage` 继续。`instance inspect` 返回该实例可见的步骤、表单和可用动作。

从独立「流程」系统打开的应用用 `workflow`，例如 `rsq workflow configuration inspect --application-id '<应用ID>'`。它使用独立流程功能，表单记录可按配有查看权限的表格分页。

从 `todo list`、`todo pending list` 或 `cooperation workflow list` 打开流程待办时，直接使用列表项的 `target`。CLI 自动核对归属和权限，返回实际步骤、表单和可用动作。指定待办步骤后，使用 `.result.step.actions` 核对当前账号可执行的动作。

```sh
rsq --format json todo workflow inspect --process-id '<待办的实例ID>' --step-id '<待办的步骤ID>' |
  jq -e '.result | objects | {scope, target, actions: .step.actions}'
```

### 从父步骤发起子流程

用父实例的实际步骤 ID 发起，CLI 会识别它属于哪个项目或独立流程，并检查目标应用。步骤配置了唯一子应用时可以直接运行下列命令。

```sh
rsq workflow instance child start --process-id '<父实例ID>' --step-id '<实例步骤ID>' --name '供应商复核' --yes
```

如果有多个候选，按提示用 `--application-id` 选定目标。成功结果的 `target` 指向新建子实例，`relationVerified` 表示已在父步骤下读回这条关联。

### 从零配置标准流程

独立流程从 `workflow template context` 选择「标准模式」，用 `workflow template apply` 创建应用。项目内用 `project module create --type workflow` 创建模块，从 `project workflow modules list` 取得应用 ID；后续配置使用 `project workflow` 前缀并传 `projectId`。

以金额审批为例，先创建表单、步骤及办理人：

1. 用 `workflow form define` 创建「报销信息」表单，字段可以写成 `{"name":"金额","type":"Number","decimalNum":0,"isRequired":true}`。
2. 从 `workflow configuration inspect` 取得初始步骤，用 `workflow step configure` 把它命名为「申请报销」，用 `patch.formId` 绑定表单。用 `workflow step insert` 添加「财务复核」「部门复核」两个普通步骤，再用 `step configure` 指定有权限的办理人或角色。
3. 从 `configuration inspect` 读取实际步骤、字段 ID，从 `configuration graph inspect` 读取 `arrangementVersion`。把它们填进下例的 `gateway.json`。初始图中紧接申请步骤排列的办理步骤可直接移入分支。

```json
{
  "applicationId": "101",
  "expectedArrangement": "<arrangementVersion>",
  "kind": "exclusive",
  "stepId": "201",
  "branches": [
    {"rule": {"fieldId": "301", "operator": "gt", "value": 5000}, "stepIds": ["202"]},
    {"otherwise": true, "stepIds": ["203"]}
  ]
}
```

```sh
rsq workflow configuration gateway create --input gateway.json --dry-run
rsq workflow configuration gateway create --input gateway.json --yes
rsq workflow configuration graph inspect --application-id 101
```

排他网关使用 `exclusive`，包容网关使用 `inclusive`。每条分支支持源步骤表单的一个条件：数字比较，或选项、下拉菜单的 `anyOf`（例如 `{"fieldId":"302","operator":"anyOf","options":["差旅"]}`）。二选一的数字不等式可以用 `otherwise: true` 自动补齐另一侧，三个类别分流时应逐条指定选项。当前从零创建支持主线上分流再汇合；嵌套网关、跨步骤取条件及同一分支组合多个字段仍需在网页配置。

网关创建成功时会部署并读回条件和连线。若中途失败并返回 `resumeToken`，保留原输入，按错误提示用同一登录会话继续。验证实际路由时，用 `workflow instance start` 发起两个实例，在申请步骤分别填写 5000 和 5001，完成步骤，从 `instance inspect` 核对当前办理步骤。

### 在连线上配置动作

从最新的 `configuration graph inspect` 选一条 `editable: true` 的连线，将 `from` 和 `to` 原样交给 `configuration action context`。例如，给流程申请人发消息，可在当前连线查询服务端提供的动态角色：

```sh
rsq workflow configuration action context --application-id 101 --from 201 --to 202 --action-type send-message
```

将返回的 `arrangementVersion`、连线和角色 ID 填入 `actions.json`。示例使用应用身份发送消息。

```json
{
  "applicationId": "101",
  "expectedArrangement": "<arrangementVersion>",
  "actionEdits": [{
    "op": "add", "type": "send-message", "from": "201", "to": "202",
    "config": {
      "senderType": "flowApplication", "title": "报销进度", "content": "报销已进入复核",
      "roles": [{"id": "processInfoCreator"}]
    }
  }]
}
```

```sh
rsq workflow configuration graph apply --input actions.json --dry-run
rsq workflow configuration graph apply --input actions.json --yes
```

- **流程通知（`notify-flow`）**：从 `members` 或 `notificationRoles` 选择接收人，填写正文。
- **发送消息（`send-message`）**：可以选择个人、流程应用或 Webhook 发送方式；成员和动态角色由当前连线决定。个人发送身份的重新绑定须按 Schema 显式指定。
- **发起流程（`start-flow`）**：用 `workflow find` 找到可发起的目标应用，指定新实例名称和发起人或动态角色。
- **数据变更（`data-change`）**：从 `datasheetLinks` 选择上游步骤的「数据表关联」字段，再用该 `stepId` 和 `fieldId` 重查动作上下文。从 `targetFields` 选择可写列及其操作符。动作执行在该实例表单实际选中的记录上。
- **关闭和跳转（`close-flow`、`skip-flow`）**：按 Schema 指定连线；跳转还需要可达的回退步骤。

保存动作会部署当前编排并读回流程图与监听器。可以在同一提交中配置多条连线。通知和发送消息在实例走到对应连线时触发，由服务端异步投递。同一收件人、同一来源和同一实例的通知可能合并，后续「步骤开启」或「流程完成」会更新收件箱里同一条记录。已有条件分支内插入步骤可用 `branchEdits`，对应当次读取的 `conditionId`、`insertStepId` 和连线端点。

## 数据表记录进展

```sh
rsq datasheet record progress list --project-id '<项目ID>' --datasheet-id '<表ID>' --record-id '<记录ID>'
rsq datasheet record progress add --project-id '<项目ID>' --datasheet-id '<表ID>' --record-id '<记录ID>' --text '已核对首批交付'
rsq datasheet record progress remove --project-id '<项目ID>' --datasheet-id '<表ID>' --record-id '<记录ID>' --progress-id '<进展ID>' --yes
```

`progress list` 对应网页记录详情的「进展」页。`datasheet record activity list` 缺省查操作记录，也可传 `--type 3` 查进展。下一页沿用相同筛选并传入返回的游标。

## 复盘

填写日、周、月复盘，先查 `replay report context`，使用返回的 `replayCollectTemplateComponentId` 填写问题。若复盘 `id` 为空，先运行 `replay report create`。

```sh
rsq replay report question set --collection-id '<复盘集ID>' --date 2026-11-01 --component-id '<模板组件ID>' --text '完成本期计划'
```

带格式正文用 `--input replay-answer.json`，文件示例（`text` 与 `content` 二选一）：

```json
{
  "collectionId": "7001",
  "date": "2026-11-01",
  "componentId": "8101",
  "content": {
    "ops": [
      { "insert": "本期成果", "attributes": { "bold": true } },
      { "insert": "\n第二段。\n" }
    ]
  }
}
```

替换示例 ID 后先用 `--dry-run` 检查，再执行。CLI 会转换编辑器格式并读回核对；`--text ''` 清空该问题的答案。

Agent 使用随包的 [Skill](../skills/rsq-cli/SKILL.md)。默认 JSON 写入 stdout，提示写入 stderr。`rsq --help` 显示输出格式、字段筛选等全局选项。
