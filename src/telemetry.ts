import { createHmac, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { configRoot, request, RsqError, type Context, type LoginMethod, type Transport } from './core.js'
import { sanitizeTelemetryEvent, type TelemetryEvent } from './command-usage.js'
import { loadSession, type Session } from './session.js'

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
const installationIdPattern = new RegExp('^' + uuid + '$')
const retiredDirectory = new RegExp('^\\.telemetry-retired-' + uuid + '$')
const stagedName = new RegExp('^\\.pending-(\\d{13})_' + uuid + '$')
const queuedName = new RegExp('^(\\d{13})_(' + uuid + ')_(anonymous|[a-f0-9]{64})\\.json$')
const maxEvents = 200
const maxAgeMs = 7 * 24 * 60 * 60 * 1000
const batchSize = 20
const anonymousDeliveryTimeoutMs = 400
// A signed report also verifies the session with the authentication service.
const authenticatedDeliveryTimeoutMs = 2000
const receiver = 'https://mcp.rishiqing.com/mcp/cliUsage/'
const anonymous = 'anonymous'

export interface TelemetryScope {
  readonly root: string
  readonly ctx: Context
  readonly installationId: string
  readonly binding: string
  readonly loginMethod?: LoginMethod
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'
const dnt = () => process.env.DO_NOT_TRACK === '1'
const directory = (root: string) => join(root, 'telemetry')
const queueDirectory = (scope: TelemetryScope) => join(directory(scope.root), scope.installationId)

async function privateDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new RsqError('UNSAFE_TELEMETRY_STORE', '使用统计需要当前用户专属的配置目录。', 3)
  }
}

type Preference = 'enabled' | 'disabled' | 'unset'

async function preference(root: string): Promise<Preference> {
  try {
    await privateDirectory(root)
    const handle = await open(join(root, 'telemetry-preference'), constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
      const info = await handle.stat()
      if (info.isFile() && info.size <= 8) {
        const stored = await handle.readFile('utf8')
        if (stored === 'enabled' || stored === 'disabled') return stored
      }
    } finally { await handle.close() }
    throw new RsqError('INVALID_TELEMETRY_STORE', '使用统计配置无效，请重新设置统计开关。', 3)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  // Earlier clients persisted an opt-out as an empty marker.
  try {
    await lstat(join(root, 'telemetry-disabled'))
    return 'disabled'
  } catch (error) {
    if (!isMissing(error)) throw error
    return 'unset'
  }
}

export async function telemetryStatus(root = configRoot()) {
  const stored = await preference(root).catch(() => 'disabled' as const)
  return { preference: stored, configured: stored !== 'unset', enabled: stored !== 'disabled' && !dnt(), doNotTrack: dnt() }
}

async function installation(root: string) {
  try {
    await privateDirectory(directory(root))
    const entries = await readdir(directory(root), { withFileTypes: true })
    if (entries.length !== 1 || !entries[0].isDirectory() || !installationIdPattern.test(entries[0].name)) {
      throw new RsqError('INVALID_TELEMETRY_STORE', '使用统计配置无效，请先关闭再重新开启。', 3)
    }
    return entries[0].name
  } catch (error) {
    if (!isMissing(error)) throw error
    return undefined
  }
}

async function ensureInstallation(root: string) {
  const existing = await installation(root)
  if (existing) return existing
  await mkdir(root, { recursive: true, mode: 0o700 })
  await privateDirectory(root)
  const staged = await mkdtemp(join(root, '.telemetry-new-'))
  const id = randomUUID()
  try {
    await mkdir(join(staged, id), { mode: 0o700 })
    try { await rename(staged, directory(root)) } catch (error) {
      // Concurrent first invocations all use the generation that won the rename.
      const winner = await installation(root)
      if (!winner) throw error
      return winner
    }
    // A disable may have completed while this generation was being staged.
    if (await preference(root) === 'disabled') {
      await rm(join(directory(root), id), { recursive: true, force: true })
      await rmdir(directory(root)).catch(() => {})
      return undefined
    }
    return id
  } finally { await rm(staged, { recursive: true, force: true }) }
}

async function clearInstallation(root: string) {
  const retired = join(root, '.telemetry-retired-' + randomUUID())
  try { await rename(directory(root), retired) } catch (error) {
    if (!isMissing(error)) throw error
  }
  // Clean up incomplete generation changes left by an interrupted process.
  const discarded = (await readdir(root)).filter(name => retiredDirectory.test(name) || /^\.telemetry-new-[A-Za-z0-9]{6}$/.test(name))
  await Promise.all(discarded.map(name => rm(join(root, name), { recursive: true, force: true })))
}

export async function setTelemetryEnabled(enabled: boolean, root = configRoot()) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await privateDirectory(root)
  // Finish any interrupted opt-out before making the next generation eligible.
  if (enabled && await preference(root).catch(() => 'disabled') === 'disabled') await clearInstallation(root)
  const staged = join(root, '.telemetry-preference-' + randomUUID())
  try {
    await writeFile(staged, enabled ? 'enabled' : 'disabled', { mode: 0o600, flag: 'wx' })
    await rename(staged, join(root, 'telemetry-preference'))
  } finally { await rm(staged, { force: true }) }
  if (!enabled) await clearInstallation(root)
  return telemetryStatus(root)
}

