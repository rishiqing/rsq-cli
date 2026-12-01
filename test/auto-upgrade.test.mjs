import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, cp, link, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zipSync } from 'fflate'
import { installedVersion, releaseAsset } from '../dist/release.js'
import { saveSession } from '../dist/session.js'

const execute = promisify(execFile)
const windows = process.platform === 'win32'
const runtime = windows ? 'node.exe' : 'node'
const nextVersion = '99.0.0'
const olderVersion = '0.0.1'
const source = name => fileURLToPath(new URL('../' + name, import.meta.url))

async function waitFor(check, message) {
  const deadline = Date.now() + 30000
  do {
    if (await check()) return
    await delay(30)
  } while (Date.now() < deadline)
  assert.fail(message)
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rsq-auto-upgrade-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'managed install'), versions = join(root, 'versions')
  const original = installedVersion + '-fixture'
  const old = join(versions, original), app = join(old, 'package')
  await mkdir(app, { recursive: true })
  const runtimeFile = join(old, runtime)
  await link(process.execPath, runtimeFile).catch(() => copyFile(process.execPath, runtimeFile))
  await Promise.all([
    ...['package.json', 'dist', 'contracts'].map(name => cp(source(name), join(app, name), { recursive: true })),
    symlink(source('node_modules'), join(app, 'node_modules'), 'junction'),
  ])
  const manifest = version => JSON.stringify({ version, platform: process.platform, arch: process.arch })
  await writeFile(join(old, 'manifest.json'), manifest(installedVersion))
  await writeFile(join(root, 'current'), original + '\n')

  const buildSmallRelease = async (path, version) => {
    await mkdir(join(path, 'package', 'dist'), { recursive: true })
    await writeFile(join(path, 'manifest.json'), manifest(version))
    await writeFile(join(path, 'package', 'dist', 'cli.js'), "console.log(" + JSON.stringify(version) + ")\n")
    if (windows) await link(runtimeFile, join(path, runtime)).catch(() => copyFile(runtimeFile, join(path, runtime)))
    else await writeFile(join(path, runtime), '#!/bin/sh\nexec "$RSQ_TEST_RUNTIME" "$@"\n', { mode: 0o755 })
  }
  const staged = join(directory, 'new-release')
  const archive = join(directory, 'archive')
  await buildSmallRelease(staged, nextVersion)
  if (windows) {
    const files = [runtime, 'manifest.json', 'package/dist/cli.js']
    const zip = Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(join(staged, file))])))
    await writeFile(archive, zipSync(zip, { level: 1 }))
  } else await execute('tar', ['-czf', archive, '-C', staged, '.'])
  const checksum = createHash('sha256').update(await readFile(archive)).digest('hex')
  await writeFile(join(directory, 'SHA256SUMS'), checksum + '  ' + releaseAsset(nextVersion) + '\n')
  await writeFile(join(directory, 'latest.json'), JSON.stringify({ version: nextVersion }))
  await writeFile(join(directory, 'requests'), '')

  const config = join(directory, 'config')
  await saveSession({ environment: 'production', profile: 'default' }, {
    version: 1, method: 'password', identity: { userId: '100', username: 'fixture', teamId: '42' },
    accessToken: 'fixture-token', expiresAt: Date.now() + 3600000,
  }, join(config, 'rsq-cli'))
  const preload = new URL('./fixtures/auto-upgrade-fetch.mjs', import.meta.url)
  const env = { ...process.env, NODE_OPTIONS: '--import=' + preload.href, DO_NOT_TRACK: '1',
    RSQ_NO_AUTO_UPDATE: '', RSQ_UPDATE_FIXTURE: directory, RSQ_TEST_RUNTIME: process.execPath, XDG_CONFIG_HOME: config }
  const pointer = async (name = 'current') => (await readFile(join(root, name), 'utf8')).trim()
  const run = async (args, extraEnv = {}) => {
    const selected = join(versions, await pointer())
    return execute(join(selected, runtime), [join(selected, 'package', 'dist', 'cli.js'), ...args],
      { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 })
  }
  const requests = async () => (await readFile(join(directory, 'requests'), 'utf8')).split('\n').filter(Boolean)
  const put = name => writeFile(join(directory, name), '')
  return { root, original, pointer, run, requests, put, async setPrevious(version) {
    const selected = version + '-other'
    await buildSmallRelease(join(versions, selected), version)
    await writeFile(join(root, 'previous'), selected + '\n')
    return selected
  } }
}

