import { createHmac, timingSafeEqual } from 'node:crypto'
import { asObject, type JsonObject } from './core.js'
import { children, attrs, parseWorkflowGraph, readDocument, upstreamWorkflowStepIds } from './workflow-graph.js'
import { branchRules, fieldForRule, fieldTypeCode, fieldUpdate, gatewayId as asId, hasValue, ruleExpression, sameRule, selectedRuleItems, type GatewayArm, type GatewayRule } from './workflow-gateway-rules.js'
import { readGatewayPeople } from './workflow-gateway-context.js'
import { gatewayXml } from './workflow-gateway-graph.js'
import { prepareWorkflowLifecycle, verifyWorkflowLifecycle } from './workflow-lifecycle.js'
import { requireUsage, usageData, usageError, usageList, usageRows, type UsageRuntime } from './usage-runtime.js'

const invalid = (message: string): never => usageError('INVALID_INPUT', message)
const conflict = (message: string): never => usageError('CONTEXT_CONFLICT', message)

// Keep issued recovery receipts valid for commands from releases supporting only single predicates.
function armBinding(arm: GatewayArm) {
  const rule = arm.rules[0]
  if (arm.single && 'operator' in rule && !rule.sourceStepId && ['Selector','Menu',undefined].includes(rule.fieldType) && rule.operator !== 'between') {
    return [arm.stepIds,rule.fieldId,rule.operator,rule.operator === 'anyOf' ? rule.options : rule.value]
  }
  return [arm.stepIds,arm.match,arm.rules]
}
type BoundRule = {rule: GatewayRule; item?: JsonObject}
function conditionExpression(arm: GatewayArm, pairs: BoundRule[], deployed: boolean) {
  return pairs.map(({rule,item}) => ruleExpression(rule,deployed,item)).join(arm.match === 'all' ? '&&' : '||')
}
function receipt(r: UsageRuntime, binding: unknown[], ids: string[]): string {
  const payload = ids.join('.')
  return payload + '.' + createHmac('sha256', r.session.accessToken).update(JSON.stringify(['workflow-gateway-v1',r.ctx.environment,r.ctx.profile,r.session.identity.teamId,r.session.identity.userId,...binding,payload])).digest('hex')
}
function recover(r: UsageRuntime, binding: unknown[], token: unknown) {
  if (typeof token !== 'string' || token.length > 4300 || !/^(?:[1-9][0-9]{0,19}\.){2,200}[a-f0-9]{64}$/.test(token)) return invalid('网关恢复凭据格式不正确。')
  const ids = token.split('.').slice(0, -1), expected = Buffer.from(receipt(r, binding, ids)), supplied = Buffer.from(token)
  if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) return invalid('此恢复凭据不属于当前登录会话、源步骤和网关配置。')
  return ids
}
export async function createWorkflowGateway(r: UsageRuntime, input: JsonObject) {
  const applicationId = asId(input.applicationId), stepId = asId(input.stepId)
  const kind = input.kind ?? 'exclusive'
  if (kind !== 'exclusive' && kind !== 'inclusive') return invalid('请选择 exclusive 或 inclusive 网关。')
  const project = r.flow.usageProject ? { projectId: asId(input.projectId) } : {}
  const configuration = () => r.existing((r.flow.usageProject ? 'project workflow' : 'workflow') + ' configuration inspect', { ...project, applicationId })
  const config = await configuration(), app = asObject(config.application)
  requireUsage(String(app.id) === applicationId, '应用定义身份不一致。')
  if (app.mode !== 0 || asObject(app.editControl).flowConfig !== true) return usageError('FORBIDDEN', '创建网关需要标准流程的配置权限。')
  const steps = usageRows(config.steps), anchor = steps.find(step => String(step.id) === stepId)
  if (!anchor || anchor.stepType !== 'normal') return invalid('请选择本应用中的普通步骤作为分支源。')
  const query = { query: { applicationId } }, arrangement = async () => usageData(await r.call('GET','/task/workflow/step/info/adjust/init',query,'arrangement'))
  const current = await arrangement(), graph = parseWorkflowGraph(current.stepInfoAdjustXml)
  const wantsPeople = usageRows(input.branches).some(branch =>
    [asObject(branch.rule),...usageRows(branch.rules ?? [])].some(rule => rule.subject !== undefined))
  const context = {stepId,steps,forms:usageRows(config.forms),upstream:upstreamWorkflowStepIds(graph.connections,stepId),
    ...(wantsPeople && {people:await readGatewayPeople(r)})}
  const arms = branchRules(input,context)
  const binding = [applicationId,project.projectId ?? null,stepId,kind,arms.map(armBinding)]
  const resumed = input.resumeToken === undefined ? undefined : recover(r,binding,input.resumeToken)
  const list = async (ids: string[]) => {
    const rows = usageList(await r.call('PUT','/task/workflow/step/branch/list',{body:{idList:ids}},'conditions'))
    requireUsage(rows.length === ids.length, '条件列表不完整。')
    return ids.map((id,index) => {
      const row = rows.find(candidate => String(candidate.id) === id) ?? {}
      return { mode:row.conditionType, pairs:selectedRuleItems(row,id,stepId,arms[index]) }
    })
  }
  const wantedMode = (arm: GatewayArm) => arm.match === 'all' ? 'all' : 'either'
  const sameMode = (mode: unknown, arm: GatewayArm) => mode === wantedMode(arm) || mode == null && arm.rules.length === 1
  const checkRules = async (ids: string[]) => (await list(ids)).map(({mode,pairs},i) => {
    requireUsage(sameMode(mode,arms[i]) && pairs.length === arms[i].rules.length && pairs.every(({item,rule}) => sameRule(item,rule)), '条件组合、字段、人员范围或比较值未在服务端独立读回。')
    return pairs
  })
  const result = (ids: string[], version: string) => ({...project,applicationId,stepId,kind,branches:arms.map((arm,i) => ({
    stepIds:arm.stepIds,...(arm.single ? {rule:arm.rules[0]} : {match:arm.match,rules:arm.rules}),conditionId:ids[i]})),arrangementVersion:version,verified:true})
  const checkRouting = (arranged: JsonObject, ids: string[], selected: BoundRule[][]) => {
    const diagram = parseWorkflowGraph(arranged.stepInfoAdjustXml)
    const process = readDocument(arranged.stepInfoAdjustXml).process
    const flows = children(process,'sequenceFlow')
    const active = usageRows(arranged.stepInfoConditionList)
    requireUsage(ids.every(id => active.some(condition => String(condition.id) === id && String(condition.stepInfoId) === stepId)), '条件没有在当前应用的生效条件中读回。')
    const split = kind + 'Gateway_userTask' + stepId, join = kind + 'Gateway' + stepId
    const gateway = children(process, kind + 'Gateway').find(node => attrs(node).id === split)
    const fallback = flows.find(node => attrs(node).sourceRef === split && attrs(node).targetRef === join)
    requireUsage(gateway && fallback && attrs(fallback).id && attrs(gateway).default === attrs(fallback).id &&
      !children(fallback, 'conditionExpression').length, '没有读回未命中任何条件时直接汇合的默认路线。')
    const edges = new Set(diagram.edges.map(e => e.from + '>' + e.to))
    requireUsage(edges.has('userTask'+stepId+'>'+split) && edges.has(join+'>parallelGateway_'+join) && ids.every((id,i) => {
      const seq = [split,'parallelGateway_'+stepId+'_'+id+'_left',...arms[i].stepIds.map(s=>'userTask'+s),'parallelGateway_'+stepId+'_'+id+'_right',join]
      const flow = flows.find(node => attrs(node).sourceRef === split && attrs(node).targetRef === seq[1])
      const actual = flow && children(flow,'conditionExpression')[0]?._
      const expected = conditionExpression(arms[i],selected[i],true)
      const legacy = arms[i].rules.length === 1 && 'operator' in arms[i].rules[0] && arms[i].rules[0].operator !== 'anyOf' &&
        actual === '${'+conditionExpression(arms[i],selected[i],false)+'}'
      return (actual === '${'+expected+'}' || legacy) &&
        diagram.conditionIds.includes(id) && seq.slice(1).every((node,j)=>edges.has(seq[j]+'>'+node))
    }), '网关或办理步骤的执行路由未读回。')
  }
  if (resumed?.length === arms.length && resumed.every(id => graph.conditionIds.includes(id))) {
    checkRouting(current,resumed,await checkRules(resumed)); return result(resumed,graph.version)
  }
  if (typeof input.expectedArrangement !== 'string' || input.expectedArrangement !== graph.version) return conflict('流程图已变化，请重新读取编排，核对后继续。')
  const listeners = async () => r.call('GET','/task/workflow/step/info/listener/list',query,'listeners')
  const makeGraph = (xml: unknown, ids: string[], selected: BoundRule[][]) => gatewayXml(xml,stepId,kind,arms.map((arm,i) => ({
    stepIds:arm.stepIds,conditionId:ids[i],expression:conditionExpression(arm,selected[i],false),executionExpression:conditionExpression(arm,selected[i],true)})),steps)
  const lifecycle = (xml: string, prior: unknown) => {
    const state: JsonObject = { source:{data:app}, steps:{data:steps}, arrangement:{data:{...current,stepInfoAdjustXml:xml}},priorListeners:prior }
    const args = {applicationId,expectedArrangement:parseWorkflowGraph(xml).version,...(input.rebindMessageSenderNodeIds !== undefined && {rebindMessageSenderNodeIds:input.rebindMessageSenderNodeIds})}
    const payload = prepareWorkflowLifecycle('workflow-lifecycle-graph-apply',args,state,r.session)!
    return { state, payload }
  }
  // Validate topology, all current action settings, permissions and input before the first provisioning write.
  const prior = await listeners()
  lifecycle(makeGraph(current.stepInfoAdjustXml,arms.map((_,i) => String(910000000000000001n + BigInt(i))),arms.map(arm => arm.rules.map(rule => ({rule})))),prior)
  Object.assign(r.resources,{applicationId,stepId,...project})
  let ids = resumed
  if (!ids) {
    const created = usageList(await r.call('POST','/task/workflow/step/branch/default',{body:{stepInfoId:stepId,branchType:kind}},'newConditions'))
    ids = created.map(row => asId(row.id))
    r.resources.conditionIds = ids
    requireUsage(ids.length === 2 && ids[0] !== ids[1],'未返回两个不同的条件 ID，请先核对实际创建情况。')
  }
  while (ids.length < arms.length) {
    // If allocation is interrupted its outcome may be unknown. Publish only
    // known IDs; a receipt is issued once all IDs have been acknowledged.
    const extra = usageData(await r.call('POST','/task/workflow/step/branch',{body:{stepInfoId:stepId}},'newCondition'+(ids.length+1)))
    const id = asId(extra.id)
    requireUsage(!ids.includes(id),'新增条件返回了已有 ID，请核对状态。')
    ids.push(id)
    r.resources.conditionIds = [...ids]
  }
  Object.assign(r.resources,{conditionIds:ids,resumeToken:receipt(r,binding,ids)})
  const saved = await list(ids)
  for (const [i,branch] of saved.entries()) {
    const arm = arms[i], id = ids[i]
    if (!sameMode(branch.mode,arm)) {
      if (branch.mode !== 'all' && branch.mode != null) return conflict('条件的组合方式与本次请求不同，已停止覆盖。')
      await r.call('PUT','/task/workflow/step/branch',{body:{id,conditionType:wantedMode(arm)}},'conditionMode'+(i+1))
    }
    for (const [j,rule] of arm.rules.entries()) {
      let item = branch.pairs.find(pair => pair.rule === rule)?.item
      if (!item) {
        if ('subject' in rule || !rule.sourceStepId) return usageError('CONTEXT_MISSING','服务端没有提供对应的条件字段。')
        const field = fieldForRule(context,rule.sourceStepId,rule.fieldId)!
        // An interrupted insert may already have succeeded. On explicit resume the branch
        // read above discovers the row first, so a cross-step field is never inserted twice.
        item = usageData(await r.call('POST','/task/workflow/step/branch/item/save/other/step/field',{body:{
          stepConditionId:id,stepInfoId:stepId,originStepInfoId:rule.sourceStepId,fieldId:rule.fieldId,name:field.name,type:fieldTypeCode(rule),
        }},'crossField'+(i+1)+'_'+(j+1)))
        const created = selectedRuleItems({id,stepFieldList:[item]},id,stepId,arm)
        requireUsage(created.length === 1 && created[0].rule === rule,'跨步骤字段不属于申请的条件、步骤或表单。')
      }
      if (sameRule(item,rule)) continue
      if (hasValue(item)) return conflict('条件内容与本次输入不符，已停止覆盖。')
      await r.call('PUT','/task/workflow/step/branch/item',{body:{id:asId(item.id),...fieldUpdate(rule)}},'rule'+(i+1)+'_'+(j+1))
    }
  }
  const selected = await checkRules(ids)
  const latest = await arrangement()
  if (parseWorkflowGraph(latest.stepInfoAdjustXml).version !== graph.version) return conflict('创建条件期间编排发生变化，已保留条件 ID。')
  // Use the verified server row order and translated user IDs for the executable expressions.
  const {state,payload} = lifecycle(makeGraph(latest.stepInfoAdjustXml,ids,selected),await listeners())
  await r.call('POST','/task/workflow/step/info/adjust/save/with-actions',payload,'deploy')
  const verified = await arrangement()
  state.verifiedGraph = {data:verified}
  verifyWorkflowLifecycle(input,state,'verifiedGraph')
  state.verifiedListeners = await listeners()
  verifyWorkflowLifecycle(input,state,'verifiedListeners')
  const after = parseWorkflowGraph(verified.stepInfoAdjustXml)
  checkRouting(verified,ids,await checkRules(ids))
  delete r.resources.resumeToken
  return result(ids,after.version)
}
