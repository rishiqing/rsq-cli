import assert from 'node:assert/strict'
import test from 'node:test'
import { workflowGatewayContext } from '../dist/workflow-gateway-context.js'
import { buildWorkflowGraph } from '../dist/workflow-graph.js'

const steps = ['1', '2', '3'].map(id => ({ id, name: '步骤' + id, formId: id, stepType: 'normal' }))
const application = { id: '7', mode: 0, editControl: { flowConfig: true } }
const links = ['start', '1', '2', '3'].map((from, i) => ({ from, to: ['1', '2', '3', 'end'][i] }))
const { content } = buildWorkflowGraph(application, steps, links)
const forms = [
  { id: '1', fields: [{ id: 11, name: '原金额', type: 2 }, { id: 12, type: 2, tableFieldId: 80 }] },
  { id: '2', fields: [{ id: 21, name: '意见', type: 3, selector: [{ id: 70, value: 'ok', name: '同意' }] }, { id: 22, type: 3, tableField: {} }] },
  { id: '3', fields: [{ id: 31, type: 2 }] },
]
const args = { projectId: '10', applicationId: '7', stepId: '2' }

function runtime(app) {
  return {
    flow: { usageProject: true },
    async existing(command, input) {
      assert.equal(command, 'project workflow configuration inspect')
      assert.deepEqual(input, { projectId: '10', applicationId: '7' })
      return { application: app, steps, forms }
    },
    async call(method, route) {
      assert.equal(method, 'GET')
      switch (route) {
        case '/task/workflow/step/info/adjust/init': return { data: { stepInfoAdjustXml: content } }
        case '/task/v1/department/list': return [{ id: 8, type: 'top', name: '部门', childList: [], userList: [{ id: 81, showName: '办理人' }, { id: 82 }] }]
        case '/task/v1/workflow/list': return { rangeRadio: 'part', range: [{ id: 81 }], rangeDept: [] }
        case '/task/v1/staffGroupCrud/list': return [{ id: 9, name: '评审组', userCount: 1 }, { id: 10, userCount: 0 }]
        default: assert.fail(route)
      }
    },
  }
}

test('gateway context returns selectable fields on upstream steps and the decision step, plus eligible people and groups', async () => {
  const result = await workflowGatewayContext(runtime(application), args)
  assert.deepEqual(result.sources.map(step => [step.stepId, step.fields.map(field => field.fieldId)]), [['1', ['11']], ['2', ['21']]])
  assert.deepEqual(result.sources[1].fields[0].options, [{ id: '70', name: '同意', value: 'ok' }])
  assert.deepEqual(result.users, [{ id: '81', name: '办理人' }])
  assert.deepEqual(result.groups, [{ id: '9', name: '评审组' }])
  assert.deepEqual(result.departments, [{ id: '8', name: '部门' }])
  assert.ok(result.relatedCommands.includes('project workflow configuration gateway create'))
})

test('gateway context checks configuration permission and standard mode before reading the arrangement or directory', async () => {
  for (const app of [{ ...application, mode: 1 }, { ...application, editControl: {} }]) {
    const r = runtime(app)
    r.call = () => assert.fail('no further reads')
    await assert.rejects(workflowGatewayContext(r, args), { code: 'FORBIDDEN' })
  }
})
