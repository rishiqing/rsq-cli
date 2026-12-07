import { asObject, RsqError, type Context, type JsonObject, type Transport } from './core.js'
import { checkBusinessAccess, requirePermission } from './access.js'
import { catalog, runOperation } from './operations.js'
import { companyDirectoryDepartments, companyDirectoryUsers } from './contact.js'
import { requireSession, type Session } from './session.js'
import { prepareStatistics, verifyChartConfiguration } from './statistics.js'
import { withoutStatisticsDetailIds } from './statistics-drilldown.js'
import { validateStatisticsChartWorkflow, type StatisticsChartStep } from './statistics-chart-workflows.js'
import { customChartTypes, exactChartChoice, sheetChartOptions, statisticsChoices, statisticsRows, taskChartOptions, type ChartChoice, type ChartOptions } from './statistics-chart-options.js'
import { buildChartConfiguration, chartConfiguration, chartFilterForQuery, chartPosition, describeCustomChartTypes, type CustomChartSource } from './statistics-chart-config.js'
import type { Workflow } from './workflows.js'

type Call = (step: StatisticsChartStep, args?: JsonObject) => Promise<unknown>
type Module = ChartChoice & { type: string; projectId: string; datasheetId?: string; mainProjectId?: string }
type Scope = { id: string; name: string; collection: boolean; owner: JsonObject; query: JsonObject; authority: JsonObject; taskSources: ChartChoice[]; modules: Module[] }
const has = Object.hasOwn
const same = (left: unknown, right: unknown) => left != null && right != null && String(left) === String(right)
const priority: ChartChoice[] = [{ id: '1', name: '最高' }, { id: '2', name: '较高' }, { id: '3', name: '普通' }, { id: '4', name: '较低' }]
const memberTypes = new Set(['member', 'creator', 'responsibility', 'participant', 'userField', 'auditUser', 'fillUser'])
const valueLookups: Partial<Record<string, StatisticsChartStep>> = { label: 'labels', plan: 'plans', card: 'cards', taskTemplate: 'taskTypes' }