function checkWhoami(result) {
  assert.equal(result.stderr, '')
  assert.equal(JSON.parse(result.stdout).identity.userId, '100')
}

test('installed CLI starts one detached check for concurrent online runs and uses the verified version on a later launch', async t => {
  const f = await fixture(t)
  const before = await f.run(['--version'])
  assert.equal(before.stdout.trim(), installedVersion)
  await f.run(['schema', 'task get'])
  await f.run(['project', 'template', 'create', '--name', 'example', '--attribute', 'person', '--dry-run'])
  checkWhoami(await f.run(['whoami'], { RSQ_NO_AUTO_UPDATE: '1' }))
  assert.deepEqual(await f.requests(), [])
  assert.equal(existsSync(join(f.root, '.auto-update-check')), false)

  const launch = () => f.run(['whoami'], { RSQ_UPDATE_FIXTURE_BUSY_LOCK: '1' })
  for (const result of await Promise.all([launch(), launch(), launch()])) checkWhoami(result)
  await waitFor(async () => (await f.requests()).includes('manifest'), 'detached worker did not start')
  assert.equal(await f.pointer(), f.original)
  await waitFor(() => !existsSync(join(f.root, '.update-lock')), 'worker held the installation lock during download')
  await f.put('continue')
  await waitFor(async () => (await f.pointer()).startsWith(nextVersion + '-'), 'verified release did not activate')
  assert.equal((await f.run(['--version'])).stdout.trim(), nextVersion)
  assert.equal(await f.pointer('previous'), f.original)
  assert.deepEqual((await f.requests()).filter(row => row !== 'worker_done'), ['manifest', 'checksums', 'archive', 'lock_busy'])
})

test('a failed background checksum preserves the active version and respects the check interval', async t => {
  const f = await fixture(t)
  await f.put('continue')
  await f.put('corrupt')
  checkWhoami(await f.run(['whoami']))
  await waitFor(async () => (await f.requests()).includes('worker_done'), 'failed worker did not finish')
  checkWhoami(await f.run(['whoami']))
  assert.deepEqual(await f.requests(), ['manifest', 'checksums', 'archive', 'worker_done'])
  assert.equal(await f.pointer(), f.original)
  assert.equal(existsSync(join(f.root, '.update-lock')), false)
  const stamp = join(f.root, '.auto-update-check')
  const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(stamp, earlier, earlier)
  checkWhoami(await f.run(['whoami']))
  await waitFor(async () => (await f.requests()).filter(row => row === 'worker_done').length === 2, 'worker did not retry once due')
  assert.equal(await f.pointer(), f.original)
})

test('a manual rollback wins over a pending background download', async t => {
  const f = await fixture(t)
  const fallback = await f.setPrevious(olderVersion)
  checkWhoami(await f.run(['whoami']))
  await waitFor(async () => (await f.requests()).includes('manifest'), 'detached worker did not start')
  const rolledBack = await f.run(['upgrade', '--rollback', '--yes'])
  assert.equal(JSON.parse(rolledBack.stdout).status, 'rolled_back')
  await f.put('continue')
  await waitFor(async () => (await f.requests()).includes('worker_done'), 'worker did not finish')
  assert.equal(await f.pointer(), fallback)
  assert.equal(await f.pointer('previous'), f.original)
})

test('the background checker does not reinstall the newer version from which the user rolled back', async t => {
  const f = await fixture(t)
  const rejected = await f.setPrevious(nextVersion)
  await f.put('continue')
  checkWhoami(await f.run(['whoami']))
  await waitFor(async () => (await f.requests()).includes('worker_done'), 'worker did not finish')
  assert.deepEqual(await f.requests(), ['manifest', 'worker_done'])
  assert.equal(await f.pointer(), f.original)
  assert.equal(await f.pointer('previous'), rejected)
})
