import { Builder, parseString } from 'xml2js'
import { createHash, randomBytes } from 'node:crypto'
import { isConfigurableAction } from './workflow-action-edits.js'
import { asObject, parseJson, RsqError, type JsonObject } from './core.js'

const list = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(asObject) : []
const element = (value: JsonObject, name: string) => value[Object.keys(value).find(key => key.split(':').at(-1) === name) ?? name]
const identifier = (value: unknown) => {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) throw new RsqError('CONTEXT_MISSING', '流程图节点需要有效的步骤 ID。', 2)
  return value
}
function readDocument(value: unknown) {
  if (typeof value !== 'string' || value.length > 4 * 1024 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(value)) throw new RsqError('CONTEXT_MISSING', '流程图缺少有效且不含外部实体的 XML。', 5)
  let parsed: unknown, problem: unknown
  parseString(value, { explicitArray: true, explicitRoot: true, strict: true }, (error, data: unknown) => { problem = error; parsed = data })
  if (problem || !parsed) throw new RsqError('CONTEXT_MISSING', '服务端流程图 XML 无法解析。', 5)
  const root = asObject(element(asObject(parsed), 'definitions')), process = list(element(root, 'process'))[0]
  if (!process) throw new RsqError('CONTEXT_MISSING', '服务端流程图没有 process 节点。', 5)
  const diagram = list(element(root, 'BPMNDiagram'))[0]
  const plane = diagram && list(element(diagram, 'BPMNPlane'))[0]
  if (!plane) throw new RsqError('CONTEXT_MISSING', '无法识别当前流程图布局。', 5)
  return { xml: asObject(parsed), process, plane }
}
type Diagram = ReturnType<typeof readDocument>
function children(parent: JsonObject, name: string, defaultName = name): JsonObject[] {
  const key = Object.keys(parent).find(key => key.split(':').at(-1) === name) ?? defaultName
  parent[key] ??= []
  return parent[key] as JsonObject[]
}
const attrs = (node: JsonObject) => asObject(node.$)
const shapeId = (shape: JsonObject) => String(attrs(shape).bpmnElement)
const publicId = (id: string) => id === 'startEvent1' ? 'start' : id === 'endEvent1' ? 'end' : id.replace(/^userTask(?=[0-9]+$)/, '')
const graphId = (id: unknown) => id === 'start' ? 'startEvent1' : id === 'end' ? 'endEvent1' : /^[1-9][0-9]*$/.test(String(id)) ? 'userTask' + id : String(id)
const invalid = (message: string): never => { throw new RsqError('INVALID_INPUT', message, 2) }
const incomplete = (message: string): never => { throw new RsqError('CONTEXT_MISSING', message, 5) }
function geometry(graph: Diagram) {
  const shapes = children(graph.plane, 'BPMNShape', 'bpmndi:BPMNShape'), edges = children(graph.plane, 'BPMNEdge', 'bpmndi:BPMNEdge')
  const refs = new Map(shapes.map(shape => [String(attrs(shape).id), shapeId(shape)]))
  const connections = edges.map(node => {
    const a = attrs(node), [source, target] = String(a.bpmnElement).split('-')
    return { node, from: refs.get(String(a.sourceElement)) ?? String(a.sourceElement ?? source).replace(/^BPMNShape_/, ''),
      to: refs.get(String(a.targetElement)) ?? String(a.targetElement ?? target).replace(/^BPMNShape_/, ''), back: a['g6:isAutoBack'] === 'true' }
  })
  return { shapes, edges, connections }
}
const listenerTypes: Record<string, string> = { 'close-flow': 'suspendProcessListener', 'skip-flow': 'backProcessListener', 'notify-flow': 'noticeProcessListener', 'send-message': 'sendMessageListener', 'start-flow': 'processInfoStartListener', 'data-change': 'datasheetEditListener' }
function actionBindings(graph: Diagram) {
  const { shapes, connections } = geometry(graph)
  return shapes.filter(shape => attrs(shape)['g6:actionNodeType'] || shapeId(shape).startsWith('actionNode_')).map(shape => {
    const nodeId = shapeId(shape), type = String(attrs(shape)['g6:actionNodeType'])
    const before = connections.filter(edge => edge.to === nodeId && !edge.back), after = connections.filter(edge => edge.from === nodeId && !edge.back)
    const back = connections.filter(edge => edge.from === nodeId && edge.back)
    return { shape, nodeId, type, before, after, back }
  })
}
export function branchMarker(shape: JsonObject | undefined) {
  if (!shape) return undefined
  const a = attrs(shape)
  const marker = a['g6:branchTaskConditionId'] || (a['g6:isBranchTask'] !== 'true' && a['g6:comboId'])
  if (!marker) return undefined
  const parts = /^(?:branchTask|combo)_([1-9][0-9]*)_([1-9][0-9]*)$/.exec(String(marker))
  if (!parts) return incomplete('无法识别当前编排的分支标识。')
  return 'branchTask_' + parts[1] + '_' + parts[2]
}
function branchId(shape: JsonObject | undefined) {
  return branchMarker(shape)?.split('_')[2]
}
function editableEndpoints(edge: DisplayEdge, source?: JsonObject, target?: JsonObject) {
  return Boolean(source && target && !edge.back && !attrs(source)['g6:actionNodeType'] && !attrs(target)['g6:actionNodeType'] &&
    attrs(source)['g6:isBranchTask'] !== 'true' && branchId(source) === branchId(target) && !edge.from.endsWith('_right') && !edge.to.endsWith('_left'))
}
function inspectDocument(graph: Diagram) {
  const { shapes, connections } = geometry(graph)
  const shapeMap = new Map(shapes.map(shape => [shapeId(shape), shape]))
  const conditionIds = [...new Set(shapes.map(branchId).filter((id): id is string => Boolean(id)))].sort()
  const actions = actionBindings(graph).map(({ shape, nodeId, type, before, after, back }) => ({ nodeId, type,
    ...(type === 'send-message' && { senderType: attrs(shape)['g6:senderType'] ?? '' }),
    ...(before.length === 1 && { from: publicId(before[0].from) }), ...(after.length === 1 && { to: publicId(after[0].to) }), ...(back.length === 1 && { skipStepId: publicId(back[0].to) }) }))
  const edges = list(element(graph.process, 'sequenceFlow')).map(flow => ({ from: String(attrs(flow).sourceRef), to: String(attrs(flow).targetRef) }))
  return { processId: attrs(graph.process).id, edges, nodes: list(element(graph.process, 'userTask')).map(node => ({ id: attrs(node).id, name: attrs(node).name })), actions, conditionIds,
    connections: connections.filter(edge => !edge.back).map(edge => {
      const a = branchId(shapeMap.get(edge.from)), b = branchId(shapeMap.get(edge.to))
      return { from: publicId(edge.from), to: publicId(edge.to), editable: editableEndpoints(edge, shapeMap.get(edge.from), shapeMap.get(edge.to)), ...(a && a === b && { conditionId: a }) }
    }) }
}
// The service normalizes repeat/auto markers when reading a diagram. Hash the
// remaining execution and display metadata without publishing action parameters.
// The XML serializer also hoists duplicate g6 namespace declarations to the root.
function graphSignature(graph: Diagram, deployment?: JsonObject) {
  function normalize(value: unknown, key = ''): unknown {
    if (Array.isArray(value)) return value.map(child => normalize(child, key))
    // Deployment wraps each configured numeric expression in one extra pair of
    // parentheses. Compare its single numeric predicate while retaining the full
    // text of arbitrary compound expressions, assignments and listener settings.
    if (key === 'conditionExpression' && value && typeof value === 'object') {
      const node = asObject(value)
      const numeric = typeof node._ === 'string' && /^\$\{(\(+)(number[1-9][0-9]*(?:>=|<=|==|>|<)-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?)(\)+)\}$/.exec(node._)
      if (numeric && numeric[1].length === numeric[3].length) value = { ...node, _: numeric[2] }
    }
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(asObject(value))
      .filter(([key, child]) => !['g6:isRepeat', 'g6:isAutoStep'].includes(key) &&
        !(key === 'xmlns:g6' && child === 'http://bpmn.io/schema/bpmn/g6/1.0')).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, normalize(child,key)]))
    return typeof value === 'number' ? String(value) : value
  }
  // Deployment replaces the display name and process key from the current
  // application, including after cloning/renaming a template.
  const process = { ...graph.process, $: { ...attrs(graph.process), ...(deployment && { name: String(deployment.name ?? '') }),
    id: deployment ? 'flow' + deployment.id : String(attrs(graph.process).id).replace(/^(flow[0-9]+)_[0-9]+$/, '$1') } }
  return createHash('sha256').update(JSON.stringify(normalize([process, graph.plane]))).digest('hex')
}
export function parseWorkflowGraph(value: unknown) {
  const graph = readDocument(value)
  return { signature: graphSignature(graph), version: createHash('sha256').update(value as string).digest('hex'), ...inspectDocument(graph) }
}
const protocolId = (value: unknown) => value === 'start' ? 'startEvent1' : value === 'end' ? 'endEvent1' : 'userTask' + identifier(value)
export function buildWorkflowGraph(application: JsonObject, steps: JsonObject[], links: JsonObject[]) {
  const nodeIds = new Set(steps.map(step => protocolId(String(step.id)))), all = new Set(['startEvent1', 'endEvent1', ...nodeIds])
  if (!steps.length || steps.length > 200 || nodeIds.size !== steps.length || !links.length || links.length > 1000) throw new RsqError('INVALID_INPUT', '流程图需要 1..200 个不重复步骤和明确的连线。', 2)
  const edges = links.map(link => ({ from: protocolId(link.from), to: protocolId(link.to) })), seen = new Set<string>()
  for (const edge of edges) {
    const key = edge.from + '-' + edge.to
    if (!all.has(edge.from) || !all.has(edge.to) || edge.from === 'endEvent1' || edge.to === 'startEvent1' || edge.from === edge.to || seen.has(key)) throw new RsqError('INVALID_INPUT', '流程连线有重复、无效端点或不属于当前应用的步骤。', 2)
    seen.add(key)
  }
  const reached = (start: string, reverse = false) => {
    const result = new Set([start]), queue = [start]
    while (queue.length) {
      const id = queue.shift()!
      for (const edge of edges) if ((reverse ? edge.to : edge.from) === id) {
        const target = reverse ? edge.from : edge.to
        if (!result.has(target)) { result.add(target); queue.push(target) }
      }
    }
    return result
  }
  const fromStart = reached('startEvent1'), toEnd = reached('endEvent1', true)
  if ([...all].some(id => !fromStart.has(id) || !toEnd.has(id))) throw new RsqError('INVALID_INPUT', '每个步骤都必须从开始可达，并能到达结束；未连接步骤不会被静默丢弃。', 2)
  const processId = 'flow' + identifier(String(application.id)), nodes = [
    { id: 'startEvent1', name: '开始', type: 'startEvent' }, ...steps.map(step => ({ id: protocolId(String(step.id)), name: String(step.name ?? ''), type: 'userTask', stepType: step.stepType })), { id: 'endEvent1', name: '结束', type: 'endEvent' },
  ]
  const process = { $: { id: processId, name: String(application.name ?? ''), isExecutable: 'true' }, startEvent: [{ $: { id: 'startEvent1' } }], endEvent: [{ $: { id: 'endEvent1' } }],
    userTask: nodes.filter(node => node.type === 'userTask').map(node => ({ $: { id: node.id, name: node.name } })),
    sequenceFlow: edges.map(edge => ({ $: { id: edge.from + '-' + edge.to, sourceRef: edge.from, targetRef: edge.to } })) }
  const shapes = nodes.map((node, index) => ({ $: { id: 'BPMNShape_' + node.id, bpmnElement: node.id, ...(node.type === 'userTask' && { 'g6:isRepeat': 'stepType' in node && node.stepType === 'repeat' ? 'true' : 'false', 'g6:isAutoStep': 'stepType' in node && node.stepType === 'auto' ? 'true' : 'false' }) },
    'omgdc:Bounds': [{ $: { x: String(index * 200), y: '100', width: node.type === 'userTask' ? '136' : '68', height: node.type === 'userTask' ? '58' : '68' } }] }))
  const definitions = { $: { xmlns: 'http://www.omg.org/spec/BPMN/20100524/MODEL', 'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance', 'xmlns:xsd': 'http://www.w3.org/2001/XMLSchema', 'xmlns:activiti': 'http://activiti.org/bpmn',
    'xmlns:bpmndi': 'http://www.omg.org/spec/BPMN/20100524/DI', 'xmlns:omgdc': 'http://www.omg.org/spec/DD/20100524/DC', 'xmlns:omgdi': 'http://www.omg.org/spec/DD/20100524/DI', 'xmlns:g6': 'http://bpmn.io/schema/bpmn/g6/1.0', targetNamespace: 'http://www.activiti.org/processdef', typeLanguage: 'http://www.w3.org/2001/XMLSchema', expressionLanguage: 'http://www.w3.org/1999/XPath' },
  process: [process], 'bpmndi:BPMNDiagram': [{ $: { id: 'BPMNDiagram_' + processId }, 'bpmndi:BPMNPlane': [{ $: { id: 'BPMNPlane_' + processId, bpmnElement: processId }, 'bpmndi:BPMNShape': shapes,
    'bpmndi:BPMNEdge': edges.map(edge => ({ $: { id: 'BPMNEdge_' + edge.from + '-' + edge.to, bpmnElement: edge.from + '-' + edge.to, sourceElement: 'BPMNShape_' + edge.from, targetElement: 'BPMNShape_' + edge.to }, 'omgdi:waypoint': [{ $: { x: '0', y: '0' } }, { $: { x: '0', y: '100' } }] })) }] }] }
  return { content: new Builder({ renderOpts: { pretty: false }, xmldec: { version: '1.0', encoding: 'UTF-8' } }).buildObject({ definitions }), edges }
}

