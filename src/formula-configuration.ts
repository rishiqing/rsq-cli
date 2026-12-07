import Big from 'big.js'
import { isDeepStrictEqual } from 'node:util'
import { asObject, RsqError, type JsonObject } from './core.js'
import { describeDatasheet, prepareDatasheet } from './datasheet.js'
import { fieldReferences, type Field } from './datasheet-fields.js'
import { fingerprint } from './fingerprint.js'
import { datasheetFormulaExamples, formFormulaExamples } from './formula-examples.js'
import { compileFormula, selectFormulaItem, type FormulaDomain, type FormulaReference, type FormulaValue } from './formula-expression.js'
import type { Session } from './session.js'
import { prepareTaskTemplate, taskTemplateVersion } from './task-template.js'
import { prepareWorkflowLifecycle, workflowDefinitionVersion } from './workflow-lifecycle.js'
import type { Workflow } from './workflows.js'

type FieldNode = {
  field: JsonObject
  fieldId: string
  path: string
  selectors: string[]
  parent?: FieldNode
}
type Context = {
  fields: FieldNode[]
  references: FormulaReference[]
  version: number | string
  formFields?: JsonObject[]
}
type Target = { mode: 'create' | 'update'; name: string; path: string; field?: FieldNode; parent?: FieldNode }
type Configuration = { target: Target; field: JsonObject; preview: JsonObject; assignedFactors: Map<string, string>; compiled: ReturnType<typeof compileFormula>; precision: number; version: Context['version'] }
const array = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(asObject) : []
const data = (value: unknown) => asObject(asObject(value).data)
const list = (value: unknown) => array(asObject(value).data)
const part = (name: string) => name.replaceAll('~', '~0').replaceAll('/', '~1')
const decimalId = (value: unknown): string | undefined => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ||
  Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : undefined
const formulaType = (domain: FormulaDomain) => domain === 'datasheet' ? 16 : 24

function collectFields(fields: JsonObject[], parent?: FieldNode): FieldNode[] {
  const result: FieldNode[] = []
  for (const field of fields) {
    if (field.id == null || typeof field.name !== 'string') continue
    const fieldId = String(field.id), path = (parent ? parent.path + '/' : '') + part(field.name)
    const fieldNode = { field, fieldId, path, selectors: [...new Set([path, fieldId, field.name])], parent }
    result.push(fieldNode)
    if (parent && path.split('/').length > 15) throw new RsqError('CONTEXT_MISSING', '字段目录嵌套过深。', 5)
    result.push(...collectFields(array(field.tables), fieldNode))
  }
  return result
}

const formTypes: Record<number, FormulaReference['type']> = {
  1: 'text', 2: 'number', 3: 'value', 4: 'value', 5: 'date', 8: 'number', 9: 'number',
  12: 'number', 13: 'number', 14: 'number', 16: 'number', 22: 'value', 24: 'value',
  31: 'value', 33: 'value', 34: 'value', 36: 'value', 44: 'number',
}
const sheetTypes: Record<number, FormulaReference['type']> = {
  1: 'number', 2: 'text', 3: 'text', 4: 'number', 5: 'number', 6: 'number', 7: 'value',
  8: 'text', 9: 'date', 10: 'boolean', 12: 'text', 13: 'text', 14: 'text', 15: 'number',
  11: 'value', 16: 'value', 17: 'value', 18: 'value', 19: 'value', 20: 'value', 21: 'date', 22: 'date', 23: 'value', 24: 'value', 25: 'value', 26: 'value',
}
const taskBuiltins: Record<string, [string, FormulaReference['type'], boolean]> = {
  taskTemplate: ['任务类型', 'text', false],
  status: ['状态', 'value', false],
  responsibility: ['负责人', 'value', false],
  member: ['执行人', 'value', true],
  participant: ['参与人', 'value', true],
  startDate: ['开始时间', 'date', false],
  endDate: ['结束时间', 'date', false],
  finishTime: ['完成时间', 'date', false],
  dateCreated: ['创建时间', 'date', false],
  priorityV2: ['优先级', 'value', false],
  label: ['标签', 'value', true],
  progress: ['进度', 'number', false],
}

