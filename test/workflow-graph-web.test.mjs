import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseWorkflowGraph, prepareArrangement } from '../dist/workflow-graph.js'

const application = { id: '101', mode: 0 }
const steps = [{ id: '19', name: 'Branch' }, { id: '20', name: 'Review' }]
const left = 'parallelGateway_19_7_left', right = 'parallelGateway_19_7_right'
const otherLeft = 'parallelGateway_19_8_left', otherRight = 'parallelGateway_19_8_right'
const listener = { applicationId: application.id, type: 'suspendProcessListener', startNodeId: otherLeft, endNodeId: otherRight }
const insert = { branchEdits: [{ conditionId: '7', from: left, to: right, insertStepId: '20' }] }
const picture = type => readFileSync(new URL('./fixtures/workflow-branch-' + type + '.xml', import.meta.url), 'utf8')
function prepare(xml, edits = {}) {
  const expectedArrangement = parseWorkflowGraph(xml).version
  return prepareArrangement({ applicationId: application.id, expectedArrangement, ...edits },
    { stepInfoAdjustXml: xml, stepInfoConditionList: [{ id: 7, stepInfoId: 19 }, { id: 8, stepInfoId: 19 }] }, application, steps, '7').body
}

for (const type of ['exclusive', 'inclusive']) {
  test('preserves the web-exported ' + type + ' gateway, both empty-step branches and the listener', () => {
    const xml = picture(type)
    const gateway = type + 'Gateway', merge = gateway + '19'
    const graph = parseWorkflowGraph(xml)
    assert.deepEqual(graph.conditionIds, ['7', '8'])
    assert.deepEqual(graph.actions, [{ nodeId: 'actionNode_suspend', type: 'close-flow', from: otherLeft, to: otherRight }])
    assert.deepEqual(graph.connections.map(({ from, to }) => [from, to]), [
      ['start', '19'], ['19', left], [left, right], [right, merge],
      ['19', otherLeft], [otherLeft, 'actionNode_suspend'], ['actionNode_suspend', otherRight], [otherRight, merge], [merge, 'end'],
    ])
    const before = prepare(xml)
    assert.equal(before.content, xml)
    assert.deepEqual(before.stepInfoListenerVOList, [listener])
    assert.deepEqual(before.conditionIds, ['7', '8'])

    const changed = prepare(xml, insert)
    const updated = parseWorkflowGraph(changed.content)
    assert.deepEqual(changed.stepInfoListenerVOList, [listener])
    assert.deepEqual(changed.conditionIds, ['7', '8'])
    assert.deepEqual(updated.actions, graph.actions)
    const paths = edges => edges.map(({ from, to }) => from + '>' + to).sort()
    const original = paths(graph.edges)
    assert.ok(original.includes(merge + '>parallelGateway_' + merge))
    assert.ok(original.includes('parallelGateway_' + merge + '>endEvent1'))
    assert.deepEqual(paths(updated.edges), original.filter(path => path !== left + '>' + right)
      .concat([left + '>userTask20', 'userTask20>' + right]).sort())
    assert.deepEqual(updated.connections.filter(link => link.conditionId === '7').map(({ from, to }) => [from, to]), [[left, '20'], ['20', right]])
    for (const id of ['7', '8']) {
      assert.ok(changed.content.includes('${creatorId == ' + id + '}'))
    }
  })
}

test('reads old combo membership in current diagrams and refuses to submit an unresolved historical group', () => {
  const xml = picture('exclusive')
  const combo = id => '<g6:BPMNCombo id="combo_19_' + id + '"><omgdc:Bounds x="0" y="0" width="120" height="48"/></g6:BPMNCombo>'
  const old = xml.replaceAll('g6:branchTaskConditionId="branchTask_19_7"', 'g6:comboId="combo_19_7"')
    .replaceAll('g6:branchTaskConditionId="branchTask_19_8"', 'g6:branchTaskConditionId="combo_19_8"')
    .replace('</bpmndi:BPMNPlane>', combo('7') + combo('8') + '</bpmndi:BPMNPlane>')
  assert.deepEqual(prepare(old).conditionIds, ['7', '8'])
  assert.deepEqual(prepare(old).stepInfoListenerVOList, [listener])
  const updated = parseWorkflowGraph(prepare(old, insert).content)
  assert.ok(updated.connections.some(edge => edge.from === left && edge.to === '20' && edge.conditionId === '7'))
  assert.throws(() => prepare(old.replaceAll('g6:comboId="combo_19_7"', '')), { code: 'CONTEXT_MISSING' })
})
