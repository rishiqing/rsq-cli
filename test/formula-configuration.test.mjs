import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type as ot } from 'ot-json1'
import { CookieJar } from 'tough-cookie'
import { runWorkflow, workflowSchema, workflows } from '../dist/workflows.js'
import { compileFormula } from '../dist/formula-expression.js'

const context = { environment: 'production', profile: 'fixture' }
const jar = new CookieJar()
jar.setCookieSync('JSESSIONID=fixture; Path=/; Secure; HttpOnly', 'https://www.rishiqing.com')
const session = { version: 1, method: 'password', accessToken: 'fixture', cookies: jar.serializeSync(),
  identity: { userId: '1', teamId: '7', username: 'fixture' }, expiresAt: Date.now() + 3600000 }
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
const envelope = data => json({ code: 200, data })
const find = command => workflows.workflows.find(flow => flow.command === command)
const run = (command, input, transport, approved = false) => runWorkflow(context, find(command), input, session, { transport, approved })

function workflowFixture(project = false) {
  const application = { id: '8001', name: '流程应用', editControl: { flowConfig: true }, ...(project && { workflowModuleSubType: 'projectWorkflow' }) }
  let form = { id: '8101', name: '表单', fields: [
    { id: '8201', name: '人工', type: 20, tables: [{ id: '8211', name: '本次金额', type: 2, factor: '$_field_8211_$' }] },
    { id: '8202', name: '结算', type: 24, formula: { text: '0', factors: [] } },
  ] }
  const previous = { id: '8102', name: '预算表', fields: [{ id: '8321', name: '折扣', type: 2, factor: '$_field_8321_$' }] }
  const writes = []
  const transport = async (url, init) => {
    if (url.pathname.endsWith('/kanbanCrud')) return json({ id: '7001', coverId: null })
    if (url.pathname.endsWith('/kanbanChildCrud/list')) return json([{ id: '7002', name: '应用模块', type: 'workflow', flowApplicationId: '8001' }])
    if (url.pathname.endsWith('/application')) return envelope(application)
    if (url.pathname.endsWith('/form/list')) return envelope([{ id: form.id }, { id: previous.id }])
    if (url.pathname.endsWith('/form/stepList')) return envelope([{ id: '8301', name: '预算审批', formId: previous.id }])
    if (url.pathname.endsWith('/form/formula/preview')) {
      if (!application.editControl.flowConfig) return new Response(null, { status: 403 })
      const body = JSON.parse(init.body)
      const functions = ['DATEDIF', 'IF', 'ISBLANK', 'PRODUCT', 'SUM']
      assert.equal(url.searchParams.get('applicationId'), application.id)
      if (!body.expression) return envelope({ functions })
      assert.ok(body.cases.every(item => !Object.hasOwn(item, 'expected')))
      if (body.expression.startsWith('IFBLANK')) return envelope({ functions, results: [{ error: '引擎样例错误' }] })
      if (body.expression.startsWith('(SUM(')) {
        assert.equal(body.cases[0].values['$_field_8211_$'], '')
        assert.deepEqual(body.cases[1].values, { '$_field_8211_$': [21, 15], '$_field_8321_step_8301_$': 0.25 })
        assert.deepEqual(body.cases[2].values['$_field_8211_$'], [0, 12])
        return envelope({ functions, results: ['0', '27', '9'].map(value => ({ value })) })
      }
      return envelope({ functions, results: body.cases.map(() => ({ value: '达到阈值' })) })
    }
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body)
      writes.push(body)
      form = { ...body, fields: body.fields.map((field, index) => ({ ...field, id: field.id ?? String(8550 + index) })) }
      return envelope(form)
    }
    assert.ok(url.pathname.endsWith('/form'))
    return envelope(url.searchParams.get('id') === previous.id ? previous : form)
  }
  return { transport, writes, application, previous, get form() { return form } }
}

