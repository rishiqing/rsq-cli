import { RsqError } from './core.js'
import { catalog, type Schema } from './operations.js'
import { aggregates, chartPeriods, chartTypesBySource, customChartTypes } from './statistics-chart-options.js'
import type { Workflow } from './workflows.js'

export type StatisticsChartAction = 'context' | 'configure' | 'query'
const routes = {
  project: ['rsq.87743b1e7fd8', '读取项目及统计权限'],
  modules: ['rsq.0049502086e1', '发现项目新统计模块与可用来源'],
  collections: ['rsq.f8295a4856c6', '核对可见项目集'],
  collectionProjects: ['rsq.710a9c5c2216', '发现项目集可用项目'],
  collectionModules: ['rsq.a087c097d817', '发现项目集中的数据表模块'],
  dashboards: ['rsq.8aa63553ff72', '发现同范围仪表盘，项目集初次读取可能初始化默认仪表盘'],
  charts: ['rsq.a6c0168189a9', '获取仪表盘图表及布局'],
  chart: ['rsq.28d71cc128c7', '读取当前图表完整配置和统计数据'],
  taskDimensions: ['rsq.391ffa705b90', '读取任务分组字段'],
  taskMetrics: ['rsq.e20414eeb2be', '读取任务可统计字段'],
  taskFilters: ['rsq.85863450b438', '读取任务筛选字段及部分选项'],
  labels: ['rsq.7ea056ca6ec0', '发现标签选项'],
  plans: ['rsq.3f1ab2a3491c', '发现计划选项'],
  cards: ['rsq.6b6a90fe31d5', '发现卡片选项'],
  taskTypes: ['rsq.4e40764c97da', '发现任务类型选项'],
  directory: ['rsq.8bc0510d9830', '按需发现成员和部门'],
  sheetColumns: ['rsq.057d3f769627', '读取数据表可用维度、数值字段'],
  sheetFilterFields: ['rsq.114540ff8990', '读取当前数据表可见筛选字段及操作符'],
  taskSort: ['rsq.41deb95e43d2', '读取任务漏斗类别顺序'],
  sheetSort: ['rsq.4df104eda21f', '读取数据表漏斗类别值顺序'],
  create: ['rsq.ad73f6bcfdc7', '在指定仪表盘新建图表'],
  update: ['rsq.9ca3fc3601da', '提交图表配置变更'],
  readback: ['rsq.28d71cc128c7', '重新读取配置及统计数据并核对'],
  query: ['rsq.cd13c4cc324d', '使用选定筛选读取统计数据'],
} as const
export type StatisticsChartStep = keyof typeof routes
const contextSteps: StatisticsChartStep[] = ['project', 'modules', 'collections', 'collectionProjects', 'collectionModules',
  'dashboards', 'charts', 'chart', 'taskDimensions', 'taskMetrics', 'taskFilters', 'labels', 'plans', 'cards', 'taskTypes', 'directory',
  'sheetColumns', 'sheetFilterFields']
function steps(action: StatisticsChartAction) {
  const actionSteps: StatisticsChartStep[] = action === 'configure' ? ['taskSort', 'sheetSort', 'create', 'update', 'readback'] : action === 'query' ? ['query'] : []
  return [...contextSteps, ...actionSteps].map(id => ({ id, operationId: routes[id][0], description: routes[id][1], input: {} }))
}

