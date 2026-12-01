import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { setTimeout as delay } from 'node:timers/promises'
import { commandNetwork, RsqError } from './core.js'
import { networkFetch, networkFailure } from './network.js'

export const releaseRepository = 'rishiqing/rsq-cli'
export const releaseDownload = 'https://github.com/' + releaseRepository + '/releases/download/'
export const latestManifest = 'https://raw.githubusercontent.com/' + releaseRepository + '/main/latest.json'
export const installedVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version as string
export const agentSkillPath = fileURLToPath(new URL('../skills/rsq-cli/SKILL.md', import.meta.url))
const packageDirectory = resolve(fileURLToPath(new URL('..', import.meta.url)))
const releaseDirectory = dirname(packageDirectory)
const versionsDirectory = dirname(releaseDirectory)
const runtimeName = process.platform === 'win32' ? 'node.exe' : 'node'
const updateLock = '.update-lock'
const lastAutomaticCheck = '.auto-update-check'
const automaticCheckIntervalMs = 60 * 60 * 1000
export type UpgradeOptions = { check?: boolean; list?: boolean; version?: string; rollback?: boolean; force?: boolean; yes?: boolean }
type Services = { fetch?: typeof fetch; root?: string; currentVersion?: string; signal?: AbortSignal; wait?: (ms: number, signal?: AbortSignal) => Promise<void>; onRetry?: (details: { phase: string; attempt: number; maxAttempts: number; delayMs: number }) => void; confirm?: (plan: { currentVersion: string; targetVersion: string; rollback: boolean }) => Promise<boolean> }
function fail(code: string, message: string): never { throw new RsqError(code, message, 5) }
export function releaseVersion(value: unknown) {
  const text = typeof value === 'string' ? value.replace(/^v/, '') : ''
  if (text.length > 80 || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/.test(text)) fail('INVALID_RELEASE', '版本格式无效。')
  return text
}
export function releasePlatform(platform: string = process.platform, arch: string = process.arch) {
  if (!['linux', 'darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) fail('UNSUPPORTED_PLATFORM', '当前平台没有预构建安装包。')
  return platform + '-' + arch
}
export function releaseAsset(version: string, platform = releasePlatform()) {
  return 'rsq-' + releaseVersion(version) + '-' + platform + (platform.startsWith('win32-') ? '.zip' : '.tar.gz')
}
export function compareVersions(a: string, b: string) {
  const parts = (value: string) => { const version = releaseVersion(value), dash = version.indexOf('-'); return { core: (dash < 0 ? version : version.slice(0, dash)).split('.').map(BigInt), pre: dash < 0 ? [] : version.slice(dash + 1).split('.') } }
  const left = parts(a), right = parts(b)
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1
  if (!left.pre.length || !right.pre.length) return left.pre.length === right.pre.length ? 0 : left.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i]
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1
    if (x === y) continue
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
    return nx && ny ? BigInt(x) > BigInt(y) ? 1 : -1 : nx !== ny ? nx ? -1 : 1 : x > y ? 1 : -1
  }
  return 0
}
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new RsqError('CANCELLED', '升级已取消，当前安装未切换。', 130)
}
async function download(url: string, limit: number, phase: string, services: Services, accept = 'application/octet-stream') {
  const transport = services.fetch ?? networkFetch, signal = services.signal, maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    cancelled(signal)
    const timeout = AbortSignal.timeout(120000)
    let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let failure: { reason: string; retryable: boolean; httpStatus?: number; variable?: string } | undefined
    let retryAfter = 0
    try {
      const run = commandNetwork.getStore()
      if (run?.runId) run.attempted = true
      response = await transport(url, { method: 'GET', headers: { accept }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      if (!response.ok) {
        const status = response.status
        failure = { reason: status === 407 ? 'proxy_auth' : 'http', retryable: [408, 429, 500, 502, 503, 504].includes(status), httpStatus: status }
        const value = response.headers.get('retry-after')
        if (value && [429, 503].includes(status)) {
          const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
          if (Number.isFinite(ms)) retryAfter = Math.max(0, Math.min(30000, ms))
        }
      } else {
        if (Number(response.headers.get('content-length')) > limit) fail('INVALID_RELEASE', '安装包超过允许大小。')
        reader = response.body?.getReader()
        if (!reader) fail('INVALID_RELEASE', 'Release 文件内容为空。')
        const chunks: Uint8Array[] = []
        let size = 0
        while (true) {
          const result = await reader.read()
          if (result.done) break
          size += result.value.length
          if (size > limit) fail('INVALID_RELEASE', '安装包超过允许大小。')
          chunks.push(result.value)
        }
        cancelled(signal)
        return Buffer.concat(chunks)
      }
    } catch (error) {
      cancelled(signal)
      if (error instanceof RsqError) throw error
      failure = timeout.aborted ? { reason: 'timeout', retryable: true } : networkFailure(error)
    } finally {
      // Never reuse a partially downloaded archive or leave a failed body open.
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock() }
      else await response?.body?.cancel().catch(() => {})
    }
    cancelled(signal)
    if (!failure!.retryable || attempt === maxAttempts) {
      const reason = failure!.reason
      const message = reason === 'proxy_configuration' ? '代理地址配置无效，请检查代理环境变量。'
        : reason === 'proxy_auth' ? '代理要求身份验证，请检查代理凭证。'
          : reason === 'proxy_http' ? '代理拒绝了 GitHub 连接（HTTP ' + failure!.httpStatus + '）。'
            : reason === 'tls' ? 'GitHub 连接的 TLS 证书校验失败。'
              : reason === 'dns' ? '无法解析 GitHub 或代理服务器地址。'
                : reason === 'timeout' ? '连接 GitHub 或下载更新超时。'
                  : reason === 'http' ? '无法获取 GitHub 更新文件（HTTP ' + failure!.httpStatus + '）。'
                    : '无法连接 GitHub 或下载更新，请检查网络和代理。'
      throw new RsqError('UPDATE_UNAVAILABLE', message + ' 当前安装未切换。', 5, { phase, host: new URL(url).hostname, attempts: attempt, ...failure })
    }
    const delayMs = Math.max(1000 * 2 ** (attempt - 1), retryAfter)
    services.onRetry?.({ phase, attempt: attempt + 1, maxAttempts, delayMs })
    try { await (services.wait ?? ((ms, stop) => delay(ms, undefined, { signal: stop })))(delayMs, signal) } catch (error) { cancelled(signal); throw error }
  }
  throw new Error('Unreachable download state')
}
export function verifyReleaseChecksum(bytes: Uint8Array, sums: string, filename: string) {
  const rows = sums.split(/\r?\n/).map(line => /^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i.exec(line)).filter(row => row && row[2] === filename)
  if (rows.length !== 1 || createHash('sha256').update(bytes).digest('hex') !== rows[0]![1].toLowerCase()) fail('CHECKSUM_MISMATCH', '安装包 SHA256 校验失败，当前安装未切换。')
}
export function safeArchiveEntry(value: string) {
  const name = value.replace(/^(\.\/)+/, '')
  if (!name || name === '.') return
  if (name.startsWith('/') || /[\\:\x00-\x1f]/.test(name) || name.split('/').includes('..')) fail('INVALID_RELEASE', '安装包包含不安全的文件路径。')
}
async function extractRelease(bytes: Buffer, filename: string, directory: string, temporary: string) {
  await mkdir(directory)
  if (filename.endsWith('.zip')) {
    const files = unzipSync(bytes)
    for (const [name, data] of Object.entries(files)) { safeArchiveEntry(name); if (name.endsWith('/')) { await mkdir(join(directory, name), { recursive: true }); continue } await mkdir(dirname(join(directory, name)), { recursive: true }); await writeFile(join(directory, name), data) }
  } else {
    const file = join(temporary, 'release.tar.gz'); await writeFile(file, bytes)
    const names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    names.split('\n').filter(Boolean).forEach(safeArchiveEntry)
    const listing = execFileSync('tar', ['-tvzf', file], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    if (listing.split('\n').filter(Boolean).some(line => !/^[d-]/.test(line))) fail('INVALID_RELEASE', '安装包不能包含链接或特殊设备文件。')
    execFileSync('tar', ['-xzf', file, '-C', directory], { stdio: 'pipe' })
  }
}
async function pointer(root: string, name: string) {
  let text: string
  try { text = (await readFile(join(root, name), 'utf8')).trim() } catch { return undefined }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(text)) fail('INVALID_INSTALLATION', '本地安装版本指针无效。')
  return text
}
async function writePointer(root: string, name: string, value: string) {
  const temporary = join(root, '.' + name + '-' + randomUUID())
  try { await writeFile(temporary, value + '\n', { mode: 0o600 }); await rename(temporary, join(root, name)) } finally { await rm(temporary, { force: true }) }
}
async function readInstalledVersion(directory: string, version?: string) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as { version: string; platform: string; arch: string }
  if (releaseVersion(manifest.version) !== manifest.version || version && manifest.version !== version || manifest.platform + '-' + manifest.arch !== releasePlatform()) fail('INVALID_RELEASE', '安装包版本或平台不匹配。')
  return manifest.version
}
async function verifyInstalled(directory: string, version?: string) {
  const actual = await readInstalledVersion(directory, version)
  const node = join(directory, runtimeName)
  if (!(await lstat(node)).isFile()) fail('INVALID_RELEASE', '安装包没有有效运行时。')
  if (process.platform !== 'win32') await chmod(node, 0o755)
  const reported = execFileSync(node, [join(directory, 'package/dist/cli.js'), '--version'], { encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024 }).trim()
  if (reported !== actual) fail('INVALID_RELEASE', '安装后的版本核对未通过。')
  return actual
}
function managedRoot(supplied?: string) {
  if (supplied) return resolve(supplied)
  if (basename(versionsDirectory) !== 'versions') fail('INSTALLATION_NOT_MANAGED', '请先使用 GitHub 安装脚本安装 rsq，再运行自升级。')
  return dirname(versionsDirectory)
}
async function latestVersion(services: Services) {
  const data = JSON.parse((await download(latestManifest, 65536, 'version-check', services)).toString())
  return releaseVersion(data.version)
}
async function withUpdateLock<T>(root: string, apply: () => Promise<T>, waitMs = 0): Promise<T> {
  const lock = join(root, updateLock)
  const deadline = performance.now() + waitMs
  while (true) {
    try {
      await mkdir(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || performance.now() >= deadline) {
        fail('UPDATE_IN_PROGRESS', '另一个安装或升级正在运行；请在其完成后重试。')
      }
      await delay(50)
    }
  }
  try { return await apply() } finally { await rm(lock, { recursive: true, force: true }) }
}
async function prepareRelease(root: string, version: string, services: Services) {
  const asset = releaseAsset(version), base = releaseDownload + 'v' + version + '/'
  const sums = (await download(base + 'SHA256SUMS', 128 * 1024, 'checksums', services)).toString()
  const bytes = await download(base + asset, 250 * 1024 * 1024, 'archive', services)
  verifyReleaseChecksum(bytes, sums, asset)
  const temporary = await mkdtemp(join(root, '.update-'))
  const staging = join(temporary, 'release')
  try {
    await extractRelease(bytes, asset, staging, temporary)
    await verifyInstalled(staging, version)
    return { temporary, staging, selected: version + '-' + releasePlatform() + '-' + randomUUID().slice(0, 8) }
  } catch (error) {
    await rm(temporary, { recursive: true, force: true })
    throw error
  }
}
async function switchRelease(root: string, before: string, selected: string, services: Services, staging?: string) {
  cancelled(services.signal)
  if (staging) await rename(staging, join(root, 'versions', selected))
  cancelled(services.signal)
  await writePointer(root, 'previous', before)
  await writePointer(root, 'current', selected)
}

