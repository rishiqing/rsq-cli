import { asObject, type JsonObject } from './core.js'
import { requireUsage, usageError, usageRows } from './usage-runtime.js'

const invalid = (message: string): never => usageError('INVALID_INPUT', message)
export function gatewayId(value: unknown): string {
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value) || typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  return invalid('步骤、条件、人员及字段 ID 必须为有效的十进制整数。')
}
const symbols = { lt: '<', lte: '<=', eq: '==', gt: '>', gte: '>=' }
const codes = { lt: 0, lte: 1, eq: 2, gt: 3, gte: 4, between: 5 }
const complement = { lt: 'gte', lte: 'gt', gt: 'lte', gte: 'lt' } as const
type Field = { fieldId: string; sourceStepId?: string }
type Numeric = Field & { operator: keyof typeof codes; value: number | [number,number]; fieldType?: 'Formula' | 'QueryQuote' | 'RefuseCount' }
type Option = Field & { operator: 'anyOf'; options: string[]; fieldType: 'Selector' | 'Menu' }
type Person = { subject: 'creator' | 'executor'; userIds: string[]; departmentIds: string[]; groupIds: string[] }
export type GatewayRule = Numeric | Option | Person
export type GatewayArm = { stepIds: string[]; rules: GatewayRule[]; match: 'all' | 'any'; single: boolean }
type Candidates = { users: {id: string}[]; departments: {id: string}[]; groups: {id: string}[] }
type RuleContext = { stepId: string; steps: JsonObject[]; forms: JsonObject[]; upstream: string[]; people?: Candidates }

