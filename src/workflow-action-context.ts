import { asObject, type JsonObject } from './core.js'
import { upstreamWorkflowStepIds } from './workflow-graph.js'
import { workflowVisibleMembers } from './workflow-statistics.js'
import { usageData, usageError, usageId, usageList, usageRows, type UsageRuntime } from './usage-runtime.js'

type Reader = Pick<UsageRuntime, 'call' | 'existing'>

const actionOperators: Record<number, string[]> = {
  1: ['is'], 2: ['is'], 3: ['is'], 4: ['is'], 5: ['is'], 6: ['is'],
  7: ['is', 'isEmpty'], 8: ['is', 'add', 'remove', 'isEmpty'], 9: ['is', 'isEmpty'],
  10: ['is', 'isEmpty'], 12: ['is'], 13: ['is'], 14: ['is'], 17: ['is', 'add', 'remove', 'isEmpty'],
}

async function members(r: Reader) {
  const directory = await r.call('GET', '/task/v1/department/list', { query: { cliContext: 'fresh' } })
  const range = await r.call('GET', '/task/v1/workflow/list')
  return workflowVisibleMembers({ directory, range }).map(user => ({ id: usageId(user.id), name: user.showName }))
}

function roleChoice(row: JsonObject) {
  return { id: usageId(row.id), name: row.name, type: row.type,
    ...(row.higherId != null && { higherId: usageId(row.higherId) }),
    ...(row.stepInfoId != null && { stepInfoId: usageId(row.stepInfoId) }),
    ...(Array.isArray(row.higherList) && { higherList: usageRows(row.higherList).map(level => ({ id: usageId(level.id), name: level.name })) }) }
}

async function associations(r: Reader, applicationId: string, upstream: string[]) {
  if (!upstream.length) return []
  const rows = usageList(await r.call('GET', '/task/workflow/field/datasheetLinkList', { query: { applicationId, stepInfoIds: upstream.join(',') } }))
  return rows.flatMap(step => {
    const stepId = usageId(step.id)
    if (!upstream.includes(stepId)) return usageError('CONTEXT_CONFLICT', '表关联选择器返回了当前连线上游以外的步骤。')
    return usageRows(step.list ?? []).map(field => ({ stepId, stepName: step.name, fieldId: usageId(field.id), name: field.name,
      formId: usageId(field.formId), datasheetId: usageId(field.datasheetId) }))
  })
}

export async function readWorkflowActionChoices(r: Reader, input: JsonObject, upstream: string[], projectId?: string) {
  const applicationId = usageId(input.applicationId), type = input.actionType
  if ((input.stepId === undefined) !== (input.fieldId === undefined) || input.fieldId !== undefined && type !== undefined && type !== 'data-change') {
    return usageError('INVALID_INPUT', '选择数据表时请一起提供关联步骤 stepId 和表单字段 fieldId，并使用 data-change 类型。')
  }
  const wants = (value: string) => type === undefined || type === value
  const people = await members(r)
  const notificationRoles = wants('notify-flow') ? usageList(await r.call('GET', '/task/workflow/application/selector/identities', { query: { id: applicationId } }))
    .map(role => ({ id: usageId(role.id), name: role.name, type: role.type })) : []
  const roleRows = wants('send-message') || wants('start-flow') ? usageList(await r.call('GET', '/task/workflow/application/common/role/list', {
    query: { id: applicationId, stepInfoIds: upstream.join(',') },
  })) : []
  const roles = roleRows.filter(row => row.stepInfoId == null || upstream.includes(String(row.stepInfoId))).map(roleChoice)
  const datasheetLinks = wants('data-change') ? await associations(r, applicationId, upstream) : []
  const choices = { members: people, notificationRoles, roles, datasheetLinks, targetFields: [] as JsonObject[], sourceFields: [] as JsonObject[] }
  if (input.fieldId === undefined) return choices
  const matched = datasheetLinks.filter(row => row.stepId === input.stepId && row.fieldId === input.fieldId)
  if (matched.length !== 1) return usageError('FORBIDDEN', '该步骤及其数据表关联字段不在当前连线的上游选择范围内。')
  const link = matched[0], scope = projectId ? { projectId } : {}
  const form = await r.existing((projectId ? 'project workflow' : 'workflow') + ' form describe', { ...scope, applicationId, formId: link.formId })
  if (String(form.id) !== link.formId) return usageError('CONTEXT_CONFLICT', '表单与所选关联不一致。')
  const fields = usageRows(form.fields), source = fields.find(item => String(item.id) === link.fieldId)
  const binding = asObject(source?.datasheetLinkVO)
  if (!source || source.type !== 35 || source.isHidden === true || Number(binding.linkContentType) !== 4 || !binding.projectId || binding.datasheetId !== link.datasheetId) {
    return usageError('CONTEXT_CONFLICT', '所选字段的普通项目、数据表或可见性已变化，请重新选择。')
  }
  const table = await r.existing('datasheet describe', { projectId: usageId(binding.projectId), datasheetId: link.datasheetId })
  if (table.datasheetId !== link.datasheetId) return usageError('CONTEXT_CONFLICT', '目标数据表身份不一致。')
  const tableRole = asObject(table.role)
  if (tableRole.editRecordScope !== 'all' || tableRole.viewRecordScope !== 'all') {
    return usageError('FORBIDDEN', '数据变更动作将在未来实例选中的记录上执行；当前仅能访问或编辑部分记录，无法核对该动作的完整范围。')
  }
  choices.sourceFields = fields.filter(item => item.isHidden !== true).map(item => ({ id: usageId(item.id), name: item.name, type: item.type }))
  choices.targetFields = usageRows(table.fields).filter(field => field.writable === true && actionOperators[Number(field.type)])
    .map(field => ({ id: usageId(field.id), name: field.name, type: field.type, writable: true, operators: actionOperators[Number(field.type)],
      ...(Array.isArray(asObject(field.attr).optionList) && { attr: { optionList: usageRows(asObject(field.attr).optionList).map(option => ({ id: option.id, name: option.name })) } }) }))
  return choices
}

export async function workflowActionContext(r: UsageRuntime, input: JsonObject) {
  const applicationId = usageId(input.applicationId), projectId = r.flow.usageProject ? usageId(input.projectId) : undefined
  const prefix = projectId ? 'project workflow' : 'workflow', scope = projectId ? { projectId } : {}
  const graph = await r.existing(prefix + ' configuration graph inspect', { ...scope, applicationId })
  const application = usageData(await r.call('GET', '/task/workflow/application', { query: { id: applicationId } }))
  if (String(application.id) !== applicationId || application.mode !== 0 || asObject(application.editControl).flowConfig !== true ||
      !projectId && application.workflowModuleSubType != null) return usageError('FORBIDDEN', '当前账号不能在该入口配置这张标准流程图。')
  const from = String(input.from), to = String(input.to), rows = usageRows(graph.connections)
  if (!rows.some(row => row.editable === true && row.from === from && row.to === to)) return usageError('INVALID_INPUT', '请从 graph inspect 选择一条可编辑的连线。')
  const upstreamStepIds = upstreamWorkflowStepIds(rows.map(row => ({ from: String(row.from), to: String(row.to) })), from)
  return { ...scope, applicationId, from, to, arrangementVersion: graph.arrangementVersion, upstreamStepIds,
    ...await readWorkflowActionChoices(r, input, upstreamStepIds, projectId),
    relatedCommands: [prefix + ' configuration graph inspect', prefix + ' configuration graph apply', 'workflow find', 'datasheet describe'] }
}
