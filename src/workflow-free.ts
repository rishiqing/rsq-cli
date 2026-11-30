import { setTimeout as delay } from 'node:timers/promises'
import { asObject, type JsonObject } from './core.js'
import { buildWorkflowGraph, parseWorkflowGraph, readDocument, children, attrs } from './workflow-graph.js'
import { readWorkflowDetail } from './workflow-reads.js'
import { workflowCommand, type WorkflowScope } from './workflow-resources.js'
import { workflowVisibleMembers } from './workflow-statistics.js'
import { requireUsage, usageData, usageError, usageList, usageRows, type UsageRuntime } from './usage-runtime.js'

const root = '/task/workflow/'
const invalid = (message: string): never => usageError('INVALID_INPUT', message)
const forbidden = (message: string): never => usageError('FORBIDDEN', message)
function id(value: unknown): string {
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value) || Number.isSafeInteger(value) && Number(value) > 0) return String(value)
  return usageError('CONTEXT_MISSING', '自由流程资源缺少精确 ID。')
}
function choices(value: unknown) {
  const items = usageList(value).map(row => ({ id: id(row.id), name: String(row.name ?? row.showName ?? '') }))
  requireUsage(new Set(items.map(item => item.id)).size === items.length, '服务返回重复的候选 ID。')
  return items
}
const sameSet = (left: string[], right: string[]) => JSON.stringify(left.slice().sort()) === JSON.stringify(right.slice().sort())

async function startChoices(r: UsageRuntime, scope: WorkflowScope) {
  const { applicationId } = scope
  if (scope.kind === 'project') {
    const project = await r.existing('project workflow modules list', { projectId: scope.projectId })
    if (String(project.projectId) !== scope.projectId || usageRows(project.modules).filter(m => m.applicationId === applicationId).length !== 1)
      return forbidden('目标应用没有唯一对应的可见项目流程模块。')
  } else {
    const apps = usageList(await r.call('GET', root + 'application/list', {}, 'standaloneApplications'))
    if (!apps.some(a => String(a.id) === applicationId)) return forbidden('目标应用不在当前账号的独立流程目录。')
  }
  const app = usageData(await r.call('GET', root + 'application', { query: { id: applicationId } }, 'application'))
  requireUsage(id(app.id) === applicationId, '服务返回了其他流程应用。')
  if (app.workflowModuleSubType != null && (scope.kind !== 'project' || app.workflowModuleSubType !== 'projectWorkflow')) return forbidden('该应用与指定流程入口不符。')
  if (asObject(app.editControl).initProcess !== true) return forbidden('当前身份没有在此应用发起流程的权限。')
  if (app.mode !== 1) return invalid('此应用不是自由模式；标准模式使用 ' + workflowCommand(scope, 'instance start') + '。')

  const steps = choices(await r.call('GET', root + 'step/info/names', { query: { applicationId, isContainAutoStep: true } }, 'stepChoices'))
  const roles = usageList(await r.call('GET', root + 'application/process/identities', { query: { id: applicationId } }, 'roleChoices')).map(role => {
    const selected = choices(role.users ?? []), limited = choices(role.limitUsers ?? [])
    const lockedUserIds = limited.length ? selected.filter(user => !limited.some(candidate => candidate.id === user.id)).map(user => user.id) : []
    return { roleId: id(role.id), name: String(role.name ?? ''), defaultUserIds: selected.map(user => user.id), lockedUserIds, limitedMembers: limited }
  })
  requireUsage(new Set(roles.map(item => item.roleId)).size === roles.length, '当前应用的角色选择器含重复角色。')
  let visibleMembers: ReturnType<typeof choices> = []
  if (roles.some(role => !role.limitedMembers.length)) {
    const directory = await r.call('GET', '/task/v1/department/list', { query: { cliContext: 'fresh' } }, 'memberDirectory')
    const range = await r.call('GET', '/task/v1/workflow/list', {}, 'memberRange')
    visibleMembers = choices(workflowVisibleMembers({ directory, range }))
  }
  return { scope, applicationName: String(app.name ?? ''), steps, roles, visibleMembers, startCommand: workflowCommand(scope, 'instance free start') }
}

type StartChoices = Awaited<ReturnType<typeof startChoices>>
function assignments(context: StartChoices, input: JsonObject) {
  const requested = usageRows(input.roles ?? [])
  const roleIds = requested.map(item => id(item.roleId))
  if (new Set(roleIds).size !== roleIds.length || roleIds.some(value => !context.roles.some(role => role.roleId === value)))
    return invalid('角色必须来自该应用的自由发起上下文，每个角色仅能指定一次。')
  return context.roles.map(role => {
    const request = requested.find(item => item.roleId === role.roleId)
    if (!request) return { id: role.roleId, userIds: role.defaultUserIds.join(',') }
    const allowed = new Set((role.limitedMembers.length ? role.limitedMembers : context.visibleMembers).map(user => user.id))
    for (const locked of role.lockedUserIds) allowed.add(locked)
    const users = Array.isArray(request.userIds) ? request.userIds.map(id) : invalid('角色成员必须为 ID 数组。')
    if (new Set(users).size !== users.length || users.some(user => !allowed.has(user)) || role.lockedUserIds.some(user => !users.includes(user)))
      return forbidden('角色成员超出可选范围、包含重复项，或移除了网页锁定的成员。请重新查看角色上下文。')
    return { id: role.roleId, userIds: users.join(',') }
  })
}

