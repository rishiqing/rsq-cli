import test from 'node:test'
import assert from 'node:assert/strict'
import { CookieJar } from 'tough-cookie'
import { context } from '../dist/core.js'
import { executeWorkflow } from '../dist/dispatch.js'
import { workflows, workflowSchema } from '../dist/workflows.js'

const ctx = context('production', 'custom-chart')
const jar = new CookieJar()
jar.setCookieSync('JSESSIONID=fixture; Path=/; Secure', 'https://www.rishiqing.com')
const session = { version: 1, method: 'password', accessToken: 'fixture', cookies: jar.serializeSync(),
  expiresAt: Date.now() + 3600000, identity: { userId: '17', teamId: '23', username: 'fixture' } }
const graph = { fields: { values: ['value'] }, data: [{ value: 2, detailId: 'transient-cache' }] }
const number = { id: 'fldAmount', name: '金额', field: { type: 1, attr: {} }, type: 1, basicValueType: 'Number', operator: ['isGreater', 'isEmpty'] }
const select = { id: 'fldStatus', name: '状态', field: { type: 7, attr: { optionList: [{ id: 'optDelivered', name: '已交付' }] } },
  type: 7, basicValueType: 'Array', operator: ['is', 'contains'] }
const input = { projectId: '31', dashboard: '交付统计' }
const response = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const filter = (field, operator, value) => ({ match: 'all', conditions: [{ field, operator, ...(value !== undefined && { value }) }] })
const flow = action => {
  const result = workflows.workflows.find(item => item.command === 'statistics project chart ' + action)
  assert.ok(result)
  return result
}
const run = (action, input, fixture, options = {}) => executeWorkflow(ctx, flow(action), input, session, { transport: fixture.transport, ...options })
function fixture(options = {}) {
  const calls = [], writes = []
  let stored
  const transport = async (url, init) => {
    const path = url.pathname, method = init.method, query = Object.fromEntries(url.searchParams), body = init.body && JSON.parse(init.body)
    calls.push({ path, method, query, body })
    if (path.endsWith('/authAjax')) return response({ success: true, id: 17, username: 'fixture', token: 'fixture', team: { id: 23, name: '测试组织' } })
    if (path.endsWith('/member/state/independent')) return response({ vt: 'fixture', mainApp: 'rsq', usersCount: 1, userLimit: 10, deadLine: '2100-01-01 00:00:00' })
    if (path.endsWith('/function/available')) return response(options.functions ?? [])
    if (path.endsWith('/authorities/company/current')) return response({})
    if (path.endsWith('/kanbanCrud')) return response({ id: 31, name: '工程', coverId: null, editControl: { viewStatisticsChart: true, manageStatisticsChart: !options.noEdit } })
    if (path.endsWith('/kanbanCollection/list')) return response([{ id: 39, name: '项目集' }])
    if (path.endsWith('/collection/project/list')) return response([{ kanbanId: 31, name: '工程' }])
    if (path.endsWith('/kanbanChildCrud/listByKanbanCollection') || path.endsWith('/kanbanChildCrud/list')) return response([
      { id: 32, name: '统计', type: 'stats', kanbanId: 31 }, { id: 33, name: '交付计划', type: 'task', kanbanId: 31 },
      { id: 34, name: '交付台账', type: 'datasheet', kanbanId: 31, datasheetInfo: { datasheetId: 'dstOwned', mainProjectId: 31 } },
      { id: 35, name: '外部引用', type: 'datasheet', kanbanId: 31, datasheetInfo: { datasheetId: 'dstShared', mainProjectId: 99 } },
    ])
    if (path.endsWith('/stats/dashboard/list')) return response([{ id: 'dash-1', name: '交付统计' }])
    if (path.endsWith('/stats/chart/list')) return response(stored ? [{ id: stored.id, name: stored.name, position: { x: 0, y: 0, w: 6, h: 4 } }] : [])
    if (path.endsWith('/stats/chart/getData')) return response({ id: null, name: body.name, graphData: { ...graph, data: [{ value: 1 }] } })
    if (path.endsWith('/stats/chart')) {
      if (method === 'GET') return response(options.dropFilter ? { ...stored, filter: null } : stored)
      writes.push(body)
      if (options.timedOut) throw Error('transport interrupted')
      stored = { ...body, id: 'chart-1', graphData: graph }
      return response(stored)
    }
    if (path.endsWith('/filter/groupFields')) return response([])
    if (path.endsWith('/filter/valueFields')) return response([{ filterType: 'numberField', fieldId: '36', text: '估算金额' }])
    if (path.endsWith('/filter/fields')) return response([])
    if (path.endsWith('/fieldsByValueType') || path.endsWith('/loom/datasheet/dstOwned/fields')) {
      assert.equal(new Headers(init.headers).get('token'), 'fixture')
      assert.match(new Headers(init.headers).get('cookie'), /JSESSIONID=fixture/)
      return response({ code: 200, data: { fields: query.valueType ? [number] : [number, select] } })
    }
    if (path.endsWith('/uniqValue')) return response(['待交付', '已交付'])
    throw new Error('未预期请求 ' + path)
  }
  return { calls, writes, transport }
}
const taskConfiguration = {
  name: '按执行人统计', source: { type: 'tasks', modules: ['交付计划'] }, chartType: 'bar',
  categories: [{ field: '执行人' }], metrics: [{ field: '估算金额', aggregation: 'sum' }],
  filter: filter('优先级', 'contains', ['最高', '较高']),
}