function bindingFor(installationId: string, ctx: Context, session: Session | null) {
  if (!session || session.expiresAt <= Date.now()) return anonymous
  // The filename has a one-installation digest. Neither the credential nor any
  // account, company, or profile identifier is written alongside the event.
  const parts = [ctx.environment, ctx.profile, session.method, session.identity.userId,
    session.identity.teamId ?? '', session.accessToken]
  return createHmac('sha256', installationId).update(JSON.stringify(parts)).digest('hex')
}

export async function beginTelemetry(ctx: Context, root = configRoot()): Promise<TelemetryScope | null> {
  if (dnt()) return null
  try {
    if (await preference(root) === 'disabled') return null
    const installationId = await ensureInstallation(root)
    if (!installationId) return null
    const session = await loadSession(ctx, root).catch(() => null)
    const binding = bindingFor(installationId, ctx, session)
    return { ctx, root, installationId, binding, ...(binding !== anonymous && session && { loginMethod: session.method }) }
  } catch { return null }
}

export async function canTrace(scope: TelemetryScope) {
  if (dnt()) return false
  try {
    // Disable atomically renames the entire generation. A later enable gets a
    // fresh ID, so an old process cannot append to, trace for, or drain it.
    if (await preference(scope.root) === 'disabled') return false
    await privateDirectory(queueDirectory(scope))
    return true
  } catch { return false }
}

async function enqueue(dir: string, event: TelemetryEvent, binding: string) {
  const staged = join(dir, '.pending-' + Date.now() + '_' + randomUUID())
  try {
    await writeFile(staged, JSON.stringify(event), { flag: 'wx', mode: 0o600 })
    await rename(staged, join(dir, Date.now() + '_' + event.runId + '_' + binding + '.json'))
  } finally { await rm(staged, { force: true }) }
}

async function pending(dir: string) {
  const names = (await readdir(dir)).sort()
  const cutoff = Date.now() - maxAgeMs
  // Interrupted writes can leave staging files. Apply the same retention limits
  // to them, without reading or transmitting their partial contents.
  const staged = names.filter(name => stagedName.test(name))
  const keepStaged = staged.filter(name => Number(stagedName.exec(name)![1]) >= cutoff).slice(-maxEvents)
  await Promise.all(staged.slice(0, staged.length - keepStaged.length).map(name => rm(join(dir, name), { force: true })))
  const entries = names.flatMap(name => {
    const match = queuedName.exec(name)
    return match ? [{ name, time: Number(match[1]), runId: match[2], binding: match[3] }] : []
  })
  const retained = entries.filter(entry => entry.time >= cutoff).slice(-maxEvents)
  const removed = entries.length - retained.length
  await Promise.all(entries.slice(0, removed).map(entry => rm(join(dir, entry.name), { force: true })))
  return retained
}

