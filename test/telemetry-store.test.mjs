import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginTelemetry, canTrace, recordTelemetry, setTelemetryEnabled, telemetryStatus } from '../dist/telemetry.js'
import { saveSession } from '../dist/session.js'

const ctx = { environment: 'production', profile: 'work-profile' }
const event = (command = 'whoami', extra = {}) => ({ command, runId: randomUUID(), phase: 'maintenance', outcome: 'success',
  cliVersion: '0.1.0-preview.21', occurredAt: new Date().toISOString(), durationMs: 8, exitCode: 0, ...extra })
const session = (teamId, token = 'sample-credential') => ({ version: 1, method: 'wps', accessToken: token,
  identity: { teamId, userId: 'sample-user-id', username: 'sample-username' }, expiresAt: Date.now() + 3600_000 })
const queue = scope => join(scope.root, 'telemetry', scope.installationId)
async function files(scope) { return (await readdir(queue(scope))).filter(name => name.endsWith('.json')) }

async function fixture(t, enabled = true) {
  const root = await mkdtemp(join(tmpdir(), 'rsq-cli-telemetry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.DO_NOT_TRACK
  delete process.env.DO_NOT_TRACK
  t.after(() => { if (previous === undefined) delete process.env.DO_NOT_TRACK; else process.env.DO_NOT_TRACK = previous })
  if (enabled) await setTelemetryEnabled(true, root)
  return root
}

function receiver(status = 204) {
  const calls = []
  const transport = async (url, init) => {
    calls.push({ url: url.href, headers: new Headers(init.headers), body: JSON.parse(init.body), redirect: init.redirect, credentials: init.credentials })
    return new Response(null, { status, ...(status === 307 && { headers: { location: 'https://unrelated.example' } }) })
  }
  return { transport, calls }
}

test('default, explicit opt-out, installation rotation, DNT and revoked generations', async t => {
  const root = await fixture(t, false)
  assert.deepEqual(await telemetryStatus(root), { preference: 'unset', configured: false, enabled: true, doNotTrack: false })
  assert.deepEqual(await readdir(root), [])
  const first = await Promise.all(Array.from({ length: 5 }, () => beginTelemetry(ctx, root)))
  assert.equal(new Set(first.map(scope => scope.installationId)).size, 1)
  const r = receiver()
  await recordTelemetry(first[0], event(), { ...r, offline: true })
  assert.equal((await files(first[0])).length, 1)
  await setTelemetryEnabled(false, root)
  assert.deepEqual(await telemetryStatus(root), { preference: 'disabled', configured: true, enabled: false, doNotTrack: false })
  assert.equal(await beginTelemetry(ctx, root), null)
  await recordTelemetry(first[0], event(), r)
  assert.deepEqual(await readdir(root), ['telemetry-preference'])
  await Promise.all(Array.from({ length: 5 }, () => setTelemetryEnabled(true, root)))
  const old = await beginTelemetry(ctx, root)
  assert.ok(await canTrace(old))
  process.env.DO_NOT_TRACK = '1'
  assert.deepEqual(await telemetryStatus(root), { preference: 'enabled', configured: true, enabled: false, doNotTrack: true })
  assert.equal(await beginTelemetry(ctx, root), null)
  assert.equal(await canTrace(old), false)
  await recordTelemetry(old, event(), r)
  assert.deepEqual(await files(old), [])
  delete process.env.DO_NOT_TRACK
  await recordTelemetry(old, event(), { ...r, offline: true })
  assert.equal((await files(old)).length, 1)
  await setTelemetryEnabled(false, root)
  assert.deepEqual(await readdir(root), ['telemetry-preference'])
  await setTelemetryEnabled(true, root)
  const fresh = await beginTelemetry(ctx, root)
  assert.notEqual(old.installationId, fresh.installationId)
  assert.equal(await canTrace(old), false)
  await recordTelemetry(old, event(), r)
  assert.deepEqual(r.calls, [])
  assert.deepEqual(await files(fresh), [])
})

test('a legacy opt-out persists, and enabling during DNT saves the preference without creating an installation', async t => {
  const root = await fixture(t, false)
  await writeFile(join(root, 'telemetry-disabled'), '', { mode: 0o600 })
  assert.equal((await telemetryStatus(root)).enabled, false)
  assert.equal(await beginTelemetry(ctx, root), null)
  assert.deepEqual(await readdir(root), ['telemetry-disabled'])
  process.env.DO_NOT_TRACK = '1'
  assert.deepEqual(await setTelemetryEnabled(true, root), { preference: 'enabled', configured: true, enabled: false, doNotTrack: true })
  assert.equal(await beginTelemetry(ctx, root), null)
  assert.ok(!(await readdir(root)).includes('telemetry'))
  delete process.env.DO_NOT_TRACK
  assert.equal((await telemetryStatus(root)).enabled, true)
  assert.ok((await beginTelemetry(ctx, root)).installationId)
})

test('enable completes an interrupted opt-out before accepting reports again', async t => {
  const root = await fixture(t)
  const stale = await beginTelemetry(ctx, root), r = receiver()
  await recordTelemetry(stale, event(), { offline: true })
  await writeFile(join(root, 'telemetry-preference'), 'disabled')
  const interrupted = await mkdtemp(join(root, '.telemetry-new-'))
  await writeFile(join(interrupted, 'unused'), '')
  await setTelemetryEnabled(true, root)
  assert.deepEqual(await readdir(root), ['telemetry-preference'])
  const fresh = await beginTelemetry(ctx, root)
  assert.notEqual(fresh.installationId, stale.installationId)
  await recordTelemetry(stale, event(), r)
  assert.deepEqual(r.calls, [])
})

test('a concurrent first use cannot undo an explicit opt-out', async t => {
  const root = await fixture(t, false)
  const [_result, ...scopes] = await Promise.all([
    setTelemetryEnabled(false, root), ...Array.from({ length: 10 }, () => beginTelemetry(ctx, root)),
  ])
  assert.equal((await telemetryStatus(root)).enabled, false)
  const r = receiver()
  await Promise.all(scopes.map(scope => recordTelemetry(scope, event(), r)))
  assert.deepEqual(r.calls, [])
  assert.deepEqual(await readdir(root), ['telemetry-preference'])
})

test('offline recording projects allowed fields; an anonymous backlog stays anonymous after login', async t => {
  const root = await fixture(t), scope = await beginTelemetry(ctx, root), r = receiver()
  const offline = event('schema', { phase: 'discovery', commandLine: 'business-private', token: 'sample-credential', schemaTarget: 'task get' })
  await recordTelemetry(scope, offline, { offline: true, ...r })
  assert.equal(r.calls.length, 0)
  const [filename] = await files(scope)
  const raw = await readFile(join(queue(scope), filename), 'utf8')
  assert.doesNotMatch(raw + filename, /sample-credential|business-private|work-profile/)
  // A previous version or a local edit might have written additional keys.
  await writeFile(join(queue(scope), filename), JSON.stringify({ ...JSON.parse(raw), cookies: 'private' }))
  const earlier = filename.replace(/^\d{13}/, String(Date.now() - 1000))
  await rename(join(queue(scope), filename), join(queue(scope), earlier))
  const signed = session('team-one')
  await saveSession(ctx, signed, root)
  const active = await beginTelemetry(ctx, root)
  await recordTelemetry(active, event(), r)
  assert.equal(r.calls.length, 1)
  const report = r.calls[0]
  assert.equal(report.url, 'https://mcp.rishiqing.com/mcp/cliUsage/anonymous')
  assert.deepEqual([...report.headers.keys()], ['content-type'])
  assert.equal(report.redirect, 'manual')
  assert.equal(report.credentials, 'omit')
  assert.deepEqual(report.body.events, [{ command: 'schema', runId: offline.runId, cliVersion: offline.cliVersion,
    occurredAt: offline.occurredAt, durationMs: 8, exitCode: 0, phase: 'discovery', outcome: 'success', schemaTarget: 'task get',
    installationId: scope.installationId, schemaVersion: 1 }])
  await recordTelemetry(active, event(), r)
  const signedReport = r.calls[1]
  assert.equal(signedReport.url, 'https://mcp.rishiqing.com/mcp/cliUsage/report')
  assert.equal(signedReport.headers.get('token'), signed.accessToken)
  const binding = createHmac('sha256', signed.accessToken).update('rsq-cli-org-v1\nsample-user-id\nteam-one').digest('hex')
  assert.equal(signedReport.headers.get('x-rsq-session-binding'), binding)
  assert.equal(signedReport.headers.get('cookie'), null)
  assert.doesNotMatch(JSON.stringify(signedReport.body), /sample-credential|sample-user-id|team-one|work-profile/)
})

test('profile, token, organization and login changes cannot reattribute prior account events', async t => {
  const root = await fixture(t), r = receiver(), firstSession = session('team-one')
  await saveSession(ctx, firstSession, root)
  const a = await beginTelemetry(ctx, root), original = event()
  await recordTelemetry(a, original, { offline: true })
  const otherProfile = { ...ctx, profile: 'other-profile' }
  await saveSession(otherProfile, firstSession, root)
  const b = await beginTelemetry(otherProfile, root)
  await recordTelemetry(b, event(), r)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].body.events.some(item => item.runId === original.runId), false)
  await saveSession(ctx, session('team-two'), root)
  await recordTelemetry(a, event(), r)
  assert.equal(r.calls.length, 1)
  const switched = await beginTelemetry(ctx, root)
  await recordTelemetry(switched, event(), r)
  assert.equal(r.calls[1].body.events.some(item => item.runId === original.runId), false)
  await saveSession(ctx, session('team-one', 'another-token'), root)
  await recordTelemetry(await beginTelemetry(ctx, root), event(), r)
  assert.equal(r.calls[2].body.events.some(item => item.runId === original.runId), false)
  assert.equal((await files(a)).length, 1)
  await saveSession(ctx, firstSession, root)
  const denied = receiver(409)
  await recordTelemetry(a, event(), denied)
  assert.ok(denied.calls[0].body.events.some(item => item.runId === original.runId))
  assert.deepEqual(await files(a), [])
})

