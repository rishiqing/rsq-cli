import { RsqError } from './core.js'
import type { FormulaDomain } from './formula-expression.js'
import type { Schema } from './operations.js'
import type { Workflow } from './workflows.js'

export type FormulaAction = 'context' | 'preview' | 'configure'
const kinds = {
  workflow: { prefix: 'workflow form', base: 'workflow form field configure', ids: ['applicationId', 'formId'], read: ['source', 'forms', 'original', 'dependencies'],
    related: ['workflow configuration inspect', 'workflow form describe', 'workflow instance inspect'], label: '流程表单' },
  task: { prefix: 'task template', base: 'task template field configure', ids: ['projectId', 'templateId'], read: ['project', 'company', 'available', 'original'],
    related: ['task template list', 'task template inspect', 'task field inspect'], label: '任务类型' },
  datasheet: { prefix: 'datasheet', base: 'datasheet field configure', ids: ['projectId', 'datasheetId'], read: ['targetIdentity', 'targetProject', 'targetModules', 'context'],
    related: ['project module catalogue', 'datasheet describe', 'datasheet record get'], label: '数据表' },
} as const

const selector: Schema = { type: 'string', minLength: 1, maxLength: 350 }
const scalar: Schema = { type: ['string', 'number', 'boolean', 'null'] }
const list: Schema = { type: 'array', maxItems: 1000, items: scalar }
const expected: Schema = { anyOf: [scalar, list, { type: 'object', additionalProperties: false, required: ['min', 'max'], properties: {
  min: { type: 'number' }, max: { type: 'number' },
}, description: '时间或随机函数的允许结果区间，包含边界。' }] }
const datasheetRecord: Schema = { type: 'object', additionalProperties: false, description: '可选的合成记录元数据，供记录 ID、创建时间和字段更新时间函数求值。',
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 100 },
    createdAt: { type: 'integer' },
    modifiedAt: { type: 'object', maxProperties: 100, additionalProperties: { type: 'integer' } },
  } }
function caseSchema(domain: FormulaDomain): Schema { return {
  type: 'array', minItems: 1, maxItems: 30, description: '代表性输入与预期结果，字段键必须与表达式内的引用一致。[] 表示空列表，null 表示空单元格。零、空白与有值应按需求分别提供。',
  items: { type: 'object', additionalProperties: false, required: ['values', 'expected'], properties: {
    name: { type: 'string', maxLength: 100 }, expected,
    values: { type: 'object', maxProperties: 100, additionalProperties: { anyOf: [scalar, list] } },
    ...(domain === 'datasheet' && { record: datasheetRecord }),
  } },
} }
function targetSchema(domain: FormulaDomain): Schema {
  const edit = { type: 'object', additionalProperties: false, required: ['field'], properties: {
    field: { ...selector, description: '现有公式字段 ID 或唯一名称、完整路径。' },
  } }
  const add = { type: 'object', additionalProperties: false, required: ['name'], properties: {
    name: { type: 'string', minLength: 1, maxLength: 100, description: '新公式字段名称。' },
    ...(domain !== 'datasheet' && { parent: { ...selector, description: '在子表中新建公式列时提供子表字段 ID 或名称。' } }),
  } }
  return { type: 'object', oneOf: [edit, add], description: '选择已有公式字段，或指定新公式字段名称。' }
}

function example(domain: FormulaDomain) {
  if (domain === 'workflow') return { applicationId: '123', formId: '456', target: { field: '合计' },
    expression: 'SUM(IF(ISBLANK({{明细/金额}}), 0, {{明细/金额}}))',
    cases: [{ name: '无明细', values: { '明细/金额': [] }, expected: 0 }, { name: '两行', values: { '明细/金额': [3, 7] }, expected: 10 }] }
  if (domain === 'task') return { projectId: '123', templateId: '456', target: { name: '进度状态' },
    expression: 'IF({{系统/进度}} >= 80, "接近完成", "进行中")',
    cases: [{ values: { '系统/进度': 85 }, expected: '接近完成' }, { values: { '系统/进度': 60 }, expected: '进行中' }] }
  return { projectId: '123', datasheetId: 'dstExample', target: { name: '应付金额' },
    expression: 'ROUND({{数量}} * {{单价}}, 2)',
    cases: [{ values: { 数量: 2, 单价: 35.25 }, expected: 70.5 }, { values: { 数量: 0, 单价: 35.25 }, expected: 0 }] }
}

