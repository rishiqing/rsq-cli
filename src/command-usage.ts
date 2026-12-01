import { randomUUID } from 'node:crypto'
import { asObject, loginMethods, type LoginMethod } from './core.js'
import { builtinCommands } from './builtins.js'
import { catalog } from './operations.js'
import { installedVersion } from './release.js'
import { workflows } from './workflows.js'

const discoveryCommands = ['help', 'schema', 'coverage', 'skill']
const maintenanceCommands = ['login', 'logout', 'auth status', 'whoami', 'upgrade']
const schemaCommands = [...catalog.operations.map(op => op.command), ...workflows.workflows.map(flow => flow.command),
  ...builtinCommands.map(item => item.command)]
const commands = new Set([...discoveryCommands, ...schemaCommands])
// The same schema paths are used by the CLI, the queue and the receiver allowlist generator.
export const schemaTargets: ReadonlySet<string> = new Set(schemaCommands.flatMap(command => {
  const words = command.split(' ')
  return words.map((_, index) => words.slice(0, index + 1).join(' '))
}))
const phases = ['discovery', 'dry_run', 'business', 'maintenance'] as const
const upgradeOutcomes = ['up_to_date', 'upgraded', 'rolled_back', 'update_available', 'versions'] as const
const outcomes = ['success', 'failure', 'cancelled', 'export_accepted', 'file_saved', ...upgradeOutcomes] as const
export const workflowActions = ['finish', 'pending', 'reaudit', 'agree', 'refuse', 'reverse', 'skip', 'back', 'onlyDone', 'cancelDone'] as const
// Unexpected application or upstream codes must never turn into a free-text dimension.
export const telemetryErrorCodes = ['OTHER_ERROR', 'UNEXPECTED_ERROR', 'USAGE_ERROR', 'INVALID_INPUT', 'INVALID_PROFILE',
  'INVALID_LOGIN_METHOD', 'LOGIN_FAILED', 'LOGIN_EXPIRED', 'AUTH_REQUIRED', 'INVALID_SESSION', 'FORBIDDEN',
  'FEATURE_DISABLED', 'FEATURE_FORBIDDEN', 'FEATURE_UPGRADE_REQUIRED', 'COMPANY_EXPIRED', 'COMPANY_OVER_CAPACITY',
  'BUSINESS_CONTEXT_REQUIRED', 'CONTEXT_MISSING', 'CONTEXT_CONFLICT', 'WORKFLOW_SCOPE_MISMATCH', 'AMBIGUOUS_TARGET',
  'CONFIRMATION_REQUIRED', 'CONTRACT_UNREVIEWED', 'BUSINESS_ASSERTION_FAILED', 'BUSINESS_ERROR', 'NOT_FOUND',
  'LIMIT_EXCEEDED', 'UNKNOWN_OPERATION', 'CANCELLED', 'NETWORK_ERROR', 'INVALID_PROXY_CONFIG', 'TIMEOUT',
  'HTTP_ERROR', 'UNEXPECTED_RESPONSE', 'RESPONSE_SCHEMA_MISMATCH', 'INVALID_OUTPUT', 'OUTPUT_EXISTS', 'OUTPUT_ERROR',
  'DOWNLOAD_FAILED', 'UPDATE_UNAVAILABLE', 'WECOM_LOGIN_UNAVAILABLE', 'DINGTALK_LOGIN_UNAVAILABLE', 'FEISHU_LOGIN_UNAVAILABLE',
  'WPS_LOGIN_UNAVAILABLE', 'LOGIN_DENIED', 'INVALID_DEVICE_RESPONSE', 'INVALID_IDENTITY', 'IDENTITY_CHANGED',
  'SESSION_STORE_FAILED', 'ORGANIZATION_FAILED', 'ORGANIZATION_MISMATCH', 'ORGANIZATION_NOT_FOUND',
  'AMBIGUOUS_ORGANIZATION', 'ENTITLEMENT_UNAVAILABLE', 'CHECKSUM_MISMATCH', 'INVALID_RELEASE', 'UPDATE_IN_PROGRESS'] as const

