import { randomInt, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import * as json1 from 'ot-json1'
import { asObject, type JsonObject } from './core.js'
import { docDelta, isSerializedEditorDelta } from './editor-delta.js'
import { requireUsage, usageData, usageError, usageRows, type UsageRuntime } from './usage-runtime.js'

const activityRoute = '/task/mt/resource/{datasheetId}/records/{recordId}/activity'
const headways = '__headway_list__'
const idAlphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
type Target = { projectId: string; datasheetId: string; recordId: string }
type Progress = { headwayId: string; createdAt: number; updatedAt: number; userId: string | number; delta: string; revision: number }

export async function readRecordActivity(r: UsageRuntime, target: Target, type: number, limit: number, after?: number) {
  const { datasheetId, recordId } = target
  const page = usageData(await r.call('GET', activityRoute, {
    path: { datasheetId, recordId }, query: { type, pageSize: limit, ...(after !== undefined && { maxRevision: after }) },
  }))
  const changesets = usageRows(page.changesets)
  requireUsage(changesets.length <= limit && changesets.every((item, index) =>
    Number.isSafeInteger(item.revision) && Number(item.revision) >= 0 &&
    (after === undefined || Number(item.revision) < after) &&
    (index === 0 || Number(item.revision) < Number(changesets[index - 1].revision))),
  '记录活动没有返回合法的倒序 revision 分页。')
  return { changesets, users: page.users ?? [], next: changesets.length === limit ? Number(changesets.at(-1)!.revision) : undefined }
}

// A changeset can include other record/field actions. Only project the
// inserts under this record's virtual headway list, as the web UI does.
export function progressEntries(changesets: JsonObject[], recordId: string): Progress[] {
  const entries: Progress[] = []
  for (const change of changesets) {
    for (const operation of usageRows(change.operations)) {
      requireUsage(Array.isArray(operation.actions), '进展操作缺少 actions。')
      const cursor = json1.type.readCursor(operation.actions as json1.JSONOp)
      cursor.traverse(null, component => {
        const path = cursor.getPath()
        if (path.length !== 4 || path[0] !== 'recordMap' || path[1] !== recordId || path[2] !== headways || !Number.isInteger(path[3]) || component.i == null) return
        const row = asObject(component.i)
        requireUsage(typeof row.headwayId === 'string' && row.headwayId.length > 0 &&
          (typeof row.userId === 'string' || Number.isSafeInteger(row.userId)) &&
          Number.isSafeInteger(row.createdAt) && Number.isSafeInteger(row.updatedAt) &&
          typeof row.delta === 'string' && isSerializedEditorDelta(row.delta), '记录进展缺少标识、作者、时间或合法的富文本正文。')
        entries.push({ headwayId: row.headwayId, userId: row.userId as string | number, createdAt: Number(row.createdAt),
          updatedAt: Number(row.updatedAt), delta: row.delta, revision: Number(change.revision) })
      })
    }
  }
  return entries
}

export function progressItem(entry: Progress) {
  return { id: entry.headwayId, userId: String(entry.userId), createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    revision: entry.revision, content: JSON.parse(entry.delta) as JsonObject }
}

async function findProgress(r: UsageRuntime, target: Target, id: string): Promise<Progress | undefined> {
  let after: number | undefined
  for (let page = 0; page < 1000; page++) {
    const result = await readRecordActivity(r, target, 3, 100, after)
    const found = progressEntries(result.changesets, target.recordId).find(item => item.headwayId === id)
    if (found || result.next === undefined) return found
    after = result.next
  }
  return usageError('PAGINATION_LIMIT', '进展查询超过十万版本，无法确认目标状态。')
}

export async function mutateProgress(r: UsageRuntime, target: Target, input: JsonObject, action: string,
  actorId: string | number, revision: number, refresh: () => Promise<number>) {
  const add = action === 'record-progress-add'
  const progressId = add ? 'hdy' + Array.from({ length: 10 }, () => idAlphabet[randomInt(idAlphabet.length)]).join('') : String(input.progressId)
  const path = ['recordMap', target.recordId, headways, 0]
  let progress: Omit<Progress, 'revision'> | Progress
  let change: json1.JSONOp
  if (add) {
    if ((input.text === undefined) === (input.content === undefined)) usageError('INVALID_INPUT', '请提供 text 或完整的富文本 content，两者选一。')
    const delta = docDelta(input.text ?? input.content)
    if (!(delta.ops as JsonObject[]).some(op => typeof op.insert !== 'string' || op.insert.trim())) usageError('INVALID_INPUT', '进展正文不能为空。')
    const now = Date.now()
    progress = { createdAt: now, updatedAt: now, userId: actorId, headwayId: progressId, delta: JSON.stringify(delta) }
    change = json1.insertOp(path, progress as json1.Doc)
  } else {
    const original = await findProgress(r, target, progressId)
    if (!original) return usageError('RESOURCE_NOT_FOUND', '指定进展不在当前记录中，请先列出该记录的进展。')
    progress = original
    change = json1.type.writeCursor().writeAtPath(path, 'r', original as json1.Doc).get()
  }
  const actions = json1.type.compose(change, json1.editOp(['recordMap', target.recordId, 'headwayCount'], 'number', add ? 1 : -1))
  const messageId = randomUUID()
  Object.assign(r.resources, { ...target, progressId, messageId })
  const ack = asObject(await r.call('POST', '/task/mt/resource/apply/changesets', { body: { roomId: target.datasheetId,
    changesets: [{ baseRevision: revision, resourceId: target.datasheetId, resourceType: 0, messageId,
      operations: [{ cmd: add ? 'InsertHeadway' : 'DeleteHeadway', actions }] }] } }))
  const receipt = usageRows(ack.data).find(row => row.messageId === messageId && row.resourceId === target.datasheetId)
  requireUsage(ack.success === true && receipt && Number.isSafeInteger(receipt.revision) && Number(receipt.revision) > revision,
    '进展提交后没有收到匹配本次变更的服务端版本；请读回核对。')
  const actualRevision = await refresh()
  requireUsage(actualRevision >= Number(receipt.revision), '进展提交后没有读到更新的表版本；请核对结果，不要重试写入。')
  const actual = await findProgress(r, target, progressId)
  if (add) {
    requireUsage(actual && String(actual.userId) === String(actorId) && isDeepStrictEqual(JSON.parse(actual.delta), JSON.parse(progress.delta)), '进展标识、作者和正文没有在网页使用的进展列表中独立读回。')
    return { ...target, revision: actualRevision, progress: progressItem(actual), verified: true }
  }
  requireUsage(!actual, '删除后仍可在此记录的进展列表中查到目标。')
  return { ...target, revision: actualRevision, removedProgressId: progressId, verified: true }
}