function formReferences(domain: FormulaDomain, nodes: FieldNode[], parentId?: string, step?: { id: string; name: string }): FormulaReference[] {
  return nodes.flatMap(node => {
    const type = Number(node.field.type), valueType = formTypes[type]
    const fieldId = decimalId(node.field.id) ?? ''
    if (!fieldId || !valueType || node.field.isHidden === true) return []
    const missingFactor = node.field.factor == null || node.field.factor === ''
    const factor = missingFactor ? '$_field_' + fieldId + '_$' : String(node.field.factor)
    const token = /^\$_field_([A-Za-z0-9_]+)_\$$/.exec(factor)?.[1]
    if (!token) return []
    const sourcePath = (step ? part(step.name) + '/' : '') + node.path
    const inCurrentRow = !step && node.parent?.fieldId === parentId
    function ref(code: string, suffix?: string, wireLabel?: string): FormulaReference {
      const path = sourcePath + (suffix ? '/' + suffix : '')
      const label = wireLabel ?? (node.parent ? node.parent.field.name + '-' : '') + node.field.name
      const selector = step ? [path, step.id + '/' + fieldId + (suffix ? '/' + suffix : '')] : suffix ?
        [path, fieldId + '/' + suffix, node.field.name + '-' + suffix] : [path, ...node.selectors]
      return {
        path, selectors: [...new Set(selector.map(String))], fieldId, type: valueType,
        array: Boolean(node.parent) && !inCurrentRow || domain === 'task' && ([22, 36].includes(type) || [3, 4].includes(type) && node.field.isCheckBox === true),
        ...(domain === 'workflow' && [2, 9].includes(type) && { blankValue: 0 }),
        ...(missingFactor && { newFactor: factor }),
        code: step ? code.slice(0, -2) + '_step_' + step.id + '_$' : code,
        label: step ? label + '|' + step.name : label, ...(step && { stepId: step.id }),
      }
    }
    if ([8, 13, 14, 16].includes(type)) {
      const [plan, real] = type === 8 ? ['计划工时', '实际工时'] : ['目标值', '结果值']
      const factorId = token.startsWith('plan_') || token.startsWith('real_') ? token.slice(5) : token
      return [ref('$_field_plan_' + factorId + '_$', plan, node.field.name + '-' + plan),
        ref('$_field_real_' + factorId + '_$', real, node.field.name + '-' + real)]
    }
    if (type === 31) return [ref('$_field_user_' + token + '_$', '审核人', '审核人')]
    return [ref(factor)]
  })
}

function readContext(domain: FormulaDomain, results: JsonObject, formId?: unknown): Context {
  if (domain === 'datasheet') {
    const binding = asObject(results.datasheetTarget)
    const context = describeDatasheet(results, binding.mainProjectId !== binding.projectId)
    const fields = collectFields(context.fields)
    const references = fields.flatMap<FormulaReference>(node => {
      const type = sheetTypes[Number(node.field.type)]
      if (!type || !/^fld[A-Za-z0-9_-]+$/.test(node.fieldId)) return []
      return [{ path: node.path, selectors: node.selectors, fieldId: node.fieldId, type, label: String(node.field.name),
        array: [8, 11, 17, 18, 23, 24, 25].includes(Number(node.field.type)), code: '$_' + node.fieldId + '_$' }]
    })
    return { fields, references, version: context.revision }
  }
  const original = domain === 'workflow' ? data(results.original) : asObject(results.original)
  const formFields = array(original.fields)
  if (!Array.isArray(original.fields)) throw new RsqError('CONTEXT_MISSING', '未取得完整字段目录。', 5)
  const fields = collectFields(formFields), references = []
  if (domain === 'workflow') {
    const forms = new Map(array(results.dependencies).map(item => data(item)).map(form => [String(form.id), form]))
    for (const step of list(results.formulaSteps)) {
      const stepId = decimalId(step.id)
      const form = forms.get(String(step.formId))
      if (stepId && form && String(form.id) !== String(formId) && typeof step.name === 'string') {
        references.push(...formReferences(domain, collectFields(array(form.fields)), undefined, { id: stepId, name: step.name }))
      }
    }
  } else for (const [id, [label, type, array]] of Object.entries(taskBuiltins)) {
    const path = '系统/' + label
    references.push({ path, selectors: [path, label, id], fieldId: id, label, type, array, code: '$_task_' + id + '_$' })
  }
  return { formFields, fields, references, version: domain === 'workflow' ? workflowDefinitionVersion(original) : taskTemplateVersion(original) }
}

