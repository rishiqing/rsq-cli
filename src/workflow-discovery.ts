import { runFreeWorkflow } from './workflow-free.js'
import { workflowGatewayContext } from './workflow-gateway-context.js'
import { workflowActionContext } from './workflow-action-context.js'
import { asObject, RsqError, type JsonObject } from './core.js'
import { requireUsage, usageData, usageError, usageId, usageList, usageRows, usageSnapshotPage, type UsageRuntime } from './usage-runtime.js'

import { readWorkflowDetail, readWorkflowStepForm, visibleInstances } from './workflow-reads.js'
import { describeWorkflowResource, matchesWorkflowName, workflowResources, workflowTarget } from './workflow-resources.js'
import { createWorkflowGateway } from './workflow-gateway.js'
import { exportWorkflow } from './workflow-export.js'

async function projectFormRecords(r: UsageRuntime, input: JsonObject, projectId: string, applicationId: string) {
  const formId = usageId(input.formId)
  const definition = await r.existing('project workflow form describe', { projectId, applicationId, formId })
  requireUsage(String(definition.id) === formId, '读取的表单不属于当前查询。')
  const page = Number(input.page ?? 1), limit = Number(input.limit ?? 5), offset = (page - 1) * limit
  const { items: instances, filter } = await visibleInstances(r, applicationId, input, limit, offset)
  const items: JsonObject[] = []
  let visibleSteps = 0
  const scope = { kind: 'project', projectId, applicationId } as const
  for (const instance of instances) {
    const processId = usageId(instance.id)
    const detail = await readWorkflowDetail(r, scope, processId)
    const steps = usageRows(detail.processInfoStepList)
    visibleSteps += steps.length
    if (visibleSteps > 200) usageError('CONTEXT_MISSING', '本页可见步骤超过 200 个，请减少 --limit。')
    for (const summary of steps) {
      const { step, form } = await readWorkflowStepForm(r, scope, processId, summary, formId)
      if (form) items.push({ processId, stepId: usageId(step.id), fields: form.fields, target: { command: 'project workflow instance inspect', projectId, processId } })
    }
  }
  return { projectId, applicationId, formId, form: { id: formId, name: definition.name }, items, filtersApplied: filter,
    pagination: { mode: 'visible-instances', page, limit, nextPage: instances.length === limit ? page + 1 : null, sourceInstanceCount: instances.length },
    nextCommands: ['project workflow instance inspect', 'project workflow instance fill'] }
}

function childSteps(parent: JsonObject) {
  return usageRows(parent.steps).filter(step => step.stepType === 'childProcess' || asObject(step.detail).stepType === 'childProcess')
}

function configuredChildApplication(config: JsonObject, requested: unknown, parentApplicationId: string) {
  const mode = Number(config.childProcessMode)
  const choices = mode === 1 ? [asObject(config.singleApplicationInfo)] : mode === 2 ? usageRows(config.applicationInfoList ?? []) : []
  const candidates = choices.filter(app => app.id != null).map(app => ({ applicationId: usageId(app.id), name: app.name }))
  if (![1, 2, 3].includes(mode) || mode !== 3 && !candidates.length) {
    usageError('FORBIDDEN', '当前子流程步骤没有可发起的目标应用。')
  }
  if (requested === undefined && candidates.length !== 1) {
    usageError('CONTEXT_MISSING', '请选择子流程目标应用并传入 --application-id。', { candidates, discover: 'workflow find' })
  }
  const id = requested === undefined ? candidates[0].applicationId : usageId(requested)
  if (mode === 3 ? id === parentApplicationId : !candidates.some(app => app.applicationId === id)) {
    usageError('FORBIDDEN', '子流程应用不在当前步骤配置允许的范围内。')
  }
  return id
}

