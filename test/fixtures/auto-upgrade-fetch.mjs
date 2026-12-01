import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const directory = process.env.RSQ_UPDATE_FIXTURE
const mark = event => appendFileSync(join(directory, 'requests'), event + '\n')
if (process.argv[1]?.endsWith('auto-upgrade.js')) {
  process.on('exit', () => mark('worker_done'))
  if (process.env.RSQ_UPDATE_FIXTURE_BUSY_LOCK === '1') {
    const mkdir = fs.mkdir
    let lockAttempts = 0
    fs.mkdir = async (...args) => {
      // The first lock reserves the check. Simulate contention only when the
      // worker tries to switch to the archive it has finished verifying.
      if (args[0] === join(process.cwd(), '.update-lock') && ++lockAttempts === 2) {
        mark('lock_busy')
        throw Object.assign(new Error('Fixture lock busy'), { code: 'EEXIST' })
      }
      return mkdir(...args)
    }
    syncBuiltinESMExports()
  }
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  if (url.href === 'https://www.rishiqing.com/task/login/authAjax') {
    return Response.json({ success: true, id: '100', username: 'fixture', team: { id: '42' } })
  }
  const headers = new Headers(init.headers)
  if (['authorization', 'token', 'cookie'].some(name => headers.has(name))) throw Error('Release fetch carried a credential')
  if (url.href === 'https://raw.githubusercontent.com/rishiqing/rsq-cli/main/latest.json') {
    mark('manifest')
    const stop = AbortSignal.timeout(30000)
    while (!existsSync(join(directory, 'continue'))) await delay(25, undefined, { signal: stop })
    return new Response(readFileSync(join(directory, 'latest.json')))
  }
  if (!url.href.startsWith('https://github.com/rishiqing/rsq-cli/releases/download/')) throw Error('Unexpected fixture URL')
  if (url.pathname.endsWith('/SHA256SUMS')) {
    mark('checksums')
    return new Response(readFileSync(join(directory, 'SHA256SUMS')))
  }
  mark('archive')
  return new Response(existsSync(join(directory, 'corrupt')) ? 'bad archive' : readFileSync(join(directory, 'archive')))
}
