import assert from 'node:assert/strict'
import test from 'node:test'
import { executeWorkflow } from '../dist/dispatch.js'
import { workflows, workflowSchema } from '../dist/workflows.js'

const version = 'a'.repeat(64)
const workflow = command => {
  const found = workflows.workflows.find(flow => flow.command === command)
  assert.ok(found, command)
  return found
}
const preview = (command, input) => executeWorkflow(
  { environment: 'production', profile: 'offline-contract' },
  workflow(command), input, null,
  { dryRun: true, transport: () => assert.fail('An offline preview made an HTTP request') }
)
const branches = [
  { stepIds: ['12'], rule: { fieldId: '31', operator: 'gt', value: 5000 } },
  { stepIds: ['13'], otherwise: true },
]
const choiceBranches = [
  { stepIds: ['12'], rule: { fieldId: '41', operator: 'anyOf', options: ['差旅', '住宿'] } },
  { stepIds: ['13'], rule: { fieldId: '41', operator: 'anyOf', options: ['采购'] } },
  { stepIds: [], rule: { fieldId: '41', operator: 'anyOf', options: ['其他'] } },
]
const config = {
  'notify-flow': { title: 'Completed', content: 'Reviewed', userIds: ['81'] },
  'send-message': { senderType: 'webhook', title: 'Completed', content: 'Reviewed', webhookUrl: 'https://example.invalid/private-address', webhookSecret: 'private-signature-fixture' },
  'start-flow': { name: 'Schedule payment', applicationId: '201', userIds: ['81'] },
  'data-change': { stepId: '11', fieldId: '32', changes: [{ fieldId: 'fldTitle', operator: 'is', value: 'Approved' }] },
}

for (const prefix of ['workflow', 'project workflow']) {
  const scope = prefix === 'workflow' ? {} : { projectId: '70' }
  const graph = prefix + ' configuration graph '
  const gate = prefix + ' configuration gateway create'
  const context = prefix + ' configuration action context'
  const target = { ...scope, applicationId: '101' }
  test(prefix + ' exposes all new graph operations from inspect and previews them offline', async () => {
    const entry = workflowSchema(workflow(graph + 'inspect'))
    for (const name of [graph + 'apply', gate, context]) {
      assert.ok(entry.relatedCommands.includes(name), name)
      assert.equal(workflowSchema(workflow(name)).executable, true)
    }
    const plan = await preview(gate, { ...target, stepId: '11', expectedArrangement: version, branches })
    assert.equal(plan.dryRun, true)
    assert.equal(plan.effect, 'destructive')
    assert.ok(plan.steps.some(step => step.command === 'workflow step branch-default create'))
    const choicePlan = await preview(gate, { ...target, stepId: '11', expectedArrangement: version, branches: choiceBranches })
    assert.ok(choicePlan.steps.some(step => step.command === 'workflow step branch create'))
    await preview(context, { ...target, from: '11', to: '12', actionType: 'data-change', stepId: '11', fieldId: '32' })
    for (const [type, details] of Object.entries(config)) {
      const result = await preview(graph + 'apply', {
        ...target, expectedArrangement: version,
        actionEdits: [{ op: 'add', from: '11', to: '12', type, config: details }],
      })
      assert.equal(result.dryRun, true)
      const [lookup] = result.steps.find(step => step.id === 'savedGraph').actionLookups
      assert.equal(lookup.contextCommand, context)
      assert.equal(lookup.permission, 'flowConfig')
      assert.deepEqual(lookup.input, { ...target, from: '11', to: '12', actionType: type,
        ...(type === 'data-change' && { stepId: '11', fieldId: '32' }) })
      if (type === 'start-flow') assert.deepEqual(lookup.target, { command: 'workflow find', applicationId: '201', permission: 'initProcess' })
      else assert.equal(lookup.target, undefined)
      assert.doesNotMatch(JSON.stringify(result), /private-(?:signature-fixture|address)/)
    }
  })
}

test('branch rules and action-specific options are validated during offline planning', async () => {
  const base = { applicationId: '101', stepId: '11', expectedArrangement: version }
  const gate = 'workflow configuration gateway create'
  await assert.rejects(preview(gate, { ...base, branches: [branches[1], branches[0]] }), { code: 'INVALID_INPUT' })
  await assert.rejects(preview(gate, { ...base, branches: [{ ...branches[0], rule: { ...branches[0].rule, operator: 'eq' } }, branches[1]] }), { code: 'INVALID_INPUT' })
  await assert.rejects(preview(gate, { ...base, branches: [...branches, choiceBranches[2]] }), { code: 'INVALID_INPUT' })
  await assert.rejects(preview(gate, { ...base, branches: [choiceBranches[0], branches[1]] }), { code: 'INVALID_INPUT' })
  await assert.rejects(preview('workflow configuration action context', { applicationId: '101', from: '11', to: '12', fieldId: '33' }), { code: 'INVALID_INPUT' })
  for (const [type, invalid] of [
    ['send-message', { ...config['send-message'], senderType: 'user' }],
    ['start-flow', { name: 'No creator', applicationId: '201' }],
    ['data-change', { ...config['data-change'], changes: [{ fieldId: 'fldTitle', operator: 'is', sourceFieldId: '41', value: 'both' }] }],
  ]) {
    await assert.rejects(preview('workflow configuration graph apply', {
      applicationId: '101', expectedArrangement: version,
      actionEdits: [{ op: 'add', type, from: '11', to: '12', config: invalid }],
    }), { code: 'INVALID_INPUT' })
  }
})
