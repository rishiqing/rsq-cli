import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeWorkflow } from '../dist/dispatch.js'
import { workflows, workflowSchema } from '../dist/workflows.js'
import { CookieJar } from 'tough-cookie'

const command = 'workflow instance child start', projectCommand = 'project ' + command
const ctx = { environment: 'production', profile: 'fixture' }
const jar = new CookieJar()
jar.setCookieSync('JSESSIONID=fixture; Path=/; Secure; HttpOnly', 'https://www.rishiqing.com')
const session = { version: 1, method: 'password', identity: { userId: '81', teamId: '7' }, cookies: jar.serializeSync(), accessToken: 'fixture', expiresAt: Date.now() + 3600000 }
const flow = name => workflows.workflows.find(item => item.command === name)
const input = { processId: '501', stepId: '601', name: '子实例' }
const response = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
const data = value => response({ code: 200, data: value })
function fixture(options = {}) {
  const starts = [], calls = []
  const parentProject = options.parentProject === undefined ? '70' : options.parentProject
  const childProject = options.childProject === undefined ? '70' : options.childProject
  const app = (id, project, name) => ({ id, project, name })
  const apps = [app('101', parentProject, '父应用'), app('102', childProject, '子应用')]
  const transport = async (url, init) => {
    const path = url.pathname, q = Object.fromEntries(url.searchParams)
    calls.push(path)
    if (path.endsWith('/authAjax')) return response({ id: '81', username: 'fixture', token: 'fixture', team: { id: '7', name: '测试' }, success: true })
    if (path.endsWith('/member/state/independent')) return response({ mainApp: 'rsq', vt: 'fixture', deadLine: '2100-01-01 00:00:00', usersCount: 1, userLimit: 2 })
    if (path.endsWith('/function/available')) return response(['PLAN','PLAN_WORKFLOW','WORKFLOW'].map(funcName => ({ funcName, status: (options.disabled ?? ['WORKFLOW']).includes(funcName) ? 'disable' : 'enable' })))
    if (path.endsWith('/authorities/company/current')) return response({})
    if (path.endsWith('/listByIdsForDataModule')) return data([{ id: '501', isCanOpen: !options.hidden, isDeleted: false }])
    if (path.endsWith('/kanbanGroup/list')) return response([{ id: 'all', name: '全部', parentGroupId: null, groupList: [], kanbanList: [] }])
    if (path.endsWith('/kanbanGroup/kanbanList')) return response({ groupList: [], kanbanList: ['70','80'].map(id => ({ id, name: '项目' + id, coverId: null })) })
    if (path.endsWith('/kanbanCrud')) return response({ id: q.id, coverId: null })
    if (path.endsWith('/kanbanChildCrud/list')) return response(apps.filter(item => item.project === q.kanbanId).map(item => ({ type: 'workflow', id: '3' + item.id, flowApplicationId: item.id, name: item.name, kanbanId: item.project })))
    if (path.endsWith('/application/appListForSelector')) return data(apps.map(item => ({ id: item.id, name: (item.project ? '项目' + item.project + '-' : '') + item.name })))
    if (path.endsWith('/application/list')) return data(apps.filter(item => !item.project))
    if (path.endsWith('/application')) {
      const item = apps.find(item => item.id === q.id)
      return data({ id: item.id, mode: options.freeTarget && q.id === '102' ? 1 : 0, workflowModuleSubType: item.project ? 'projectWorkflow' : null,
        editControl: { initProcess: !options.noStart, viewAllProcess: true } })
    }
    if (path.endsWith('/process/info/details')) {
      if (q.processInfoId === '701') return data({ id: '701', flowAppId: '102', name: input.name, from: { id: options.wrongFrom ? '501_602' : '501_601', type: 'childProcessStep' }, belongToProjectId: options.wrongReadback ? '999' : childProject })
      return data({ id: '501', flowAppId: '101', belongToProjectId: parentProject, name: '父实例', status: 'doing',
        processInfoStepList: [{ id: '601', originId: '201', stepType: 'childProcess', status: 'doing' }] })
    }
    if (path.endsWith('/process/info/step')) return data({ id: '601', processInfoId: '501', applicationId: '101', editControl: { fillStepForm: !options.noFill } })
    if (path.endsWith('/step/list/auditsAndForms')) return data({ fields: [] })
    if (path.endsWith('/step/operate/status')) return data({ cancelDone: options.cancelDone === true })
    if (path.endsWith('/childProcess/step/config')) {
      assert.equal(q.stepInfoId, '201')
      return data(options.config ?? { childProcessMode: 1, singleApplicationInfo: { id: '102', name: '子应用' } })
    }
    if (path.endsWith('/application/process/identities')) {
      assert.equal(q.id, '102')
      return data([{ id: '33', users: [{ id: '81' }] }])
    }
    if (path.endsWith('/process/info/start')) {
      starts.push(JSON.parse(init.body))
      return data({ id: '701', processInfoId: '701' })
    }
    if (path.endsWith('/childProcess/processInfo/list')) {
      assert.equal(q.childProcessStepId, '601')
      return data(options.noRelation ? [] : [{ id: '701' }])
    }
    throw Error('unexpected request ' + path)
  }
  return { starts, calls, run: (name = command, args = input) => executeWorkflow(ctx, flow(name), args, session, { approved: true, transport }) }
}