function selectTarget(domain: FormulaDomain, raw: JsonObject, fields: FieldNode[]): Target {
  if (typeof raw.field === 'string') {
    const node = selectFormulaItem(fields, raw.field)
    if (Number(node.field.type) !== formulaType(domain)) throw new RsqError('INVALID_FIELD_DEFINITION', '目标字段需要是公式类型。选择现有公式字段，或通过 target.name 创建公式字段。', 2, { fieldId: node.fieldId })
    return { mode: 'update', name: String(node.field.name), path: node.path, field: node, parent: node.parent }
  }
  const name = String(raw.name)
  if (!name.trim()) throw new RsqError('INVALID_FIELD_DEFINITION', '新公式字段名称不能为空。', 2)
  const parent = typeof raw.parent === 'string' ? selectFormulaItem(fields, raw.parent) : undefined
  if (parent && Number(parent.field.type) !== 20) throw new RsqError('INVALID_FIELD_DEFINITION', '父字段需要是子表。', 2)
  if (fields.some(node => node.field.name === name && node.parent?.fieldId === parent?.fieldId)) throw new RsqError('FIELD_ALREADY_EXISTS', '该位置已有同名字段。更新公式请使用 target.field。', 2)
  return { mode: 'create', name, path: (parent ? parent.path + '/' : '') + part(name), parent }
}

function referencesFor(domain: FormulaDomain, context: Context, target?: Target) {
  if (domain === 'datasheet') return context.references
  return [...formReferences(domain, context.fields, target?.parent?.fieldId), ...context.references]
}

function checkFormCycle(domain: FormulaDomain, context: Context, target: Target, used: FormulaReference[], results: JsonObject) {
  if (!target.field || domain === 'datasheet') return
  const all = domain === 'workflow' ? [...context.fields, ...array(results.dependencies).flatMap(form => collectFields(array(data(form).fields)))] : context.fields
  const local = formReferences(domain, all)
  const byFactor = new Map(local.map(ref => [ref.code, ref.fieldId]))
  const byId = new Map(all.map(node => [node.fieldId, node]))
  const stripStep = (code: string) => code.replace(/_step_[0-9]+_\$$/, '_$')
  const visited = new Set<string>()
  function visit(fieldId: string) {
    if (fieldId === target.field!.fieldId) throw new RsqError('DEPENDENCY_EXISTS', '公式不能直接或间接引用自身。', 2, { fieldId })
    if (visited.has(fieldId)) return
    visited.add(fieldId)
    const formula = asObject(byId.get(fieldId)?.field.formula)
    for (const raw of Array.isArray(formula.factors) ? formula.factors : []) {
      const next = byFactor.get(stripStep(String(typeof raw === 'string' ? raw : asObject(raw).factor)))
      if (next) visit(next)
    }
  }
  for (const ref of used) visit(ref.fieldId)
}

