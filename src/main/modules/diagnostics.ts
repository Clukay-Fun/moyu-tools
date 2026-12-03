import { writeFile } from 'node:fs/promises'
import { collectMacAdobeDiagnostics } from '../lib/macAdobeOpen'
import { showSaveDialogFor, type MainDeps } from '../lib/deps'
import { initDiagnosticUpload, reportDiagnosticFailure } from '../lib/diagnosticUpload'
import { reportIllustratorDidNotOpen } from '../lib/macAdobeOpen'

type Details = Record<string, string | number | boolean>
const events: { at: string; event: string; details: Details }[] = []

export function recordDiagnostic(event: string, details: Details = {}): void {
  events.push({ at: new Date().toISOString(), event, details })
  if (events.length > 100) events.shift()
  if (event === 'renderer-load-failed' || event === 'renderer-unresponsive' ||
      ((event === 'renderer-exited' || event === 'child-process-exited') && details.reason !== 'clean-exit')) {
    const raw = details.reason ?? details.code ?? 'unresponsive'
    reportDiagnosticFailure({ source: 'app', stage: event, error: String(raw) })
  }
}

export function registerDiagnostics({
  app, BrowserWindow, dialog, ipcMain, assertMainWindowSender
}: Pick<MainDeps, 'app' | 'BrowserWindow' | 'dialog' | 'ipcMain' | 'assertMainWindowSender'>): void {
  recordDiagnostic('app-started')
  const upload = initDiagnosticUpload(app)
  ipcMain.handle('app:diagnostic-upload-status', (event) => {
    assertMainWindowSender(event)
    return upload.status()
  })
  ipcMain.handle('app:set-diagnostic-upload', (event, enabled: unknown) => {
    assertMainWindowSender(event)
    if (typeof enabled !== 'boolean') throw new Error('诊断设置无效')
    return upload.setEnabled(enabled)
  })
  ipcMain.handle('app:report-illustrator-not-opened', (event) => {
    assertMainWindowSender(event)
    if (upload.status().enabled) return reportIllustratorDidNotOpen()
    return false
  })
  app.on('web-contents-created', (_event, contents) => {
    const type = contents.getType()
    contents.on('did-finish-load', () => recordDiagnostic('renderer-loaded', { type }))
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) recordDiagnostic('renderer-load-failed', { type, code })
    })
    contents.on('unresponsive', () => recordDiagnostic('renderer-unresponsive', { type }))
  })
  app.on('render-process-gone', (_event, contents, details) => {
    recordDiagnostic('renderer-exited', {
      type: contents.getType(), reason: details.reason, exitCode: details.exitCode
    })
  })
  app.on('child-process-gone', (_event, details) => {
    recordDiagnostic('child-process-exited', {
      type: details.type, reason: details.reason, exitCode: details.exitCode
    })
  })
  ipcMain.handle('app:export-diagnostics', async (event) => {
    assertMainWindowSender(event)
    const selection = await showSaveDialogFor(dialog, BrowserWindow.fromWebContents(event.sender), {
      title: '导出诊断日志',
      defaultPath: 'moyu-diagnostics.json',
      filters: [{ name: '诊断日志', extensions: ['json'] }]
    })
    if (selection.canceled || !selection.filePath) return { status: 'cancelled' }
    const report = {
      schemaVersion: 1,
      collectedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      packaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      systemVersion: process.getSystemVersion(),
      electron: process.versions.electron,
      uptimeSeconds: Math.round(process.uptime()),
      recentEvents: [...events],
      adobe: process.platform === 'darwin' ? await collectMacAdobeDiagnostics(app.getVersion()) : null
    }
    await writeFile(selection.filePath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { status: 'saved' }
  })
}
