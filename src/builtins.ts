import type { Command } from 'commander'
import type { JsonObject } from './core.js'
import { outputFormats } from './output.js'

export const globalParameters = {
  profile: { type: 'string', default: 'default', option: '--profile', description: '命名本地身份；不从另一个 profile 借用凭证。' },
  format: { type: 'string', enum: outputFormats, default: 'json', option: '--format', description: '结果格式：json、pretty、table 或 ndjson；显式 json 同时强制机器诊断。' },
  json: { type: 'boolean', default: false, option: '--json', description: '等同 --format json，终端错误也使用 JSON。' },
}

type Option = { flags: string; description: string; parameter: string; schema: JsonObject; presentValue?: boolean; required?: boolean }
type Builtin = {
  command: string; description: string; effect: 'read' | 'write'; localOnly: boolean; requiresSession: boolean
  options: Option[]; limitations: string[]; examples: string[]
  resultSchema?: JsonObject; transport?: string[]; stream?: 'ndjson'; relatedCommands?: string[]
}
const fileIdOption: Option = {
  flags: '--file-id <id>', description: '日事清文件 ID', parameter: 'fileId',
  schema: { type: 'string', pattern: '^[1-9][0-9]*$' }, required: true,
}
const definitions: Builtin[] = [
  ...(['status', 'enable', 'disable'] as const).map(action => ({
    command: 'telemetry ' + action, description: {
      status: '查看 CLI 用量统计的本地选择和实际状态', enable: '开启 CLI 用量统计', disable: '关闭用量统计并清除本地队列与安装标识',
    }[action], effect: action === 'status' ? 'read' as const : 'write' as const, localOnly: true, requiresSession: false, options: [],
    limitations: ['默认开启，所有 profile 共用开关。DO_NOT_TRACK=1 暂停记录、补发和传递执行编号。离线命令只在本机暂存事件。'],
    resultSchema: { type: 'object', properties: { preference: { enum: ['enabled', 'disabled', 'unset'] }, configured: { type: 'boolean' }, enabled: { type: 'boolean' }, doNotTrack: { type: 'boolean' } },
      required: ['preference', 'configured', 'enabled', 'doNotTrack'] },
    examples: ['rsq telemetry ' + action],
  })),

  { command: 'upgrade', description: '有新版本自动升级，无更新直接结束', effect: 'write', localOnly: false, requiresSession: false, options: [
    { flags: '--check', description: '只检查更新', parameter: 'check', schema: { type: 'boolean', default: false }, presentValue: true },
    { flags: '--list', description: '列出已发布版本', parameter: 'list', schema: { type: 'boolean', default: false }, presentValue: true },
    { flags: '--version <version>', description: '选择指定 Release 版本', parameter: 'version', schema: { type: 'string' } },
    { flags: '--rollback', description: '回滚到上一次安装版本', parameter: 'rollback', schema: { type: 'boolean', default: false }, presentValue: true },
    { flags: '--force', description: '重新安装所选版本', parameter: 'force', schema: { type: 'boolean', default: false }, presentValue: true },
    { flags: '-y, --yes', description: '跳过指定版本、重新安装或回滚的确认', parameter: 'yes', schema: { type: 'boolean', default: false }, presentValue: true },
  ], limitations: [
    '从 rishiqing/rsq-cli 的 GitHub Release 下载。不使用 npm 或发送日事清凭证。官方脚本管理的 rsq 会在联网命令执行时后台检查更新，并支持原地升级。',
    '后台更新校验成功后，下次执行使用新版。设置 RSQ_NO_AUTO_UPDATE=1 可暂停后台更新，仍可手动执行 rsq upgrade。',
    '直接执行 upgrade 即检查并安装新版本，无更新时成功结束。--check 只检查，--list 只列版本。',
    '指定版本、重新安装或回滚需确认，非交互使用 --yes。回滚后，后台更新等待比回滚前更高的版本。',
    '先校验 SHA256 并核对版本，再原子切换 CLI 和随包 Skill。会话保存在独立目录。通过 schema 的 agentSkill 查找当前 Skill。',
  ], examples: ['rsq upgrade', 'rsq upgrade --check', 'rsq upgrade --list', 'rsq upgrade --version 0.1.0-preview.1 --yes', 'rsq upgrade --rollback --yes'] },
  { command: 'login', description: '使用日事清账号密码、企业微信、钉钉、飞书或 WPS登录', effect: 'write', localOnly: false, requiresSession: false, options: [
    { flags: '--method <method>', description: 'password、wecom、dingtalk、feishu 或 wps；非交互调用必须指定', parameter: 'method', schema: { enum: ['password', 'wecom', 'dingtalk', 'feishu', 'wps'] } },
    { flags: '--no-browser', description: '显示扫码登录链接，不尝试打开浏览器', parameter: 'browser', schema: { type: 'boolean', default: true }, presentValue: false },
    { flags: '--username <name>', description: '日事清账号；仅用于 password', parameter: 'username', schema: { type: 'string', minLength: 1 } },
    { flags: '--password-stdin', description: '从管道标准输入读取密码；须同时指定 --username', parameter: 'passwordStdin', schema: { type: 'boolean', default: false }, presentValue: true },
  ], limitations: ['交互终端省略 method 时选择账号密码、企业微信、钉钉、飞书或 WPS。', '脚本账号密码登录必须指定 method=password、username、password-stdin，stdin 仅传密码文本，不传 JSON。密码不作为普通选项或输入文件保存。', '企业微信、钉钉、飞书和 WPS 通过浏览器扫码并确认登录。no-browser 仅停止自动打开浏览器，链接可复制到另一台机器。CLI 轮询并一次性领取会话。', 'WPS 当前支持企业版应用账号；Office 个人版采用独立身份链路。', 'no-browser 只用于扫码登录。登录链接走 stderr；令牌和 Cookie 不出现在链接、页面或输出中。', '会话按 profile 隔离，以用户专属权限原子保存；登录保留原有业务权限。'], examples: ['rsq login', 'rsq login --method password --username <账号> --password-stdin --profile work', 'rsq login --method wecom --no-browser --profile work', 'rsq login --method dingtalk --no-browser --profile ding', 'rsq login --method feishu --no-browser --profile feishu', 'rsq login --method wps --no-browser --profile wps'] },
  { command: 'auth status', description: '查看本地会话，不访问网络', effect: 'read', localOnly: true, requiresSession: false, options: [], limitations: ['只报告 missing/expired/active 及本地身份，不证明服务端会话有效；随后 whoami 核对。'], examples: ['rsq auth status --profile work', 'rsq whoami --profile work'] },
  { command: 'whoami', description: '核对当前日事清账号和组织', effect: 'write', localOnly: false, requiresSession: true, options: [], limitations: ['通过当前身份对应服务的 authAjax 核对用户与组织；此旧接口可能初始化会话数据，保守按写副作用声明。', '输出仅身份和 profile，不输出服务端令牌或 Cookie。'], examples: ['rsq whoami --profile work'] },
  { command: 'logout', description: '清除当前 profile 的本地会话', effect: 'write', localOnly: true, requiresSession: false, options: [], limitations: ['删除当前 profile 的本地凭证文件；不注销组织、不撤销其他终端或其他 profile。'], examples: ['rsq logout --profile work'] },
  {
    command: 'task context read', description: '读取任务详情、字段、评论及其中的媒体目录',
    effect: 'read', localOnly: false, requiresSession: true,
    options: [
      { flags: '--task-id <id>', description: '任务 ID', parameter: 'taskId', schema: { type: 'string', minLength: 1 }, required: true },
      { flags: '--project-id <id>', description: '项目 ID，省略时使用通用任务入口', parameter: 'projectId', schema: { type: 'string', pattern: '^[1-9][0-9]*$' } },
      { flags: '--exclude-details', description: '省略任务正文及其媒体', parameter: 'excludeDetails', schema: { type: 'boolean', default: false }, presentValue: true },
    ],
    resultSchema: {
      type: 'object', required: ['taskId', 'teamId', 'readAt', 'basic', 'fields', 'comments', 'media'],
      properties: {
        taskId: { type: 'string' }, teamId: { type: ['string', 'null'] }, readAt: { type: 'string' },
        basic: { type: 'object' }, fields: {}, comments: { type: 'array' },
        media: { type: 'array', items: { type: 'object', required: ['key', 'type', 'name', 'source'], properties: {
          key: { type: 'string' }, type: { enum: ['image', 'video', 'file'] }, name: { type: 'string' },
          source: { type: 'string' }, fileId: { type: 'string' }, url: { type: 'string' },
        } } },
      },
    },
    transport: ['GET 任务详情', 'GET 任务字段值', 'GET 任务评论'],
    limitations: ['按当前账号的公司状态和任务可见性读取。--exclude-details 保留字段、评论及其中的媒体。'],
    examples: ['rsq task context read --task-id <任务ID>', 'rsq task context read --task-id <任务ID> --exclude-details'],
    relatedCommands: ['task get', 'task mention watch', 'file download'],
  },
  {
    command: 'file download-url', description: '取得有权限的原文件临时下载地址',
    effect: 'read', localOnly: false, requiresSession: true, options: [fileIdOption],
    resultSchema: { type: 'object', required: ['id', 'url'], properties: {
      id: { type: 'string' }, url: { type: 'string' }, name: { type: 'string' }, size: { type: 'integer', minimum: 0 },
    } },
    transport: ['GET 文件详情及下载权限'],
    limitations: ['返回的临时签名用于下载，请勿写入普通日志或提示词。'],
    examples: ['rsq file download-url --file-id <文件ID>'], relatedCommands: ['task context read', 'file download'],
  },
  {
    command: 'file download', description: '将有权限的原文件保存到指定路径',
    effect: 'write', localOnly: false, requiresSession: true,
    options: [
      fileIdOption,
      { flags: '--output <file>', description: '新的本地文件路径', parameter: 'output', schema: { type: 'string', minLength: 1, pattern: '\\S' }, required: true },
    ],
    resultSchema: { type: 'object', required: ['id', 'output'], properties: {
      id: { type: 'string' }, name: { type: 'string' }, output: { type: 'string' },
    } },
    transport: ['GET 文件详情及下载权限', 'GET 日事清原文件'],
    limitations: ['结果保留原文件字节。已有路径会返回 OUTPUT_EXISTS。'],
    examples: ['rsq file download --file-id <文件ID> --output ./原视频.mp4'],
    relatedCommands: ['task context read', 'file download-url'],
  },
  {
    command: 'task mention watch', description: '实时接收评论中对当前账号的 @',
    effect: 'read', localOnly: false, requiresSession: true, stream: 'ndjson', options: [],
    resultSchema: { oneOf: [
      { type: 'object', required: ['type', 'phase', 'profile', 'onlineOnly'], properties: {
        type: { const: 'connection' }, phase: { enum: ['connecting', 'connected', 'reconnecting', 'authentication_required', 'error', 'protocol_error'] },
        profile: { type: 'string' }, onlineOnly: { const: true }, identity: { type: 'object' },
        reason: { type: 'string' }, errorCode: { type: 'string' },
      } },
      { type: 'object', required: ['type', 'teamId', 'taskId', 'commentId', 'senderId', 'senderName', 'mentionIds', 'text', 'createdAt'], properties: {
        type: { const: 'task_comment_mention' }, teamId: { type: 'string' }, taskId: { type: 'string' },
        commentId: { type: 'string' }, senderId: { type: 'string' }, senderName: { type: 'string' },
        mentionIds: { type: 'array', items: { type: 'string' } }, text: { type: 'string' }, createdAt: { type: 'string' },
      } },
    ] },
    transport: ['GET 当前登录账号的消息连接配置', 'Socket.IO HTTP 长轮询'],
    limitations: ['connected 表示已开始监听在线新评论。断线自动重连，通知只在在线期间接收。按 Ctrl+C 停止。'],
    examples: ['rsq --profile work --format ndjson task mention watch'], relatedCommands: ['task context read', 'auth status'],
  },
  {
    command: 'export watch', description: '通过 HTTP 长轮询接收当前账号的导出原文件',
    effect: 'write', localOnly: false, requiresSession: true, stream: 'ndjson',
    options: [
      { flags: '--output <dir>', description: '导出文件保存目录，不存在时创建', parameter: 'output', schema: { type: 'string', minLength: 1, pattern: '\\S' }, required: true },
    ],
    transport: ['GET 当前登录账号的消息连接配置', 'Socket.IO HTTP 长轮询', 'GET 日事清文件服务的导出文件'],
    resultSchema: { oneOf: [
      { type: 'object', properties: { type: { const: 'connection' }, phase: { enum: ['listening', 'reconnecting'] } }, required: ['type', 'phase'] },
      { type: 'object', properties: { type: { const: 'file' }, output: { type: 'string' }, bytes: { type: 'integer', minimum: 0 } }, required: ['type', 'output', 'bytes'] },
      { type: 'object', properties: { type: { const: 'download_error' }, code: { type: 'string' }, message: { type: 'string' } }, required: ['type', 'code', 'message'] },
    ] },
    limitations: [
      '请先运行接收命令，看到 listening 后再在另一终端发起导出。按 Ctrl+C 停止。',
      '接收当前账号的在线导出通知，包括网页发起的导出。每个账号运行一个接收进程，文件以服务器名称保存，同名时追加编号。',
      '成功文件以 file 事件逐行输出。通知和文件不与某一条发起命令绑定。只能接收在线期间送达的消息。',
    ],
    examples: ['rsq export watch --output ./exports', 'rsq export watch --output ./exports --profile work'],
    relatedCommands: ['workflow export'],
  },
]
export const builtinCommands = definitions.map(definition => ({
  id: 'builtin.' + definition.command.replaceAll(' ', '.'), kind: 'builtin', command: definition.command, description: definition.description,
  executable: true, review: 'reviewed', effect: definition.effect, methods: ['password', 'wecom', 'dingtalk', 'feishu', 'wps'], localOnly: definition.localOnly, requiresSession: definition.requiresSession,
  supportsDryRun: false, inputMode: definition.command === 'login' ? 'flags-and-hidden-terminal-or-password-stdin' : 'flags', inputFileSupported: false,
  parameters: Object.fromEntries(definition.options.map(option => [option.parameter, { ...option.schema, option: option.flags.includes(', ') ? option.flags.split(', ')[1].split(' ')[0] : option.flags.split(' ')[0], description: option.description, ...(option.presentValue !== undefined && { presentValue: option.presentValue }) }])),
  globalParameters,
  inputSchema: {
    type: 'object', properties: Object.fromEntries(definition.options.map(option => [option.parameter, option.schema])), additionalProperties: false,
    ...(definition.options.some(option => option.required) && { required: definition.options.filter(option => option.required).map(option => option.parameter) }),
  },
  ...(definition.stream && { stream: definition.stream }),
  ...(definition.command === 'login' && { nonInteractive: { required: ['method'], byMethod: { feishu: { forbiddenOptions: ['username', 'passwordStdin'] }, wps: { forbiddenOptions: ['username', 'passwordStdin'] }, dingtalk: { forbiddenOptions: ['username', 'passwordStdin'] }, wecom: { forbiddenOptions: ['username', 'passwordStdin'] }, password: { required: ['username', 'passwordStdin'], requiredValues: { passwordStdin: true, browser: true }, stdin: 'password-text-from-pipe; max4096bytes; one-trailing-newline-removed', passwordSaved: false } } } }),
  resultSchema: definition.resultSchema ?? (definition.command === 'upgrade' ? { type: 'object', properties: { status: { type: 'string' }, currentVersion: { type: 'string' }, targetVersion: { type: 'string' }, skillPath: { type: 'string' }, versions: { type: 'array' } }, required: ['status', 'currentVersion'] } : definition.command === 'whoami' ? { type: 'object', properties: { profile: { type: 'string' }, method: { enum: ['password', 'wecom', 'dingtalk', 'feishu', 'wps'] }, identity: { type: 'object', properties: { userId: { type: 'string' }, teamId: { type: 'string' }, username: { type: 'string' } }, required: ['userId', 'username'] } }, required: ['profile', 'method', 'identity'] } : { type: 'object', properties: { profile: { type: 'string' }, state: { enum: definition.command === 'login' ? ['active'] : definition.command === 'logout' ? ['missing'] : ['missing', 'expired', 'active'] }, method: { enum: ['password', 'wecom', 'dingtalk', 'feishu', 'wps'] }, expiresAt: { type: 'string' }, identity: { type: 'object' } }, required: ['profile', 'state'] }),
  transport: definition.transport ?? (definition.command === 'upgrade' ? ['GET https://raw.githubusercontent.com/rishiqing/rsq-cli/main/latest.json', 'GET https://api.github.com/repos/rishiqing/rsq-cli/releases', 'GET https://github.com/rishiqing/rsq-cli/releases/download/{tag}/{asset}'] : definition.command === 'login' ? { password: ['POST /task/j_spring_security_check', 'GET /task/login/authAjax'], feishu: ['POST /backauth/cli-auth/device', 'POST /backauth/cli-auth/exchange', 'GET /task/login/authAjax'], wps: ['POST /backauth/cli-auth/device', 'POST /backauth/cli-auth/exchange', 'GET /task/login/authAjax'], dingtalk: ['POST /backauth/cli-auth/device', 'POST /backauth/cli-auth/exchange', 'GET /task/login/authAjax'], wecom: ['POST /qywxbackauth/cli-auth/device', 'POST /qywxbackauth/cli-auth/exchange', 'GET /task/login/authAjax'] } : definition.command === 'whoami' ? ['GET /task/login/authAjax'] : []),
  limitations: definition.limitations, examples: definition.examples,
  relatedCommands: definition.relatedCommands ?? definitions.filter(row => row.command !== definition.command).map(row => row.command),
}))
export function configureBuiltin(command: Command, name: string) {
  const definition = definitions.find(row => row.command === name)
  if (!definition) throw Error('Unknown builtin: ' + name)
  command.description(definition.description)
  for (const option of definition.options) {
    if (option.required) command.requiredOption(option.flags, option.description)
    else command.option(option.flags, option.description)
  }
  command.addHelpText('after', '\nSchema: rsq schema "' + name + '"\n' + definition.limitations.join('\n'))
  return command
}