function plan(domain: FormulaDomain, input: JsonObject, context: Context, results: JsonObject): Configuration {
  const target = selectTarget(domain, asObject(input.target), context.fields)
  const referenceFields = referencesFor(domain, context, target)
  const previous = asObject(target.field?.field)
  const precision = Number(input.precision ?? previous.decimalNum ?? 2)
  const compiled = compileFormula(domain, input.expression, referenceFields, input.cases)
  checkFormCycle(domain, context, target, compiled.referenceUses, results)
  const assignedFactors = new Map<string, string>()
  for (const ref of compiled.referenceUses) {
    if (!ref.newFactor) continue
    if (domain === 'task') throw new RsqError('FORMULA_REFERENCE_UNBOUND', '此历史任务字段缺少服务端计算标识，当前服务只能在新建字段时设置。请选用已具备标识的来源字段。', 5, { field: ref.path, fieldId: ref.fieldId })
    if (ref.stepId) throw new RsqError('CONTEXT_MISSING', '其他步骤的来源字段缺少计算标识，需要先保存其字段配置。', 5, { field: ref.path, fieldId: ref.fieldId, stepId: ref.stepId })
    if (context.fields.some(node => node.fieldId !== ref.fieldId && node.field.factor === ref.newFactor)) {
      throw new RsqError('CONTEXT_CONFLICT', '字段计算标识与当前定义冲突。', 5, { field: ref.path, fieldId: ref.fieldId })
    }
    assignedFactors.set(ref.fieldId, ref.newFactor)
  }
  const field: JsonObject = { name: target.name, type: formulaType(domain) }
  if (domain === 'datasheet') {
    if (compiled.referenceUses.some(ref => ref.fieldId === target.field?.fieldId)) throw new RsqError('DEPENDENCY_EXISTS', '公式不能引用自身。', 2)
    const fields = context.fields.map(node => node.field as Field)
    const byId = new Map(fields.map(item => [item.id, item]))
    const visited = new Set<string>()
    function visit(id: string) {
      if (id === target.field?.fieldId) throw new RsqError('DEPENDENCY_EXISTS', '公式不能间接引用自身。', 2, { fieldId: id })
      if (visited.has(id)) return
      visited.add(id)
      const field = byId.get(id)
      if (!field) throw new RsqError('INVALID_FORMULA', '引用的已有公式包含不可见或失效字段。', 2)
      for (const next of fieldReferences(field)) visit(next)
    }
    for (const ref of compiled.referenceUses) visit(ref.fieldId)
    field.attr = { expression: compiled.text, ...(input.precision !== undefined && {
      formatting: { ...asObject(asObject(previous.attr).formatting), precision: input.precision },
    }) }
  } else {
    field.formula = { text: compiled.text, factors: compiled.referenceUses.map(ref => domain === 'task' ? ref.code : {
      factor: ref.code, name: ref.label, ...(ref.stepId && { stepId: ref.stepId }),
    }) }
    if (domain === 'workflow') field.extraInfo = input.expression
    if (input.precision !== undefined) field.decimalNum = input.precision
  }
  const references = [...new Map(compiled.referenceUses.map(ref => [ref.code, ref])).values()].map(({ path, fieldId, type, array, stepId }) => ({
    path, fieldId, type, array, ...(stepId && { stepId }),
  }))
  const initializedFields = references.filter(ref => assignedFactors.has(ref.fieldId)).map(({ path, fieldId }) => ({ path, fieldId }))
  const planVersion = fingerprint({ domain, version: context.version, input: { applicationId: input.applicationId, projectId: input.projectId, templateId: input.templateId, datasheetId: input.datasheetId, formId: input.formId },
    target: { ...asObject(input.target), fieldId: target.field?.fieldId, parentId: target.parent?.fieldId }, field, references, initializedFields, cases: input.cases })
  if (input.expectedPlan !== undefined && planVersion !== input.expectedPlan) throw new RsqError('CONTEXT_CONFLICT', '公式目标、字段引用或样例已变化，请重新预览。', 5)
  return { target, field, assignedFactors, compiled, precision, version: context.version, preview: { domain, expression: input.expression, nativeExpression: compiled.text, target: { mode: target.mode, path: target.path, fieldId: target.field?.fieldId },
    references, ...(initializedFields.length && { initializedFields }), planVersion, sampleVerification: 'native-engine', saved: false } }
}

function revisedFields(fields: JsonObject[], { target, field: patch, assignedFactors }: Configuration): JsonObject[] {
  const change = (items: JsonObject[], parentId?: string): JsonObject[] => {
    const updated = items.map(field => {
      const id = String(field.id)
      if (id === target.field?.fieldId) return { ...field, ...patch }
      const factor = assignedFactors.get(id)
      return {
        ...field,
        ...(factor !== undefined && { factor }),
        ...(Array.isArray(field.tables) && { tables: change(array(field.tables), id) }),
      }
    })
    if (target.mode === 'create' && parentId === target.parent?.fieldId) updated.push(patch)
    return updated
  }
  return change(fields)
}

function nativeOutput(domain: FormulaDomain, results: JsonObject): JsonObject {
  return domain === 'task' ? asObject(results.nativeFormula) : data(results.nativeFormula)
}

