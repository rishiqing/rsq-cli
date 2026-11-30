import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalog } from '../dist/operations.js'
import { workflows } from '../dist/workflows.js'
import { executeOperation, executeWorkflow } from '../dist/dispatch.js'

const ctx = { environment: 'production', profile: 'fixture' }
const operation = command => catalog.operations.find(op => op.command === command)
const workflow = command => workflows.workflows.find(flow => flow.command === command)
const identity = { userId: '101', teamId: '201', username: 'fixture', userFrom: 'wp' }
const legacySession = { version: 1, method: 'wps', identity, accessToken: 'fixture-token', expiresAt: Date.now() + 3600000 }
const identityPath = '/task/login/authAjax'
const allStates = '/task/ordercenter/v2/member/state'
const singleState = allStates + '/independent'
const features = '/task/ordercenter/v2/function/available'
const authorities = '/task/authority/v3/authorities/company/current'
const projects = '/task/v1/selectKanban/list'
const projectRows = [{ id: 42, name: 'Fixture project' }]

function service({ wpsPatch = {}, featureStatus = 'enable' } = {}) {
  const orders = {
    rsq: { mainApp: 'rsq', appModule: 0, usersCount: 14, userLimit: 10, vt: 'standard', deadLine: '2099-01-01 00:00:00' },
    wps_plan: { mainApp: 'wps_plan', appModule: 5, usersCount: 14, userLimit: 14, vt: 'project-edition', deadLine: '2099-01-01 00:00:00', ...wpsPatch },
  }
  const calls = []
  async function transport(url, init) {
    const path = url.pathname
    calls.push({ path, query: Object.fromEntries(url.searchParams) })
    assert.equal(init.method, 'GET')
    let value
    if (path === identityPath) value = { success: true, id: identity.userId, username: identity.username, oauth: { userFrom: identity.userFrom }, token: legacySession.accessToken, team: { id: identity.teamId, name: 'Fixture' } }
    else if (path === singleState) value = orders[url.searchParams.get('app') ?? 'rsq']
    else if (path === features) value = [{ funcName: 'PLAN', status: featureStatus }]
    else if (path === authorities) value = { useKanban: true }
    else if (path === projects) value = projectRows
    else if (path === allStates) value = { rsq: orders.rsq, wpsPlan: orders.wps_plan }
    else assert.fail('Unexpected request to ' + path)
    return Response.json(value)
  }
  return { calls, orders, transport }
}

test('the public access report, a business read, and nested workflow steps use the entry application on legacy profiles', async () => {
  const { calls, orders, transport } = service()
  const { result } = await executeWorkflow(ctx, workflow('organization access inspect'), {}, legacySession, { transport })
  assert.deepEqual(result.state, orders.wps_plan)
  assert.equal(result.available, true)
  assert.deepEqual(await executeOperation(ctx, operation('project select list'), {}, legacySession, { transport }), projectRows)
  await executeWorkflow(ctx, workflow('search types'), {}, legacySession, { transport })
  // Inspect performs one state read, project selection performs one, and search has both a preflight and a nested state read.
  assert.deepEqual(calls.filter(c => c.path === singleState).map(c => c.query.app), Array(4).fill('wps_plan'))
  assert.deepEqual(calls.filter(c => c.path === features).map(c => c.query.vt), Array(3).fill(orders.wps_plan.vt))
})

test('true over-capacity, expiration and disabled features block reads and confirmed writes before business HTTP', async () => {
  for (const [method, overrides, code] of [
    ['password', {}, 'COMPANY_OVER_CAPACITY'],
    ['wps', { wpsPatch: { usersCount: 15 } }, 'COMPANY_OVER_CAPACITY'],
    ['wps', { wpsPatch: { deadLine: '2000-01-01 00:00:00' } }, 'COMPANY_EXPIRED'],
    ['wps', { featureStatus: 'disable' }, 'FEATURE_DISABLED'],
  ]) {
    for (const kind of ['read','write']) {
      const { calls, transport } = service(overrides)
      const supplied = { ...legacySession, method }
      const options = { approved: true, transport }
      const run = kind === 'read' ? executeOperation(ctx, operation('project select list'), {}, supplied, options)
        : executeWorkflow(ctx, workflow('project remove'), { projectId: '42' }, supplied, options)
      await assert.rejects(run, { code })
      const paths = code === 'FEATURE_DISABLED' ? [identityPath, singleState, features, authorities] : [identityPath, singleState]
      assert.deepEqual(calls.map(c => c.path), paths)
      assert.equal(calls[1].query.app, method === 'wps' ? 'wps_plan' : 'rsq')
    }
  }
})

test('direct entitlement commands preserve all-app discovery and reject product overrides or mismatched orders', async () => {
  const { calls, orders, transport } = service()
  const single = operation('organization entitlement state')
  await assert.rejects(executeOperation(ctx, single, { query: { app: 'rsq' } }, legacySession, { transport }), { code: 'INVALID_INPUT' })
  assert.deepEqual(calls, [])
  assert.deepEqual(await executeOperation(ctx, single, {}, legacySession, { transport }), orders.wps_plan)
  assert.deepEqual(await executeOperation(ctx, operation('organization entitlement applications'), {}, legacySession, { transport }), { rsq: orders.rsq, wpsPlan: orders.wps_plan })
  assert.deepEqual(calls, [{ path: singleState, query: { app: 'wps_plan' } }, { path: allStates, query: {} }])
  for (const wpsPatch of [{ mainApp: 'rsq', appModule: 0 }, { appModule: 0 }]) {
    const fixture = service({ wpsPatch })
    await assert.rejects(executeOperation(ctx, single, {}, legacySession, fixture), { code: 'ENTITLEMENT_UNAVAILABLE' })
    await assert.rejects(executeOperation(ctx, operation('project select list'), {}, legacySession, fixture), { code: 'ENTITLEMENT_UNAVAILABLE' })
    assert.deepEqual(fixture.calls.map(c => c.path), [singleState, identityPath, singleState])
  }
})
