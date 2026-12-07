import { asObject, RsqError, type JsonObject } from './core.js'

export const chartTypesBySource = {
  tasks: ['bar', 'hBar', 'line', 'pie', 'table', 'number', 'funnel', 'dualAxis'],
  datasheet: ['bar', 'hBar', 'line', 'pie', 'scatter', 'radar', 'funnel', 'dualAxis', 'Indicator', 'rank'],
} as const
export const customChartTypes = [...new Set([...chartTypesBySource.tasks, ...chartTypesBySource.datasheet])]
export const chartPeriods = { year: 'yyyy', month: 'yyyy-MM', week: 'yyyy-ww', day: 'yyyy-MM-dd', record: 'record' } as const
export const aggregates = ['count', 'sum', 'avg', 'min', 'max', 'percent'] as const
const numericAggregates = ['sum', 'avg', 'min', 'max']
const datePeriods = ['today', 'tomorrow', 'yesterday', 'thisWeek', 'previousWeek', 'thisMonth', 'previousMonth', 'thisYear',
  'theLastWeek', 'theNextWeek', 'theLastMonth', 'theNextMonth'] as const
const equality = ['is', 'isNot'], contains = ['contains', 'doesNotContain'], empty = ['isEmpty', 'isNotEmpty']
const comparisons = [...equality, 'isGreater', 'isGreaterEqual', 'isLess', 'isLessEqual']
const taskStates = ['todo', 'isDone', 'isClose', 'notAssign', 'unStart', 'inProgress', 'delay', 'reviewing', 'finished', 'closed', 'isDelay', 'isNotDelay', 'doesNotContainSub', 'onlySub']
const noValue = new Set([...empty, ...taskStates, 'isRepeat'])

export type ChartChoice = { id: string; name: string }
export type ChartField = { id: string; name: string; type: string; fieldId?: string; group?: string; time?: boolean; fieldType?: number }
export type ChartMetric = ChartField & { aggregates: string[]; defaultAggregate?: string }
type FilterKind = 'state' | 'number' | 'hours' | 'text' | 'choice' | 'date' | 'sheet'
export type ChartFilter = ChartField & { kind: FilterKind; operators: string[]; options?: ChartChoice[]; sheetValueType?: string }
export type ChartOptions = { dimensions: ChartField[]; metrics: ChartMetric[]; filters: ChartFilter[] }
const has = Object.hasOwn

export function statisticsRows(value: unknown, label: string): JsonObject[] {
  if (!Array.isArray(value)) throw new RsqError('CONTEXT_INCOMPLETE', '统计服务未返回' + label + '列表。', 5)
  return value.map(asObject)
}
export function exactChartChoice<T extends { id: string; name: string }>(items: T[], selector: unknown, label: string): T {
  const key = String(selector), byId = items.filter(item => item.id === key)
  const selected = byId.length ? byId : items.filter(item => item.name === key)
  if (selected.length !== 1) throw new RsqError(selected.length ? 'AMBIGUOUS_CONTEXT' : 'CONTEXT_NOT_FOUND',
    label + '无法唯一定位：' + key, 2, { ...(selected.length && { choices: selected.map(({ id, name }) => ({ id, name })) }) })
  return selected[0]
}
export function statisticsChoices(items: JsonObject[]): ChartChoice[] {
  return items.flatMap(item => {
    const id = item.id ?? item.userId ?? item.kanbanId ?? item.value
    const name = item.name ?? item.showName ?? item.text ?? item.label
    return (typeof id === 'string' && !!id || typeof id === 'number' && Number.isSafeInteger(id)) && typeof name === 'string' && name
      ? [{ id: String(id), name }] : []
  })
}
const taskCategoryLabels = {
  project: '所属项目', plan: '所属计划', card: '所属卡片', label: '标签', priority: '优先级',
  completedStatus: '完成状态', delayStatus: '延期状态', executedStatus: '执行状态',
  member: '执行人', creator: '创建人', responsibility: '负责人', participant: '参与人',
  completedDate: '完成时间', dateCreated: '创建时间', startDate: '开始时间', endDate: '结束时间',
}
const taskMetricLabels = { taskNum: '任务数', likeNum: '点赞数', delayTime: '延期时长',
  completedTime: '完成时长', completedPercent: '完成率', delayPercent: '延期率', progress: '进度' }
