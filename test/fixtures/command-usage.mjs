import { appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

if (process.env.FIXTURE_TTY === '1') {
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true })
  }
}
globalThis.fetch = async (input, init) => {
  const url = new URL(input), headers = new Headers(init.headers)
  const receiver = url.origin === 'https://mcp.rishiqing.com' && url.pathname.startsWith('/mcp/cliUsage/')
  const entry = { path: url.pathname, runId: headers.get('x-rsq-run-id'), agent: headers.get('user-agent'),
    ...(receiver && { events: JSON.parse(init.body).events }) }
  appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(entry) + '\n')
  if (receiver) {
    if (process.env.FIXTURE_REPORT_DELAY_MS) await delay(Number(process.env.FIXTURE_REPORT_DELAY_MS), undefined, { signal: init.signal })
    return new Response(null, { status: 204 })
  }
  if (url.pathname === '/task/j_spring_security_check') return new Response(null, { status: 302, headers: { location: '/task/login/success' } })
  if (url.pathname === '/task/login/authAjax' && !process.env.FIXTURE_DENIED) return Response.json({
    success: true, id: '100', username: 'private-account', team: { id: '42' },
    token: 'header.' + Buffer.from(JSON.stringify({ exp: Math.ceil(Date.now() / 1000) + 3600 })).toString('base64url') + '.signature',
  })
  return new Response(null, { status: 403 })
}