function dateForPreview(raw: string | number, domain: FormulaDomain, taskBuiltin: boolean) {
  // The stored Java field drivers supply calendar text. The Rust cell driver supplies epoch milliseconds.
  if (domain === 'datasheet') {
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && Math.abs(raw) <= 8.64e15) return raw
    const value = String(raw)
    const dateTime = value.replace(/^(\d{4})[.-](\d{2})[.-](\d{2})/, '$1-$2-$3').replace(' ', 'T')
    const day = dateTime.slice(0, 10), instant = Date.parse(day + 'T00:00:00Z')
    if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== day) {
      throw new RsqError('INVALID_FORMULA', '日期样例不是有效的日历日期。', 2)
    }
    const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(dateTime) ? dateTime + 'T00:00:00+08:00'
      : /(?:Z|[+-]\d{2}:?\d{2})$/i.test(dateTime) ? dateTime : dateTime + '+08:00')
    if (Number.isSafeInteger(parsed)) return parsed
  } else {
    const value = typeof raw === 'number' && Number.isSafeInteger(raw) && Math.abs(raw) < 8.64e15 - 8 * 3600_000
      ? new Date(raw + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
      : raw
    if (typeof value === 'string') return domain === 'task' && !taskBuiltin
      ? value.replace(/^(\d{4})[.-](\d{2})[.-](\d{2})/, '$1.$2.$3').replace('T', ' ')
      : value
  }
  throw new RsqError('INVALID_FORMULA', '日期样例需使用日期文本或毫秒时间戳。', 2)
}

function nativeSample(domain: FormulaDomain, ref: FormulaReference, value: FormulaValue): FormulaValue {
  function convert(item: Exclude<FormulaValue, unknown[]>) {
    if (item === null) return domain === 'workflow' ? ref.blankValue ?? '' : null
    if (ref.type === 'date' && (typeof item === 'string' || typeof item === 'number')) return dateForPreview(item, domain, ref.code.startsWith('$_task_'))
    return item
  }
  if (!Array.isArray(value)) return convert(value)
  if (domain === 'workflow' && !value.length) return ''
  const values = domain === 'task' && ref.array ? value.filter(item => item !== null) : value
  return values.map(convert)
}

export function prepareFormulaEvaluation(flow: Workflow, input: JsonObject, results: JsonObject) {
  const { domain, action } = flow.formula!
  const args: JsonObject = domain === 'datasheet' ? { path: { datasheetId: input.datasheetId } }
    : { query: domain === 'workflow' ? { applicationId: input.applicationId, formId: input.formId }
      : { templateId: input.templateId, ...(input.projectId !== undefined && { projectId: input.projectId }) } }
  if (action === 'context') return { ...args, body: {} }
  const context = readContext(domain, results, input.formId)
  const configuration = plan(domain, input, context, results)
  results.formulaPlan = configuration
  const { compiled, precision, version } = configuration
  const cases = compiled.cases.map(({ values, record }) => {
    const bindings = compiled.referenceUses.map(ref => [ref.code, nativeSample(domain, ref, values[ref.code]!)])
    if (!record) return { values: Object.fromEntries(bindings) }
    const metadata = asObject(record), updated = Object.entries(asObject(metadata.modifiedAt)).map(([selector, value]) =>
      [selectFormulaItem(context.references, selector).fieldId, value])
    return { values: Object.fromEntries(bindings), record: { ...metadata, modifiedAt: Object.fromEntries(updated) } }
  })
  return { ...args, body: { expression: compiled.text, cases, ...(domain === 'datasheet' ? { revision: version } : { precision }) } }
}

export function checkedPreview(domain: FormulaDomain, results: JsonObject) {
  const response = nativeOutput(domain, results), configuration = results.formulaPlan as Configuration
  if (typeof response.error === 'string') throw new RsqError('INVALID_FORMULA', '原公式引擎拒绝了表达式。', 2, { engine: domain, reason: response.error })
  const examples = configuration.compiled.cases
  if (!Array.isArray(response.results) || response.results.length !== examples.length) {
    throw new RsqError('RESPONSE_SCHEMA_MISMATCH', '原公式引擎未返回对应的样例结果。', 5)
  }
  const cases = examples.map(({ name, expected }, index) => {
    const result = asObject((response.results as unknown[])[index])
    if (typeof result.error === 'string') throw new RsqError('FORMULA_EVALUATION_FAILED', '原公式引擎无法求值。', 2, { engine: domain, example: name, reason: result.error })
    if (!Object.hasOwn(result, 'value')) throw new RsqError('RESPONSE_SCHEMA_MISMATCH', '原公式引擎没有返回该样例的值。', 5, { example: name })
    const value = result.value
    const range = asObject(expected)
    if (typeof range.min === 'number' && typeof range.max === 'number' && range.min > range.max) {
      throw new RsqError('INVALID_FORMULA', '样例区间的最小值不能大于最大值。', 2, { example: name })
    }
    const finite = typeof value === 'number' ? value : domain !== 'datasheet' && typeof value === 'string' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN
    let matched = isDeepStrictEqual(value, expected)
    if (typeof expected === 'number' && Number.isFinite(finite)) matched = new Big(String(value)).eq(expected)
    if (typeof range.min === 'number' && typeof range.max === 'number') matched = finite >= range.min && finite <= range.max
    if (!matched) throw new RsqError('FORMULA_EXAMPLE_MISMATCH', '原公式引擎的结果与样例预期不一致。', 2, { engine: domain, example: name, expected, actual: value })
    return { name, expected, actual: typeof expected === 'number' ? finite : value }
  })
  return { ...configuration.preview, cases }
}