const text: Schema = { type: 'string', minLength: 1, maxLength: 200 }
const identifier: Schema = { type: 'string', pattern: '^[1-9][0-9]*$' }
const date: Schema = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
const source: Schema = { oneOf: [
  { type: 'object', additionalProperties: false, required: ['type'], properties: {
    type: { const: 'tasks', type: 'string' }, modules: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: text,
      description: '普通项目选择计划，项目集选择项目。省略表示当前范围全部。名称或 ID 从 chart context 获取。' },
  } },
  { type: 'object', additionalProperties: false, required: ['type', 'table'], properties: {
    type: { const: 'datasheet', type: 'string' }, table: { ...text, description: '当前范围中的数据表模块名称、模块 ID 或数据表 ID。' },
  } },
] }
const scalar: Schema = { type: ['string', 'number', 'boolean'] }
const filter: Schema = { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['conditions'],
  properties: {
    match: { type: 'string', enum: ['all', 'any'], description: 'all 表示同时满足，any 表示满足任意条件。' },
    conditions: { type: 'array', maxItems: 200, items: { type: 'object', additionalProperties: false, required: ['field', 'operator'],
      properties: {
        field: { ...text, description: '从 chart context 的 filters 选字段名称或 ID。' },
        operator: { ...text, description: '使用该字段返回的 operators。空值、完成状态等操作仅提供操作符。' },
        value: { anyOf: [scalar, { type: 'array', minItems: 1, maxItems: 200, items: scalar }],
          description: '条件值支持选项名称或 ID。日期支持 thisMonth 等相对周期、YYYY-MM-DD 日期或两项日期区间。' },
        valueField: { ...text, description: '数据表仅在需要比较另一同类型列时使用。' },
      },
    } },
  },
}] }
const dimension: Schema = { type: 'object', additionalProperties: false, required: ['field'], properties: {
  field: { ...text, description: '从 dimensions 选名称或 ID。' },
  period: { type: 'string', enum: Object.keys(chartPeriods), description: '日期分组精度，record 用于数据表柱状图和折线图逐条显示。' },
} }
const config: Schema = { type: 'object', additionalProperties: false, minProperties: 1, properties: {
  name: text, source, chartType: { type: 'string', enum: [...customChartTypes] },
  chartStyle: { type: 'string', enum: ['grouped', 'stacked', 'stackedArea', 'percentageStacked', 'line', 'pie', 'ring', 'number', 'yoy', 'mom', 'square', 'circle'] },
  categories: { type: 'array', maxItems: 20, items: dimension, description: '图表类别。数字卡没有类别。' },
  group: { anyOf: [dimension, { type: 'null' }] },
  metrics: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['field'],
    properties: {
      field: { ...text, description: '从 metrics 选择指标名称或 ID。' },
      aggregation: { type: 'string', enum: [...aggregates], description: '选用该指标的 aggregates，省略时用该字段默认口径。' },
      name: text, filter, color: { type: 'integer', minimum: 0, maximum: 19 },
    },
  } },
  filter,
  sort: { type: 'string', enum: ['valueDefault', 'valueAsc', 'valueDesc'] },
  order: { type: 'array', items: text, minItems: 1, maxItems: 100, uniqueItems: true, description: '漏斗图类别顺序，使用实际类别的名称或 ID。' },
  isCumulative: { type: 'boolean' },
  isSplitMultiValue: { type: 'boolean' },
  pageSize: { type: 'integer', minimum: 1, maximum: 200 },
  limitCount: { type: 'integer', minimum: 1, maximum: 100 },
  startDate: date, endDate: date,
  range: { type: 'string', enum: ['today', 'thisWeek', 'thisMonth', 'thisQuarter', 'thisYear', 'yesterday', 'previousWeek', 'previousMonth', 'previousQuarter', 'previousYear'] },
  yoyType: { type: 'string', enum: ['week', 'month', 'year'] },
}, allOf: Object.entries(chartTypesBySource).map(([type, types]) => ({
  if: { required: ['source'], properties: { source: { properties: { type: { const: type } } } } },
  then: { properties: { chartType: { enum: [...types] } } },
})) }
const definitions = {
  context: '发现项目或项目集的仪表盘、图表、可用数据源，以及所选来源的维度、指标和筛选字段。',
  configure: '使用可见字段和筛选选项创建或编辑自定义图表，保存后核对配置并读取统计数据。省略 chart 时在指定仪表盘中新建。',
  query: '读取已保存的自定义图表统计数据。传 filter 时仅按本次条件查询；null 清空本次条件。',
} as const
const prefix = 'statistics project chart '