function problem(code: string, message: string, exit = 5): never { throw new RsqError(code, message, exit) }
function readModules(value: unknown, projectId?: string): Module[] {
  return statisticsRows(value, '项目模块').flatMap(row => {
    const choice = statisticsChoices([row])[0]
    if (!choice) return []
    const info = asObject(row.datasheetInfo)
    return [{ ...choice, type: String(row.type), projectId: String(projectId ?? row.kanbanId),
      ...(typeof info.datasheetId === 'string' && { datasheetId: info.datasheetId, mainProjectId: String(info.mainProjectId) }) }]
  })
}
const tablesOf = (modules: Module[]) => modules.filter(module => module.type === 'datasheet' && module.datasheetId && module.mainProjectId === module.projectId)
async function scopeContext(input: JsonObject, call: Call): Promise<Scope> {
  if (input.projectId !== undefined) {
    const id = String(input.projectId), project = asObject(await call('project', { query: { id } }))
    if (!same(project.id, id) || project.coverId !== null) problem('CONTEXT_MISMATCH', '请选择真实普通项目中的新统计。')
    const rights = asObject(project.editControl)
    requirePermission(rights, 'viewStatisticsChart', { message: '当前项目角色没有查看统计图表权限。' })
    const modules = readModules(await call('modules', { query: { kanbanId: id } }), id)
    const choices = modules.filter(module => module.type === 'stats')
    if (input.statisticsModule === undefined && !choices.length) problem('CONTEXT_MISSING', '项目尚无可见的新统计模块。使用 statistics project module enable 或核对项目权限。')
    if (input.statisticsModule === undefined && choices.length > 1) throw new RsqError('AMBIGUOUS_CONTEXT', '请选择当前项目的新统计模块。', 2, { choices })
    const module = input.statisticsModule === undefined ? choices[0] : exactChartChoice(choices, input.statisticsModule, '统计模块')
    return { id, name: String(project.name ?? ''), collection: false, owner: { kanbanChildId: module.id }, query: { projectId: id },
      authority: { viewStatisticsChart: true, manageStatisticsChart: rights.manageStatisticsChart === true, manageStatisticsDashboard: rights.manageStatisticsDashboard === true },
      modules, taskSources: modules.filter(module => module.type === 'task') }
  }
  const id = String(input.projectCollectionId), visible = statisticsChoices(statisticsRows(await call('collections'), '项目集'))
  const collection = exactChartChoice(visible, id, '可见项目集')
  const projects = statisticsChoices(statisticsRows(await call('collectionProjects', { query: { id } }), '项目集成员项目').map(item => ({ id: item.kanbanId, name: item.name })))
  if (new Set(projects.map(project => project.id)).size !== projects.length) problem('CONTEXT_MISMATCH', '当前项目集返回了重复的项目。')
  const modules = readModules(await call('collectionModules', { query: { projectCollectionId: id } }))
    .filter(module => projects.some(project => project.id === module.projectId))
  return { id, name: collection.name, collection: true, owner: { projectCollectionId: id }, query: { projectCollectionId: id },
    authority: {}, modules, taskSources: projects }
}
function dataSourceEntries(choices: ChartChoice[]) {
  return choices.map(({ id, name }) => {
    const number = Number(id)
    if (!Number.isSafeInteger(number) || number < 1 || number > 2147483647) problem('CONTEXT_UNSUPPORTED', '所选来源 ID 超出统计服务可保存的整数范围。')
    return { id: number, name }
  })
}
function chartSource(scope: Scope, raw: unknown, chart: JsonObject): CustomChartSource {
  const current = asObject(chart.dataSource), candidate = asObject(raw)
  if (chart.id && !['custom', 'customDatasheet'].includes(String(chart.creationType))) problem('INVALID_INPUT', '请选择任务或数据表自定义图表。', 2)
  const kind = (candidate.type ?? (chart.creationType === 'customDatasheet' ? 'datasheet' : 'tasks')) as CustomChartSource['kind']
  const collectionSource = scope.collection && kind === 'tasks'
  if (chart.id && (current[collectionSource ? 'projectId' : 'projectCollectionId'] != null
    || (scope.collection && kind === 'datasheet' ? !scope.taskSources.some(project => same(project.id, current.projectId)) :
      !same(current[collectionSource ? 'projectCollectionId' : 'projectId'], scope.id)))) problem('CONTEXT_MISMATCH', '当前图表的实际来源与仪表盘范围不同。')
  if (chart.id && (kind === 'datasheet') !== (chart.creationType === 'customDatasheet')) problem('INVALID_INPUT', '已有图表使用原有数据源类别。新类别可以另建图表。', 2)
  if (chart.id && (typeof current.isAll !== 'boolean' || !Array.isArray(current.list))) problem('CONTEXT_INCOMPLETE', '当前图表缺少完整来源配置。')
  const currentList = Array.isArray(current.list) ? current.list.map(item => asObject(item).id) : []
  if (kind === 'datasheet') {
    const tables = tablesOf(scope.modules), key = candidate.table ?? currentList[0]
    const byTable = tables.filter(item => item.datasheetId === key)
    if (raw === undefined && (current.isAll !== false || currentList.length !== 1)) problem('CONTEXT_MISMATCH', '数据表图表必须对应一个真实来源模块。')
    if (byTable.length > 1) throw new RsqError('AMBIGUOUS_CONTEXT', '同一数据表有多个来源模块，请选择模块 ID。', 2, { choices: byTable })
    const table = byTable[0] ?? exactChartChoice(tables, key, '统计数据表')
    if (raw === undefined && !same(table.projectId, current.projectId)) problem('CONTEXT_MISMATCH', '数据表模块和图表来源项目不一致。')
    return { kind, dataSource: { projectId: table.projectId, type: 'datasheet', isAll: false, list: dataSourceEntries([table]) }, datasheetId: table.datasheetId }
  }
  const all = raw === undefined && chart.id ? current.isAll === true : candidate.modules === undefined
  const requested = raw === undefined ? currentList : Array.isArray(candidate.modules) ? candidate.modules : []
  if (!all && !requested.length) problem('CONTEXT_MISSING', '缺少图表的计划或项目来源。')
  const selected = all ? [] : requested.map(id => exactChartChoice(scope.taskSources, id, scope.collection ? '来源项目' : '来源计划'))
  if (new Set(selected.map(item => item.id)).size !== selected.length) problem('INVALID_INPUT', '同一数据源只能选择一次。', 2)
  return { kind, dataSource: { ...scope.query, type: scope.collection ? 'project' : 'task', isAll: all, list: dataSourceEntries(selected) } }
}