function listenerPayload(graph: Diagram, applicationId: unknown, userId?: string, rebindSenders: unknown = []) {
  const rebind = new Set(Array.isArray(rebindSenders) ? rebindSenders : [])
  const rows = actionBindings(graph).map(({ shape, nodeId, type, before, after, back }) => {
    if (!listenerTypes[type] || before.length !== 1 || after.length !== 1 || before[0].from.startsWith('actionNode_') || after[0].to.startsWith('actionNode_')) {
      return incomplete('动作缺少有效配置或唯一的前后端点，无法完整保存：' + nodeId)
    }
    const value = (key: string) => attrs(shape)['g6:' + key]
    const json = (key: string) => {
      const raw = value(key)
      if (typeof raw !== 'string' || !raw) return undefined
      try { return parseJson(raw) } catch { return incomplete('动作配置无法解析：' + nodeId + '/' + key) }
    }
    const result: JsonObject = { applicationId, type: listenerTypes[type], startNodeId: before[0].from.replace(/^userTask/, ''), endNodeId: after[0].to.replace(/^userTask/, '') }
    if (type === 'skip-flow') {
      if (back.length !== 1 || !/^userTask[1-9][0-9]*$/.test(back[0].to)) return incomplete('跳转动作缺少唯一的回退步骤。')
      result.skipNodeId = publicId(back[0].to)
    }
    if (type === 'notify-flow') Object.assign(result, { noticeTitle: value('noticeTitle') ?? '', noticeContent: value('noticeContent'), userIds: value('userIds') ?? '', roleIds: value('roleIds') ?? '' })
    if (type === 'send-message') {
      if (value('senderType') === 'user') {
        if (!userId) return incomplete('无法确定发送消息动作的登录身份。')
        if (!rebind.delete(nodeId)) throw new RsqError('BUSINESS_CONTEXT_REQUIRED', '服务端未提供该动作的原发送人。若需像网页一样将发送人设为当前登录身份，请在 rebindMessageSenderNodeIds 中列出对应动作。', 2, { nodeId })
      }
      result.sendMessageParam = { senderType: value('senderType') ?? '', senderUserId: value('senderType') === 'user' ? userId : '',
        noticeTitle: value('noticeTitle') ?? '', noticeContent: value('noticeContent'), receiverWebhookAddress: value('receiverWebhookAddress') ?? '',
        receiverWebhookSecret: value('receiverWebhookSecret') ?? '', jumpTarget: value('jumpTarget') ?? '', receiverUserIds: value('receiverUserIds') ?? '', receiverRoleList: json('receiverRoleList') }
    }
    if (type === 'start-flow') {
      const roles = json('processInfoCreatorRoles'), users = value('userIds') ?? ''
      if (!value('applicationId') || !value('processName') || !users && !roles) return incomplete('发起流程动作缺少应用、名称或发起人。')
      result.processInfoStartParam = { flowApplicationId: value('applicationId'), processInfoName: value('processName'), userIds: users, processInfoCreatorRoles: roles }
    }
    if (type === 'data-change') {
      const filter = json('filter')
      if (!value('stepId') || !value('fieldId') || !Array.isArray(asObject(filter).conditions) || !(asObject(filter).conditions as unknown[]).length) return incomplete('数据变更动作缺少步骤、字段或筛选条件。')
      result.datasheetEditParam = { stepId: value('stepId'), fieldId: value('fieldId'), filter }
    }
    return result
  })
  if (rebind.size) return invalid('rebindMessageSenderNodeIds 包含不存在或并非使用个人身份发消息的动作。')
  return rows
}

