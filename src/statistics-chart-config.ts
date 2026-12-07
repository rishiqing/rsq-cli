import { asObject, RsqError, type JsonObject } from './core.js'
import { chartPeriods, chartTypesBySource, compileChartFilter, exactChartChoice, statisticsRows, type ChartOptions } from './statistics-chart-options.js'
import { chartMutableFields } from './statistics.js'
import { fingerprint } from './fingerprint.js'

export type CustomChartSource = { kind: 'tasks' | 'datasheet'; dataSource: JsonObject; datasheetId?: string }
const noGroup = new Set(['pie', 'dualAxis', 'number', 'table', 'funnel', 'Indicator', 'radar', 'rank'])
const singleMetric = new Set(['bar', 'hBar', 'line', 'pie', 'funnel', 'scatter', 'Indicator', 'rank'])
const colorByMetric = new Set(['table', 'radar', 'number', 'dualAxis'])
const metricFilter = new Set(['number', 'table', 'dualAxis', 'radar'])
const styles: Record<string, string[]> = {
  bar: ['grouped', 'stacked', 'percentageStacked'], hBar: ['grouped', 'stacked', 'percentageStacked'],
  line: ['line', 'stackedArea'], pie: ['pie', 'ring'], Indicator: ['number', 'yoy', 'mom'], number: ['square', 'circle'],
}
const components: Record<string, string[]> = {
  bar: ['legend', 'axis', 'line'], hBar: ['legend', 'axis', 'line'], line: ['legend', 'axis', 'line'],
  dualAxis: ['legend', 'axis', 'line'], scatter: ['legend', 'axis', 'line'], radar: ['legend', 'axis', 'line'],
  pie: ['legend', 'label'], funnel: ['legend', 'label'],
}
const has = Object.hasOwn
const fail = (message: string): never => { throw new RsqError('INVALID_INPUT', message, 2) }
const metricCapacity = (chartType: string) => singleMetric.has(chartType) ? 1 : chartType === 'dualAxis' ? 2 : chartType === 'number' ? 8 : 20

export function describeCustomChartTypes(types: readonly string[]) {
  return types.map(type => ({
    type, sources: Object.entries(chartTypesBySource).filter(([, types]) => (types as readonly string[]).includes(type)).map(([kind]) => kind),
    grouping: !noGroup.has(type), metricCount: { min: type === 'dualAxis' ? 2 : 1, max: metricCapacity(type) },
    categoryCount: type === 'number' ? 0 : type === 'table' ? 'one-or-more' : type === 'Indicator' ? 'by-style' : 1,
    styles: styles[type] ?? [], components: components[type] ?? [],
  }))
}
function dimension(raw: JsonObject, options: ChartOptions, chartType: string, source: CustomChartSource) {
  const field = exactChartChoice(options.dimensions, raw.field, '分组字段')
  const period = raw.period as keyof typeof chartPeriods | undefined
  if (period !== undefined && !field.time) fail('只有日期字段可以设置时间分组：' + field.name)
  if (period === 'record' && (source.kind !== 'datasheet' || !['line', 'bar'].includes(chartType))) fail('逐条日期分组适用于数据表柱状图和折线图。')
  return { type: field.type, ...(field.fieldId && { fieldId: field.fieldId }),
    ...(period !== undefined && { dateFormat: chartPeriods[period] }),
    ...(period === undefined && field.time && chartType !== 'Indicator' && { dateFormat: chartPeriods.day }) }
}

export function chartConfiguration(chart: JsonObject) {
  return Object.fromEntries(chartMutableFields.filter(key => chart[key] !== undefined).map(key => [key, chart[key]]))
}

