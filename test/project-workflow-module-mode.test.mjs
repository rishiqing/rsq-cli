import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runWorkflow, workflows } from '../dist/workflows.js'

const context = { environment: 'production', profile: 'fixture' }
const session = { version: 1, method: 'password', accessToken: 'fixture', identity: { userId: '1', teamId: '7' }, expiresAt: Date.now() + 3600000 }
const targets = [
  { command: 'project module create', parent: { projectId: '6001' }, kanbanId: '6001' },
  { command: 'project template module create', parent: { coverId: '6002' }, kanbanId: '6003' },
]
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })

function fixture(target, app = { id: '8002', mode: 1 }) {
  const bodies = [], queries = []
  const module = { id: '7001', name: '验收流程', type: 'workflow', kanbanId: target.kanbanId }
  const transport = async (url, init) => {
    if (url.pathname === '/task/workflow/application') {
      queries.push(url.searchParams.get('id'))
      return json({ code: 200000, data: app })
    }
    if (url.pathname === '/task/v4/template') return json({ id: '6002', name: '验收模板', templateKanbanId: target.kanbanId, withEdit: true })
    assert.equal(init.headers.get('Plan-Type'), target.parent.coverId ? 'template' : null)
    if (url.pathname.endsWith('/list')) {
      assert.equal(url.searchParams.get('kanbanId'), target.kanbanId)
      return json([{ ...module, id: '7002', flowApplicationId: '8001' }, { ...module, flowApplicationId: '8002' }])
    }
    assert.equal(url.pathname, '/task/v1/kanbanChildCrud')
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      assert.equal(String(body.kanbanId), target.kanbanId)
      bodies.push(body)
    } else {
      assert.equal(init.method, 'GET')
      assert.equal(url.searchParams.get('id'), module.id)
    }
    return json(module)
  }
  const flow = workflows.workflows.find(item => item.command === target.command)
  const create = input => runWorkflow(context, flow, { ...target.parent, type: 'workflow', name: module.name, ...input }, session, { transport })
  return { create, bodies, queries }
}

for (const target of targets) {
  test(`${target.command} sends the web subtype and verifies the newly bound application for each explicit mode`, async () => {
    for (const [mode, expected] of [['free', 1], ['general', 0]]) {
      const f = fixture(target, { id: 8002, mode: expected })
      const result = await f.create({ mode })
      assert.equal(result.resources.moduleId, '7001')
      assert.equal(f.bodies.length, 1)
      assert.equal(f.bodies[0].workflowModuleSubType, 'projectWorkflow')
      assert.equal(f.bodies[0].mode, mode)
      assert.deepEqual(f.queries, ['8002'])
      assert.ok(result.completedSteps.includes('verifiedWorkflowMode'))
    }
  })

  test(`${target.command} preserves default creation, rejects irrelevant mode, and reports mismatched readback without recreating`, async () => {
    const f = fixture(target)
    await assert.rejects(f.create({ type: 'task', mode: 'free' }), { code: 'INVALID_INPUT' })
    assert.equal(f.bodies.length, 0)
    await f.create({})
    assert.equal(Object.hasOwn(f.bodies[0], 'workflowModuleSubType'), false)
    assert.equal(Object.hasOwn(f.bodies[0], 'mode'), false)
    assert.deepEqual(f.queries, [])
    for (const app of [{ id: '8002', mode: 0 }, { id: '8001', mode: 1 }]) {
      const failed = fixture(target, app)
      await assert.rejects(failed.create({ mode: 'free' }), error => {
        assert.equal(error.code, 'BUSINESS_ASSERTION_FAILED')
        assert.equal(error.details.failedStep, 'verifiedWorkflowMode')
        assert.equal(error.details.resources.moduleId, '7001')
        return true
      })
      assert.equal(failed.bodies.length, 1)
      assert.deepEqual(failed.queries, ['8002'])
    }
  })
}