test('project chart discovery, configure and temporary filter share native task configuration', async () => {
  const f = fixture()
  const context = await run('context', { ...input, source: { type: 'tasks' }, optionField: '优先级' }, f)
  assert.deepEqual(context.result.dashboardScope, { kanbanChildId: '32' })
  assert.ok(context.result.options.metrics.some(metric => metric.id === 'numberField/36'))
  const saved = await run('configure', { ...input, configuration: taskConfiguration }, f)
  assert.equal(saved.result.configurationVerified, true)
  assert.equal(saved.result.graphData.data[0].detailId, undefined)
  assert.deepEqual(f.writes[0].dataSource.list, [{ id: 33, name: '交付计划' }])
  assert.deepEqual(f.writes[0].statsValue.map(({ valueType, fieldId, calType }) => [valueType, fieldId, calType]), [['numberField', '36', 'sum']])
  assert.deepEqual(f.writes[0].filter.conditions[0].value, [1, 2])
  const chart = saved.resources.chartId
  const temporary = await run('query', { ...input, chart, filter: filter('完成状态', 'isDone') }, f)
  assert.equal(temporary.result.graphData.data[0].value, 1)
  assert.equal(f.writes.length, 1)
  const edited = await run('configure', { ...input, chart, configuration: { filter: null } }, f)
  assert.equal(edited.result.mode, 'updated')
  assert.deepEqual(f.writes[1].dimension, f.writes[0].dimension)
  assert.deepEqual(f.writes[1].statsValue, f.writes[0].statsValue)
  assert.equal(f.writes[1].filter, null)
  const converted = await run('configure', { ...input, chart, configuration: { chartType: 'number' } }, f)
  assert.equal(converted.result.configuration.chartStyle, 'square')
  assert.deepEqual(converted.result.configuration.dimension, { category: [], group: null })
})
test('datasheet charts bind source, typed filter conditions and native funnel ordering', async () => {
  const f = fixture()
  const configuration = { name: '交付漏斗', source: { type: 'datasheet', table: '交付台账' }, chartType: 'funnel', order: ['已交付'],
    categories: [{ field: '状态' }], metrics: [{ field: '金额', aggregation: 'sum' }],
    filter: filter('状态', 'is', '已交付') }
  const saved = await run('configure', { projectCollectionId: '39', dashboard: input.dashboard, configuration }, f)
  assert.equal(saved.result.configurationVerified, true)
  assert.equal(saved.resources.datasheetId, 'dstOwned')
  assert.equal(f.writes[0].creationType, 'customDatasheet')
  assert.deepEqual(f.writes[0].sortList.map(choice => choice.id), ['已交付', '待交付'])
  assert.deepEqual(f.writes[0].filter.conditions.map(({ fieldId, fieldType, operator, value, useFieldValue }) => ({ fieldId, fieldType, operator, value, useFieldValue })),
    [{ fieldId: 'fldStatus', fieldType: 7, operator: 'is', value: ['optDelivered'], useFieldValue: false }])
})
test('invalid selections, permissions and uncertain writes do not create duplicate charts', async () => {
  const configuration = taskConfiguration, actions = ['context', 'configure', 'query']
  for (const action of actions) assert.equal(workflowSchema(flow(action)).executable, true)
  const denied = fixture({ noEdit: true })
  await assert.rejects(run('configure', { ...input, configuration }, denied), { code: 'FORBIDDEN' })
  assert.equal(denied.writes.length, 0)
  const invalid = fixture()
  await assert.rejects(run('configure', { ...input, configuration: { ...configuration, filter: filter('优先级', 'contains', '未知') } }, invalid), { code: 'CONTEXT_NOT_FOUND' })
  assert.equal(invalid.writes.length, 0)
  const unsupported = fixture()
  await assert.rejects(run('configure', { ...input, configuration: {
    name: 'invalid type', source: { type: 'datasheet', table: '交付台账' }, chartType: 'number', metrics: [{ field: '金额' }],
  } }, unsupported), { code: 'INVALID_INPUT' })
  assert.equal(unsupported.calls.length, 0)
  const conflicting = fixture({ dropFilter: true })
  await assert.rejects(run('configure', { ...input, configuration }, conflicting), error => error.code === 'BUSINESS_ASSERTION_FAILED' && error.details.resources.chartId === 'chart-1')
  assert.equal(conflicting.writes.length, 1)
  const uncertain = fixture({ timedOut: true })
  await assert.rejects(run('configure', { ...input, configuration }, uncertain), error => error.details.writeOutcome === 'unknown')
  assert.equal(uncertain.writes.length, 1)
  const plan = fixture()
  assert.equal((await run('configure', { ...input, configuration }, plan, { dryRun: true })).dryRun, true)
  assert.equal(plan.calls.length, 0)
})
