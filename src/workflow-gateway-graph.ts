import { Builder } from 'xml2js'
import { RsqError, type JsonObject } from './core.js'
import { attrs, branchMarker, children, geometry, readDocument, shapeId } from './workflow-graph.js'

export type GatewayBranch = { conditionId: string; stepIds: string[]; expression: string; executionExpression?: string }
const invalid = (message: string): never => { throw new RsqError('INVALID_INPUT', message, 2) }
const task = (id: string) => 'userTask' + id
const expressionNode = (expression: string) => [{ $: { 'xsi:type': 'tFormalExpression' }, _: '${' + expression + '}' }]
const seq = (from: string, to: string, expression?: string): JsonObject => ({
  $: { id: from + '-' + to, sourceRef: from, targetRef: to }, ...(expression && { conditionExpression: expressionNode(expression) }),
})

/** Insert the same executable split/join, visual gateways and default bypass as the web editor.
 * Requested steps may be unarranged, or form one simple run directly following the source. */
export function gatewayXml(xml: unknown, stepId: string, kind: 'exclusive' | 'inclusive', branches: GatewayBranch[], steps: JsonObject[]) {
  const graph = readDocument(xml), { shapes, edges, connections } = geometry(graph)
  const base = task(stepId), byId = new Map(shapes.map(node => [shapeId(node), node]))
  const source = byId.get(base)
  if (!source || attrs(source)['g6:isBranchTask'] === 'true') return invalid('分支源须是已编排且未创建网关的普通步骤。')
  const parent = branchMarker(source)
  if (parent) {
    const [, parentStep, condition] = parent.split('_')
    const boundary = 'parallelGateway_' + parentStep + '_' + condition
    const incoming = connections.filter(edge => edge.to === base && !edge.back)
    if (attrs(byId.get(task(parentStep)) ?? {})['g6:isBranchTask'] !== 'true' ||
        [boundary + '_left', boundary + '_right'].some(id => branchMarker(byId.get(id)) !== parent) ||
        !incoming.length || incoming.some(edge => branchMarker(byId.get(edge.from)) !== parent))
      return invalid('分支源的父条件与图中分支边界不一致，请重新核对流程图。')
  }
  const ids = branches.flatMap(branch => branch.stepIds.map(task)), wanted = new Set(ids)
  if (wanted.has(base) || ids.length !== wanted.size) return invalid('各条件的办理步骤必须互不重复，且与分支源步骤不同。')
  const flows = children(graph.process, 'sequenceFlow'), userTasks = children(graph.process, 'userTask')
  const stepById = new Map(steps.map(step => [task(String(step.id)), step]))
  for (const id of [base, ...ids]) {
    const step = stepById.get(id), shape = byId.get(id)
    if (!step || step.stepType !== 'normal' || (shape && (branchMarker(shape) !== parent || attrs(shape)['g6:isBranchTask'] === 'true')))
      return invalid('请选择未编排的本应用普通步骤，或分支源之后同一路径上的普通步骤。')
    if (userTasks.filter(node => attrs(node).id === id).length !== Number(Boolean(shape))) return invalid('步骤的执行节点与布局不一致。')
  }
  // Remove only ordinary, unambiguous sequence edges. Preserve all other branches, listeners and task definitions.
  const arranged = new Set(ids.filter(id => byId.has(id))), moved = new Set<string>()
  let tail = base, successor = ''
  for (;;) {
    const outgoing = connections.filter(edge => edge.from === tail)
    const executable = flows.filter(edge => attrs(edge).sourceRef === tail)
    if (outgoing.length !== 1 || executable.length !== 1 || outgoing[0].back || outgoing[0].to !== attrs(executable[0]).targetRef ||
        Object.keys(executable[0]).some(key => key !== '$') || Object.keys(attrs(executable[0])).some(key => !['id','sourceRef','targetRef'].includes(key)))
      return invalid('分支源及待分配步骤必须是单出口的普通连线。请先检查现有动作或条件。')
    successor = outgoing[0].to
    if (!byId.has(successor)) return invalid('缺少待接回的后续节点。')
    if (branchMarker(byId.get(successor)) !== parent) return invalid('分支源之后的连线跨越了已有条件边界。')
    edges.splice(edges.indexOf(outgoing[0].node), 1)
    flows.splice(flows.indexOf(executable[0]), 1)
    if (!wanted.has(successor)) break
    if (moved.has(successor) || connections.filter(edge => edge.to === successor).length !== 1 ||
        flows.some(edge => attrs(edge).targetRef === successor)) return invalid('无法将有其他入口或循环的步骤移入条件分支。')
    moved.add(successor)
    tail = successor
  }
  if (arranged.size !== moved.size || successor === base || successor.startsWith('actionNode_'))
    return invalid('已编排的办理步骤须紧接分支源形成一段连续的直线；其余办理步骤可尚未编排。')
  const bounds = (shape: JsonObject) => attrs(children(shape, 'Bounds', 'omgdc:Bounds')[0] ?? {})
  // A fresh server diagram places every shape at (0,0). Lay out that initial
  // straight line once so that the split does not cover the start or end node.
  const width = 165
  if (shapes.every(shape => Number(bounds(shape).x) === 0 && Number(bounds(shape).y) === 0)) {
    const path: string[] = [], seen = new Set<string>()
    let cursor = 'startEvent1'
    while (byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor); path.push(cursor)
      const outgoing = connections.filter(edge => edge.from === cursor)
      if (outgoing.length !== 1) break
      cursor = outgoing[0].to
    }
    if (path.length === shapes.length && path.at(-1) === 'endEvent1') {
      path.forEach((id,index) => { bounds(byId.get(id)!).x = String(index * width) })
      for (const edge of connections) {
        const points = children(edge.node,'waypoint','omgdi:waypoint')
        if (points.length >= 2) {
          attrs(points[0]).x = bounds(byId.get(edge.from)!).x
          attrs(points[points.length-1]).x = bounds(byId.get(edge.to)!).x
        }
      }
    }
  }
  const sourceBounds = bounds(source), x = Number(sourceBounds.x), y = Number(sourceBounds.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return invalid('分支源缺少布局坐标。')
  const laneSize = Math.max(...branches.map(branch => branch.stepIds.length))
  const exitX = x + width * (laneSize + 3), nextX = Number(bounds(byId.get(successor)!).x)
  const shift = Math.max(0, exitX + width - nextX)
  // Give a nested split its own lanes so it does not overlap a neighbouring outer branch.
  const laneHeight = 170, extraHeight = parent ? (branches.length - 1) * laneHeight / 2 : 0
  if ((shift > 0 && nextX > x) || extraHeight > 0) {
    const shiftPoint = (point: JsonObject) => {
      const a = attrs(point), px = Number(a.x), py = Number(a.y)
      if (nextX > x && px >= nextX) a.x = String(px + shift)
      if (extraHeight && Number.isFinite(py) && py !== y) a.y = String(py + Math.sign(py - y) * extraHeight)
    }
    for (const shape of shapes) if (!wanted.has(shapeId(shape))) children(shape, 'Bounds', 'omgdc:Bounds').forEach(shiftPoint)
    for (const edge of edges) children(edge, 'waypoint', 'omgdi:waypoint').forEach(shiftPoint)
  }
  const place = (id: string, left: number, top: number, tags: JsonObject) => {
    const shape = byId.get(id) ?? { $: { id: 'BPMNShape_' + id, bpmnElement: id }, 'omgdc:Bounds': [{ $: { width: '118', height: '48' } }] }
    if (!byId.has(id)) { shapes.push(shape); byId.set(id, shape) }
    Object.assign(attrs(shape), tags)
    Object.assign(bounds(shape), { x: String(left), y: String(top) })
  }
  const connect = (from: string, to: string, special = false, expression?: string) => {
    const waypoints = [from, to].map(id => { const b = bounds(byId.get(id)!); return { $: { x: b.x, y: b.y } } })
    edges.push({ $: { id: 'BPMNEdge_' + from + '-' + to, bpmnElement: from + '-' + to, sourceElement: attrs(byId.get(from)!).id,
      targetElement: attrs(byId.get(to)!).id, 'g6:branchTaskColor': '', ...(special && { 'g6:isBranchTaskEdge': 'true' }) },
      'omgdi:waypoint': waypoints, ...(special && { sequenceFlow: [seq(from, to, expression)] }) })
  }
  const gateway = kind + 'Gateway', split = gateway + '_' + base, join = gateway + stepId, relay = 'parallelGateway_' + join
  const gatewayNodes = children(graph.process, gateway), parallels = children(graph.process, 'parallelGateway')
  for (const id of [split,join,relay]) if (byId.has(id) || [...gatewayNodes,...parallels].some(node => attrs(node).id === id)) return invalid('该步骤已有同名网关。')
  gatewayNodes.push({ $: { id: split, name: base, default: split + '-' + join } }, { $: { id: join, name: join } })
  parallels.push({ $: { id: relay, name: join } })
  // The editor keeps the split task and its matching join in the parent condition.
  // Only the arm markers and their ordinary tasks belong to the new condition.
  const parentTag = parent ? { 'g6:branchTaskConditionId': parent } : {}
  Object.assign(attrs(source), parentTag, { 'g6:isBranchTask': 'true', 'g6:conditionType': kind })
  place(join, exitX, y, { ...parentTag, 'g6:branchTaskGateway': 'right-' + kind })
  flows.push(seq(base, split), seq(split, join), seq(join, relay), seq(relay, successor))
  connect(join, successor, true)
  for (const [index, branch] of branches.entries()) {
    const prefix = 'parallelGateway_' + stepId + '_' + branch.conditionId, left = prefix + '_left', right = prefix + '_right'
    if (byId.has(left) || byId.has(right)) return invalid('条件已有图上节点。')
    const laneY = y + (index - (branches.length - 1)/2) * laneHeight, marker = { 'g6:branchTaskConditionId': 'branchTask_' + stepId + '_' + branch.conditionId }
    parallels.push({ $: { id: left, name: left } }, { $: { id: right, name: right } })
    place(left, x + width, laneY, { ...marker, 'g6:parallelGatewayConditionExpression': branch.expression })
    place(right, exitX - width, laneY, marker)
    flows.push(seq(split, left, branch.executionExpression ?? branch.expression), seq(right, join))
    connect(base, left, true, branch.expression)
    connect(right, join)
    let previous = left
    for (const [position, id] of branch.stepIds.entries()) {
      const node = task(id)
      if (!byId.has(node)) userTasks.push({ $: { id: node, name: String(stepById.get(node)!.name) } })
      place(node, x + width * (2 + position), laneY, marker)
      delete attrs(byId.get(node)!)['g6:comboId']
      flows.push(seq(previous, node)); connect(previous, node); previous = node
    }
    flows.push(seq(previous, right)); connect(previous, right)
  }
  const root = Object.values(graph.xml)[0] as JsonObject
  Object.assign(attrs(root), { 'xmlns:g6': 'http://bpmn.io/schema/bpmn/g6/1.0' })
  return new Builder({ renderOpts: { pretty: false } }).buildObject(graph.xml)
}