type DisplayEdge = ReturnType<typeof geometry>['connections'][number]
const xmlKey = (node: JsonObject, name: string, fallback: string) => Object.keys(node).find(key => key.split(':').at(-1) === name) ?? fallback
function editableEdge(graph: Diagram, edit: JsonObject) {
  const { shapes, connections } = geometry(graph), from = graphId(edit.from), to = graphId(edit.to)
  const edges = connections.filter(edge => edge.from === from && edge.to === to && !edge.back)
  const source = shapes.find(shape => shapeId(shape) === from), target = shapes.find(shape => shapeId(shape) === to)
  if (edges.length !== 1 || !source || !target || !editableEndpoints(edges[0], source, target)) {
    return invalid('请选择 inspect.connections 中可编辑的同一主线或条件内连线。')
  }
  return { edge: edges[0], source, target }
}
function newShape(graph: Diagram, id: string, source: JsonObject, target: JsonObject, extra: JsonObject) {
  const bounds = (node: JsonObject) => attrs(list(element(node, 'Bounds'))[0] ?? {})
  const start = bounds(source), end = bounds(target)
  const { shapes } = geometry(graph)
  const marker = branchMarker(source)
  const shape: JsonObject = { $: { id: 'BPMNShape_' + id, bpmnElement: id, ...extra,
    ...(marker && { 'g6:branchTaskConditionId': marker, 'g6:branchTaskColor': attrs(source)['g6:branchTaskColor'] ?? '' }) },
    [xmlKey(source, 'Bounds', 'omgdc:Bounds')]: [{ $: { x: (Number(start.x ?? 0) + Number(end.x ?? 0)) / 2, y: (Number(start.y ?? 0) + Number(end.y ?? 0)) / 2, width: 136, height: 58 } }] }
  shapes.push(shape)
  return shape
}
function displayEdge(graph: Diagram, from: JsonObject, to: JsonObject, original: JsonObject, back = false) {
  const { edges } = geometry(graph), key = shapeId(from) + '-' + shapeId(to)
  const point = (s: JsonObject) => { const b = attrs(list(element(s, 'Bounds'))[0] ?? {}); return { $: { x: Number(b.x ?? 0), y: Number(b.y ?? 0) } } }
  const edge: JsonObject = { $: { id: 'BPMNEdge_' + key, bpmnElement: key, sourceElement: attrs(from).id, targetElement: attrs(to).id,
    'g6:branchTaskColor': attrs(original)['g6:branchTaskColor'] ?? '', ...(back && { 'g6:isAutoBack': 'true' }) },
    [xmlKey(original, 'waypoint', 'omgdi:waypoint')]: [point(from), point(to)] }
  edges.push(edge)
}
function splitEdge(graph: Diagram, edge: DisplayEdge, source: JsonObject, middle: JsonObject, target: JsonObject) {
  const { edges } = geometry(graph)
  edges.splice(edges.indexOf(edge.node), 1)
  displayEdge(graph, source, middle, edge.node)
  displayEdge(graph, middle, target, edge.node)
}
function addBranchStep(graph: Diagram, edit: JsonObject, steps: JsonObject[]) {
  const { edge, source, target } = editableEdge(graph, edit)
  const id = identifier(edit.insertStepId), step = steps.find(step => String(step.id) === id)
  if (!step || !branchId(source) || branchId(source) !== edit.conditionId || geometry(graph).shapes.some(shape => shapeId(shape) === graphId(id))) {
    return invalid('请选择当前条件内的连线，以及尚未排入图的本应用步骤。')
  }
  const flows = children(graph.process, 'sequenceFlow')
  const index = flows.findIndex(flow => attrs(flow).sourceRef === edge.from && attrs(flow).targetRef === edge.to)
  if (index < 0 || Object.keys(flows[index]).some(key => key !== '$')) return invalid('条件入口、表达式或网关中继连线不支持插入步骤。')
  const shape = newShape(graph, graphId(id), source, target, { 'g6:isRepeat': String(step.stepType === 'repeat'), 'g6:isAutoStep': String(step.stepType === 'auto') })
  children(graph.process, 'userTask').push({ $: { id: graphId(id), name: String(step.name ?? '') } })
  const sequence = (from: string, to: string) => ({ $: { id: from + '-' + to, sourceRef: from, targetRef: to } })
  flows.splice(index, 1, sequence(edge.from, graphId(id)), sequence(graphId(id), edge.to))
  splitEdge(graph, edge, source, shape, target)
}
function editAction(graph: Diagram, edit: JsonObject, attributes?: JsonObject): string | undefined {
  const { shapes, edges, connections } = geometry(graph)
  if (edit.op === 'remove') {
    const binding = actionBindings(graph).find(action => action.nodeId === edit.nodeId)
    if (!binding || binding.before.length !== 1 || binding.after.length !== 1) return invalid('动作不属于当前图或没有可恢复的连线。')
    const first = binding.before[0], last = binding.after[0]
    const source = shapes.find(s => shapeId(s) === first.from), target = shapes.find(s => shapeId(s) === last.to)
    if (!source || !target) return incomplete('动作端点缺失。')
    shapes.splice(shapes.indexOf(binding.shape), 1)
    for (const edge of [first, last, ...binding.back]) edges.splice(edges.indexOf(edge.node), 1)
    // Several independent actions may share the same process transition.
    if (!connections.some(c => c.from === first.from && c.to === last.to && !c.back) &&
        !actionBindings(graph).some(a => a.before[0]?.from === first.from && a.after[0]?.to === last.to)) {
      displayEdge(graph, source, target, first.node)
    }
    return
  }
  const type = String(edit.type), { edge, source, target } = editableEdge(graph, edit)
  if (edit.op !== 'add' || !Object.hasOwn(listenerTypes, type)) return invalid('请选择支持的动作类型。')
  if (isConfigurableAction(edit) && !attributes) return incomplete('新增动作需要从当前流程选择器核对其业务配置。')
  let skip: JsonObject | undefined
  if (type === 'skip-flow') {
    const id = graphId(identifier(edit.skipStepId)), reached = new Set([edge.from]), queue = [edge.from]
    for (let pos = 0; pos < queue.length; pos++) for (const path of connections) {
      if (path.to === queue[pos] && !path.back && !reached.has(path.from)) { reached.add(path.from); queue.push(path.from) }
    }
    skip = shapes.find(s => shapeId(s) === id)
    if (!skip || !reached.has(id)) return invalid('跳转动作必须选择连线之前可到达的步骤。')
  }
  const id = 'actionNode_' + type.replace('-', '_') + '_' + randomBytes(6).toString('hex')
  const config = Object.fromEntries(Object.entries(attributes ?? {}).map(([key, value]) => ['g6:' + key, value]))
  const shape = newShape(graph, id, source, target, { 'g6:actionNodeType': type, ...config })
  splitEdge(graph, edge, source, shape, target)
  if (skip) displayEdge(graph, shape, skip, edge.node, true)
  return id
}
export function listenerBindings(rows: JsonObject[]) {
  return rows.map(row => JSON.stringify([row.applicationId, row.type, row.startNodeId, row.endNodeId, row.skipNodeId].map(x => String(x ?? '')))).sort()
}
export function notificationDigest(rows: JsonObject[]) {
  const configurations = rows.filter(row => row.type === 'noticeProcessListener')
    .map(row => JSON.stringify([listenerBindings([row])[0], row.noticeContent ?? ''])).sort()
  return createHash('sha256').update(JSON.stringify(configurations)).digest('hex')
}
export function preserveNotificationContent(listeners: JsonObject[], previous: JsonObject[]) {
  for (const listener of listeners.filter(row => row.type === 'noticeProcessListener')) {
    // The browser strips markup when serializing the drawing. The deployed
    // notification row still has its original rich content.
    const key = listenerBindings([listener])[0]
    const matches = previous.filter(row => listenerBindings([row])[0] === key)
    if (!matches.length) continue
    const contents = [...new Set(matches.map(row => row.noticeContent))]
    if (contents.length > 1) return incomplete('同一连线上存在多个内容不同的通知动作，无法可靠匹配原始内容。')
    if (typeof contents[0] === 'string') listener.noticeContent = contents[0]
  }
}
export function diagramListenerBindings(value: unknown, applicationId: unknown) {
  return listenerBindings(actionBindings(readDocument(value)).map(({ type, before, after, back }) => ({
    applicationId, type: listenerTypes[type], startNodeId: before[0]?.from.replace(/^userTask/, ''), endNodeId: after[0]?.to.replace(/^userTask/, ''), skipNodeId: back[0] && publicId(back[0].to),
  })))
}
function arrangementBase(input: JsonObject, arrangement: JsonObject, application: JsonObject, steps: JsonObject[]) {
  if (application.mode !== undefined && application.mode !== 0) return invalid('只有标准模式流程可以保存步骤编排。')
  const current = parseWorkflowGraph(arrangement.stepInfoAdjustXml)
  if (input.expectedArrangement !== undefined && input.expectedArrangement !== current.version) throw new RsqError('CONTEXT_CONFLICT', '流程编排已变化，请重新读取并核对连线。', 5)
  if (!input.expectedArrangement && (!input.links || input.branchEdits || input.actionEdits || input.rebindMessageSenderNodeIds)) return invalid('操作当前编排需要 graph inspect 返回的 expectedArrangement。')
  let content = arrangement.stepInfoAdjustXml as string
  if (input.links !== undefined) {
    const built = buildWorkflowGraph(application, steps, list(input.links))
    const comparable = (edges: { from: string; to: string }[]) => JSON.stringify(edges.map(edge => [edge.from, edge.to].join('>')).sort())
    if (comparable(current.edges) !== comparable(built.edges)) {
      if (current.actions.length || current.conditionIds.length || /BPMNCombo|Gateway|gateway|conditionExpression|extensionElements/.test(content)) {
        throw new RsqError('DEPENDENCY_EXISTS', '基础连线会覆盖现有网关、条件或动作。请保留当前编排，通过 branchEdits 和 actionEdits 修改。', 2)
      }
      content = built.content
    }
  }
  const graph = readDocument(content)
  for (const edit of list(input.branchEdits)) addBranchStep(graph, edit, steps)
  return { graph, content }
}