async function loadChartOptions(source: CustomChartSource, scope: Scope, call: Call) {
  if (source.kind === 'datasheet') {
    const path = { datasheetId: source.datasheetId }
    const [dimensions, numeric, filters] = await Promise.all([call('sheetColumns', { path }), call('sheetColumns', { path, query: { valueType: 'Number' } }), call('sheetFilterFields', { path })])
    return sheetChartOptions(dimensions, numeric, filters)
  }
  const query = scope.query
  const [dimensions, metrics, filters] = await Promise.all([call('taskDimensions', { query }), call('taskMetrics', { query }), call('taskFilters', { query })])
  return taskChartOptions({ dimensions, metrics, filters }, { priority, ...(scope.collection && { project: scope.taskSources }) }, scope.collection)
}
async function loadFilterChoices(fields: unknown[], options: ChartOptions, source: CustomChartSource, scope: Scope, call: Call) {
  const targets = [...new Set(fields.map(field => exactChartChoice(options.filters, field, '筛选字段')))]
    .filter(field => field.options === undefined)
  const directoryRequired = targets.some(field => memberTypes.has(field.type) || field.type === 'departmentField' || [17, 18, 19, 20].includes(field.fieldType!))
  const lookup = new Map<StatisticsChartStep, Promise<unknown>>()
  const once = (step: StatisticsChartStep, args: JsonObject) => {
    if (!lookup.has(step)) lookup.set(step, call(step, args))
    return lookup.get(step)!
  }
  const directory = directoryRequired ? once('directory', {}) : undefined
  await Promise.all(targets.map(async field => {
    if (directory && (memberTypes.has(field.type) || [17, 19, 20].includes(field.fieldType!))) field.options = statisticsChoices(companyDirectoryUsers(await directory))
    else if (directory && (field.type === 'departmentField' || field.fieldType === 18)) field.options = statisticsChoices(companyDirectoryDepartments(await directory))
    else if (source.kind === 'tasks' && valueLookups[field.type]) {
      field.options = statisticsChoices(statisticsRows(await once(valueLookups[field.type]!, { query: scope.query }), field.name + '选项'))
    }
  }))
}
function filterSelectors(filter: unknown): unknown[] {
  const conditions = asObject(filter).conditions
  return Array.isArray(conditions) ? conditions.map(asObject).filter(condition => has(condition, 'value')).map(condition => condition.field) : []
}
async function funnelSort(call: Call, source: CustomChartSource, scope: Scope, configuration: JsonObject, patch: JsonObject, category: JsonObject, previous: JsonObject) {
  if (patch.chartType !== 'funnel') {
    if (has(configuration, 'order') || has(configuration, 'isCumulative')) problem('INVALID_INPUT', '类别顺序和累计设置用于漏斗图。', 2)
    return
  }
  if (!patch.dimension && configuration.order === undefined && Array.isArray(previous.sortList)) return
  const value = source.kind === 'datasheet' ? await call('sheetSort', { path: { datasheetId: source.datasheetId }, query: {
    fieldId: category.fieldId, datasheetId: source.datasheetId, ...(typeof category.dateFormat === 'string' && { dateFormat: category.dateFormat }),
    isSplitMultiValue: patch.isSplitMultiValue ?? previous.isSplitMultiValue ?? false,
  } }) : await call('taskSort', { query: { ...scope.query, category: category.type, ...(typeof category.fieldId === 'string' && { fieldId: category.fieldId }) } })
  const raw = Array.isArray(value) ? value : asObject(value).data
  if (!Array.isArray(raw)) problem('CONTEXT_INCOMPLETE', '统计服务未返回漏斗类别。')
  const available = source.kind === 'datasheet' ? raw.map(item => ({ id: item, name: item })) : raw.map(asObject)
  const choices = statisticsChoices(available), specified = Array.isArray(configuration.order) ? configuration.order.map(item => exactChartChoice(choices, item, '漏斗类别')) : []
  if (new Set(specified.map(item => item.id)).size !== specified.length) problem('INVALID_INPUT', '漏斗类别顺序包含重复选项。', 2)
  patch.sortList = [...specified, ...choices.filter(choice => !specified.some(item => item.id === choice.id))]
}
function chartResult(chart: JsonObject, graph: unknown) {
  const data = asObject(graph), values = asObject(data.fields).values
  if (!Array.isArray(data.data) || !Array.isArray(values) || !values.length) {
    problem('CONTEXT_INCOMPLETE', '统计服务未返回可识别的图表指标和结果数据。')
  }
  return { chartId: chart.id, configuration: chartConfiguration(chart), graphData: withoutStatisticsDetailIds(graph) }
}
export async function runStatisticsChart(ctx: Context, flow: Workflow, input: JsonObject, supplied: Session | null, options: { approved?: boolean; transport?: Transport }) {
  validateStatisticsChartWorkflow(flow)
  const action = flow.statisticsChartAction!, session = requireSession(supplied), completedSteps: string[] = []
  const resources: JsonObject = { ...(input.projectId !== undefined && { projectId: input.projectId }), ...(input.projectCollectionId !== undefined && { projectCollectionId: input.projectCollectionId }) }
  let failedStep = 'scope', writeStep: 'create' | 'update' | undefined
  const call: Call = async (id, args = {}) => {
    failedStep = id
    const step = flow.steps.find(item => item.id === id)!
    const operation = catalog.operations.find(item => item.id === step.operationId)!
    // The statistics data-table entry authenticates both native components.
    const transport = id === 'sheetFilterFields' ? { ...operation, auth: 'both' as const } : operation
    try {
      const result = await runOperation(ctx, transport, args, session, { approved: options.approved, transport: options.transport })
      if (!completedSteps.includes(id)) completedSteps.push(id)
      return result
    } catch (error) {
      failedStep = id
      throw error
    }
  }
  const output = (result: JsonObject) => ({ command: flow.command, completedSteps, resources, result })
  try {
    const scope = await scopeContext(input, call)
    if (action === 'configure' && !scope.collection) requirePermission(scope.authority, 'manageStatisticsChart', { message: '当前项目角色没有管理统计图表权限。' })
    if (input.chart !== undefined && input.dashboard === undefined) problem('INVALID_INPUT', '请选择图表所属的仪表盘。', 2)
    const dashboards = statisticsRows(await call('dashboards', { query: scope.owner }), '仪表盘')
    const dashboard = input.dashboard === undefined ? undefined : exactChartChoice(statisticsChoices(dashboards), input.dashboard, '仪表盘')
    const charts = dashboard ? statisticsRows(await call('charts', { query: { dashboardId: dashboard.id } }), '仪表盘图表') : []
    if (dashboard) resources.dashboardId = dashboard.id
    const chosen = input.chart === undefined ? undefined : exactChartChoice(statisticsChoices(charts), input.chart, '图表')
    const before = chosen ? asObject(await call('chart', { query: { id: chosen.id } })) : {}
    if (chosen && before.id !== chosen.id) problem('CONTEXT_MISMATCH', '图表详情与当前仪表盘目标不一致。')
    if (chosen) resources.chartId = chosen.id
    const configuration = asObject(input.configuration), explicit = action === 'configure' ? configuration.source : input.source
    if (action === 'configure' && !chosen && explicit === undefined) problem('INVALID_INPUT', '新建自定义图表需要选择任务或数据表来源。', 2)
    const source = chosen || explicit !== undefined ? chartSource(scope, explicit, before) : undefined
    if (source?.datasheetId) {
      await checkBusinessAccess(ctx, { features: ['PLAN_DATASHEET'] }, session, options.transport)
      resources.datasheetId = source.datasheetId
    }
    if (!source && input.optionField !== undefined) problem('INVALID_INPUT', '查找筛选选项前需要选择图表或数据源。', 2)
    if (action === 'query' && !has(input, 'filter')) return output({ ...chartResult(before, before.graphData), temporaryFilter: false })
    const fields = source ? await loadChartOptions(source, scope, call) : undefined
    const filters = [input.filter, configuration.filter, ...(Array.isArray(configuration.metrics) ? configuration.metrics.map(metric => asObject(metric).filter) : [])]
    if (fields && source) await loadFilterChoices(input.optionField !== undefined ? [input.optionField] : filters.flatMap(filterSelectors), fields, source, scope, call)
    if (action === 'context') return output({
      scope: { id: scope.id, name: scope.name, type: scope.collection ? 'projectCollection' : 'project', permissions: scope.authority },
      dashboardScope: scope.owner, dashboards: statisticsChoices(dashboards), charts: statisticsChoices(charts),
      sources: { tasks: scope.taskSources.map(({ id, name }) => ({ id, name })), datasheets: tablesOf(scope.modules) },
      chartTypes: describeCustomChartTypes(customChartTypes), ...(fields && { options: fields }),
      ...(chosen && { configuration: chartConfiguration(before) }),
    })
    if (!source || !fields) return problem('CONTEXT_MISSING', '缺少完整的自定义图表来源与字段上下文。')
    if (action === 'query') {
      const body = { ...chartConfiguration(before), dataSource: source.dataSource, filter: chartFilterForQuery(input.filter, fields, source, chosen!.id) }
      for (const [key, value] of Object.entries(body)) if (value === null && !['filter', 'chartStyle', 'dimension', 'startDate', 'endDate', 'chartComponentConfig'].includes(key)) delete (body as JsonObject)[key]
      const result = asObject(await call('query', { body }))
      return output({ ...chartResult({ ...before, filter: body.filter }, result.graphData), temporaryFilter: true })
    }
    const { patch, categories } = buildChartConfiguration(configuration, before, source, fields, resources)
    await funnelSort(call, source, scope, configuration, patch, asObject(categories[0]), before)
    const state: JsonObject = { before }
    const args = chosen ? prepareStatistics('statistics-chart-update', { id: chosen.id, patch }, state, session)
      : prepareStatistics('statistics-chart-create', { ...patch, dashboardId: dashboard!.id, position: chartPosition(charts) }, state, session)
    writeStep = chosen ? 'update' : 'create'
    const saved = asObject(await call(writeStep, args)), chartId = chosen?.id ?? saved.id
    if (typeof chartId !== 'string' || !chartId) problem('BUSINESS_ASSERTION_FAILED', '提交响应没有返回图表 ID。请先查仪表盘图表列表。')
    resources.chartId = chartId
    const current = asObject(await call('readback', { query: { id: chartId } }))
    if (current.id !== chartId) problem('BUSINESS_ASSERTION_FAILED', '已保存图表读回的身份不同。')
    const expected = chosen ? asObject(asObject(state.prepared).expected) : patch
    const expectedSource = asObject(expected.dataSource)
    // The chart service expands all-source selections and returns "task" for
    // both task and sheet charts. Compare the saved owner and resource IDs.
    const { type: _type, list: _list, ...scopeFields } = expectedSource
    verifyChartConfiguration(current, { ...expected, dataSource: {
      ...scopeFields, ...(expectedSource.isAll === false && { list: statisticsRows(_list, '图表来源').map(({ id }) => ({ id })) }),
    } })
    return output({ mode: chosen ? 'updated' : 'created', ...chartResult(current, current.graphData), configurationVerified: true })
  } catch (error) {
    if (!(error instanceof RsqError)) throw error
    const committed = writeStep !== undefined && completedSteps.includes(writeStep)
    const uncertain = writeStep !== undefined && failedStep === writeStep && (['NETWORK_ERROR', 'TIMEOUT', 'UNEXPECTED_RESPONSE', 'RESPONSE_SCHEMA_MISMATCH'].includes(error.code)
      || Number(error.details?.httpStatus) >= 500)
    throw new RsqError(error.code, error.message, error.exit, {
      ...error.details, command: flow.command, failedStep, completedSteps, resources,
      ...(writeStep && { writeOutcome: committed ? 'check-completed-steps' : uncertain ? 'unknown' : 'rejected', retry: 'manual-after-readback', automaticRollback: false }),
    })
  }
}