async function startChildWorkflow(r: UsageRuntime, input: JsonObject) {
  const processId = usageId(input.processId), stepId = usageId(input.stepId)
  const lookup = await workflowResources(r)
  const { resource: parent } = await lookup.resolveInstance(processId, false)
  if (r.flow.usageProject && (parent.scope.kind !== 'project' || parent.scope.projectId !== input.projectId)) {
    throw new RsqError('WORKFLOW_SCOPE_MISMATCH', '父实例不属于指定项目，请核对父实例或使用通用入口。', 4, { processId, command: 'workflow instance child start' })
  }
  const { command: inspect, ...target } = workflowTarget(parent)
  const detail = await r.existing(inspect, target)
  requireUsage(String(detail.id) === processId && String(detail.flowAppId) === parent.scope.applicationId, '父流程实例身份不一致。')
  const step = childSteps(detail).find(step => String(step.id) === stepId)
  if (!step) usageError('FORBIDDEN', '请选择父实例中的实际子流程步骤。')
  const stepDetail = asObject(step.detail)
  requireUsage(String(stepDetail.id) === stepId && String(stepDetail.processInfoId) === processId &&
    String(stepDetail.applicationId) === parent.scope.applicationId, '步骤详情与父实例或应用不一致。')
  if (detail.status !== 'doing' || step.status !== 'doing' || asObject(stepDetail.editControl).fillStepForm !== true || asObject(step.actions).cancelDone === true) {
    usageError('FORBIDDEN', '父实例的当前子流程步骤不允许发起子流程。')
  }
  const originId = usageId(stepDetail.originId ?? step.originId)
  requireUsage(step.originId == null || String(step.originId) === originId, '子流程步骤定义在读取期间发生变化。')
  const config = usageData(await r.call('GET', '/task/workflow/childProcess/step/config', { query: { stepInfoId: originId } }))
  const applicationId = configuredChildApplication(config, input.applicationId, parent.scope.applicationId)
  const matches = await lookup.find({ applicationId })
  if (matches.length !== 1) usageError('FORBIDDEN', '无法从当前可访问的流程入口核对目标子流程应用。', { applicationId })
  const { scope } = matches[0]
  const app = usageData(await r.call('GET', '/task/workflow/application', { query: { id: applicationId } }))
  requireUsage(String(app.id) === applicationId, '目标应用身份不一致。')
  const subtype = app.workflowModuleSubType
  const standard = app.mode === 0 && (subtype == null || scope.kind === 'project' && subtype === 'projectWorkflow')
  if (!standard || asObject(app.editControl).initProcess !== true) {
    usageError('FORBIDDEN', '当前账号无法在该目标应用中发起标准流程。')
  }
  const roles = usageList(await r.call('GET', '/task/workflow/application/process/identities', { query: { id: applicationId } }))
  const identities = roles.map(role => ({ id: usageId(role.id), userIds: usageRows(role.users ?? []).map(user => usageId(user.id)).join(',') }))
  const body = { applicationId, name: input.name, identities, userId: r.session.identity.userId, fromWhere: 'childProcessStep', fromId: processId + '_' + stepId }
  const created = usageData(await r.call('POST', '/task/workflow/process/info/start', { body }))
  const childId = usageId(created.id)
  r.resources.processId = childId
  const children = usageList(await r.call('GET', '/task/workflow/childProcess/processInfo/list', { query: { childProcessStepId: stepId } }))
  requireUsage(children.some(child => String(child.id) === childId), '新子实例没有在实际父步骤关系中读回。')
  const process = await readWorkflowDetail(r, scope, childId)
  requireUsage(process.name === input.name, '新子实例的名称没有读回。')
  const from = asObject(process.from)
  requireUsage((process.parentProcessInfoId == null || String(process.parentProcessInfoId) === processId) &&
    (process.from == null || from.type === 'childProcessStep' && from.id === body.fromId), '新子实例的来源与父步骤不一致。')
  const childTarget = workflowTarget({ ...matches[0], kind: 'instance', id: childId })
  return { parentProcessId: processId, parentStepId: stepId, parentScope: parent.scope, scope, process, relationVerified: true, target: childTarget, nextCommand: childTarget.command }
}