function checkedDiagram(xml: unknown, ids: string[], links: JsonObject[]) {
  const graph = parseWorkflowGraph(xml)
  const nodes = graph.nodes.map(node => String(node.id))
  const endpoint = (value: unknown) => value === 'start' ? 'startEvent1' : value === 'end' ? 'endEvent1' : 'userTask' + id(value)
  requireUsage(sameSet(nodes, ids.map(value => 'userTask' + value)) &&
    sameSet(graph.edges.map(e => e.from + '/' + e.to), links.map(e => endpoint(e.from) + '/' + endpoint(e.to))), '自由流程的实例图未读回全部所选步骤及连线。')
}

async function freeStart(r: UsageRuntime, context: StartChoices, input: JsonObject) {
  const { scope, steps } = context, { applicationId } = scope
  const stepIds = Array.isArray(input.stepIds) ? input.stepIds.map(id) : invalid('发起自由流程需要选择步骤。')
  const chosen = stepIds.map(stepId => steps.find(s => s.id === stepId) ?? invalid('所选步骤已不可用，请重新读取此应用的自由发起上下文。'))
  if (!stepIds.length || new Set(stepIds).size !== stepIds.length) return invalid('请至少选择一个可用步骤，且不能重复。')
  if (typeof input.name !== 'string' || !input.name.trim()) return invalid('请填写流程实例名称。')
  const identities = assignments(context, input)
  const sequence = ['start', ...stepIds, 'end']
  const links = input.links === undefined ? sequence.slice(1).map((to, i) => ({ from: sequence[i], to })) : usageRows(input.links)
  // Obtain the same selection-specific initialization as the free-mode editor, including repeat/auto step flags.
  const init = usageData(await r.call('GET', root + 'step/info/adjust/init', { query: { applicationId, stepInfoIds: stepIds.join(',') } }, 'initializeSelection'))
  const graph = readDocument(init.stepInfoAdjustXml)
  const shapeById = new Map(children(graph.plane, 'BPMNShape').map(shape => [String(attrs(shape).bpmnElement), attrs(shape)]))
  const nodes = chosen.map(step => {
    const shape = shapeById.get('userTask' + step.id)
    requireUsage(shape, '服务端没有在自由编排中返回所选步骤。')
    return { ...step, stepType: shape['g6:isRepeat'] === 'true' ? 'repeat' : shape['g6:isAutoStep'] === 'true' ? 'auto' : 'normal' }
  })
  const { content } = buildWorkflowGraph({ id: applicationId, name: context.applicationName }, nodes, links)
  const listeners = usageList(await r.call('GET', root + 'step/info/listener/list', { query: { applicationId } }, 'pendingListeners'))
  // Free-mode start clears temporary application-wide listeners and conditions on the service.
  if (listeners.length || usageRows(init.stepInfoConditionList).length) return usageError('CONTEXT_CONFLICT', '此应用存在未完成的自由编排动作或条件。请先完成或取消该次编排，再发起新的实例。')

  const started = usageData(await r.call('POST', root + 'process/info/start/free/mode',
    { body: { applicationId, name: input.name, stepInfoIds: stepIds, identities, contentXml: content } }, 'startFreeInstance'))
  const processId = id(started.processInfoId ?? started.id)
  r.resources.processId = processId
  requireUsage(started.id == null || String(started.id) === processId, '自由流程发起返回了冲突的实例 ID。')
  const process = await readWorkflowDetail(r, scope, processId)
  requireUsage(process.name === input.name && sameSet(usageRows(process.processInfoStepList).map(step => id(step.originId)), stepIds),
    '新实例的名称或所选步骤未读回。')
  // The service records the instance diagram in a post-start observer. Poll only empty reads.
  let diagram: unknown
  for (const waitMs of [0, 150, 400, 1000, 2200]) {
    if (waitMs) await delay(waitMs)
    diagram = asObject(await r.call('GET', root + 'process/info/adjust/get', { query: { processInfoId: processId } }, 'verifyInstanceDiagram')).data
    if (diagram !== '' && diagram != null) break
  }
  checkedDiagram(diagram, stepIds, links)
  const requested = usageRows(input.roles ?? [])
  if (requested.length) {
    const installed = usageList(await r.call('GET', root + 'process/info/custom/role/list', { query: { processInfoId: processId } }, 'verifyRoleAssignments'))
    for (const item of requested) {
      const role = installed.find(row => String(row.roleId) === item.roleId)
      requireUsage(role && sameSet(choices(role.userList ?? []).map(person => person.id), item.userIds as string[]), '新实例的角色成员与所选人员不一致。')
    }
  }
  return { scope, processId, name: process.name, stepIds, links, roles: requested, verified: true,
    target: { command: workflowCommand(scope, 'instance inspect'), processId, ...(scope.kind === 'project' && { projectId: scope.projectId }) } }
}

export async function runFreeWorkflow(r: UsageRuntime, action: string, input: JsonObject) {
  const applicationId = id(input.applicationId)
  const scope: WorkflowScope = r.flow.usageProject ? { kind: 'project', applicationId, projectId: id(input.projectId) } : { kind: 'standalone', applicationId }
  const context = await startChoices(r, scope)
  return action === 'workflow-free-context' ? context : freeStart(r, context, input)
}
