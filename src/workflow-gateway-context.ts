import { asObject, type JsonObject } from './core.js'
import { companyDirectoryDepartments } from './contact.js'
import { parseWorkflowGraph, upstreamWorkflowStepIds } from './workflow-graph.js'
import { workflowVisibleMembers } from './workflow-statistics.js'
import { requireUsage, usageData, usageError, usageId, usageList, usageRows, type UsageRuntime } from './usage-runtime.js'

export async function readGatewayPeople(r: Pick<UsageRuntime, 'call'>) {
  const directory = await r.call('GET', '/task/v1/department/list', { query: { cliContext: 'fresh' } })
  const range = await r.call('GET', '/task/v1/workflow/list')
  const users = workflowVisibleMembers({ directory, range }).map(user => ({ id: usageId(user.id), name: user.showName }))
  const departments = companyDirectoryDepartments(directory).map(({ id, name }) => ({ id, name }))
  const groups = usageList(await r.call('GET', '/task/v1/staffGroupCrud/list'))
    .filter(group => Number(group.userCount) > 0 && !group.isDisabled)
    .map(group => ({ id: usageId(group.id), name: group.name }))
  return { users, departments, groups }
}

export async function workflowGatewayContext(r: UsageRuntime, input: JsonObject) {
  const applicationId = usageId(input.applicationId), stepId = usageId(input.stepId)
  const project = r.flow.usageProject ? { projectId: usageId(input.projectId) } : {}
  const prefix = r.flow.usageProject ? 'project workflow' : 'workflow'
  const configuration = await r.existing(prefix + ' configuration inspect', { ...project, applicationId })
  const app = asObject(configuration.application)
  if (String(app.id) !== applicationId || app.mode !== 0 || asObject(app.editControl).flowConfig !== true)
    return usageError('FORBIDDEN', '请选择当前入口内有配置权限的标准流程。')
  const steps = usageRows(configuration.steps), forms = usageRows(configuration.forms)
  if (!steps.some(step => String(step.id) === stepId && step.stepType === 'normal'))
    return usageError('INVALID_INPUT', '请选择该流程的普通步骤定义 ID。')
  const arrangement = usageData(await r.call('GET', '/task/workflow/step/info/adjust/init', { query: { applicationId } }))
  const graph = parseWorkflowGraph(arrangement.stepInfoAdjustXml)
  requireUsage(graph.nodes.some(node => node.id === 'userTask' + stepId), '请先将所选分流步骤编排到流程图中。')
  const upstream = new Set(upstreamWorkflowStepIds(graph.connections, stepId))
  const sources = steps.filter(step => upstream.has(String(step.id))).map(step => {
    const form = forms.find(item => String(item.id) === String(step.formId))
    const fields = usageRows(form?.fields ?? []).filter(field =>
      field.tableFieldId == null && field.tableField == null && [2, 3, 4, 24, 34, 44].includes(Number(field.type)),
    ).map(field => {
      const selectable = [3,4].includes(Number(field.type))
      return { fieldId: usageId(field.id), name: field.name, type: field.type,
        operators: selectable ? ['anyOf'] : ['lt','lte','eq','gt','gte','between'],
        ...(selectable && { options: usageRows(field.selector ?? []).map(option => ({ id: usageId(option.id), name: option.name, value: option.value })) }) }
    })
    return { stepId: usageId(step.id), name: step.name, fields }
  })
  return { ...project, applicationId, stepId, arrangementVersion: graph.version, sources,
    ...await readGatewayPeople(r), subjects: ['creator','executor'], match: ['all','any'],
    relatedCommands: [prefix + ' configuration gateway create', prefix + ' configuration graph inspect'] }
}
