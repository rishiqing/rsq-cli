import { asObject, RsqError, type JsonObject } from './core.js'

export const configurableActionTypes = new Set(['notify-flow', 'send-message', 'start-flow', 'data-change'])
const processValues = new Set(['processInfoName', 'processInfoCreator', 'processInfoStartTime', 'processInfoParticipant', 'stepInfoName', 'stepExecutor', 'stepStartTime', 'stepEndTime'])
const numericId = /^[1-9][0-9]*$/
const invalid = (message: string): never => { throw new RsqError('INVALID_INPUT', message, 2) }
const denied = (message: string): never => { throw new RsqError('FORBIDDEN', message, 4) }
const array = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(asObject) : []
const ids = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : []
const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0

export function isConfigurableAction(edit: JsonObject) {
  return edit.op === 'add' && configurableActionTypes.has(String(edit.type))
}

export function validateActionEditInputs(value: unknown) {
  for (const edit of array(value).filter(isConfigurableAction)) {
    const config = asObject(edit.config), type = edit.type
    if (type === 'data-change') {
      const changes = array(config.changes)
      if (!changes.length || new Set(changes.map(change => change.fieldId)).size !== changes.length) invalid('每个要更新的表列需要一条独立的变更。')
      for (const change of changes) {
        const sources = [change.value, change.sourceFieldId, change.processInfoValue].filter(item => item !== undefined)
        if (change.operator === 'isEmpty' ? sources.length !== 0 : sources.length !== 1) invalid('清空操作无需值；其他操作须在固定值、表单字段和流程信息中选择一项。')
        if (change.value === null || Array.isArray(change.value) && !change.value.length) invalid('请提供有效的固定值，清空使用 isEmpty。')
        if (change.processInfoValue !== undefined && !processValues.has(String(change.processInfoValue))) invalid('请选择支持的流程信息来源。')
      }
      continue
    }
    const webhook = type === 'send-message' && config.senderType === 'webhook'
    const recipients = ids(config.userIds).length + (type === 'notify-flow' ? ids(config.roleIds).length : array(config.roles).length)
    if (webhook) {
      let address: URL
      try { address = new URL(String(config.webhookUrl)) } catch { return invalid('请输入有效的 HTTPS 机器人地址。') }
      if (address.protocol !== 'https:' || address.username || address.password || address.hash) invalid('机器人地址需要无用户信息、无片段的 HTTPS 地址。')
      if (recipients) invalid('机器人消息只发送到指定 Webhook，请移除成员及角色。')
    } else {
      if (!recipients) invalid('此动作需要至少一个成员或角色。')
      if (config.webhookSecret !== undefined || config.webhookUrl !== undefined) invalid('只有机器人发送方式可以设置 Webhook。')
    }
    if (type === 'start-flow' ? !hasText(config.name) : !hasText(config.content) || type === 'send-message' && !hasText(config.title)) invalid('请填写动作需要的名称、标题或正文。')
  }
}

function checkedRecipients(config: JsonObject, choices: JsonObject) {
  const users = ids(config.userIds)
  const allowedUsers = new Set(array(choices.members).map(item => String(item.id)))
  if (users.some(id => !allowedUsers.has(id))) denied('动作成员不在当前流程的成员可见范围内。')
  return [...new Set(users)].join(',')
}

function checkedRoles(config: JsonObject, choices: JsonObject) {
  return array(config.roles).map(role => {
    const candidates = array(choices.roles).filter(row => String(row.id) === role.id &&
      (role.stepInfoId === undefined || String(row.stepInfoId) === role.stepInfoId))
    if (candidates.length !== 1 || typeof candidates[0].type !== 'string' && typeof candidates[0].type !== 'number') denied('无法在该连线的可用角色中唯一确定动作角色。')
    const current = candidates[0], levels = array(current.higherList)
    const higherId = role.higherId ?? (current.higherId == null ? undefined : String(current.higherId))
    if (higherId !== undefined && !levels.some(level => String(level.id) === higherId)) denied('所选上级层级不属于该动作角色。')
    if (levels.length && higherId === undefined) invalid('请从动作角色的 higherList 选择上级层级。')
    return { id: String(current.id), type: current.type, ...(higherId !== undefined && { higherId }),
      ...(current.stepInfoId != null && { stepInfoId: String(current.stepInfoId) }) }
  })
}