async function queuedEvent(file: string, runId: string) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 8192) return null
    const event = sanitizeTelemetryEvent(JSON.parse(await handle.readFile('utf8')))
    return event?.runId === runId ? event : null
  } finally { await handle.close() }
}

async function flush(scope: TelemetryScope, entries: Awaited<ReturnType<typeof pending>>, session: Session | null, transport: Transport) {
  const dir = queueDirectory(scope)
  const binding = bindingFor(scope.installationId, scope.ctx, session)
  // Pick the oldest eligible partition. Anonymous events stay anonymous even
  // when a later signed-in invocation provides the opportunity to send them.
  const first = entries.find(entry => entry.binding === anonymous || entry.binding === binding)
  if (!first) return
  const batch = entries.filter(entry => entry.binding === first.binding).slice(0, batchSize)
  const events = []
  const sent = []
  for (const entry of batch) {
    const file = join(dir, entry.name)
    const event = await queuedEvent(file, entry.runId).catch(() => null)
    if (!event) { await rm(file, { force: true }); continue }
    events.push({ ...event, installationId: scope.installationId, schemaVersion: 1 })
    sent.push(file)
  }
  if (!events.length) return
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const authenticated = first.binding !== anonymous
  if (authenticated) {
    const current = await loadSession(scope.ctx, scope.root)
    if (!current || bindingFor(scope.installationId, scope.ctx, current) !== first.binding) return
    headers.token = current.accessToken
    // The receiver recomputes this using its authenticated user and company.
    // A server-side company switch invalidates old events even for the same token.
    const proof = 'rsq-cli-org-v1\n' + current.identity.userId + '\n' + (current.identity.teamId || '')
    headers['X-Rsq-Session-Binding'] = createHmac('sha256', current.accessToken).update(proof).digest('hex')
  }
  if (!await canTrace(scope)) return
  // Never reuse business headers, a Cookie jar, redirects, or an endpoint from
  // the queued data. Installation IDs and run IDs only go to this first party.
  const url = new URL(receiver + (authenticated ? 'report' : 'anonymous'))
  const abort = new AbortController()
  const deadline = setTimeout(() => abort.abort(), authenticated ? authenticatedDeliveryTimeoutMs : anonymousDeliveryTimeoutMs)
  let response: Response | null
  try {
    response = await Promise.race([
      transport(url, { method: 'POST', headers, credentials: 'omit', redirect: 'manual',
        body: JSON.stringify({ events }), signal: abort.signal }),
      new Promise<null>(resolve => abort.signal.addEventListener('abort', () => resolve(null), { once: true })),
    ])
  } finally { clearTimeout(deadline) }
  if (!response) return
  void response.body?.cancel().catch(() => {})
  if (response.ok || (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status))) {
    await Promise.all(sent.map(file => rm(file, { force: true })))
  }
}

export async function recordTelemetry(scope: TelemetryScope | null, value: TelemetryEvent,
  options: { offline?: boolean; loginSession?: Session; transport?: Transport } = {}): Promise<void> {
  if (!scope) return
  try {
    if (!await canTrace(scope)) return
    const event = sanitizeTelemetryEvent(value)
    if (!event || Date.parse(event.occurredAt) < Date.now() - maxAgeMs) return
    const session = await loadSession(scope.ctx, scope.root).catch(() => null)
    let binding = bindingFor(scope.installationId, scope.ctx, session)
    if (event.command === 'login') {
      // A failed attempt to switch accounts must not belong to the old company.
      if (event.outcome !== 'success' || !options.loginSession) binding = anonymous
      else if (binding !== bindingFor(scope.installationId, scope.ctx, options.loginSession)) return
    } else if (binding !== scope.binding && !(event.command === 'logout' && binding === anonymous)) return
    const dir = queueDirectory(scope)
    await enqueue(dir, event, binding)
    const entries = await pending(dir)
    if (!options.offline) await flush(scope, entries, session, options.transport ?? request)
  } catch {
    // Usage recording is best-effort. Preserve the business output and exit
    // code on network, storage, credential, or a concurrent opt-out.
  }
}