test('automatically starts a project child without independent workflow entitlement and verifies its own project', async () => {
  const f = fixture({ childProject: '80' })
  const out = (await f.run()).result
  assert.deepEqual(f.starts, [{ name: input.name, userId: '81', applicationId: '102', identities: [{ id: '33', userIds: '81' }], fromWhere: 'childProcessStep', fromId: '501_601' }])
  assert.ok(!f.calls.some(path => path.endsWith('/application/list')))
  assert.equal(out.relationVerified, true)
  assert.equal(out.parentScope.projectId, '70')
  assert.deepEqual(out.target, { command: 'project workflow instance inspect', projectId: '80', processId: '701' })
  assert.equal((await fixture().run(projectCommand, { ...input, projectId: '70' })).result.target.projectId, '70')
})

test('child and parent can belong to different workflows, standalone callers keep the original inputs', async () => {
  for (const parentProject of [null, '70']) for (const childProject of [null, '80']) {
    const f = fixture({ parentProject, childProject, disabled: [] })
    const out = (await f.run(command, { ...input, applicationId: '102' })).result
    assert.equal(f.starts.length, 1)
    assert.equal(out.target.command, (childProject ? 'project ' : '') + 'workflow instance inspect')
    assert.equal(out.target.projectId, childProject ?? undefined)
  }
})

test('child start refuses invalid scopes, step or target permission and ambiguous target before submitting', async () => {
  for (const [opts, cmd, args, code] of [
    [{}, projectCommand, { ...input, projectId: '80' }, 'WORKFLOW_SCOPE_MISMATCH'],
    [{}, command, { ...input, stepId: '201' }, 'FORBIDDEN'],
    [{}, command, { ...input, applicationId: '101' }, 'FORBIDDEN'],
    [{ hidden: true }, command, input, 'FORBIDDEN'],
    [{ noFill: true }, command, input, 'FORBIDDEN'],
    [{ cancelDone: true }, command, input, 'FORBIDDEN'],
    [{ noStart: true }, command, input, 'FORBIDDEN'],
    [{ freeTarget: true }, command, input, 'FORBIDDEN'],
    [{ childProject: null }, command, input, 'FORBIDDEN'],
    [{ disabled: ['PLAN_WORKFLOW'] }, command, input, 'FEATURE_DISABLED'],
    [{ config: { childProcessMode: 2, applicationInfoList: [{ id: '102' }, { id: '103' }] } }, command, input, 'CONTEXT_MISSING'],
    [{ config: { childProcessMode: 3 } }, command, { ...input, applicationId: '101' }, 'FORBIDDEN'],
  ]) {
    const f = fixture(opts)
    await assert.rejects(f.run(cmd, args), error => { assert.equal(error.code, code, error.message); return true })
    assert.equal(f.starts.length, 0)
  }
})

test('child start reports failed relation or readback with the created ID and never replays', async () => {
  for (const options of [{ noRelation: true }, { wrongReadback: true }, { wrongFrom: true }]) {
    const f = fixture(options)
    await assert.rejects(f.run(), error => error.code === 'BUSINESS_ASSERTION_FAILED' && error.details.resources.processId === '701' && error.details.writeReplay === false)
    assert.equal(f.starts.length, 1)
  }
  assert.equal(workflowSchema(flow(command)).scope.kind, 'automatic')
  assert.equal(workflowSchema(flow(projectCommand)).scope.kind, 'project')
})