function datasheetLiteral(field: JsonObject, value: unknown, choices: JsonObject) {
  const type = Number(field.type)
  if ([1, 4, 5, 6, 9].includes(type)) {
    if (!['string', 'number'].includes(typeof value) || !String(value).trim() || !Number.isFinite(Number(value))) return invalid('数字、等级和日期字段需要数值；日期使用毫秒时间戳。')
    if (type === 9 && (!Number.isSafeInteger(Number(value)) || !Number.isFinite(new Date(Number(value)).getTime()))) return invalid('日期字段需要有效的整数毫秒时间戳。')
    return String(value)
  }
  if (type === 10) {
    if (typeof value !== 'boolean' && value !== 'true' && value !== 'false') return invalid('勾选字段需要布尔值。')
    // The deployed workflow converts literals to strings before the table
    // receives them. Its checkbox adapter recognizes "0" and "1" explicitly.
    return value === true || value === 'true' ? '1' : '0'
  }
  if ([7, 8, 17].includes(type)) {
    const values = (Array.isArray(value) ? value : [value]).map(String)
    if (type === 7 && values.length !== 1 || values.some(v => !v || v.includes(','))) return invalid('请使用当前字段的选项或成员 ID。')
    if (type === 17) {
      if (values.some(v => !numericId.test(v)) || values.some(v => !array(choices.members).some(row => String(row.id) === v))) denied('数据变更引用了不可选择的成员。')
    } else {
      const options = array(asObject(field.attr).optionList)
      for (const v of values) if (!options.some(option => String(option.id) === v)) invalid('数据变更引用了不属于该列的选项 ID。')
    }
    return values.join(',')
  }
  if (typeof value !== 'string' || !value.trim()) return invalid('文本列需要非空文本。')
  if (value.includes(',')) return invalid('数据变更的固定文本经过服务端逗号分隔；要完整保留英文逗号，请改用表单字段取值。')
  return value
}

function datasheetAttributes(config: JsonObject, choices: JsonObject, upstream: string[]) {
  const relation = array(choices.datasheetLinks).find(row => String(row.stepId) === config.stepId && String(row.fieldId) === config.fieldId)
  if (!relation || !upstream.includes(String(config.stepId)) || !relation.formId || !relation.datasheetId) return denied('请选择当前连线上游步骤中的数据表关联字段。')
  const conditions = array(config.changes).map(change => {
    const field = array(choices.targetFields).find(field => String(field.id) === change.fieldId)
    if (!field || field.writable !== true || !ids(field.operators).includes(String(change.operator))) return denied('数据表列不可写，或不支持所选变更。')
    if (change.sourceFieldId !== undefined && !array(choices.sourceFields).some(row => String(row.id) === change.sourceFieldId)) return denied('取值字段不属于该关联所在的表单或当前账号不可见。')
    return { fieldId: String(field.id), fieldType: field.type, operator: change.operator,
      useFieldValue: change.sourceFieldId !== undefined || change.processInfoValue !== undefined,
      ...(change.sourceFieldId !== undefined && { fieldValueId: change.sourceFieldId }),
      ...(change.processInfoValue !== undefined && { processInfoValue: change.processInfoValue }),
      ...(change.value !== undefined && { value: datasheetLiteral(field, change.value, choices) }) }
  })
  return { stepId: config.stepId, fieldId: config.fieldId, formId: String(relation.formId), datasheetId: relation.datasheetId, filter: JSON.stringify({ conjunction: 'and', conditions }) }
}

// These attributes are consumed by the same serializer that preserves browser-created action nodes.
export function newActionAttributes(edit: JsonObject, choices: JsonObject, upstream: string[]) {
  const config = asObject(edit.config)
  if (edit.type === 'data-change') return datasheetAttributes(config, choices, upstream)
  const userIds = checkedRecipients(config, choices)
  if (edit.type === 'notify-flow') {
    const roleIds = ids(config.roleIds)
    if (roleIds.some(id => !array(choices.notificationRoles).some(role => String(role.id) === id))) denied('通知角色不属于当前流程应用。')
    return { noticeTitle: config.title ?? '', noticeContent: config.content, userIds, roleIds: roleIds.join(',') }
  }
  const roles = checkedRoles(config, choices)
  if (edit.type === 'start-flow') return { applicationId: config.applicationId, processName: config.name, userIds, processInfoCreatorRoles: JSON.stringify(roles) }
  return { senderType: config.senderType, noticeTitle: config.title, noticeContent: config.content, jumpTarget: 'process',
    receiverUserIds: userIds, receiverRoleList: JSON.stringify(roles), receiverWebhookAddress: config.webhookUrl ?? '', receiverWebhookSecret: config.webhookSecret ?? '' }
}