function choiceIds(value: unknown, allowed: {id: string}[], description: string) {
  if (value === undefined) return []
  if (!Array.isArray(value)) return invalid(description + '应为 ID 数组。')
  const ids = value.map(gatewayId), available = new Set(allowed.map(item => String(item.id)))
  if (new Set(ids).size !== ids.length || ids.some(id => !available.has(id))) return invalid(description + '包含重复或超出可选范围的 ID，请先查看网关配置上下文。')
  return ids
}
export function fieldForRule(ctx: RuleContext, stepId: string, fieldId: string) {
  const step = ctx.steps.find(row => String(row.id) === stepId)
  const form = ctx.forms.find(row => String(row.id) === String(step?.formId))
  return usageRows(form?.fields ?? []).find(field => String(field.id) === fieldId && field.tableFieldId == null && field.tableField == null)
}
function resolveRule(raw: JsonObject, ctx: RuleContext): GatewayRule {
  if (raw.subject !== undefined) {
    if (raw.subject !== 'creator' && raw.subject !== 'executor' || !ctx.people || raw.sourceStepId !== undefined) return invalid('请选择本步骤的发起人或执行人条件。')
    const userIds = choiceIds(raw.userIds,ctx.people.users,'人员范围')
    const departmentIds = choiceIds(raw.departmentIds,ctx.people.departments,'部门范围')
    const groupIds = choiceIds(raw.groupIds,ctx.people.groups,'小组范围')
    if (!userIds.length && !departmentIds.length && !groupIds.length) return invalid('人员条件须至少选择一名成员、一个部门或一个小组。')
    return { subject:raw.subject,userIds,departmentIds,groupIds }
  }
  const fieldId = gatewayId(raw.fieldId), origin = raw.sourceStepId === undefined ? ctx.stepId : gatewayId(raw.sourceStepId)
  if (origin !== ctx.stepId && !ctx.upstream.includes(origin)) return invalid('跨步骤条件须选择当前应用中分支源上游的步骤。')
  const field = fieldForRule(ctx, origin, fieldId)
  if (!field) return invalid('所选字段必须属于所选步骤绑定的表单。')
  const target = { fieldId,...(origin !== ctx.stepId && {sourceStepId:origin}) }
  if (raw.operator === 'anyOf') {
    if (field.type !== 3 && field.type !== 4 || !Array.isArray(raw.options) || !raw.options.length) return invalid('anyOf 须选择选项或下拉菜单字段，并指定一个或多个选项。')
    const definitions = usageRows(field.selector)
    const options = raw.options.map(option => {
      const matches = definitions.filter(candidate => [candidate.name,candidate.id,candidate.value].some(key => key != null && String(key) === String(option)))
      if (matches.length !== 1) return invalid('选项不存在或不唯一，请选择明确的字段选项。')
      const value = String(matches[0].value ?? '')
      // The service stores a CSV and inserts values into quoted execution expressions.
      if (!value || /[,"\\\u0000-\u001f\u007f]/u.test(value)) return invalid('该选项值无法由服务端安全表示在分支条件中。')
      return value
    })
    if (new Set(options).size !== options.length) return invalid('同一选项不能在一条条件中重复。')
    return { ...target,operator:'anyOf',options,fieldType:field.type === 3 ? 'Selector' : 'Menu' }
  }
  const types = { 24:'Formula',34:'QueryQuote',44:'RefuseCount' } as const
  if (field.type !== 2 && !Object.hasOwn(types,String(field.type))) return invalid('数值比较适用于数字、公式、数值查询引用或拒绝次数字段。')
  const fieldType = types[field.type as keyof typeof types]
  if (raw.operator === 'between') {
    // The service parses the two inclusive endpoints as Long values.
    if (!Array.isArray(raw.value) || raw.value.length !== 2 || !raw.value.every(Number.isSafeInteger) || raw.value[0] > raw.value[1]) return invalid('between 需要从小到大排列的两个安全整数，包含两端。')
    return {...target,...(fieldType && {fieldType}),operator:'between',value:[raw.value[0],raw.value[1]]}
  }
  if (typeof raw.operator !== 'string' || !Object.hasOwn(symbols,raw.operator) || typeof raw.value !== 'number' || !Number.isFinite(raw.value) || Math.abs(raw.value) > Number.MAX_SAFE_INTEGER || /e/i.test(String(raw.value))) return invalid('请选择受支持的比较运算符及可精确表示的十进制阈值。')
  return {...target,...(fieldType && {fieldType}),operator:raw.operator as keyof typeof symbols,value:raw.value}
}
export function ruleKey(rule: GatewayRule) {
  return 'subject' in rule ? rule.subject : (rule.sourceStepId ?? '') + '/' + rule.fieldId
}
export function branchRules(input: JsonObject, ctx: RuleContext): GatewayArm[] {
  const raw = usageRows(input.branches), result: GatewayArm[] = []
  if (raw.length < 2 || raw.length > 200) return invalid('一个网关支持 2 到 200 条条件分支。')
  for (const arm of raw) {
    if (!Array.isArray(arm.stepIds)) return invalid('请按办理顺序列出各分支的步骤，直接汇合时使用空数组。')
    if (arm.match !== undefined && arm.match !== 'all' && arm.match !== 'any') return invalid('多字段条件选择 all（全部满足）或 any（满足任一）。')
    if (Number(arm.rule !== undefined) + Number(arm.rules !== undefined) + Number(arm.otherwise === true) !== 1) return invalid('每个分支需选择 rule、rules 或 otherwise 之一。')
    let rules: GatewayRule[]
    if (arm.otherwise === true) {
      const first = result[0]?.rules[0]
      if (raw.length !== 2 || result[0]?.rules.length !== 1 || !first || !('operator' in first) || !Object.hasOwn(complement,first.operator)) return invalid('otherwise 限于二选一网关第二条分支，第一条须为一个可取补集的数值不等式。')
      rules = [{ ...first as Numeric, operator:complement[first.operator as keyof typeof complement] }]
    } else {
      const rawRules = arm.rules !== undefined ? usageRows(arm.rules) : [asObject(arm.rule)]
      if (!rawRules.length) return invalid('请至少设置一条网关条件规则。')
      rules = rawRules.map(rule => resolveRule(rule,ctx))
      if (new Set(rules.map(ruleKey)).size !== rules.length) return invalid('同一分支不能重复配置同一来源字段或人员条件。数值区间可使用 between。')
    }
    result.push({ stepIds:arm.stepIds.map(gatewayId),rules,match:arm.match === 'any' ? 'any' : 'all',single:arm.rules === undefined })
  }
  return result
}
export function fieldTypeCode(rule: GatewayRule): number {
  if ('subject' in rule) return rule.subject === 'creator' ? 1024 : 1025
  return rule.fieldType ? {Selector:3,Menu:4,Formula:24,QueryQuote:34,RefuseCount:44}[rule.fieldType] : 2
}
export function fieldUpdate(rule: GatewayRule): JsonObject {
  if ('subject' in rule) return {value:rule.userIds.join(','),deptIds:rule.departmentIds.join(','),groupIds:rule.groupIds.join(',')}
  if (rule.operator === 'anyOf') return {value:rule.options.join(',')}
  return {rule:codes[rule.operator],value:Array.isArray(rule.value) ? rule.value.join('~') : String(rule.value)}
}
export const hasValue = (field: JsonObject) => [field.value,field.deptIds,field.groupIds].some(value => value != null && value !== '')
const csv = (value: unknown) => String(value ?? '').split(',').filter(Boolean)
function sameIds(ids: string[], actual: string[]) {
  const got = new Set(actual)
  return ids.length === got.size && actual.length === got.size && ids.every(id => got.has(id))
}
export function sameRule(item: JsonObject, rule: GatewayRule) {
  if ('subject' in rule) {
    // Public and workflow-local IDs differ for members, departments and groups.
    // Compare the resolved public objects, and keep the service's own IDs for BPMN.
    const matches = (raw: unknown, resolved: unknown, requested: string[]) => {
      const stored = csv(raw)
      return stored.length === requested.length && new Set(stored).size === stored.length &&
        stored.every(id => /^[1-9][0-9]*$/.test(id)) && sameIds(requested,usageRows(resolved ?? []).map(row => String(row.id)))
    }
    return matches(item.value,item.users,rule.userIds) && matches(item.deptIds,item.departments,rule.departmentIds) && matches(item.groupIds,item.groups,rule.groupIds)
  }
  return (rule.operator === 'anyOf' || item.rule === codes[rule.operator]) && String(item.value) === fieldUpdate(rule).value
}
export function fieldMatches(item: JsonObject, rule: GatewayRule) {
  return Number(item.type) === fieldTypeCode(rule) && ('subject' in rule ? !item.originStepInfoId : String(item.fieldId) === rule.fieldId && String(item.originStepInfoId ?? '') === (rule.sourceStepId ?? ''))
}
export function ruleExpression(rule: GatewayRule, deployed: boolean, stored?: JsonObject): string {
  if ('subject' in rule) {
    const prefix = rule.subject === 'creator' ? 'creator' : 'user'
    const selected = stored ? csv(stored.value) : rule.userIds
    const terms = selected.map(id => prefix + 'Id==' + (deployed ? JSON.stringify(gatewayId(id)) : gatewayId(id)))
    for (const [key, ids] of [['Dept',stored ? csv(stored.deptIds) : rule.departmentIds], ['Group',stored ? csv(stored.groupIds) : rule.groupIds]] as const) {
      if (!ids.length) continue
      const variable = prefix + key + '.contains('
      if (deployed) terms.push(...ids.map(id => variable + JSON.stringify(gatewayId(id)) + ')'))
      else terms.push(variable + JSON.stringify(ids.map(gatewayId)) + ')')
    }
    return '(' + terms.join('||') + ')'
  }
  const suffix = rule.fieldId + (rule.sourceStepId ? '_' + rule.sourceStepId : '')
  if (rule.operator === 'anyOf') {
    const prefix = rule.fieldType === 'Selector' ? 'options' : 'dropDownMenu'
    if (!deployed) return '(' + prefix + suffix + '.contains(' + JSON.stringify(rule.options) + '))'
    const variable = (rule.fieldType === 'Selector' ? 'newOptions' : 'newDropDownMenu') + suffix
    return '(' + rule.options.map(value => variable + '.contains(' + JSON.stringify(value) + ')').join('||') + ')'
  }
  const variable = (rule.fieldType === 'Formula' ? 'formula' : rule.fieldType === 'QueryQuote' ? 'queryQuote' : 'number') + suffix
  if (rule.operator === 'between') {
    const [min,max] = rule.value as [number,number]
    return deployed ? '((' + variable + '>=' + min + ')&&(' + variable + '<=' + max + '))' : '(' + variable + '>=' + min + '&&' + variable + '<=' + max + ')'
  }
  const term = '(' + variable + symbols[rule.operator] + String(rule.value) + ')'
  return deployed ? '(' + term + ')' : term
}

export function selectedRuleItems(row: JsonObject, id: string, stepId: string, arm: GatewayArm) {
  requireUsage(String(row.id) === id && (row.stepInfoId == null || String(row.stepInfoId) === stepId), '条件不属于预期步骤。')
  const fields = usageRows(row.stepFieldList)
  const pairs = fields.flatMap(item => {
    const rule = arm.rules.find(candidate => fieldMatches(item,candidate))
    requireUsage(String(item.stepInfoId) === stepId && String(item.stepConditionId) === id, '条件字段的所属分支或步骤不一致。')
    if (!rule) {
      requireUsage(!hasValue(item) && !item.originStepInfoId,'分支中发现不属于本次输入的其他规则。')
      return []
    }
    gatewayId(item.id)
    return [{rule,item}]
  })
  requireUsage(new Set(pairs.map(({rule}) => ruleKey(rule))).size === pairs.length,'条件字段没有唯一绑定。')
  return pairs
}