export type TelemetryEvent = {
  runId: string; command: string; cliVersion: string; occurredAt: string; durationMs: number; exitCode: number
  phase: typeof phases[number]; outcome: typeof outcomes[number]; errorCode?: typeof telemetryErrorCodes[number]
  schemaTarget?: string; loginMethod?: LoginMethod; workflowAction?: typeof workflowActions[number]; savedCount?: number
}

function member<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && list.includes(value as T)
}
function count(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
function instanceAction(command: string) { return command === 'workflow instance act' || command === 'project workflow instance act' }
export function trackableCommand(command: string) { return commands.has(command) && !command.startsWith('telemetry ') }
export function usagePhase(command: string, dryRun: boolean): TelemetryEvent['phase'] {
  if (discoveryCommands.includes(command)) return 'discovery'
  if (maintenanceCommands.includes(command)) return 'maintenance'
  return dryRun ? 'dry_run' : 'business'
}

// Apply the same projection before enqueuing and again when reading old local files.
export function sanitizeTelemetryEvent(value: unknown): TelemetryEvent | null {
  const e = asObject(value)
  if (typeof e.command !== 'string' || !trackableCommand(e.command) || typeof e.runId !== 'string'
    || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(e.runId)
    || typeof e.cliVersion !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-preview\.\d{1,6})?$/u.test(e.cliVersion)
    || typeof e.occurredAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(e.occurredAt)
    || !Number.isFinite(Date.parse(e.occurredAt)) || !count(e.durationMs) || !count(e.exitCode) || e.exitCode > 255
    || !member(phases, e.phase) || e.phase !== usagePhase(e.command, e.phase === 'dry_run') || !member(outcomes, e.outcome)) return null
  return { command: e.command, runId: e.runId, cliVersion: e.cliVersion, occurredAt: e.occurredAt,
    durationMs: e.durationMs, exitCode: e.exitCode, phase: e.phase, outcome: e.outcome,
    ...(e.exitCode !== 0 && { errorCode: member(telemetryErrorCodes, e.errorCode) ? e.errorCode : 'OTHER_ERROR' }),
    ...(e.command === 'schema' && typeof e.schemaTarget === 'string' && schemaTargets.has(e.schemaTarget) && { schemaTarget: e.schemaTarget }),
    ...(member(loginMethods, e.loginMethod) && { loginMethod: e.loginMethod }),
    ...(instanceAction(e.command) && member(workflowActions, e.workflowAction) && { workflowAction: e.workflowAction }),
    ...(e.command === 'export watch' && count(e.savedCount) && { savedCount: e.savedCount }) }
}

export class CommandUsage {
  readonly runId = randomUUID()
  private readonly started = performance.now()
  private readonly occurredAt = new Date().toISOString()
  private outcome: TelemetryEvent['outcome'] = 'success'
  private saved = 0
  private action?: TelemetryEvent['workflowAction']
  private target?: string
  loginMethod?: LoginMethod
  constructor(readonly command: string, readonly phase: TelemetryEvent['phase'], loginMethod?: LoginMethod) {
    this.loginMethod = loginMethod
  }
  schema(target: string) { if (this.command === 'schema' && schemaTargets.has(target)) this.target = target }
  workflowAction(action: unknown) { if (instanceAction(this.command) && member(workflowActions, action)) this.action = action }
  upgrade(status: unknown) { if (this.command === 'upgrade' && member(upgradeOutcomes, status)) this.outcome = status }
  exportResult(value: unknown) {
    const result = asObject(asObject(value).result)
    if (this.phase === 'business' && this.command.endsWith(' export') && result.status === 'accepted' && result.receiver === 'export watch') this.outcome = 'export_accepted'
  }
  fileSaved() { if (this.command === 'export watch') { this.saved++; this.outcome = 'file_saved' } }
  finish(exitCode: number, code?: string) {
    return sanitizeTelemetryEvent({ command: this.command, phase: this.phase, occurredAt: this.occurredAt,
      runId: this.runId, cliVersion: installedVersion, durationMs: Math.round(performance.now() - this.started), exitCode,
      outcome: exitCode === 0 ? this.outcome : code === 'CANCELLED' ? 'cancelled' : 'failure', errorCode: code,
      schemaTarget: this.target, workflowAction: this.action, loginMethod: this.loginMethod, savedCount: this.saved })
  }
}