test('workflow formulas validate empty subtable aggregates and bind a different definition step', async () => {
  const server = workflowFixture(true)
  const command = 'project workflow form formula'
  const input = { projectId: '7001', applicationId: '8001', formId: '8101', target: { field: '结算' },
    expression: 'SUM(IF(ISBLANK({{人工/本次金额}}), 0, {{人工/本次金额}})) * (1 - {{预算审批/折扣}})',
    cases: [
      { name: '没有明细', values: { '人工/本次金额': [], '预算审批/折扣': 0.25 }, expected: 0 },
      { name: '两条明细', values: { '人工/本次金额': [21, 15], '预算审批/折扣': 0.25 }, expected: 27 },
      { name: '明细有空单元格', values: { '人工/本次金额': [null, 12], '预算审批/折扣': 0.25 }, expected: 9 },
    ] }
  const discovered = (await run(command + ' context', { projectId: '7001', applicationId: '8001', formId: '8101' }, server.transport)).result
  const fields = discovered.fields
  assert.deepEqual(discovered.functions.find(f => f.name === 'PRODUCT'), { name: 'PRODUCT', example: 'PRODUCT(2,3,4)' })
  assert.ok(fields.some(f => f.path === '人工/本次金额' && f.array))
  assert.ok(fields.some(f => f.path === '预算审批/折扣' && f.stepId === '8301'))
  const preview = await run(command + ' preview', input, server.transport)
  assert.deepEqual(preview.result.cases.map(c => c.actual), [0, 27, 9])
  assert.equal(server.writes.length, 0)
  const updated = await run(command + ' configure', { ...input, expectedPlan: preview.result.planVersion }, server.transport, true)
  assert.equal(updated.result.definitionVerified, true)
  assert.equal(updated.resources.fieldId, '8202')
  assert.equal(updated.scope.projectId, '7001')
  assert.equal(server.writes.length, 1)
  assert.equal(server.writes[0].fields[0].tables[0].id, '8211')
  assert.deepEqual(server.writes[0].fields[1].formula.factors, [
    { factor: '$_field_8211_$', name: '人工-本次金额' },
    { factor: '$_field_8321_step_8301_$', name: '折扣|预算审批', stepId: '8301' },
  ])
  assert.equal(server.writes[0].fields[1].formula.text, preview.result.nativeExpression)
})

test('formula errors, stale plans and workflow config permissions stop before changes', async () => {
  const server = workflowFixture()
  const base = { applicationId: '8001', formId: '8101', target: { name: '校验结果' } }
  const sum = { ...base, expression: 'IFBLANK(SUM({{人工/本次金额}}), 0)', cases: [{ name: '零行', values: { '人工/本次金额': [] }, expected: 0 }] }
  await assert.rejects(run('workflow form formula preview', sum, server.transport), error =>
    error.code === 'FORMULA_EVALUATION_FAILED' && error.details.cause.example === '零行')
  const input = { ...base, expression: 'IF(3 * 2 > 4, "达到阈值", "待核对")', cases: [{ values: {}, expected: '达到阈值' }] }
  const configure = 'workflow form formula configure'
  await assert.rejects(run(configure, input, server.transport), { code: 'CONFIRMATION_REQUIRED' })
  await assert.rejects(run(configure, { ...input, expectedPlan: 'a'.repeat(64) }, server.transport, true), { code: 'CONTEXT_CONFLICT' })
  await assert.rejects(run(configure, { ...input, cases: [{ values: {}, expected: '错误的预期' }] }, server.transport, true), { code: 'FORMULA_EXAMPLE_MISMATCH' })
  server.application.editControl.flowConfig = false
  await assert.rejects(run(configure, input, server.transport, true), { code: 'FORBIDDEN' })
  assert.deepEqual(server.writes, [])
})