export function formulaWorkflows(definitions: Workflow[]): Workflow[] {
  return (Object.keys(kinds) as FormulaDomain[]).flatMap(domain => {
    const spec = kinds[domain], base = definitions.find(flow => flow.command === spec.base)
    if (!base) throw new RsqError('INVALID_CONTRACT', '缺少公式字段写入依赖。', 6, { command: spec.base })
    const readSteps = spec.read.map(id => base.steps.find(step => step.id === id)!)
    if (domain === 'workflow') readSteps.splice(3, 0, {
      id: 'formulaSteps', operationId: 'rsq.fef70e5a849d', input: { query: { applicationId: { $input: '/applicationId' } } },
      description: '按流程定义发现可用于公式引用的步骤和表单。',
    })
    const commit = base.steps.at(-2)!, verify = base.steps.at(-1)!
    const native = { id: 'nativeFormula', operationId: 'rsq.formula-native-' + domain, input: {},
      description: '从原引擎获取函数目录，并按实际计算语义验证提供的样例。', prepare: 'formula-evaluate' }
    const fresh = domain === 'datasheet' ? [] : [{ id: 'freshFormulaDefinition', operationId: verify.operationId,
      input: verify.input, description: '写入前再次确认原公式及字段定义版本。' }]
    const prefix = spec.prefix + ' formula'
    const resourceProperties = Object.fromEntries(spec.ids.map(id => [id, base.inputSchema.properties![id]!]))
    const descriptions = {
      context: '发现可引用字段、公式目标、子表和该模块原引擎注册的函数。读取业务上下文可能更新使用偏好。',
      preview: '绑定真实字段，由该模块原引擎验证全部样例，返回可用于保存的 planVersion。读取业务上下文可能更新使用偏好。',
      configure: '重新绑定字段并验证样例，保存原生公式后独立读回字段定义。修改可能影响使用此配置的业务记录，需要 --yes。',
    }
    return (['context', 'preview', 'configure'] as const).map<Workflow>(action => {
      const command = prefix + ' ' + action
      const fields: NonNullable<Schema['properties']> = { ...resourceProperties, target: targetSchema(domain) }
      if (action !== 'context') Object.assign(fields, {
        expression: { type: 'string', minLength: 1, maxLength: 4096, description: '支持算术、比较、括号和当前业务函数；使用 {{字段}} 引用，子表列为 {{子表/列}}，流程其他步骤为 {{步骤/字段}}。' },
        cases: caseSchema(domain),
        precision: { type: 'integer', minimum: 0, maximum: 10, description: domain === 'datasheet' ? '数据表显示的小数位数。若需舍入实际结果，请在表达式使用 ROUND 等原生函数。' : '可选的结果小数位数。省略时沿用当前字段的显示设置。' },
        expectedPlan: { type: 'string', pattern: '^[a-f0-9]{64}$', description: '可选，传入对应 preview 返回的 planVersion，在上下文变化时停止配置。' },
      })
      return {
        id: 'closure.' + command.replaceAll(' ', '.'), command, description: spec.label + '公式。' + descriptions[action],
        effect: action === 'configure' ? 'destructive' : 'write', methods: base.methods,
        formula: { domain, action }, capabilities: base.capabilities,
        inputSchema: { type: 'object', additionalProperties: false, properties: fields,
          required: [...spec.ids, ...(action !== 'context' ? ['target', 'expression', 'cases'] : [])] },
        parameters: Object.entries(fields).map(([name, schema]) => ({ option: name.replace(/[A-Z]/g, char => '-' + char.toLowerCase()), name, schema })),
        steps: action === 'configure' ? [...readSteps, native, ...fresh, { ...commit, description: '保存刚通过原引擎校验的字段配置。', prepare: 'formula-configure' }, verify] : [...readSteps, native],
        output: {},
        examples: [action === 'context' ? 'rsq ' + command + ' ' + spec.ids.map(id => '--' + id.replace(/[A-Z]/g, char => '-' + char.toLowerCase()) + ' ' + String(example(domain)[id as keyof ReturnType<typeof example>])).join(' ') :
          'printf \'%s\\n\' \'' + JSON.stringify(example(domain)) + '\' | rsq ' + command + ' --input -' + (action === 'configure' ? ' --yes' : '')],
        relatedCommands: [...spec.related, ...(['context', 'preview', 'configure'].filter(name => name !== action).map(name => prefix + ' ' + name))],
      }
    })
  })
}

export function formulaSchema(flow: Workflow) {
  if (!flow.formula) return undefined
  return { ...flow.formula, operators: ['+', '-', '*', '/', '=', '!=', '>', '>=', '<', '<=', '&&', '||', '!'],
    functions: { source: 'native-engine', discover: flow.command.replace(/ (preview|configure)$/, ' context'), includesExamples: true },
    sampleVerification: 'native-engine', resultVerification: 'independent-definition-readback',
    references: '使用 context 的 path 或唯一 ID；路径中的斜杠使用 ~1，波浪符使用 ~0。' }
}
