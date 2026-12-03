import { readFileSync, writeFileSync } from 'node:fs'
import type { App } from 'electron'
import { join } from 'node:path'

const endpoint = import.meta.env.MAIN_VITE_DIAGNOSTICS_URL as string | undefined
// This key only admits reports to the relay. It has no GitHub permissions.
const intakeKey = import.meta.env.MAIN_VITE_DIAGNOSTICS_INTAKE_KEY as string | undefined
type Entry = { source: string; stage: string; error: string }
let publish: ((entry: Entry) => Promise<boolean>) | undefined

export async function reportDiagnosticFailure(entry: Entry): Promise<boolean> {
  return publish ? publish(entry) : false
}

export function initDiagnosticUpload(app: App) {
  const path = join(app.getPath('userData'), 'diagnostic-upload.json')
  const available = Boolean(intakeKey && endpoint?.startsWith('https://'))
  let enabled = false
  try {
    enabled = available && JSON.parse(readFileSync(path, 'utf8'))?.enabled === true
  } catch { /* First run or invalid settings: keep upload off. */ }

  const status = () => ({ available, enabled })
  const active = new Set<AbortController>()
  const sent = new Map<string, number>()
  publish = async (entry) => {
    if (!enabled || !endpoint || !intakeKey || active.size >= 3) return false
    const key = JSON.stringify(entry)
    const now = Date.now()
    for (const [name, time] of sent) if (now - time > 60_000) sent.delete(name)
    if (sent.has(key) || sent.size >= 20) return false
    sent.set(key, now)
    const controller = new AbortController()
    active.add(controller)
    const timer = setTimeout(() => controller.abort(), 22_000)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${intakeKey}` },
        body: JSON.stringify({
          version: app.getVersion(), system: `${process.platform}/${process.arch}/${process.getSystemVersion()}`,
          ...entry
        })
      })
      void response.body?.cancel().catch(() => {})
      return response.status === 201
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      active.delete(controller)
    }
  }

  return {
    status,
    setEnabled(value: boolean) {
      if (value && !available) throw new Error('此版本尚未配置诊断接收服务')
      writeFileSync(path, JSON.stringify({ enabled: value }), { mode: 0o600 })
      enabled = value
      if (!enabled) {
        for (const controller of active) controller.abort()
        sent.clear()
      }
      return status()
    }
  }
}
