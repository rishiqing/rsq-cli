import { createHmac, timingSafeEqual } from 'node:crypto'
import { asObject, type JsonObject } from './core.js'
import { children, attrs, parseWorkflowGraph, readDocument, prepareArrangement } from './workflow-graph.js'
import { gatewayXml } from './workflow-gateway-graph.js'
import { prepareWorkflowLifecycle, verifyWorkflowLifecycle } from './workflow-lifecycle.js'
import { requireUsage, usageData, usageError, usageList, usageRows, type UsageRuntime } from './usage-runtime.js'

const symbols = { lt: '<', lte: '<=', eq: '==', gt: '>', gte: '>=' }
const ruleCodes = { lt: 0, lte: 1, eq: 2, gt: 3, gte: 4 }
type Operator = keyof typeof symbols
type NumericRule = { fieldId: string; operator: Operator; value: number }
type OptionRule = { fieldId: string; operator: 'anyOf'; options: string[]; fieldType: 'Selector' | 'Menu' }
type Rule = NumericRule | OptionRule
type Arm = { stepIds: string[]; rule: Rule }
const complement: Partial<Record<Operator, Operator>> = { lt: 'gte', lte: 'gt', gt: 'lte', gte: 'lt' }
const invalid = (message: string): never => usageError('INVALID_INPUT', message)
const conflict = (message: string): never => usageError('CONTEXT_CONFLICT', message)
const asId = (value: unknown): string => {
  if (!(typeof value === 'string' && /^[1-9][0-9]*$/.test(value) || typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) return invalid('步骤、条件及字段 ID 必须为有效的十进制整数。')
  return String(value)
}
function resolveRule(raw: JsonObject, fields: JsonObject[]): Rule {
  const fieldId = asId(raw.fieldId)
  const field = fields.find(item => String(item.id) === fieldId)
  if (!field) return invalid('所选字段必须属于分支源步骤绑定的表单。')
  if (raw.operator === 'anyOf') {
    if (field.type !== 3 && field.type !== 4 || !Array.isArray(raw.options) || !raw.options.length)
      return invalid('anyOf 须选择选项或下拉菜单字段，并指定一个或多个选项。')
    const definitions = usageRows(field.selector)
    const options = raw.options.map(option => {
      const matches = definitions.filter(candidate => [candidate.name,candidate.id,candidate.value].some(key => key != null && String(key) === String(option)))
      if (matches.length !== 1) return invalid('选项不存在或不唯一；请在表单定义中选择该字段的明确选项。')
      const value = String(matches[0].value ?? '')
      // The server inserts these values into quoted execution expressions and stores the list as CSV.
      if (!value || /[,"\\\u0000-\u001f\u007f]/u.test(value)) return invalid('选项值无法由服务端安全表示在分支条件中。')
      return value
    })
    if (new Set(options).size !== options.length) return invalid('同一选项不能在一条条件中重复。')
    return { fieldId, operator:'anyOf', options, fieldType:field.type === 3 ? 'Selector' : 'Menu' }
  }
  if (field.type !== 2) return invalid('数值比较须使用分支源表单中的数字字段。')
  if (typeof raw.operator !== 'string' || !Object.hasOwn(symbols, raw.operator) ||
      typeof raw.value !== 'number' || !Number.isFinite(raw.value) || Math.abs(raw.value) > Number.MAX_SAFE_INTEGER || /e/i.test(String(raw.value)))
    return invalid('请选择受支持的比较运算符及可精确表示的十进制阈值。')
  return { fieldId, operator:raw.operator as Operator, value:raw.value }
}
function branchRules(input: JsonObject, fields: JsonObject[]): Arm[] {
  const raw = usageRows(input.branches), result: Arm[] = []
  if (raw.length < 2 || raw.length > 200) return invalid('一个网关支持 2 到 200 条条件分支。')
  for (const arm of raw) {
    if (!Array.isArray(arm.stepIds)) return invalid('请按办理顺序列出各分支的步骤；直接汇合时使用空数组。')
    let rule: Rule
    if (arm.otherwise === true) {
      const first = result[0]?.rule
      if (raw.length !== 2 || !first || first.operator === 'anyOf' || !complement[first.operator] || arm.rule)
        return invalid('otherwise 仅用于二选一网关的第二条分支，第一条须为可取补集的数值不等式。')
      rule = { ...first, operator:complement[first.operator]! }
    } else {
      rule = resolveRule(asObject(arm.rule), fields)
    }
    result.push({ stepIds:arm.stepIds.map(asId), rule })
  }
  return result
}
function fieldUpdate(rule: Rule) {
  return rule.operator === 'anyOf' ? { value:rule.options.join(',') } : { rule:ruleCodes[rule.operator], value:String(rule.value) }
}
function ruleExpression(rule: Rule, deployed: boolean) {
  if (rule.operator === 'anyOf') {
    const prefix = rule.fieldType === 'Selector' ? 'options' : 'dropDownMenu'
    if (!deployed) return '(' + prefix + rule.fieldId + '.contains(' + JSON.stringify(rule.options) + '))'
    const variable = (rule.fieldType === 'Selector' ? 'newOptions' : 'newDropDownMenu') + rule.fieldId
    return '(' + rule.options.map(value => variable + '.contains(' + JSON.stringify(value) + ')').join('||') + ')'
  }
  const bare = '(number'+rule.fieldId+symbols[rule.operator]+String(rule.value)+')'
  return deployed ? '('+bare+')' : bare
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
function ruleItem(row: JsonObject, id: string, stepId: string, rule: Rule) {
  requireUsage(String(row.id) === id && (row.stepInfoId == null || String(row.stepInfoId) === stepId), '条件不属于预期步骤。')
  const type = rule.operator === 'anyOf' ? (rule.fieldType === 'Selector' ? 3 : 4) : 2
  const fields = usageRows(row.stepFieldList), matches = fields.filter(item => !item.originStepInfoId && String(item.fieldId) === rule.fieldId && item.type === type)
  requireUsage(matches.length === 1 && String(matches[0].stepInfoId) === stepId &&
    String(matches[0].stepConditionId) === id && fields.every(item => item === matches[0] || !item.value && !item.deptIds && !item.groupIds), '条件字段未与当前步骤唯一绑定，或已有其他规则。')
  return matches[0]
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
  if (!anchor || anchor.stepType !== 'normal') return invalid('请选择应用中绑定表单的主线普通步骤。')
  const form = usageRows(config.forms).find(item => String(item.id) === String(anchor.formId))
  const arms = branchRules(input, usageRows(form?.fields ?? []))
  const query = { query: { applicationId } }, arrangement = async () => usageData(await r.call('GET','/task/workflow/step/info/adjust/init',query,'arrangement'))
  const current = await arrangement(), graph = parseWorkflowGraph(current.stepInfoAdjustXml)
  const binding = [applicationId,project.projectId ?? null,stepId,kind,arms.map(arm => [arm.stepIds,arm.rule.fieldId,arm.rule.operator,arm.rule.operator === 'anyOf' ? arm.rule.options : arm.rule.value])]
  const resumed = input.resumeToken === undefined ? undefined : recover(r,binding,input.resumeToken)
  const list = async (ids: string[]) => {
    const response = usageList(await r.call('PUT','/task/workflow/step/branch/list',{body:{idList:ids}},'conditions'))
    requireUsage(response.length === ids.length, '条件列表不完整。')
    return ids.map((id,i) => ruleItem(response.find(row => String(row.id) === id) ?? {},id,stepId,arms[i].rule))
  }
  const sameRule = (item: JsonObject, rule: Rule) => (rule.operator === 'anyOf' || item.rule === ruleCodes[rule.operator]) && String(item.value) === fieldUpdate(rule).value
  const checkRules = async (ids: string[]) => requireUsage((await list(ids)).every((item,i) => sameRule(item,arms[i].rule)), '条件字段、比较运算或阈值未在服务端独立读回。')
  const result = (ids: string[], version: string) => ({...project,applicationId,stepId,kind,branches:arms.map((branch,i) => ({...branch,conditionId:ids[i]})),arrangementVersion:version,verified:true})
  const checkRouting = (arranged: JsonObject, ids: string[]) => {
    const diagram = parseWorkflowGraph(arranged.stepInfoAdjustXml)
    const flows = children(readDocument(arranged.stepInfoAdjustXml).process,'sequenceFlow')
    const active = usageRows(arranged.stepInfoConditionList)
    requireUsage(ids.every(id => active.some(condition => String(condition.id) === id && String(condition.stepInfoId) === stepId)), '条件没有在当前应用的生效条件中读回。')
    const split = kind + 'Gateway_userTask' + stepId, join = kind + 'Gateway' + stepId
    const edges = new Set(diagram.edges.map(e => e.from + '>' + e.to))
    requireUsage(edges.has('userTask'+stepId+'>'+split) && edges.has(join+'>parallelGateway_'+join) && ids.every((id,i) => {
      const seq = [split,'parallelGateway_'+stepId+'_'+id+'_left',...arms[i].stepIds.map(s=>'userTask'+s),'parallelGateway_'+stepId+'_'+id+'_right',join]
      const flow = flows.find(node => attrs(node).sourceRef === split && attrs(node).targetRef === seq[1])
      const rule = arms[i].rule
      const actual = flow && children(flow,'conditionExpression')[0]?._
      return (actual === '${'+ruleExpression(rule,true)+'}' || rule.operator !== 'anyOf' && actual === '${'+ruleExpression(rule,false)+'}') &&
        diagram.conditionIds.includes(id) && seq.slice(1).every((node,j)=>edges.has(seq[j]+'>'+node))
    }), '网关或办理步骤的执行路由未读回。')
  }
  if (resumed?.length === arms.length && resumed.every(id => graph.conditionIds.includes(id))) {
    checkRouting(current,resumed); await checkRules(resumed); return result(resumed,graph.version)
  }
  if (typeof input.expectedArrangement !== 'string' || input.expectedArrangement !== graph.version) return conflict('流程图已变化，请重新读取编排，核对后继续。')
  const listeners = async () => r.call('GET','/task/workflow/step/info/listener/list',query,'listeners')
  const makeGraph = (xml: unknown, ids: string[], deployed = false) => gatewayXml(xml,stepId,kind,arms.map((arm,i) => ({stepIds:arm.stepIds,conditionId:ids[i],
    expression:ruleExpression(arm.rule,false),executionExpression:ruleExpression(arm.rule,deployed)})),steps)
  const lifecycle = (xml: string, prior: unknown) => {
    const state: JsonObject = { source:{data:app}, steps:{data:steps}, arrangement:{data:{...current,stepInfoAdjustXml:xml}},priorListeners:prior }
    const args = {applicationId,expectedArrangement:parseWorkflowGraph(xml).version,...(input.rebindMessageSenderNodeIds !== undefined && {rebindMessageSenderNodeIds:input.rebindMessageSenderNodeIds})}
    const payload = prepareWorkflowLifecycle('workflow-lifecycle-graph-apply',args,state,r.session)!
    return { state, payload }
  }
  // Validate topology, all current action settings, permissions and input before the first provisioning write.
  const prior = await listeners()
  lifecycle(makeGraph(current.stepInfoAdjustXml,arms.map((_,i) => String(910000000000000001n + BigInt(i)))),prior)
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
  const items = await list(ids)
  for (const [i,item] of items.entries()) {
    const rule = arms[i].rule
    if (sameRule(item,rule)) continue
    if (item.value != null && item.value !== '') return conflict('条件内容与本次输入不符，已停止覆盖。')
    await r.call('PUT','/task/workflow/step/branch/item',{body:{id:asId(item.id),...fieldUpdate(rule)}},'rule'+(i+1))
  }
  await checkRules(ids)
  const latest = await arrangement()
  if (parseWorkflowGraph(latest.stepInfoAdjustXml).version !== graph.version) return conflict('创建条件期间编排发生变化，已保留条件 ID。')
  const {state,payload} = lifecycle(makeGraph(latest.stepInfoAdjustXml,ids),await listeners())
  if (arms.some(arm => arm.rule.operator === 'anyOf')) {
    // The backend compiles visual optionsN.contains([values]) to its runtime
    // newOptionsN.contains(value) disjunction. Verify the exact deployed graph.
    const xml = makeGraph(latest.stepInfoAdjustXml,ids,true)
    asObject(state.lifecycle).graphSignature = prepareArrangement({applicationId,expectedArrangement:parseWorkflowGraph(xml).version,
      ...(input.rebindMessageSenderNodeIds !== undefined && {rebindMessageSenderNodeIds:input.rebindMessageSenderNodeIds})},
      {...latest,stepInfoAdjustXml:xml},app,steps,r.session.identity.userId).signature
  }
  await r.call('POST','/task/workflow/step/info/adjust/save/with-actions',payload,'deploy')
  const verified = await arrangement()
  state.verifiedGraph = {data:verified}
  verifyWorkflowLifecycle(input,state,'verifiedGraph')
  state.verifiedListeners = await listeners()
  verifyWorkflowLifecycle(input,state,'verifiedListeners')
  const after = parseWorkflowGraph(verified.stepInfoAdjustXml)
  checkRouting(verified,ids)
  await checkRules(ids)
  delete r.resources.resumeToken
  return result(ids,after.version)
}