function example(action: StatisticsChartAction) {
  const selectors = { projectId: '123', dashboard: '交付统计' }
  if (action === 'context') return { projectId: selectors.projectId, source: { type: 'datasheet', table: '交付台账' } }
  if (action === 'query') return { ...selectors, chart: '任务量', filter: { match: 'all', conditions: [{ field: '优先级', operator: 'contains', value: '较高' }] } }
  return { ...selectors, configuration: { name: '按执行人统计任务数', source: { type: 'tasks' }, chartType: 'bar',
    categories: [{ field: '执行人' }], metrics: [{ field: '任务数' }],
    filter: { match: 'all', conditions: [{ field: '优先级', operator: 'contains', value: ['最高', '较高'] }] } } }
}
function chartResultSchema(action: StatisticsChartAction): Schema {
  if (action === 'context') return {
    type: 'object', required: ['scope', 'dashboardScope', 'dashboards', 'charts', 'sources', 'chartTypes'],
    properties: {
      scope: { type: 'object', description: '统计归属与可确认的项目角色权限。' },
      dashboardScope: { type: 'object', description: '仪表盘创建使用的 kanbanChildId 或 projectCollectionId。' },
      dashboards: { type: 'array', items: { type: 'object' }, description: '当前范围可见的仪表盘名称与 ID。' },
      charts: { type: 'array', items: { type: 'object' }, description: '所选仪表盘的图表名称与 ID。' },
      sources: { type: 'object', description: '可选择的计划、项目和数据表。' },
      chartTypes: { type: 'array', items: { type: 'object' }, description: '各来源支持的图型、类别、指标数量和样式。' },
      options: { type: 'object', description: '所选来源的 dimensions、metrics、filters，可按名称或 ID 选择。' },
      configuration: { type: 'object', description: '已选择图表的原生保存配置。' },
    },
  }
  return {
    type: 'object', required: ['chartId', 'configuration', 'graphData', ...(action === 'configure' ? ['configurationVerified', 'mode'] : ['temporaryFilter'])],
    properties: {
      chartId: { type: 'string' }, configuration: { type: 'object', description: '本次使用的图表配置。' },
      graphData: { type: 'object', description: '统计服务返回的列定义、指标和结果。已保存图表的业务明细通过 drilldown discover 获取。' },
      ...(action === 'configure' ? { configurationVerified: { const: true }, mode: { enum: ['created', 'updated'] } } : { temporaryFilter: { type: 'boolean' } }),
    },
  }
}
export function statisticsChartWorkflows(base: Workflow[]): Workflow[] {
  const methods = base.find(flow => flow.command === prefix + 'create')?.methods
  if (!methods) throw new RsqError('INVALID_CONTRACT', '缺少图表创建契约。', 6)
  return (Object.keys(definitions) as StatisticsChartAction[]).map(action => {
    const properties: NonNullable<Schema['properties']> = {
      projectId: identifier, projectCollectionId: identifier,
      statisticsModule: { ...text, description: '项目统计模块名称或 ID。当前项目有唯一可见的新统计模块时自动选择。' },
      dashboard: { ...text, description: '同一范围内的仪表盘名称或 ID。' },
      chart: { ...text, description: '所选仪表盘中的图表名称或 ID。' },
      ...(action === 'context' && { source, optionField: { ...text, description: '按需读取一个筛选字段的可选值。' } }),
      ...(action === 'configure' && { configuration: config }),
      ...(action === 'query' && { filter }),
    }
    const required = action === 'configure' ? ['dashboard', 'configuration'] : action === 'query' ? ['dashboard', 'chart'] : []
    const command = prefix + action
    return {
      id: 'closure.statistics.project.chart.' + action, command, description: definitions[action], effect: 'write', methods,
      executor: 'statistics-chart', statisticsChartAction: action,
      steps: steps(action), inputSchema: { type: 'object', additionalProperties: false, properties, required,
        oneOf: [
          { required: ['projectId'], not: { required: ['projectCollectionId'] } },
          { required: ['projectCollectionId'], not: { anyOf: [{ required: ['projectId'] }, { required: ['statisticsModule'] }] } },
        ],
        ...(action === 'configure' && {
          if: { not: { required: ['chart'] } },
          then: { properties: { configuration: { required: ['name', 'source', 'metrics'] } } },
        }),
        ...(action === 'context' && { if: { required: ['chart'] }, then: { required: ['dashboard'] } }),
      },
      parameters: Object.entries(properties).map(([name, schema]) => ({ option: name.replace(/[A-Z]/g, char => '-' + char.toLowerCase()), name, schema })),
      capabilities: ['project-statistics/charts'], output: {}, resultSchema: chartResultSchema(action),
      examples: ["printf '%s\\n' '" + JSON.stringify(example(action)) + "' | rsq " + command + ' --input -'],
      relatedCommands: ['statistics project chart context', 'statistics project dashboard create', 'statistics project chart configure',
        'statistics project chart query', 'statistics project chart delete', 'statistics project drilldown discover'].filter(name => name !== command),
    }
  })
}

export function validateStatisticsChartWorkflow(flow: Workflow) {
  const action = flow.statisticsChartAction
  if (!action || !Object.hasOwn(definitions, action) || flow.command !== prefix + action || flow.effect !== 'write' ||
    JSON.stringify(flow.steps) !== JSON.stringify(steps(action)) ||
    flow.steps.some(step => !catalog.operations.some(op => op.id === step.operationId && op.review === 'reviewed'))) {
    throw new RsqError('INVALID_CONTRACT', '自定义图表业务步骤与已核对的统计接口不一致。', 6)
  }
}