function automaticInstallation() {
  if (process.env.RSQ_NO_AUTO_UPDATE === '1' || basename(packageDirectory) !== 'package' || basename(versionsDirectory) !== 'versions') return
  const bundled = join(releaseDirectory, runtimeName)
  const node = resolve(process.execPath)
  if (process.platform === 'win32' ? node.toLowerCase() !== bundled.toLowerCase() : node !== bundled) return
  return { root: managedRoot(), selected: basename(releaseDirectory) }
}
function automaticCheckDue(root: string) {
  const last = statSync(join(root, lastAutomaticCheck), { throwIfNoEntry: false })?.mtimeMs
  return last === undefined || Math.abs(Date.now() - last) >= automaticCheckIntervalMs
}
export function scheduleAutomaticUpgrade() {
  try {
    const install = automaticInstallation()
    if (!install || !automaticCheckDue(install.root) || existsSync(join(install.root, updateLock))) return
    const worker = fileURLToPath(new URL('./auto-upgrade.js', import.meta.url))
    const child = spawn(process.execPath, [worker], { cwd: install.root, detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
  } catch { /* A missing or unavailable updater must not affect the command. */ }
}
export async function runAutomaticUpgrade() {
  const install = automaticInstallation()
  if (!install || !automaticCheckDue(install.root)) return
  const { root, selected } = install
  const claimed = await withUpdateLock(root, async () => {
    if (await pointer(root, 'current') !== selected || !automaticCheckDue(root)) return false
    await writePointer(root, lastAutomaticCheck, new Date().toISOString())
    return true
  })
  if (!claimed) return

  // Download without holding the installation lock. A manual upgrade or
  // rollback may complete while the archive is being prepared.
  const services = { signal: AbortSignal.timeout(5 * 60 * 1000) }
  const target = await latestVersion(services)
  if (compareVersions(target, installedVersion) <= 0) return
  const previous = await pointer(root, 'previous')
  const prior = previous && await readInstalledVersion(join(root, 'versions', previous)).catch(() => undefined)
  // After a rollback the newer, rejected version is the previous pointer.
  if (prior && compareVersions(target, prior) <= 0) return
  const prepared = await prepareRelease(root, target, services)
  try {
    // Another updater can briefly hold the lock while a verified release is
    // ready. Wait only here, then recheck both pointers before switching.
    await withUpdateLock(root, async () => {
      if (await pointer(root, 'current') !== selected || await pointer(root, 'previous') !== previous) return
      await switchRelease(root, selected, prepared.selected, services, prepared.staging)
    }, 2000)
  } finally { await rm(prepared.temporary, { recursive: true, force: true }) }
}
export async function upgradeRelease(options: UpgradeOptions, services: Services = {}) {
  if (options.list && (options.check || options.version || options.rollback || options.force) || options.rollback && (options.check || options.version || options.force)) throw new RsqError('INVALID_INPUT', '升级选项不能组合使用。', 2)
  const currentVersion = services.currentVersion ?? installedVersion
  if (options.list) {
    const data = JSON.parse((await download('https://api.github.com/repos/' + releaseRepository + '/releases?per_page=100', 8 * 1024 * 1024, 'release-list', services, 'application/vnd.github+json')).toString()) as { tag_name: string; draft: boolean; prerelease: boolean; html_url: string; published_at: string }[]
    return { status: 'versions', currentVersion, versions: data.filter(row => !row.draft).map(row => ({ version: releaseVersion(row.tag_name), prerelease: row.prerelease, url: row.html_url, publishedAt: row.published_at })) }
  }
  let root: string | undefined, targetVersion: string, previous: string | undefined
  if (options.rollback) {
    root = managedRoot(services.root); previous = await pointer(root, 'previous')
    if (!previous) fail('NO_ROLLBACK', '没有可回滚的安装版本。')
    targetVersion = await verifyInstalled(join(root, 'versions', previous))
  } else {
    targetVersion = options.version ? releaseVersion(options.version) : await latestVersion(services)
  }
  const plan = { currentVersion, targetVersion, rollback: !!options.rollback }, comparison = compareVersions(targetVersion, currentVersion)
  if (options.check) return { status: comparison > 0 ? 'update_available' : 'up_to_date', ...plan, updateAvailable: comparison > 0 }
  if (!options.rollback && !options.force && (comparison === 0 || comparison < 0 && !options.version)) return { status: 'up_to_date', ...plan }
  const installation = root ?? managedRoot(services.root)
  const requiresConfirmation = options.rollback || options.version !== undefined || options.force
  if (requiresConfirmation && !options.yes && !await services.confirm?.(plan)) throw new RsqError('CONFIRMATION_REQUIRED', '指定版本、重新安装或回滚需要确认；非交互调用请使用 --yes。', 2)
  return withUpdateLock(installation, async () => {
    const before = await pointer(installation, 'current')
    if (!before) fail('INVALID_INSTALLATION', '缺少当前安装版本指针。')
    if (options.rollback && await pointer(installation, 'previous') !== previous) {
      fail('UPDATE_IN_PROGRESS', '准备回滚期间安装版本已变化，请重新执行回滚。')
    }
    if (!options.rollback && !options.version && !options.force) {
      const active = await readInstalledVersion(join(installation, 'versions', before)).catch(() => currentVersion)
      if (compareVersions(targetVersion, active) <= 0) return { ...plan, currentVersion: active, status: 'up_to_date' }
    }
    const prepared = previous ? undefined : await prepareRelease(installation, targetVersion, services)
    const selected = prepared?.selected ?? previous!
    try {
      await switchRelease(installation, before, selected, services, prepared?.staging)
      return { status: options.rollback ? 'rolled_back' : 'upgraded', ...plan, skillPath: join(installation, 'versions', selected, 'package/skills/rsq-cli/SKILL.md') }
    } finally { if (prepared) await rm(prepared.temporary, { recursive: true, force: true }) }
  })
}