test('failed login is anonymous; successful login binds to its actual authenticated session', async t => {
  const root = await fixture(t), firstSession = session('old'), r = receiver()
  await saveSession(ctx, firstSession, root)
  const a = await beginTelemetry(ctx, root)
  await recordTelemetry(a, event('login', { outcome: 'failure', exitCode: 3, loginMethod: 'feishu' }), r)
  assert.ok(r.calls[0].url.endsWith('/anonymous'))
  assert.equal(r.calls[0].headers.get('token'), null)
  const next = session('new', 'fresh-token')
  await saveSession(ctx, next, root)
  await recordTelemetry(a, event('login'), { ...r, loginSession: firstSession })
  assert.equal(r.calls.length, 1)
  await recordTelemetry(a, event('login'), { ...r, loginSession: next })
  assert.ok(r.calls[1].url.endsWith('/report'))
  assert.equal(r.calls[1].headers.get('token'), 'fresh-token')
})

test('caps age, queue and batch size; transient failure, timeout and redirect are isolated', async t => {
  const root = await fixture(t), scope = await beginTelemetry(ctx, root), dir = queue(scope)
  const old = event()
  await writeFile(join(dir, (Date.now() - 8 * 86400_000) + '_' + old.runId + '_anonymous.json'), JSON.stringify(old))
  const time = Date.now() - 2000
  await Promise.all(Array.from({ length: 205 }, async (_, i) => {
    const value = event()
    await writeFile(join(dir, (time + i) + '_' + value.runId + '_anonymous.json'), JSON.stringify(value))
  }))
  const temporary = receiver(503)
  await recordTelemetry(scope, event(), temporary)
  assert.equal((await files(scope)).length, 200)
  assert.equal(temporary.calls[0].body.events.length, 20)
  assert.equal(temporary.calls[0].body.events.some(item => item.runId === old.runId), false)
  let signal
  await recordTelemetry(scope, event(), { transport: (_, init) => { signal = init.signal; return new Promise(() => {}) } })
  assert.equal(signal.aborted, true)
  const moved = receiver(307)
  await recordTelemetry(scope, event(), moved)
  assert.equal(moved.calls.length, 1)
  assert.equal(moved.calls[0].redirect, 'manual')
  assert.equal((await files(scope)).length, 200)
  const ok = receiver()
  await recordTelemetry(scope, event(), ok)
  assert.equal((await files(scope)).length, 180)
})
