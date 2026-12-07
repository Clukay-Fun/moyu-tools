import { createServer } from 'node:http'
import { createPrivateKey, sign, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const { GITHUB_APP_CLIENT_ID, GITHUB_INSTALLATION_ID, GITHUB_APP_KEY_FILE,
  GITHUB_DIAGNOSTICS_REPO, DIAGNOSTICS_INTAKE_KEY, PORT = '8787' } = process.env
if (!GITHUB_APP_CLIENT_ID || !/^\d+$/.test(GITHUB_INSTALLATION_ID ?? '') ||
    !GITHUB_APP_KEY_FILE || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_DIAGNOSTICS_REPO ?? '') ||
    !DIAGNOSTICS_INTAKE_KEY || DIAGNOSTICS_INTAKE_KEY.length < 32) {
  throw new Error('Configure the GitHub App, private diagnostics repository and relay intake key')
}
const privateKey = createPrivateKey(readFileSync(GITHUB_APP_KEY_FILE))
const expectedAuth = Buffer.from(`Bearer ${DIAGNOSTICS_INTAKE_KEY}`)
const stages = {
  'renderer-load-failed': /^-?\d{1,8}$/,
  'renderer-unresponsive': /^unresponsive$/,
  'renderer-exited': /^(abnormal-exit|killed|crashed|oom|launch-failed|integrity-failure|memory-eviction)$/,
  'child-process-exited': /^(abnormal-exit|killed|crashed|oom|launch-failed|integrity-failure|memory-eviction)$/,
  illustrator: /^(application-not-found|system-open-failed|temporary-file-failed)$/,
  photoshop: /^(application-not-found|system-open-failed|temporary-file-failed)$/,
  'illustrator-document': /^document-not-opened$/
}
function parseReport(input) {
  const { version, system, source, stage, error } = JSON.parse(input) ?? {}
  if (![version, system, source, stage, error].every((field) => typeof field === 'string')) return null
  if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,30})?$/.test(version) ||
      !/^(darwin|win32|linux)\/(arm64|x64|ia32)\/\d+(?:\.\d+){0,4}$/.test(system) ||
      !Object.hasOwn(stages, stage) || !stages[stage].test(error)) return null
  const validSource = stage.startsWith('renderer-') || stage === 'child-process-exited'
    ? source === 'app'
    : ['barcode', 'dieline', 'illustrator-module'].includes(source) && (stage !== 'photoshop' || source === 'barcode')
  return validSource ? { version, system, source, stage, error } : null
}

async function github(path, token, method = 'GET', body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: {
      Accept: 'application/vnd.github+json', 'User-Agent': 'moyu-diagnostics',
      'X-GitHub-Api-Version': '2026-03-10', Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`GitHub returned HTTP ${response.status}`)
  }
  return response.json()
}

let installation
async function getInstallation() {
  if (!installation || Date.parse(installation.expires_at) < Date.now() + 60_000) {
    const now = Math.floor(Date.now() / 1000)
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: GITHUB_APP_CLIENT_ID })}`
    const jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`
    const [, repo] = GITHUB_DIAGNOSTICS_REPO.split('/')
    const next = await github(`/app/installations/${GITHUB_INSTALLATION_ID}/access_tokens`, jwt, 'POST', {
      repositories: [repo], permissions: { issues: 'write' }
    })
    installation = next
  }
  return installation
}

const attempts = []
let active = 0
const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
  response.setHeader('Cache-Control', 'no-store')
  const reply = (status) => { response.statusCode = status; response.end() }
  if (request.method !== 'POST' || request.url !== '/diagnostics') return reply(404)
  const auth = Buffer.from(request.headers.authorization ?? '')
  if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) return reply(401)
  const now = Date.now()
  while (attempts.length && attempts[0] < now - 60_000) attempts.shift()
  if (attempts.length >= 15 || active >= 3) return reply(429)
  attempts.push(now)
  active++
  try {
    let payload = ''
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 2048) return reply(413)
      payload += chunk.toString('utf8')
    }
    let report
    try { report = parseReport(payload) } catch { return reply(400) }
    if (!report) return reply(400)
    const { token } = await getInstallation()
    const target = await github(`/repos/${GITHUB_DIAGNOSTICS_REPO}`, token)
    if (target.private !== true) throw new Error('Diagnostics destination must be a private repository')
    const issue = await github(`/repos/${GITHUB_DIAGNOSTICS_REPO}/issues`, token, 'POST', {
      title: `[诊断] ${report.source} · ${report.stage} · ${report.error}`,
      body: Object.entries(report).map(([key, value]) => `- ${key}: \`${value}\``).join('\n')
    })
    if (!Number.isInteger(issue.number)) throw new Error('GitHub did not return an issue number')
    reply(201)
  } catch (error) {
    console.error('Diagnostics relay failed:', error instanceof Error ? error.message : 'unknown')
    if (!response.headersSent) reply(502)
  } finally {
    active--
  }
})
server.listen(Number(PORT), '127.0.0.1')