function taskFixture() {
  const writes = []
  let template = { id: '7101', name: '任务类型', auths: { elements: [] }, fields: [
    { id: '7201', name: '预计工作量', type: 2, factor: '$_field_7201_$', authId: 'field-estimate' },
    { id: '7202', name: '记录', type: 20, authId: 'field-detail', tables: [{ id: '7211', name: '完成数量', type: 2, factor: '$_field_7211_$' }] },
    { id: '7203', name: '历史分数', type: 2, authId: 'field-score', factor: null },
  ] }
  const transport = async (url, init) => {
    if (url.pathname.endsWith('/company/current')) return json({ taskTypeManager: false })
    if (url.pathname.endsWith('/kanbanCrud')) return json({ id: '7001', coverId: null, editControl: { kanbanTaskTypeManager: true } })
    if (url.pathname.endsWith('/settingList')) return json([{ id: '7101', type: 'kanban' }])
    if (url.pathname.endsWith('/template/formula/preview')) {
      const body = JSON.parse(init.body), functions = ['IFBLANK', 'ISBLANK', 'ROUND', 'ISODD']
      assert.equal(url.searchParams.get('templateId'), template.id)
      if (!body.expression) return json({ functions })
      const values = body.expression.startsWith('ROUND') ? ['1.25', '0'] : ['6']
      return json({ functions, results: values.map(value => ({ value })) })
    }
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body)
      writes.push(body)
      let next = 7300
      function assign(fields) {
        return fields.map(field => ({ authId: null, ...field, id: field.id ?? String(++next), ...(field.tables && { tables: assign(field.tables) }) }))
      }
      template = { ...template, ...body, fields: assign(body.fields) }
      return json(template)
    }
    return json(template)
  }
  return { transport, writes }
}

test('task formulas create a calculated subtable column using current-row and system references', async () => {
  const server = taskFixture()
  const command = 'task template formula'
  const input = { projectId: '7001', templateId: '7101', target: { name: '折算数量', parent: '记录' },
    expression: 'ROUND({{记录/完成数量}} * {{系统/进度}} / 100, 2)',
    cases: [
      { values: { '记录/完成数量': 5, '系统/进度': 25 }, expected: 1.25 },
      { values: { '记录/完成数量': 5, '系统/进度': 0 }, expected: 0 },
    ] }
  const preview = await run(command + ' preview', input, server.transport)
  assert.equal(preview.result.references[0].array, false)
  const saved = await run(command + ' configure', { ...input, expectedPlan: preview.result.planVersion }, server.transport, true)
  assert.equal(saved.result.target.path, '记录/折算数量')
  const field = server.writes[0].fields[1].tables[1]
  assert.equal(field.type, 24)
  assert.deepEqual(field.formula.factors, ['$_field_7211_$', '$_task_progress_$'])
  assert.equal(server.writes[0].fields[1].tables[0].factor, '$_field_7211_$')
  assert.equal(server.writes[0].fields[0].factor, '$_field_7201_$')
  const edited = await run(command + ' configure', { ...input, target: { field: saved.resources.fieldId },
    expression: '{{记录/完成数量}} + 1', cases: [{ values: { '记录/完成数量': 5 }, expected: 6 }] }, server.transport, true)
  assert.equal(edited.resources.fieldId, saved.resources.fieldId)
  assert.equal(server.writes[1].fields[1].tables[1].authId, undefined)
  await assert.rejects(run(command + ' configure', { ...input, target: { field: saved.resources.fieldId }, expression: '{{历史分数}}',
    cases: [{ values: { 历史分数: 84 }, expected: 84 }] }, server.transport, true), { code: 'FORMULA_REFERENCE_UNBOUND' })
  assert.equal(server.writes.length, 2)
  const added = await run('task template field add', { projectId: input.projectId, templateId: input.templateId,
    field: { name: '新分数', type: 'Number' } }, server.transport, true)
  assert.match(added.result.fields.find(field => field.name === '新分数').factor, /^\$_field_[0-9]+_\$$/)
})