export function prepareFormulaConfiguration(flow: Workflow, input: JsonObject, results: JsonObject, session: Session | null) {
  const domain = flow.formula!.domain
  const context = readContext(domain, results, input.formId)
  const configuration = results.formulaPlan as Configuration
  const { target, field } = configuration
  if (!results.formulaPreview) throw new RsqError('INVALID_CONTRACT', '保存公式前需要完成原引擎试算。', 6)
  if (domain !== 'datasheet') {
    const latest = domain === 'workflow' ? workflowDefinitionVersion(data(results.freshFormulaDefinition))
      : taskTemplateVersion(asObject(results.freshFormulaDefinition))
    if (latest !== configuration.version) throw new RsqError('CONTEXT_CONFLICT', '试算后字段定义已变化，请重新预览。', 5)
  }
  results.formulaTarget = target
  if (domain === 'datasheet') return prepareDatasheet(target.mode === 'create' ? 'field-create' : 'field-update',
    { ...input, fieldId: target.field?.fieldId, field, expectedRevision: context.version }, results, session)

  const fields = revisedFields(context.formFields!, configuration)
  if (domain === 'workflow') return prepareWorkflowLifecycle('workflow-lifecycle-form-replace',
    { ...input, fields, expectedDefinition: context.version }, results, session)
  return prepareTaskTemplate('task-context-configure', { ...input, patch: { fields }, expectedDefinition: context.version }, results, session)
}

export function describeFormula(flow: Workflow, input: JsonObject, results: JsonObject): JsonObject {
  const { domain, action } = flow.formula!
  if (action === 'configure') {
    const target = results.formulaTarget as Target
    let fieldId: unknown = asObject(asObject(results.prepared).resources).fieldId
    if (domain !== 'datasheet') {
      const read = domain === 'workflow' ? data(results.verifiedForm) : asObject(results.verifiedTemplate)
      const matches = collectFields(array(read.fields)).filter(node => node.path === target.path &&
        Number(node.field.type) === formulaType(domain) && (!target.field || node.fieldId === target.field.fieldId))
      if (matches.length === 1) fieldId = matches[0]!.fieldId
    }
    if (!fieldId) throw new RsqError('BUSINESS_ASSERTION_FAILED', '读回未唯一确认公式字段。请核对当前定义，勿重放写入。', 5)
    return { ...asObject(results.formulaPreview), target: { mode: target.mode, path: target.path, fieldId }, saved: true, definitionVerified: true }
  }
  const context = readContext(domain, results, input.formId)
  if (action === 'preview') return asObject(results.formulaPreview)
  const target = input.target === undefined ? undefined : selectTarget(domain, asObject(input.target), context.fields)
  const examples = domain === 'datasheet' ? datasheetFormulaExamples : formFormulaExamples
  const fields = referencesFor(domain, context, target).map(({ path, selectors, fieldId, type, array, stepId, blankValue, newFactor }) => ({
    path, selectors, fieldId, type, array, ...(stepId && { stepId }), ...(blankValue !== undefined && { blankValue }),
    ...(newFactor && { binding: domain === 'task' || stepId ? 'missing' : 'initialized-on-save' }),
  }))
  return { domain, version: context.version, fields,
    formulaFields: context.fields.filter(node => Number(node.field.type) === formulaType(domain)).map(node => ({
      path: node.path, fieldId: node.fieldId, expression: domain === 'datasheet' ? asObject(node.field.attr).expression : asObject(node.field.formula).text,
    })),
    ...(domain !== 'datasheet' && { subtables: context.fields.filter(node => Number(node.field.type) === 20).map(node => ({ path: node.path, fieldId: node.fieldId })) }),
    functions: (nativeOutput(domain, results).functions as string[]).map(name => ({
      name, ...(Object.hasOwn(examples, name) && { example: examples[name] }),
    })),
  }
}
