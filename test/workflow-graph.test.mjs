import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildWorkflowGraph, parseWorkflowGraph } from '../dist/workflow-graph.js'
import { prepareWorkflowLifecycle, verifyWorkflowLifecycle, describeWorkflowArrangement } from '../dist/workflow-lifecycle.js'
const application = { id: '8001', name: '<流程 & "应用">', editControl: { flowConfig: true } }
const steps = [{ id: '8101', name: '<填写 & "内容">' }, { id: '8102', name: '确认' }]
const links = [{ from: 'start', to: '8101' }, { from: '8101', to: '8102' }, { from: '8102', to: 'end' }]
test('workflow graph roundtrip preserves explicit edges and safely escapes names', () => {
  const graph = buildWorkflowGraph(application, steps, links), parsed = parseWorkflowGraph(graph.content)
  assert.deepEqual(parsed.edges, graph.edges)
  assert.equal(parsed.nodes[0].name, steps[0].name)
  assert.match(parsed.version, /^[a-f0-9]{64}$/)
  assert.doesNotMatch(graph.content, /name="<填写/)
})
test('workflow graph refuses foreign steps, duplicate links and disconnected definitions', () => {
  for (const invalid of [
    [...links, { from: '8101', to: '9999' }], [...links, links[0]],
    [{ from: 'start', to: '8101' }, { from: '8101', to: 'end' }],
    [...links, { from: 'end', to: '8101' }],
  ]) assert.throws(() => buildWorkflowGraph(application, steps, invalid), { code: 'INVALID_INPUT' })
})
test('workflow graph rejects entities and checks the current arrangement before replacing it', () => {
  assert.throws(() => parseWorkflowGraph('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///secret">]><definitions/>'), { code: 'CONTEXT_MISSING' })
  const graph = buildWorkflowGraph(application, steps, links)
  const results = { priorListeners: { data: [] }, source: { data: application }, steps: { data: steps }, arrangement: { data: { stepInfoAdjustXml: graph.content } } }
  assert.throws(() => prepareWorkflowLifecycle('workflow-lifecycle-graph-apply', { applicationId: '8001', links, expectedArrangement: '0'.repeat(64) }, results, null), { code: 'CONTEXT_CONFLICT' })
  const actual = prepareWorkflowLifecycle('workflow-lifecycle-graph-apply', { applicationId: '8001', links, expectedArrangement: parseWorkflowGraph(graph.content).version }, results, null)
  assert.equal(actual.body.applicationId, '8001')
  assert.deepEqual(actual.body.conditionIds, [])
  assert.deepEqual(actual.body.stepInfoListenerVOList, [])
  assert.deepEqual(parseWorkflowGraph(actual.body.content).edges, graph.edges)
})

const command = 'workflow-lifecycle-graph-apply'
function state(xml = buildWorkflowGraph(application, steps, links).content, prior = [], definitions = steps) {
  return { source: { data: { ...application, mode: 0 } }, steps: { data: definitions }, arrangement: { data: { stepInfoAdjustXml: xml } }, priorListeners: { data: prior } }
}
function save(results, changes = {}) {
  const input = { applicationId: application.id, expectedArrangement: describeWorkflowArrangement(results).arrangementVersion, ...changes }
  return prepareWorkflowLifecycle(command, input, results, { identity: { userId: '701' } }).body
}
test('atomic action creation, independent deployment readback and explicit removal preserve the execution path', () => {
  const results = state()
  const edits = { actionEdits: [{ op: 'add', type: 'skip-flow', from: '8101', to: '8102', skipStepId: '8101' }] }
  const body = save(results, edits), parsed = parseWorkflowGraph(body.content)
  assert.deepEqual(body.stepInfoListenerVOList, [{ applicationId: application.id, type: 'backProcessListener', startNodeId: '8101', endNodeId: '8102', skipNodeId: '8101' }])
  assert.equal(parsed.actions.length, 1)
  const actionId = parsed.actions[0].nodeId
  assert.deepEqual(parsed.actions[0], { nodeId: actionId, type: 'skip-flow', from: '8101', to: '8102', skipStepId: '8101' })
  assert.deepEqual(parsed.edges, buildWorkflowGraph(application, steps, links).edges)
  assert.match(body.content, /g6:isAutoBack="true"/)
  assert.ok(parsed.connections.some(edge => edge.from === '8101' && edge.to === actionId && !edge.editable))
  const after = { ...results, verifiedGraph: { data: { stepInfoAdjustXml: body.content } }, verifiedListeners: { data: body.stepInfoListenerVOList } }
  verifyWorkflowLifecycle({}, after, 'verifiedGraph')
  verifyWorkflowLifecycle({}, { ...after, verifiedGraph: { data: { stepInfoAdjustXml: body.content.replace('<process id="flow8001"', '<process id="flow8001_1796024895179"') } } }, 'verifiedGraph')
  verifyWorkflowLifecycle({}, after, 'verifiedListeners')
  assert.throws(() => verifyWorkflowLifecycle({}, { ...after, verifiedListeners: { data: [] } }, 'verifiedListeners'), { code: 'BUSINESS_ASSERTION_FAILED' })
  assert.throws(() => verifyWorkflowLifecycle({}, { ...after, verifiedGraph: results.arrangement }, 'verifiedGraph'), { code: 'BUSINESS_ASSERTION_FAILED' })
  const cleared = save(state(body.content, body.stepInfoListenerVOList), { actionEdits: [{ op: 'remove', nodeId: actionId }] })
  assert.deepEqual(cleared.stepInfoListenerVOList, [])
  assert.deepEqual(parseWorkflowGraph(cleared.content).connections.map(c => [c.from, c.to]).sort(), links.map(c => [c.from, c.to]).sort())
  assert.throws(() => save(state(body.content, [])), { code: 'CONTEXT_CONFLICT' })
  assert.throws(() => save(results, { actionEdits: [{ ...edits.actionEdits[0], skipStepId: '8102' }] }), { code: 'INVALID_INPUT' })
  assert.throws(() => save({ ...results, source: { data: { ...application, editControl: { flowConfig: false } } } }, edits), { code: 'FORBIDDEN' })
  assert.throws(() => save({ ...results, source: { data: { ...application, mode: 1 } } }, edits), { code: 'INVALID_INPUT' })
})
test('browser-authored branch, execution expression, listener settings and webhook data survive an unrelated edit', () => {
  const base = buildWorkflowGraph(application, steps, links).content
  const original = base.replace(/(<bpmndi:BPMNShape[^>]*bpmnElement="userTask810[12]")/g, '$1 g6:branchTaskConditionId="branchTask_8101_71"')
    .replace('id="userTask8102-endEvent1" sourceRef="userTask8102" targetRef="endEvent1"/>',
      'id="userTask8102-endEvent1" sourceRef="userTask8102" targetRef="endEvent1"><conditionExpression>approved</conditionExpression></sequenceFlow>')
  const inserted = save(state(original, [], [...steps, { id: '8103', name: '复核' }]), {
    branchEdits: [{ conditionId: '71', from: '8101', to: '8102', insertStepId: '8103' }],
    actionEdits: [{ op: 'add', type: 'close-flow', from: '8103', to: '8102' }],
  })
  assert.deepEqual(inserted.conditionIds, ['71'])
  assert.match(inserted.content, /<conditionExpression>approved<\/conditionExpression>/)
  assert.ok(parseWorkflowGraph(inserted.content).connections.some(edge => edge.from === '8101' && edge.to === '8103' && edge.conditionId === '71' && edge.editable))
  const message = inserted.content.replace('g6:actionNodeType="close-flow"', 'g6:actionNodeType="send-message" g6:senderType="user" g6:receiverWebhookSecret="private-fixture" g6:receiverRoleList="[]"')
  const prior = inserted.stepInfoListenerVOList.map(row => ({ ...row, type: 'sendMessageListener' }))
  const results = state(message, prior)
  assert.throws(() => save(results), {code:'BUSINESS_CONTEXT_REQUIRED'})
  const preserved = save(results, {rebindMessageSenderNodeIds:[parseWorkflowGraph(message).actions[0].nodeId]})
  assert.equal(preserved.content, message)
  assert.equal(preserved.stepInfoListenerVOList[0].sendMessageParam.senderUserId, '701')
  assert.equal(preserved.stepInfoListenerVOList[0].sendMessageParam.receiverWebhookSecret, 'private-fixture')
  assert.deepEqual(preserved.stepInfoListenerVOList[0].sendMessageParam.receiverRoleList, [])
  assert.ok(!JSON.stringify(describeWorkflowArrangement(results)).includes('private-fixture'))
  assert.throws(() => verifyWorkflowLifecycle({}, { ...results, verifiedGraph: { data: {stepInfoAdjustXml: message.replace('private-fixture', 'changed')} } }, 'verifiedGraph'), { code: 'BUSINESS_ASSERTION_FAILED' })
  assert.throws(() => save(state(original, [], [...steps, { id: '8103' }]), { branchEdits: [{ conditionId: '72', from: '8101', to: '8102', insertStepId: '8103' }] }), { code: 'INVALID_INPUT' })
})

test('normal graph command confirms locally, sends one combined write and independently reads deployed listeners', async () => {
  const { workflows, runWorkflow } = await import('../dist/workflows.js')
  const ctx = { environment: 'production', profile: 'mock' }
  const session = { version: 1, method: 'password', identity: { userId: '777', username: 'mock', teamId: '888' }, accessToken: 'mock', expiresAt: Date.now() + 3600000 }
  const flow = workflows.workflows.find(f => f.command === 'workflow configuration graph apply')
  let xml = buildWorkflowGraph(application, steps, links).content, listeners = [], writes = 0, listenerReads = 0, diagramReads = 0
  const json = data => new Response(JSON.stringify({ code: 200, data }), {headers:{'content-type':'application/json'}})
  const transport = async (url, req) => {
    if (url.pathname.endsWith('/application')) return json({ ...application, mode: 0 })
    if (url.pathname.endsWith('/recursive/tree/list')) return json(steps)
    if (url.pathname.endsWith('/adjust/init')) { diagramReads++; return json({stepInfoAdjustXml: xml}) }
    if (url.pathname.endsWith('/listener/list')) { listenerReads++; return json(listeners) }
    assert.equal(url.pathname, '/task/workflow/step/info/adjust/save/with-actions')
    assert.equal(req.method,'POST')
    const body = JSON.parse(req.body)
    writes++; xml = body.content; listeners = body.stepInfoListenerVOList
    assert.deepEqual(body.conditionIds, [])
    return json(null)
  }
  const input = { applicationId: application.id, expectedArrangement: parseWorkflowGraph(xml).version, actionEdits:[{op:'add',type:'close-flow',from:'8101',to:'8102'}] }
  const dry = await runWorkflow(ctx, flow, input, null, {dryRun:true,transport:()=>assert.fail('dry-run contacted the network')})
  assert.equal(dry.dryRun,true)
  await assert.rejects(runWorkflow(ctx, flow,input,session,{transport}),{code:'CONFIRMATION_REQUIRED'})
  assert.equal(writes, 0)
  const output = await runWorkflow(ctx, flow, input,session,{approved:true,transport})
  assert.equal(output.result.actions[0].type,'close-flow')
  assert.equal(diagramReads,2)
  assert.equal(listenerReads,2)
  assert.equal(writes,1)
})

test('existing diagrams with combo membership keep active conditions; ambiguous historical groups stop before saving', () => {
  const base = buildWorkflowGraph(application, steps, links).content
  for (const key of ['g6:comboId','g6:branchTaskConditionId']) {
    const legacy = base.replace('bpmnElement="userTask8101"', 'bpmnElement="userTask8101" '+key+'="combo_8102_9007199254740999"')
    assert.deepEqual(save(state(legacy)).conditionIds, ['9007199254740999'])
  }
  const unbound = base.replace('</bpmndi:BPMNPlane>', '<g6:BPMNCombo g6:conditionText="分支"/></bpmndi:BPMNPlane>')
  assert.throws(() => save(state(unbound)), {code:'CONTEXT_MISSING'})
})

test('deployed notification rich content wins over the browser drawing plain-text preview', () => {
  const original = save(state(), {actionEdits:[{op:'add',type:'close-flow',from:'8101',to:'8102'}]})
  const xml = original.content.replace('g6:actionNodeType="close-flow"', 'g6:actionNodeType="notify-flow" g6:noticeContent="确认" g6:userIds="123"')
  const stored = [{...original.stepInfoListenerVOList[0],type:'noticeProcessListener',noticeContent:'<b>确认</b>'}]
  const results = state(xml, stored)
  const preserved = save(results)
  assert.equal(preserved.stepInfoListenerVOList[0].noticeContent,'<b>确认</b>')
  assert.equal(preserved.stepInfoListenerVOList[0].userIds,'123')
  assert.throws(() => verifyWorkflowLifecycle({}, {...results, verifiedListeners:{data:[{...stored[0],noticeContent:'确认'}]}}, 'verifiedListeners'), {code:'BUSINESS_ASSERTION_FAILED'})
})

test('deployment canonicalizes a copied application process ID and name while the graph comparison still checks node names', () => {
  const before = buildWorkflowGraph({id:'7001',name:'旧模板'},steps,links).content
  const results = state(before), body = save(results)
  assert.equal(body.content,before)
  const saved = body.content.replace('id="flow7001" name="旧模板"', 'id="flow8001_1780000000000" name="&lt;流程 &amp; &quot;应用&quot;&gt;"')
  verifyWorkflowLifecycle({}, {...results,verifiedGraph:{data:{stepInfoAdjustXml:saved}}},'verifiedGraph')
  for(const changed of [saved.replace('id="flow8001_1780000000000"','id="flow8002_1780000000000"'),saved.replace('name="确认"', 'name="错误步骤"')]){
    assert.throws(() => verifyWorkflowLifecycle({}, {...results,verifiedGraph:{data:{stepInfoAdjustXml:changed}}},'verifiedGraph'),{code:'BUSINESS_ASSERTION_FAILED'})
  }
})