export function upstreamWorkflowStepIds(connections: ReadonlyArray<{from: string; to: string}>, from: string) {
  const seen = new Set([from]), queue = [from]
  for (let i = 0; i < queue.length; i++) {
    for (const edge of connections) if (edge.to === queue[i] && !seen.has(edge.from)) {
      seen.add(edge.from)
      queue.push(edge.from)
    }
  }
  return queue.filter(value => /^[1-9][0-9]*$/.test(value))
}

export function graphActionSources(input: JsonObject, arrangement: JsonObject, application: JsonObject, steps: JsonObject[]) {
  const { graph } = arrangementBase(input, arrangement, application, steps)
  const requests: { index: number; edit: JsonObject; upstream: string[] }[] = []
  for (const [index, edit] of list(input.actionEdits).entries()) {
    if (isConfigurableAction(edit)) {
      const { connections } = inspectDocument(graph)
      requests.push({ index, edit, upstream: upstreamWorkflowStepIds(connections, String(edit.from)) })
    }
    // Apply only topology locally. This also validates later edits and endpoints
    // before any context is fetched (including removes followed by adds).
    editAction(graph, edit, {})
  }
  return requests
}

export function prepareArrangement(input: JsonObject, arrangement: JsonObject, application: JsonObject, steps: JsonObject[], userId?: string, attributes: JsonObject[] = []) {
  let { graph, content } = arrangementBase(input, arrangement, application, steps)
  const newNotifications = new Set<string>()
  const rebindSenders = [...(Array.isArray(input.rebindMessageSenderNodeIds) ? input.rebindMessageSenderNodeIds : [])]
  for (const [index, edit] of list(input.actionEdits).entries()) {
    const nodeId = editAction(graph, edit, attributes[index])
    if (nodeId && edit.type === 'notify-flow') newNotifications.add(nodeId)
    if (nodeId && attributes[index]?.senderType === 'user') rebindSenders.push(nodeId)
  }
  if (input.branchEdits || input.actionEdits) {
    const root = asObject(element(graph.xml, 'definitions'))
    attrs(root)['xmlns:g6'] ??= 'http://bpmn.io/schema/bpmn/g6/1.0'
    content = new Builder({ renderOpts: { pretty: false } }).buildObject(graph.xml)
  }
  const diagram = inspectDocument(graph)
  // Some still-renderable diagrams store the branch membership on child
  // shapes as comboId. An empty legacy combo has no reliable condition ID.
  const combos = list(element(graph.plane, 'BPMNCombo')), { shapes } = geometry(graph)
  const comboIds = new Set(shapes.filter(shape => String(attrs(shape)['g6:comboId'] ?? attrs(shape)['g6:branchTaskConditionId']).startsWith('combo_')).map(branchId).filter(Boolean))
  if (combos.length > comboIds.size || shapes.some(shape => /^parallelGateway_[0-9]+_[0-9]+_(left|right)$/.test(shapeId(shape)) && !branchId(shape))) {
    return incomplete('图中存在无法核对条件归属的历史分组；请先在网页确认分支，保存已停止。')
  }
  const listeners = listenerPayload(graph, input.applicationId, userId, rebindSenders)
  return { signature: graphSignature(readDocument(content), application), body: { applicationId: input.applicationId, content, conditionIds: diagram.conditionIds, stepInfoListenerVOList: listeners },
    retainedListeners: listeners.filter((_, index) => !newNotifications.has(diagram.actions[index].nodeId)), diagram }
}

// Shared XML accessors for the gateway editor and the normal graph editor.
export { readDocument, children, geometry, attrs, shapeId, branchId }