export async function runWorkflowDiscovery(r: UsageRuntime, action: string, input: JsonObject) {
  await r.identity()
  if (action === 'workflow-free-context' || action === 'workflow-free-start') return runFreeWorkflow(r, action, input)
  if (action === 'workflow-gateway-context') return workflowGatewayContext(r, input)
  if (action === 'workflow-gateway-create') return createWorkflowGateway(r, input)
  if (action === 'workflow-action-context') return workflowActionContext(r, input)
  if (action === 'workflow-export') return exportWorkflow(r, input)
  if (action === 'workflow-find') {
    const lookup = await workflowResources(r), resources = await lookup.find(input)
    const page = Number(input.page ?? 1), limit = Number(input.limit ?? 20)
    const name = typeof input.name === 'string' ? input.name : undefined
    const items = resources.slice((page - 1) * limit, page * limit).map(resource => ({
      ...describeWorkflowResource(resource), match: name === undefined || matchesWorkflowName(name, resource) ? 'exact' : 'partial',
    }))
    return { items, total: resources.length, exact: name === undefined ? resources.length : resources.filter(item => matchesWorkflowName(name, item)).length,
      page, limit, nextPage: page * limit < resources.length ? page + 1 : null }
  }
  if (action === 'workflow-child-start') return startChildWorkflow(r, input)
  const project = r.flow.usageProject ? { projectId: usageId(input.projectId) } : {}
  const command = (operation: string) => (r.flow.usageProject ? 'project workflow ' : 'workflow ') + operation
  if(action==='workflow-children'){
    const processId=usageId(input.processId), parent=await r.existing(command('instance inspect'),{...project,processId})
    requireUsage(String(parent.id)===processId,'父流程实例身份不一致。')
    const eligible=childSteps(parent)
    if(input.stepId===undefined)return {...project,processId,steps:eligible.map(step=>({id:usageId(step.id),originId:usageId(step.originId),name:step.name,status:step.status})),nextCommand:command('instance children list'),requires:'从实际父实例选择 stepId；不是步骤定义 originId。'}
    const step=eligible.find(step=>String(step.id)===input.stepId)
    if(!step)usageError('FORBIDDEN','stepId 必须是当前父实例的实际子流程步骤，不能传定义 ID 或其他实例步骤。')
    const items=usageList(await r.call('GET','/task/workflow/childProcess/processInfo/list',{query:{childProcessStepId:usageId(step.id)}}))
    // The relation endpoint is bound to the validated parent instance step.
    // Individual inspection still uses the child's current server permissions.
    return {...project,processId,stepId:usageId(step.id),originStepId:usageId(step.originId),...usageSnapshotPage(items,input,{...project,processId,stepId:step.id,identity:r.session.identity}),
      nextCommands:['project workflow instance inspect', 'workflow instance inspect', command('instance child start'), 'workflow find'], childContext:'从子实例自己的应用及所属项目选择命令。父子关系不会改变子实例的所属入口或权限。', relationVerified:true}
  }
  const applicationId=usageId(input.applicationId)
  if (action === 'workflow-form-records') return projectFormRecords(r, input, usageId(project.projectId), applicationId)
  const configuration=await r.existing(command('configuration inspect'),{...project,applicationId})
  requireUsage(String(asObject(configuration.application).id)===applicationId,'流程应用上下文不一致。')
  if(action==='workflow-context')return {...project,applicationId,application:configuration.application,forms:configuration.forms,fields:usageRows(configuration.forms).flatMap(form=>usageRows(form.fields??[])),steps:configuration.steps,
    filters:{name:'名称包含',status:['all','doing','finished'],createdBetween:'[YYYY-MM-DD,YYYY-MM-DD]，GMT+8 含结束日'},pagination:{mode:'server-offset',maximum:200},
    nextCommands:['instances list','form describe','form records list','instance inspect','instance children list'].map(command)}
  const max=Number(input.limit??50),offset=Number(input.offset??0)
  const { items, filter: filters } = await visibleInstances(r, applicationId, input, max, offset)
  return {...project,applicationId,items:items.map(row=>({...row,id:usageId(row.id),target:{command:command('instance inspect'),...project,processId:usageId(row.id)}})),
    pagination:{mode:'server-offset',offset,limit:max,nextOffset:items.length===max?offset+max:null,total:null},filtersApplied:filters,
    limitations:['finished 筛选沿用 UI 含已完成和已关闭；查看实例 status 区分终态。','offset 分页不是原子快照，列表有新增时建议重新查询。'],nextCommands:['instance inspect','instance fill','instance act','instance children list','form records list'].map(command)}
}
