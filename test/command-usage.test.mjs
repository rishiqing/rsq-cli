import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { commandNetwork, send } from '../dist/core.js'
import { CommandUsage, sanitizeTelemetryEvent, schemaTargets } from '../dist/command-usage.js'
import { installedVersion } from '../dist/release.js'
import { saveSession } from '../dist/session.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rsq-cli-usage-')), log = join(dir, 'requests')
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const env = { ...process.env, XDG_CONFIG_HOME: dir, FIXTURE_LOG: log, DO_NOT_TRACK: '0' }
  return { dir, run(args, extra = {}, input = '') {
    const result = spawnSync(process.execPath, ['--import', './test/fixtures/command-usage.mjs', 'dist/cli.js', ...args],
      { env: { ...env, ...extra }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 20000, input })
    assert.ifError(result.error)
    return result
  }, requests() { return existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').map(JSON.parse) : [] } }
}
const ctx = { environment: 'production', profile: 'default' }
const sample = { version: 1, method: 'password', identity: { userId: '100', teamId: '42', username: 'private-account' },
  accessToken: 'fixture-only', expiresAt: Date.now() + 3600000 }

test('only eligible first-party requests receive the invocation marker and preserve caller user-agent', async () => {
  const id = new CommandUsage('task get', 'business').runId
  const mark = 'rsq-cli/' + installedVersion + ' run/' + id
  const read = async (at, init) => {
    let captured
    await send(async (_url, options) => { captured = new Headers(options.headers); return Response.json({}) }, new URL(at), init)
    return [captured.get('X-Rsq-Run-Id'), captured.get('user-agent')]
  }
  const main = 'https://www.rishiqing.com/task/fixture'
  await commandNetwork.run({ runId: id, cliVersion: installedVersion, canTrace: async () => true, attempted: false }, async () => {
    assert.deepEqual(await read(main, { headers: { 'user-agent': 'existing' } }), [id, 'existing ' + mark])
    for (const host of ['qywx.rishiqing.com', 'app2245.eapps.dingtalkcloud.com', 'lark.rishiqing.com', 'wpsisv-plan.rishiqing.com']) {
      assert.deepEqual(await read('https://' + host + '/backauth/cli-auth/device'), [id, mark])
    }
    for (const url of ['https://github.com/rishiqing/rsq-cli', 'https://rishiqing-file.oss-cn-beijing.aliyuncs.com/file',
      'https://example.invalid/', 'https://www.rishiqing.com.example.invalid/task/', 'http://www.rishiqing.com/task/',
      'https://www.rishiqing.com/task/cliUsage/anonymous', 'https://mcp.rishiqing.com/mcp/cliUsage/report']) assert.deepEqual(await read(url), [null, null])
  })
  await commandNetwork.run({ runId: id, cliVersion: installedVersion, canTrace: async () => false, attempted: false },
    async () => assert.deepEqual(await read(main), [null, null]))
  assert.deepEqual(await read(main), [null, null])
})

test('only fixed operation metadata and observed outcomes survive event projection', () => {
  const flow = new CommandUsage('project workflow instance act', 'business')
  flow.workflowAction('PRIVATE_VALUE')
  assert.equal(flow.finish(2, 'PRIVATE_CODE').errorCode, 'OTHER_ERROR')
  assert.equal(flow.finish(2, 'PRIVATE_CODE').workflowAction, undefined)
  flow.workflowAction('agree')
  assert.equal(flow.finish(0).workflowAction, 'agree')
  const accepted = { result: { status: 'accepted', receiver: 'export watch', exportId: 'private' } }
  const submit = new CommandUsage('workflow export', 'business')
  submit.exportResult(accepted)
  assert.equal(submit.finish(0).outcome, 'export_accepted')
  const watch = new CommandUsage('export watch', 'business')
  watch.fileSaved(); watch.fileSaved()
  assert.equal(watch.finish(0).outcome, 'file_saved')
  assert.equal(watch.finish(0).savedCount, 2)
  assert.equal(watch.finish(5, 'NETWORK_ERROR').outcome, 'failure')
  const upgrade = new CommandUsage('upgrade', 'maintenance')
  assert.equal(upgrade.finish(5, 'CHECKSUM_MISMATCH').errorCode, 'CHECKSUM_MISMATCH')
  assert.equal(new CommandUsage('login','maintenance').finish(3, 'LOGIN_DENIED').errorCode, 'LOGIN_DENIED')
  for (const outcome of ['up_to_date', 'upgraded', 'rolled_back']) {
    upgrade.upgrade(outcome)
    assert.equal(upgrade.finish(0).outcome, outcome)
  }
  const schema = new CommandUsage('schema', 'discovery')
  for (const unknown of ['private topic', 'project work', 'project workflow private-value']) {
    assert.equal(schemaTargets.has(unknown), false)
    schema.schema(unknown)
    assert.equal(schema.finish(2, 'UNKNOWN_OPERATION').schemaTarget, undefined)
  }
  for (const group of ['workflow', 'project workflow']) {
    assert.equal(schemaTargets.has(group), true)
    schema.schema(group)
    assert.equal(schema.finish(0).schemaTarget, group)
  }
  schema.schema('task get')
  const event = schema.finish(0)
  assert.equal(event.schemaTarget, 'task get')
  assert.equal(sanitizeTelemetryEvent({ ...event, schemaTarget: 'project workflow private-value' }).schemaTarget, undefined)
  assert.deepEqual(sanitizeTelemetryEvent({ ...event, args: ['private'], body: 'private', savedCount: 42 }), event)
  assert.equal(sanitizeTelemetryEvent({ ...event, command: 'private topic' }), null)
})

test('CLI queues offline discovery and dry-run without traffic, excludes installer --version and sends one event per invocation', t => {
  const f = fixture(t)
  assert.equal(JSON.parse(f.run(['telemetry', 'status']).stdout).enabled, true)
  assert.equal(f.run(['--version']).status, 0)
  assert.equal(existsSync(join(f.dir, 'rsq-cli')), false)
  assert.equal(f.run(['task', 'get', '--help']).status, 0)
  assert.equal(f.run(['schema', 'task get']).status, 0)
  assert.equal(f.run(['schema', 'workflow']).status, 0)
  assert.equal(f.run(['schema', 'project', 'workflow']).status, 0)
  assert.equal(f.run(['schema', 'project workflow private-target']).status, 2)
  assert.equal(f.run(['project', 'template', 'create', '--name', 'private-value', '--attribute', 'person', '--dry-run']).status, 0)
  assert.equal(f.run(['workflow', 'instance', 'act', '--action', 'agree', '--dry-run']).status, 2)
  const local = f.run(['whoami'])
  assert.equal(local.status, 3)
  const diagnostic = JSON.parse(local.stderr).error
  assert.ok(diagnostic.runId)
  assert.deepEqual(f.requests(), [])
  // Failing online login lets an anonymous batch be sent, without using a real account.
  assert.equal(f.run(['login', '--method', 'wecom', '--no-browser']).status, 4)
  const rows = f.requests().flatMap(row => row.events || [])
  assert.deepEqual(rows.map(row => row.command), ['help', 'schema', 'schema', 'schema', 'schema', 'project template create', 'workflow instance act', 'whoami', 'login'])
  assert.deepEqual(rows.filter(row => row.command === 'schema').map(row => row.schemaTarget), ['task get', 'workflow', 'project workflow', undefined])
  assert.equal(rows[5].phase, 'dry_run')
  assert.equal(rows[6].workflowAction, 'agree')
  assert.equal(rows[7].runId, diagnostic.runId)
  assert.equal(rows[8].loginMethod, 'wecom')
  assert.ok(!JSON.stringify(rows).includes('private-'))
})

test('default-on login ties multiple requests to a single run and disable or DNT removes reporting and diagnostic IDs', t => {
  const f = fixture(t)
  const result = f.run(['login', '--method', 'password', '--username', 'private-account', '--password-stdin'], {}, 'private-password\n')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  const calls = f.requests(), [report] = calls.filter(row => row.events)
  assert.equal(report.path, '/mcp/cliUsage/report')
  assert.equal(report.runId, null)
  assert.equal(report.agent, null)
  assert.equal(report.events.length, 1)
  const [event] = report.events
  assert.equal(event.loginMethod, 'password')
  assert.equal(event.phase, 'maintenance')
  assert.equal(calls.filter(row => row.runId === event.runId).length, 2)
  assert.ok(!JSON.stringify(event).includes('private-'))
  const failed = f.run(['whoami'], { FIXTURE_DENIED: '1' })
  assert.equal(failed.status, 4)
  const failure = JSON.parse(failed.stderr).error
  assert.equal(f.requests().at(-1).events[0].runId, failure.runId)
  assert.equal(f.requests().at(-2).runId, failure.runId)
  const telemetryDir = join(f.dir, 'rsq-cli', 'telemetry')
  const [installationId] = readdirSync(telemetryDir)
  const queue = join(telemetryDir, installationId)
  assert.equal(f.run(['auth', 'status']).status, 0)
  const pending = readdirSync(queue)
  assert.equal(pending.length, 1)
  for (const dnt of [true, false]) {
    if (!dnt) assert.equal(f.run(['telemetry', 'disable']).status, 0)
    const before = f.requests().length
    const result = f.run(['whoami'], { FIXTURE_DENIED: '1', DO_NOT_TRACK: dnt ? '1' : '0' })
    assert.equal(result.status, 4)
    assert.equal(JSON.parse(result.stderr).error.runId, undefined)
    assert.equal(f.requests().length, before + 1)
    assert.equal(f.requests().at(-1).runId, null)
    assert.equal(f.requests().at(-1).agent, null)
    if (dnt) assert.deepEqual(readdirSync(queue), pending)
    else assert.equal(existsSync(telemetryDir), false)
  }
  assert.equal(f.run(['telemetry', 'enable']).status, 0)
  const resumed = f.run(['whoami'])
  assert.equal(resumed.status, 0, resumed.stderr)
  const [fresh] = f.requests().at(-1).events
  assert.equal(fresh.command, 'whoami')
  assert.notEqual(fresh.installationId, installationId)
})

test('authenticated reports clear after a 550 ms acknowledgement and preserve business success on timeout', async t => {
  const f = fixture(t), root = join(f.dir, 'rsq-cli')
  await saveSession(ctx, sample, root)
  const acknowledged = f.run(['whoami'], { FIXTURE_REPORT_DELAY_MS: '550' })
  assert.equal(acknowledged.status, 0, acknowledged.stderr)
  assert.equal(acknowledged.stderr, '')
  const [event] = f.requests().at(-1).events
  const queue = join(root, 'telemetry', event.installationId)
  assert.deepEqual(readdirSync(queue), [])

  const timeout = f.run(['whoami'], { FIXTURE_REPORT_DELAY_MS: '10000' })
  assert.equal(timeout.status, 0, timeout.stderr)
  assert.equal(timeout.stderr, '')
  assert.deepEqual(JSON.parse(timeout.stdout), JSON.parse(acknowledged.stdout))
  const [pending] = readdirSync(queue)
  assert.equal(JSON.parse(readFileSync(join(queue, pending), 'utf8')).runId, f.requests().at(-1).events[0].runId)
})

test('first interactive whoami is tracked immediately without prompting or consuming stdin', async t => {
  const f = fixture(t)
  await saveSession(ctx, sample, join(f.dir, 'rsq-cli'))
  const who = f.run(['whoami'], { FIXTURE_TTY: '1' })
  assert.equal(who.status, 0, who.stderr)
  assert.equal(who.stderr, '')
  const [business, report] = f.requests()
  assert.ok(business.runId)
  assert.equal(report.events.length, 1)
  assert.equal(report.events[0].runId, business.runId)
})

test('DO_NOT_TRACK on first use skips installation, offline queue, request markers and reporting', async t => {
  const f = fixture(t), dnt = { DO_NOT_TRACK: '1' }
  const root = join(f.dir, 'rsq-cli')
  assert.equal(f.run(['schema', 'task get'], dnt).status, 0)
  assert.equal(existsSync(root), false)
  assert.deepEqual(JSON.parse(f.run(['telemetry', 'status'], dnt).stdout),
    { preference: 'unset', configured: false, enabled: false, doNotTrack: true })
  assert.deepEqual(f.requests(), [])
  await saveSession(ctx, sample, root)
  assert.equal(f.run(['whoami'], dnt).status, 0)
  assert.deepEqual(readdirSync(root), ['sessions'])
  const calls = f.requests()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].runId, null)
  assert.equal(calls[0].agent, null)
  assert.equal(calls[0].events, undefined)
})