const timedFields = new Set(['completedDate', 'dateCreated', 'startDate', 'endDate', 'dateField', 'fillDate'])
const statusOperators: Record<string, string[]> = {
  completedStatus: ['todo', 'isDone', 'isClose'],
  taskStatus: ['notAssign', 'unStart', 'inProgress', 'delay', 'reviewing', 'finished', 'closed'],
  delayStatus: ['isDelay', 'isNotDelay'],
  subTask: ['doesNotContainSub', 'onlySub'],
}
const taskFilterLabels: Record<string, string> = {
  ...taskCategoryLabels, taskName: '任务名称', subTask: '子任务情况', taskDate: '任务日期', taskStatus: '任务状态',
  progress: '进度', likeNum: '点赞数', completedTime: '完成时长', delayTime: '延期时长', taskTemplate: '任务类型',
}
const excludedTaskFilters = new Set(['executedStatus', 'startDate', 'endDate'])
const choiceTypes = new Set(['label', 'priority', 'member', 'creator', 'responsibility', 'participant', 'plan', 'card', 'project',
  'taskTemplate', 'selectorField', 'menuField', 'userField', 'auditUser', 'fillUser', 'departmentField'])
const selectContainsOnly = new Set(['plan', 'card', 'project', 'priority', 'taskTemplate'])
const selectWithEmpty = new Set(['selectorField', 'menuField', 'userField', 'auditUser', 'fillUser', 'departmentField'])
function taskFilter(field: ChartField, options?: ChartChoice[]): ChartFilter {
  const { type } = field
  const out = (kind: FilterKind, operators: string[]): ChartFilter => ({ ...field, kind, operators, ...(options !== undefined && { options }) })
  if (has(statusOperators, type)) return out('state', statusOperators[type])
  if (type === 'taskName') return out('text', contains)
  if (choiceTypes.has(type)) return out('choice', selectContainsOnly.has(type) ? contains :
    selectWithEmpty.has(type) ? [...contains, ...empty] : [...equality, ...contains, ...(type === 'creator' ? [] : empty)])
  if (timedFields.has(type) || type === 'taskDate') return out('date', type === 'dateCreated' ? comparisons : [...comparisons, ...empty])
  return out(type === 'delayTime' || type === 'completedTime' ? 'hours' : 'number',
    type === 'progress' || type === 'likeNum' ? comparisons : [...comparisons, ...empty])
}
function taskField(row: JsonObject, key: string): ChartField[] {
  const type = row[key] ?? row.filterType, id = row.fieldId
  if (row.isDisabled === true || typeof type !== 'string' || !type || typeof row.text !== 'string' || !row.text || id == null) return []
  return [{ id: type + '/' + String(id), name: row.text, type, fieldId: String(id),
    ...(typeof row.groupName === 'string' && { group: row.groupName }), ...(timedFields.has(type) && { time: true }) }]
}
function distinctFields<T extends ChartField>(fields: T[]): T[] {
  return [...new Map(fields.map(field => [field.id, field])).values()]
}
export function taskChartOptions(lookups: { dimensions: unknown; metrics: unknown; filters: unknown }, choices: Record<string, ChartChoice[]>, collection: boolean): ChartOptions {
  const dimensions = Object.entries(taskCategoryLabels).filter(([id]) => collection || id !== 'project')
    .map(([id, name]) => ({ id, name, type: id, ...(timedFields.has(id) && { time: true }) }))
  const metrics = Object.entries(taskMetricLabels).map(([id, name]): ChartMetric => id === 'taskNum' ?
    { id, name, type: id, aggregates: ['count'], defaultAggregate: 'count' } :
    ['completedPercent', 'delayPercent'].includes(id) ? { id, name, type: id, aggregates: [], defaultAggregate: undefined } :
    { id, name, type: id, aggregates: numericAggregates, defaultAggregate: 'avg' })
  const filters = Object.entries(taskFilterLabels).filter(([id]) => !excludedTaskFilters.has(id) && (collection || id !== 'project'))
    .map(([id, name]) => taskFilter({ id, name, type: id }, choices[id]))
  for (const row of statisticsRows(lookups.dimensions, '分组字段')) dimensions.push(...taskField(row, 'type'))
  for (const row of statisticsRows(lookups.metrics, '指标字段')) metrics.push(...taskField(row, 'valueType').map(field => ({ ...field, aggregates: numericAggregates, defaultAggregate: 'sum' })))
  for (const row of statisticsRows(lookups.filters, '筛选字段')) for (const field of taskField(row, 'filterType')) {
    filters.push(taskFilter(field, Array.isArray(row.selectList) && row.selectList.length ? statisticsChoices(row.selectList.map(asObject)) : choices[field.type]))
  }
  return { dimensions: distinctFields(dimensions), metrics: distinctFields(metrics), filters: distinctFields(filters) }
}
function sheetRows(value: unknown): JsonObject[] {
  return statisticsRows(asObject(asObject(value).data).fields, '数据表字段')
}
function sheetField(row: JsonObject): ChartField {
  if (typeof row.id !== 'string' || !row.id || typeof row.name !== 'string' || !row.name) throw new RsqError('CONTEXT_INCOMPLETE', '数据表统计字段缺少名称或 ID。', 5)
  const fieldType = asObject(row.field).type ?? row.type
  return { id: row.id, name: row.name, type: 'datasheetField', fieldId: row.id,
    ...(typeof fieldType === 'number' && { fieldType }), ...(row.basicValueType === 'DateTime' && { time: true }) }
}
export function sheetChartOptions(dimensions: unknown, numeric: unknown, all: unknown): ChartOptions {
  const grouped = sheetRows(dimensions), measured = sheetRows(numeric), filterRows = sheetRows(all)
  const filters = filterRows.flatMap(row => {
    const raw = asObject(row.field), field = sheetField(row)
    if (field.fieldType === undefined) return []
    // The field API supplies the operators accepted by the current table.
    const operators = Array.isArray(row.operator) ? row.operator.filter((operator): operator is string => typeof operator === 'string') : Object.keys(asObject(row.operator))
    if (!operators.length) return []
    const optionList = asObject(raw.attr).optionList ?? asObject(row.attr).optionList
    return [{ ...field, kind: 'sheet' as const, operators, ...(typeof row.basicValueType === 'string' && { sheetValueType: row.basicValueType }),
      ...(Array.isArray(optionList) && { options: statisticsChoices(optionList.map(asObject)) }) }]
  })
  return { dimensions: distinctFields(grouped.map(sheetField)),
    metrics: distinctFields(measured.map(row => ({ ...sheetField(row), aggregates: [...aggregates], defaultAggregate: 'sum' }))),
    filters: distinctFields(filters) }
}
function invalidFilter(message: string): never { throw new RsqError('INVALID_INPUT', message, 2) }
function dateMillis(raw: unknown) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
  if (typeof raw !== 'string') return invalidFilter('日期须使用 YYYY-MM-DD 或毫秒时间戳。')
  const value = /^\d{4}-\d\d-\d\d$/.test(raw) ? Date.parse(raw + 'T00:00:00+08:00') : NaN
  if (!Number.isFinite(value) || new Date(value + 8 * 3600000).toISOString().slice(0, 10) !== raw) return invalidFilter('无效日期：' + raw)
  return value
}
function dateFilterValue(value: unknown, operator: string) {
  if (typeof value === 'string' && (datePeriods as readonly string[]).includes(value)) return [value]
  if (Array.isArray(value)) {
    if (value.length !== 2) return invalidFilter('日期区间需要两个日期。')
    const [start, end] = value.map(dateMillis)
    if (end < start || operator !== 'is' && operator !== 'isNot') return invalidFilter('日期区间需要有效起止，并使用 is 或 isNot。')
    return ['dateRange', start + '-' + end]
  }
  return ['exactDate', dateMillis(value)]
}
function optionIds(field: ChartFilter, input: unknown) {
  const values = Array.isArray(input) ? input : [input]
  if (!values.length || values.some(value => typeof value !== 'string' && typeof value !== 'number')) return invalidFilter('筛选值需要一个有效选项或选项数组：' + field.name)
  if (field.options === undefined) return invalidFilter('请先获取该字段的可选值：' + field.name)
  return [...new Set(values.map(value => exactChartChoice(field.options!, value, field.name + '选项').id))]
}
function taskFilterValue(field: ChartFilter, operator: string, value: unknown): unknown {
  if (field.kind === 'choice') return optionIds(field, value).map(id => /^-?\d+$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id)
  if (field.kind === 'date') return dateFilterValue(value, operator)
  if (field.kind === 'text' && typeof value === 'string') return value
  if ((field.kind === 'number' || field.kind === 'hours') && typeof value === 'number' && Number.isFinite(value)) {
    // The browser accepts hours and sends durations in milliseconds.
    return field.kind === 'hours' ? value * 3600000 : value
  }
  return invalidFilter('筛选值的类型与字段不匹配：' + field.name)
}
function sheetFilterValue(field: ChartFilter, operator: string, value: unknown): unknown[] {
  if (field.options) {
    const ids = optionIds(field, value)
    if ([17, 18, 19, 20].includes(field.fieldType!)) return ids.map(id => Number.isSafeInteger(Number(id)) ? Number(id) : id)
    return ids
  }
  const items = Array.isArray(value) ? value : [value]
  if (!items.length || items.some(item => item == null || typeof item === 'object')) return invalidFilter('数据表筛选值需要非空的标量或标量数组：' + field.name)
  if (field.sheetValueType === 'DateTime' || [9, 21, 22].includes(field.fieldType!)) return dateFilterValue(value, operator)
  if (field.sheetValueType === 'Number' || [1, 4, 5, 6].includes(field.fieldType!)) {
    if (items.length !== 1 || typeof items[0] !== 'number' || !Number.isFinite(items[0])) return invalidFilter('数据表筛选需要单个数字：' + field.name)
    return [String(items[0])]
  }
  if (field.fieldType === 10 && (items.length !== 1 || typeof items[0] !== 'boolean')) return invalidFilter('勾选筛选需要布尔值：' + field.name)
  return items
}
export function compileChartFilter(spec: unknown, options: ChartOptions, kind: 'tasks' | 'datasheet', conditionId: (index: number) => string) {
  if (spec === null) return null
  const filter = asObject(spec)
  const conditions = statisticsRows(filter.conditions, '筛选条件').map((condition, index) => {
    const field = exactChartChoice(options.filters, condition.field, '筛选字段'), operator = String(condition.operator)
    if (!field.operators.includes(operator)) return invalidFilter('当前字段不支持该筛选操作：' + field.name + ' ' + operator)
    const skipValue = noValue.has(operator)
    if (skipValue && (has(condition, 'value') || has(condition, 'valueField'))) return invalidFilter('此筛选操作不接受条件值：' + operator)
    if (!skipValue && (has(condition, 'value') === has(condition, 'valueField'))) return invalidFilter('筛选条件需要一个值或一个可比较字段。')
    if (kind === 'tasks') {
      if (has(condition, 'valueField')) return invalidFilter('任务图表筛选使用条件值。')
      return { filterType: field.type, ...(field.fieldId && { fieldId: field.fieldId }), operator,
        value: skipValue ? null : taskFilterValue(field, operator, condition.value) }
    }
    const compare = has(condition, 'valueField') ? exactChartChoice(options.filters, condition.valueField, '比较字段') : undefined
    if (compare && (compare.fieldType !== field.fieldType || compare.id === field.id)) return invalidFilter('请选择同类型的其他列作为筛选比较值。')
    return { conditionId: conditionId(index), fieldId: field.fieldId, fieldType: field.fieldType,
      operator, useFieldValue: Boolean(compare), ...(compare && { fieldValueId: compare.fieldId }),
      value: skipValue || compare ? null : sheetFilterValue(field, operator, condition.value) }
  })
  return { conjunction: filter.match === 'any' ? 'or' : 'and', conditions }
}