function sheetFixture() {
  const fieldMap = {
    fldQuantity: { id: 'fldQuantity', name: '数量', type: 1, attr: {} },
    fldUnitPrice: { id: 'fldUnitPrice', name: '单价', type: 4, attr: {} },
    fldDependent: { id: 'fldDependent', name: '合计', type: 16, attr: { expression: 'fldQuantity', datasheetId: 'dstFixture' } },
  }
  const pack = { success: true, code: 200, data: {
    datasheet: { id: 'dstFixture', revision: 10, permissions: { fieldCreatable: true, fieldPropertyEditable: true } },
    datasheetPermission: { permissionMode: 'custom', viewRecordScope: 'all', editRecordScope: 'all', viewAccessScope: 'all', fieldEditMode: 'manageFields' },
    snapshot: { datasheetId: 'dstFixture', recordMap: {}, meta: { fieldMap, views: [
      { id: 'viwMain', name: '表格', type: 1, columns: Object.keys(fieldMap).map(fieldId => ({ fieldId })), rows: [] },
    ] } },
  } }
  const writes = []
  const transport = async (url, init) => {
    if (url.pathname.endsWith('/authAjax')) return json({ success: true, id: 1, username: 'fixture', token: 'fixture', team: { id: 7, name: '公司' } })
    if (url.pathname.endsWith('/kanbanCrud')) return json({ id: '7001', coverId: null })
    if (url.pathname.endsWith('/kanbanChildCrud/list')) return json([{ id: '7101', name: '费用表', type: 'datasheet', datasheetInfo: { datasheetId: 'dstFixture', mainProjectId: '7001' } }])
    if (init.method === 'GET') return json(pack)
    if (url.pathname.endsWith('/formula/preview')) {
      const body = JSON.parse(init.body), functions = ['ROUND', 'LEFT', 'LEN', 'WORKDAY', 'ARRAYUNIQUE']
      if (!body.expression) return envelope({ functions })
      assert.equal(body.revision, pack.data.datasheet.revision)
      assert.ok(body.expression.includes('$_fldQuantity_$'))
      return envelope({ functions, results: [{ value: 33.69 }, { value: 0 }] })
    }
    assert.ok(url.pathname.endsWith('/changesets'))
    const change = JSON.parse(init.body).changesets[0]
    assert.equal(change.baseRevision, pack.data.datasheet.revision)
    writes.push(change)
    for (const operation of change.operations) pack.data.snapshot = ot.apply(pack.data.snapshot, operation.actions)
    pack.data.datasheet.revision++
    return json({ success: true, code: 200, data: {} })
  }
  return { pack, writes, transport }
}

test('datasheet formulas write native column references with revision-checked readback and reject cycles', async () => {
  const server = sheetFixture(), command = 'datasheet formula'
  const input = { projectId: '7001', datasheetId: 'dstFixture', target: { field: '合计' },
    expression: 'IF({{数量}} = 0, 0, ROUND({{单价}} * {{数量}}, 2))',
    cases: [{ values: { 数量: 3, 单价: 11.23 }, expected: 33.69 }, { values: { 数量: 0, 单价: 11.23 }, expected: 0 }] }
  const preview = await run(command + ' preview', input, server.transport)
  assert.equal(preview.result.nativeExpression, 'IF(($_fldQuantity_$ = 0), 0, ROUND(($_fldUnitPrice_$ * $_fldQuantity_$), 2))')
  const result = await run(command + ' configure', { ...input, expectedPlan: preview.result.planVersion }, server.transport, true)
  assert.equal(result.resources.fieldId, 'fldDependent')
  assert.equal(server.pack.data.snapshot.meta.fieldMap.fldDependent.attr.expression, preview.result.nativeExpression)
  assert.equal(server.writes.length, 1)
  const cycle = { ...input, expression: '{{合计}} + 3', cases: [{ values: { 合计: 1 }, expected: 4 }] }
  await assert.rejects(run(command + ' configure', cycle, server.transport, true), { code: 'DEPENDENCY_EXISTS' })
  assert.equal(server.writes.length, 1)
})

