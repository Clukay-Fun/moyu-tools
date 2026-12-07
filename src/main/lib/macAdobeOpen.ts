import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { reportDiagnosticFailure } from './diagnosticUpload'

const execFileAsync = promisify(execFile)
const applications = {
  illustrator: { bundleId: 'com.adobe.illustrator', name: 'Illustrator', extension: 'svg' },
  photoshop: { bundleId: 'com.adobe.Photoshop', name: 'Photoshop', extension: 'png' }
} as const
const retentionMs = 7 * 24 * 60 * 60 * 1000
type AdobeTarget = keyof typeof applications
type InstalledApp = { path: string; bundleId: string; version: string | null }
type Attempt = {
  time: string
  target: AdobeTarget
  source: 'barcode' | 'dieline' | 'illustrator-module'
  method: 'bundle-id' | 'app-path' | 'prepare-file' | 'user-report'
  application: string
  result: 'handed-off' | 'failed'
  detail?: string
}
const attempts: Attempt[] = []
let lastIllustratorHandoff: Attempt | undefined
const searchRoots = ['/Applications', join(homedir(), 'Applications')]

function rememberAttempt(attempt: Attempt): void {
  attempts.push(attempt)
  if (attempts.length > 20) attempts.shift()
}

export async function reportIllustratorDidNotOpen(): Promise<'sent' | 'failed' | 'missing'> {
  const handoff = lastIllustratorHandoff
  if (!handoff) return 'missing'
  rememberAttempt({
    ...handoff, time: new Date().toISOString(), method: 'user-report',
    result: 'failed', detail: 'document-not-opened'
  })
  const sent = await reportDiagnosticFailure({
    source: handoff.source, stage: 'illustrator-document', error: 'document-not-opened'
  })
  if (sent && lastIllustratorHandoff === handoff) lastIllustratorHandoff = undefined
  return sent ? 'sent' : 'failed'
}

function redactPath(value: string): string {
  return value.replaceAll(homedir(), '~')
}

async function findAdobeApps(target: AdobeTarget): Promise<InstalledApp[]> {
  const application = applications[target]
  const prefix = `adobe ${application.name.toLowerCase()}`
  const candidates: string[] = []
  async function scan(root: string, depth: number): Promise<void> {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const name = entry.name.toLowerCase()
      const path = join(root, entry.name)
      if (name.startsWith(prefix) && name.endsWith('.app') && (entry.isDirectory() || entry.isSymbolicLink())) {
        candidates.push(path)
      } else if (depth > 0 && entry.isDirectory() && (name === 'adobe' || name.startsWith(prefix))) {
        await scan(path, depth - 1)
      }
    }
  }
  await Promise.all(searchRoots.map((root) => scan(root, 2)))
  const apps = await Promise.all(candidates.map(async (path): Promise<InstalledApp | null> => {
    try {
      const { stdout } = await execFileAsync('/usr/bin/plutil', [
        '-convert', 'json', '-o', '-', join(path, 'Contents', 'Info.plist')
      ], { timeout: 3000, maxBuffer: 1024 * 1024 })
      const plist = JSON.parse(stdout)
      if (typeof plist.CFBundleIdentifier !== 'string') return null
      return {
        path,
        bundleId: plist.CFBundleIdentifier,
        version: typeof plist.CFBundleShortVersionString === 'string' ? plist.CFBundleShortVersionString : null
      }
    } catch {
      return null
    }
  }))
  return apps.filter((entry): entry is InstalledApp => entry !== null)
    .sort((a, b) =>
      Number(b.path.startsWith('/Applications/')) - Number(a.path.startsWith('/Applications/')) ||
      (b.version ?? '').localeCompare(a.version ?? '', undefined, { numeric: true }) ||
      a.path.localeCompare(b.path))
}

export async function collectMacAdobeDiagnostics(appVersion: string) {
  const [illustrator, photoshop] = await Promise.all([findAdobeApps('illustrator'), findAdobeApps('photoshop')])
  const redactApps = (apps: InstalledApp[]) => apps.map((entry) => ({ ...entry, path: redactPath(entry.path) }))
  return {
    collectedAt: new Date().toISOString(),
    appVersion,
    arch: process.arch,
    macOS: process.getSystemVersion?.() ?? release(),
    searchRoots: searchRoots.map(redactPath),
    foundApps: { illustrator: redactApps(illustrator), photoshop: redactApps(photoshop) },
    recentAttempts: [...attempts]
  }
}

