import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const bundle = resolve(dirname(process.execPath), '../..')
const driver = join(bundle, 'Contents', 'MacOS', 'MoyuUpdateDriver')

type UpdateEvent =
  | { type: 'available'; version: string; date: string }
  | { type: 'current' }
  | { type: 'progress'; total: number; transferred: number }
  | { type: 'verifying' }
  | { type: 'installing' }
  | { type: 'error'; message: string }

export function hasMacSignedUpdate(): boolean {
  return process.platform === 'darwin' && existsSync(driver)
}

function runDriver(version: string | null, onEvent: (event: UpdateEvent) => void): Promise<void> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(driver, version ? [bundle, version] : [bundle], {
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const lines = createInterface({ input: child.stdout })
    let error: Error | undefined
    const timeout = setTimeout(() => {
      error = new Error('Sparkle 更新任务超时')
      child.kill()
    }, version ? 30 * 60_000 : 45_000)

    lines.on('line', (line) => {
      try {
        const event = JSON.parse(line) as UpdateEvent
        if (event.type === 'error') error = new Error(event.message)
        else onEvent(event)
      } catch {
        error = new Error('无法读取 Sparkle 更新状态')
        child.kill()
      }
    })
    child.once('error', (cause) => { error = cause })
    child.once('close', (code) => {
      clearTimeout(timeout)
      if (error || code !== 0) reject(error ?? new Error(`Sparkle 更新进程退出（${code}）`))
      else resolveRun()
    })
  })
}

export async function checkMacSignedUpdate() {
  let release: { version: string; date: string } | null | undefined
  await runDriver(null, (event) => {
    if (event.type === 'available') release = { version: event.version, date: event.date }
    else if (event.type === 'current') release = null
  })
  if (release === undefined) throw new Error('Sparkle 未返回版本信息')
  return release
}

export function installMacSignedUpdate(version: string, onEvent: (event: UpdateEvent) => void) {
  return runDriver(version, onEvent)
}