test('all three formula schemas advertise their engine and reject invalid expressions offline', async () => {
  for (const command of ['workflow form formula preview', 'project workflow form formula preview', 'task template formula preview', 'datasheet formula preview']) {
    const flow = find(command), schema = workflowSchema(flow), input = Object.fromEntries(flow.inputSchema.required.map(k => [k, '123']))
    Object.assign(input, { target: { name: '结果' }, expression: 'ABS(-1)', cases: [{ values: {}, expected: 1 }] })
    const offline = () => { throw new Error('unexpected network') }
    assert.equal(schema.executable, true)
    assert.equal(schema.formula.sampleVerification, 'native-engine')
    assert.equal(schema.formula.functions.discover, command.replace('preview', 'context'))
    assert.equal(schema.steps.at(-1).operationId, 'rsq.formula-native-' + schema.formula.domain)
    assert.equal((await runWorkflow(context, flow, input, null, { dryRun: true, transport: offline })).dryRun, true)
    await assert.rejects(runWorkflow(context, flow, { ...input, expression: 'ABS(-1); 2' }, null, { dryRun: true, transport: offline }), { code: 'INVALID_FORMULA' })
  }
  assert.throws(() => compileFormula('task', '{{同名}}', [
    { path: '甲/同名', selectors: ['同名'], fieldId: '1', code: '$_field_1_$' },
    { path: '乙/同名', selectors: ['同名'], fieldId: '2', code: '$_field_2_$' },
  ], [{ values: { 同名: 2 }, expected: 2 }], 2), { code: 'INVALID_FORMULA' })
})

test('binding supports original functions outside the old subset and leaves field values for native evaluation', () => {
  const column = { path: '明细/金额', selectors: ['明细/金额'], fieldId: '201',
    code: '$_field_201_$', type: 'number', label: '明细-金额', array: true }
  const bound = compileFormula('task', 'SUMIF({{明细/金额}}, ">10")', [column],
    [{ values: { '明细/金额': [null, 0, 12] }, expected: 12 }])
  assert.equal(bound.text, 'SUMIF($_field_201_$, ">10")')
  assert.equal(compileFormula('workflow', 'LARGE(tuple(1, 4, 6), 2)', [],
    [{ values: {}, expected: 4 }]).text, 'LARGE(tuple(1, 4, 6), 2)')
  assert.deepEqual(bound.cases[0].values, { '$_field_201_$': [null, 0, 12] })
  assert.equal(compileFormula('datasheet', 'LEFT("研发🚀", 2) & "组"', [],
    [{ values: {}, expected: '研发组' }]).text, '(LEFT("研发🚀", 2) & "组")')
})

test('configure stops when native evaluation is unavailable and reports native result mismatches', async () => {
  const server = taskFixture(), command = 'task template formula configure'
  const input = { projectId: '7001', templateId: '7101', target: { name: '等级' },
    expression: 'IF(ISBLANK({{预计工作量}}), "未填写", "已填写")',
    cases: [{ values: { 预计工作量: null }, expected: '未填写' }, { values: { 预计工作量: 0 }, expected: '已填写' }] }
  let calls = 0
  let entered = ''
  const transport = async (url, init) => {
    if (!url.pathname.endsWith('/formula/preview')) return server.transport(url, init)
    const sample = JSON.parse(init.body)
    assert.deepEqual(sample.cases.map(c => c.values['$_field_7201_$']), [null, 0])
    calls++
    if (entered === 'offline') return new Response(null, { status: 404 })
    return json({ functions: ['ISBLANK'], results: [{ value: '未填写' }, { value: '未填写' }] })
  }
  await assert.rejects(run(command, input, transport, true), error =>
    error.code === 'FORMULA_EXAMPLE_MISMATCH' && error.details.cause.actual === '未填写')
  entered = 'offline'
  await assert.rejects(run(command, input, transport, true), { code: 'FORMULA_ENGINE_UNAVAILABLE' })
  assert.equal(calls, 2)
  assert.deepEqual(server.writes, [])
})
