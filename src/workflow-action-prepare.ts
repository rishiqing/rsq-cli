import { asObject, RsqError, type Context, type JsonObject, type Transport } from './core.js'
import { requireSession, type Session } from './session.js'
import { usageRuntime } from './usage-runtime.js'
import { readWorkflowActionChoices } from './workflow-action-context.js'
import { isConfigurableAction, newActionAttributes } from './workflow-action-edits.js'
import { graphActionSources } from './workflow-graph.js'
import { configuredSteps } from './workflow-lifecycle.js'

const data = (response: unknown) => asObject(asObject(response).data)
const objectList = (value: unknown) => Array.isArray(value) ? value.map(asObject) : []

// Only include resource identifiers here. The same lookup is exposed by the
// offline preview, including for actions containing message bodies or Webhooks.
function actionLookup(input: JsonObject, edit: JsonObject) {
  const config = asObject(edit.config)
  return {
    contextCommand: (input.projectId ? 'project ' : '') + 'workflow configuration action context',
    input: { applicationId: input.applicationId, from: edit.from, to: edit.to, actionType: edit.type,
      ...(input.projectId !== undefined && { projectId: input.projectId }),
      ...(edit.type === 'data-change' && { stepId: config.stepId, fieldId: config.fieldId }) },
    permission: 'flowConfig',
    ...(edit.type === 'data-change' && { requiredFieldAccess: 'writable' }),
    ...(edit.type === 'start-flow' && { target: { command: 'workflow find', applicationId: String(config.applicationId), permission: 'initProcess' } }),
  }
}

export function previewGraphActionLookups(input: JsonObject) {
  return objectList(input.actionEdits).flatMap((edit, index) => isConfigurableAction(edit) ? [{ index, ...actionLookup(input, edit) }] : [])
}

// This step uses the same permission-bound choices as public discovery, but
// derives ancestors from the pending graph, including newly inserted steps.
export async function prepareGraphActionAttributes(ctx: Context, input: JsonObject, results: JsonObject, session: Session | null, options: {transport?: Transport; approved?: boolean}) {
  const source = data(results.source)
  if (String(source.id) !== input.applicationId || asObject(source.editControl).flowConfig !== true) throw new RsqError('FORBIDDEN', '当前应用不允许配置流程动作。', 4)
  const requests = graphActionSources(input, data(results.arrangement), source, configuredSteps(results))
  const { workflows } = await import('./workflows.js')
  const { executeWorkflow } = await import('./dispatch.js')
  const command = (input.projectId ? 'project ' : '') + 'workflow configuration action context'
  const context = workflows.workflows.find(flow => flow.command === command)
  if (!context) throw new RsqError('INVALID_CONTRACT', '缺少流程动作选择器。', 6)
  const r = usageRuntime(ctx, context, requireSession(session), options)
  const authorizedTargets = new Set<string>()
  const attributes: JsonObject[] = []
  for (const { index, edit, upstream } of requests) {
    const lookup = actionLookup(input, edit)
    const choices = await readWorkflowActionChoices(r, lookup.input, upstream, input.projectId as string | undefined)
    if (lookup.target && !authorizedTargets.has(lookup.target.applicationId)) {
      const { applicationId, permission, command } = lookup.target
      const find = workflows.workflows.find(flow => flow.command === command)!
      const matches = asObject(await executeWorkflow(ctx, find, { applicationId }, session, options))
      const items = objectList(asObject(matches.result).items)
      if (items.length !== 1 || String(items[0].id) !== applicationId || items[0].kind !== 'application') throw new RsqError('FORBIDDEN', '当前账号无法在已开通的流程入口定位目标应用。', 4)
      const application = data(await r.call('GET', '/task/workflow/application', { query: { id: applicationId } }))
      if (String(application.id) !== applicationId || application.mode !== 0 || asObject(application.editControl)[permission] !== true) throw new RsqError('FORBIDDEN', '当前账号无法在所选应用中发起标准流程。', 4)
      authorizedTargets.add(applicationId)
    }
    attributes[index] = newActionAttributes(edit, choices, upstream)
  }
  return attributes
}