export function buildChartConfiguration(spec: JsonObject, before: JsonObject, source: CustomChartSource, options: ChartOptions, target: JsonObject) {
  const previous = chartConfiguration(before), changedKind = previous.creationType != null &&
    previous.creationType !== (source.kind === 'datasheet' ? 'customDatasheet' : 'custom')
  if (changedKind) fail('请新建图表来选择另一类数据源。')
  const previousSources = asObject(previous.dataSource).list
  const previousModule = Array.isArray(previousSources) ? asObject(previousSources[0]).id : undefined
  const sourceModule = asObject((source.dataSource.list as unknown[])[0]).id
  const sourceChanged = source.kind === 'datasheet' && !!before.id && String(previousModule) !== String(sourceModule)
  const chartType = String(spec.chartType ?? previous.chartType ?? 'bar')
  if (!(chartTypesBySource[source.kind] as readonly string[]).includes(chartType)) {
    fail(source.kind === 'datasheet' ? '请选择数据表支持的图型。仅展示汇总值可用指标卡 Indicator。' : '请选择任务统计支持的图型。')
  }
  const typeChanged = !!before.id && chartType !== previous.chartType
  const name = spec.name ?? previous.name
  if (typeof name !== 'string' || !name.trim()) fail('新建图表需要填写名称。')
  const patch: JsonObject = { name, creationType: source.kind === 'datasheet' ? 'customDatasheet' : 'custom',
    dataSource: source.dataSource, chartType }
  for (const key of ['limitCount', 'range', 'yoyType', 'pageSize', 'isSplitMultiValue', 'isCumulative', 'startDate', 'endDate']) {
    if (has(spec, key)) patch[key] = spec[key]
  }

  const style = spec.chartStyle ?? (!typeChanged ? previous.chartStyle : undefined) ?? styles[chartType]?.[0]
  if (style != null && !(styles[chartType] ?? []).includes(String(style))) fail('图表样式与当前图型不匹配。')
  if (style !== undefined || typeChanged) patch.chartStyle = style ?? null
  if (style === 'yoy' || style === 'mom') {
    if (spec.range === undefined && !previous.range) fail('同比和环比指标需要日期范围。')
    if (style === 'yoy' && spec.yoyType === undefined && !previous.yoyType) fail('同比指标需要同比类型。')
  }
  if (!before.id || typeChanged) patch.chartComponentConfig = components[chartType] ?? []
  if (spec.sort !== undefined && !['hBar', 'rank'].includes(chartType) && spec.sort !== 'valueDefault') fail('按统计值排序适用于条形图或排名图。')
  if (spec.sort !== undefined || !before.id || typeChanged) patch.sort = spec.sort ?? (chartType === 'rank' ? 'valueDesc' : 'valueDefault')
  if (chartType === 'rank') {
    patch.isSplitMultiValue = true
    patch.limitCount ??= previous.limitCount ?? 10
  }
  if (!['bar', 'line', 'dualAxis'].includes(chartType)) {
    if (has(spec, 'startDate') || has(spec, 'endDate')) fail('固定日期范围适用于柱状图、折线图和双轴图。')
    if (typeChanged) Object.assign(patch, { startDate: null, endDate: null })
  }
  if (typeChanged && previous.chartType === 'funnel') Object.assign(patch, { sortList: [], isCumulative: false })
  const start = patch.startDate ?? previous.startDate, end = patch.endDate ?? previous.endDate
  if (typeof start === 'string' && typeof end === 'string' && start && end && start > end) fail('图表结束日期不得早于开始日期。')

  const conditionId = (key: string) => (index: number) => 'con' + fingerprint({ ...target, name, key, index }).slice(0, 12)
  const previousDimension = asObject(previous.dimension)
  const categoriesRequired = chartType !== 'number' && (chartType !== 'Indicator' || style !== 'number')
  const categories: unknown[] = spec.categories !== undefined
    ? statisticsRows(spec.categories, '图表类别').map(raw => dimension(raw, options, chartType, source))
    : sourceChanged || typeChanged && !categoriesRequired ? [] : Array.isArray(previousDimension.category) ? previousDimension.category : []
  const group = has(spec, 'group') && spec.group !== null ? dimension(asObject(spec.group), options, chartType, source) :
    has(spec, 'group') || sourceChanged || typeChanged && noGroup.has(chartType) ? null : previousDimension.group ?? null
  if (categoriesRequired && (!categories.length || chartType !== 'table' && categories.length > 1) || !categoriesRequired && categories.length) {
    fail(categoriesRequired ? '请为该图型配置有效类别。' : '此图型使用指标汇总，请将类别设为空数组。')
  }
  if (noGroup.has(chartType) && group != null) fail('当前图型不支持整图分组。')
  if (group != null && categories.some(item => asObject(item).type === asObject(group).type && asObject(item).fieldId === asObject(group).fieldId)) fail('类别和分组不能选择同一字段。')
  if (spec.categories !== undefined || has(spec, 'group') || !before.id || typeChanged || sourceChanged) patch.dimension = { category: categories, group }
  if (source.kind === 'datasheet' && ['bar', 'line'].includes(chartType) && asObject(categories[0]).dateFormat) patch.isAutoFillDate = asObject(categories[0]).dateFormat !== 'record'

  const names = new Map<string, number>()
  const metrics = spec.metrics !== undefined ? statisticsRows(spec.metrics, '图表指标').map((raw, index) => {
    const field = exactChartChoice(options.metrics, raw.field, '统计指标'), aggregation = raw.aggregation ?? field.defaultAggregate
    const label = String(raw.name ?? field.name)
    const duplicates = names.get(label) ?? 0
    names.set(label, duplicates + 1)
    if (aggregation !== undefined && !field.aggregates.includes(String(aggregation))) fail('统计方式不适用于所选指标：' + field.name)
    if (raw.filter !== undefined && !metricFilter.has(chartType)) fail('当前图型请在整张图表设置筛选。')
    return { valueType: field.type, name: duplicates ? label + '（' + duplicates + '）' : label,
      ...(aggregation !== undefined && { calType: aggregation }), ...(field.fieldId && { fieldId: field.fieldId }),
      ...(raw.filter !== undefined && { filter: compileChartFilter(raw.filter, options, source.kind, conditionId('metric' + index)) }),
      ...(colorByMetric.has(chartType) && { color: raw.color ?? index % 20 }) }
  }) : sourceChanged ? [] : Array.isArray(previous.statsValue) ? previous.statsValue : []
  if (metrics.length < (chartType === 'dualAxis' ? 2 : 1) || metrics.length > metricCapacity(chartType)) fail('统计指标数量与图型不匹配。')
  if (spec.metrics !== undefined || !before.id || typeChanged || sourceChanged) patch.statsValue = metrics
  if (has(spec, 'filter') || sourceChanged) patch.filter = compileChartFilter(spec.filter ?? null, options, source.kind, conditionId('chart'))
  return { patch, categories }
}

export function chartFilterForQuery(spec: unknown, options: ChartOptions, source: CustomChartSource, chartId: string) {
  return compileChartFilter(spec, options, source.kind, index => 'con' + fingerprint({ chartId, index }).slice(0, 12))
}

export function chartPosition(charts: JsonObject[]) {
  const bottom = Math.max(0, ...charts.map(chart => {
    const { y, h } = asObject(chart.position)
    if (!Number.isSafeInteger(y) || !Number.isSafeInteger(h) || Number(y) < 0 || Number(h) <= 0) throw new RsqError('CONTEXT_INCOMPLETE', '仪表盘未返回有效图表布局。', 5)
    return Number(y) + Number(h)
  }))
  return { x: 0, y: bottom, w: 6, h: 4 }
}