async function tryOpen(
  target: AdobeTarget, source: Attempt['source'], inputPath: string, appPath?: string
): Promise<string | null> {
  const bundleId = applications[target].bundleId
  const attempt: Attempt = {
    time: new Date().toISOString(), target, source,
    method: appPath ? 'app-path' : 'bundle-id',
    application: appPath ? redactPath(appPath) : bundleId,
    result: 'handed-off'
  }
  try {
    await execFileAsync('/usr/bin/open', [appPath ? '-a' : '-b', appPath ?? bundleId, inputPath], { timeout: 15_000 })
    if (target === 'illustrator') lastIllustratorHandoff = attempt
    return null
  } catch (error) {
    const failure = error as { stderr?: string; code?: string | number; killed?: boolean }
    const detail = failure.stderr?.trim() || (failure.killed ? 'Open command timed out' : `Exit code: ${failure.code ?? 'unknown'}`)
    attempt.result = 'failed'
    attempt.detail = redactPath(detail.replaceAll(inputPath, source === 'illustrator-module' ? '<AI 文件>' : `<临时文件>/${basename(inputPath)}`)).slice(0, 1200)
    return detail
  } finally {
    rememberAttempt(attempt)
  }
}

async function pruneOldTransfers(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^transfer-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
    const path = join(root, entry.name)
    const info = await stat(path).catch(() => null)
    if (info && Date.now() - info.mtimeMs > retentionMs) {
      await rm(path, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export async function openMacAdobeDocument(target: AdobeTarget, source: Attempt['source'], inputPath: string): Promise<void> {
  const application = applications[target]
  const installed = (await findAdobeApps(target))
    .filter((entry) => entry.bundleId.toLowerCase() === application.bundleId.toLowerCase())
  // 用已确认的安装路径避免 Launch Services 选到另一份旧安装。
  for (const entry of installed) {
    if (await tryOpen(target, source, inputPath, entry.path) === null) return
  }
  const detail = await tryOpen(target, source, inputPath)
  if (detail === null) return
  // 应用可能装在常规目录之外，仍可由 Launch Services 按标识找到。
  const notFound = /unable to find application|LSCopyApplicationURLsForBundleIdentifier\(\) failed|kLSApplicationNotFoundErr|-10814/i.test(detail)
  if (installed.length === 0 && notFound) {
    reportDiagnosticFailure({ source, stage: target, error: 'application-not-found' })
    throw new Error(`没有找到 Adobe ${application.name}。请在「设置 → 更新与关于」导出诊断日志。`)
  }
  reportDiagnosticFailure({ source, stage: target, error: 'system-open-failed' })
  throw new Error(`macOS 未能将文件交给 Adobe ${application.name}。请在「设置 → 更新与关于」导出诊断日志。`)
}

export async function openInMacAdobe(
  temporaryDirectory: string,
  target: AdobeTarget,
  name: 'barcode' | 'dieline',
  data: string | Buffer
): Promise<void> {
  const application = applications[target]
  const root = join(temporaryDirectory, 'moyu-tools-adobe')
  let transfer: string | undefined
  let prepared = false
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    await pruneOldTransfers(root).catch(() => {})
    transfer = await mkdtemp(join(root, 'transfer-'))
    const inputPath = join(transfer, `${name}.${application.extension}`)
    await writeFile(inputPath, data, { mode: 0o600 })
    prepared = true
    await openMacAdobeDocument(target, name, inputPath)
  } catch (error) {
    if (transfer) await rm(transfer, { recursive: true, force: true }).catch(() => {})
    if (!prepared) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      reportDiagnosticFailure({ source: name, stage: target, error: 'temporary-file-failed' })
      rememberAttempt({
        time: new Date().toISOString(), target, source: name,
        method: 'prepare-file', application: application.bundleId,
        result: 'failed', detail: `Temporary export failed: ${code}`
      })
      throw new Error('无法生成发送给 Adobe 的临时文件。请导出诊断日志。')
    }
    throw error
  }
}
