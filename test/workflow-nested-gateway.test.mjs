import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Builder } from 'xml2js'
import { attrs, branchMarker, children, geometry, parseWorkflowGraph, prepareArrangement, readDocument, shapeId } from '../dist/workflow-graph.js'
import { gatewayXml } from '../dist/workflow-gateway-graph.js'

const app = { id: '101', mode: 0 }
const steps = ['19', '20', '21', '22', '23', '24'].map(id => ({ id, name: 'Step ' + id, stepType: 'normal' }))
const arm = (conditionId, stepIds) => ({ conditionId, stepIds, expression: '(number500==' + conditionId + ')' })
const webDiagram = readFileSync(new URL('./fixtures/workflow-branch-exclusive.xml', import.meta.url), 'utf8')
const prepare = (xml, edits = {}) => prepareArrangement(
  { applicationId: app.id, expectedArrangement: parseWorkflowGraph(xml).version, ...edits },
  { stepInfoAdjustXml: xml }, app, steps, '7',
).body
const anchor = prepare(webDiagram, { branchEdits: [
  { conditionId: '7', from: 'parallelGateway_19_7_left', to: 'parallelGateway_19_7_right', insertStepId: '20' },
  { conditionId: '7', from: '20', to: 'parallelGateway_19_7_right', insertStepId: '21' },
] }).content
const nestedArms = [arm('30', ['21']), arm('31', ['22'])]

test('nesting retains outer conditions, the other arm’s action, and the original continuation', () => {
  const nested = gatewayXml(anchor, '20', 'inclusive', nestedArms, steps)
  const before = prepare(anchor), after = prepare(nested)
  assert.deepEqual(after.conditionIds, ['30', '31', '7', '8'])
  assert.deepEqual(after.stepInfoListenerVOList, before.stepInfoListenerVOList)
  assert.equal(after.stepInfoListenerVOList[0].type, 'suspendProcessListener')
  const graph = readDocument(nested), outerFlows = children(readDocument(anchor).process, 'sequenceFlow')
  const flows = children(graph.process, 'sequenceFlow')
  const replacements = ['userTask20-userTask21', 'userTask21-parallelGateway_19_7_right']
  // Compare complete flow records so changes to the existing default route or expressions are caught.
  for (const flow of outerFlows) {
    const saved = flows.find(item => attrs(item).id === attrs(flow).id)
    if (replacements.includes(attrs(flow).id)) assert.equal(saved, undefined)
    else assert.deepEqual(saved, flow)
  }
  const outgoing = id => flows.filter(flow => attrs(flow).sourceRef === id).map(flow => attrs(flow).targetRef).sort()
  assert.deepEqual(outgoing('userTask20'), ['inclusiveGateway_userTask20'])
  assert.deepEqual(outgoing('inclusiveGateway_userTask20'), ['inclusiveGateway20', 'parallelGateway_20_30_left', 'parallelGateway_20_31_left'])
  assert.deepEqual(outgoing('parallelGateway_20_30_left'), ['userTask21'])
  assert.deepEqual(outgoing('userTask21'), ['parallelGateway_20_30_right'])
  assert.deepEqual(outgoing('parallelGateway_20_30_right'), ['inclusiveGateway20'])
  assert.deepEqual(outgoing('parallelGateway_inclusiveGateway20'), ['parallelGateway_19_7_right'])
  const shape = id => geometry(graph).shapes.find(node => shapeId(node) === id)
  for (const id of ['userTask20', 'inclusiveGateway20']) assert.equal(branchMarker(shape(id)), 'branchTask_19_7')
  assert.equal(branchMarker(shape('userTask21')), 'branchTask_20_30')
  assert.equal(branchMarker(shape('userTask22')), 'branchTask_20_31')
  const connection = parseWorkflowGraph(nested).connections.find(edge => edge.from === 'inclusiveGateway20' && edge.to === 'parallelGateway_19_7_right')
  assert.equal(connection.conditionId, '7')

  const deeper = gatewayXml(nested, '21', 'exclusive', [arm('40', ['23']), arm('41', [])], steps)
  assert.deepEqual(prepare(deeper).conditionIds, ['30', '31', '40', '41', '7', '8'])
  assert.ok(parseWorkflowGraph(deeper).edges.some(edge => edge.from === 'parallelGateway_exclusiveGateway21' && edge.to === 'parallelGateway_20_30_right'))
})

test('the selected steps must belong to the same path; sibling lanes cannot be moved into another gateway', () => {
  const nested = gatewayXml(anchor, '20', 'exclusive', nestedArms, steps)
  assert.throws(() => gatewayXml(nested, '21', 'inclusive', [arm('40', ['22']), arm('41', [])], steps), { code: 'INVALID_INPUT' })
  assert.throws(() => gatewayXml(nested, '20', 'inclusive', [arm('40', ['23']), arm('41', [])], steps), { code: 'INVALID_INPUT' })
  const damaged = readDocument(anchor)
  const source = geometry(damaged).shapes.find(shape => shapeId(shape) === 'userTask20')
  attrs(source)['g6:branchTaskConditionId'] = 'branchTask_19_8'
  const invalidOwner = new Builder().buildObject(damaged.xml)
  assert.throws(() => gatewayXml(invalidOwner, '20', 'exclusive', [arm('40', ['23']), arm('41', [])], steps), { code: 'INVALID_INPUT' })
})
