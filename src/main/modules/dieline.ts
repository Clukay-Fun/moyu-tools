import { randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runComCommand } from './comWorker'
import type { MainDeps } from '../lib/deps'
import { openInMacAdobe } from '../lib/macAdobeOpen'

// 刀模发送到 Illustrator：渲染层用与 2D / PDF 同源的路径生成 SVG，
// 主进程校验数据，再由系统交给 Illustrator 打开。

const MAX_SVG_BYTES = 20 * 1024 * 1024

function normalizeSvg(payload: { data?: unknown } | null | undefined): string {
  const data = payload?.data
  if (typeof data !== 'string' || !data.trim().startsWith('<?xml') && !data.trim().startsWith('<svg')) {
    throw new Error('不支持的刀模 SVG 数据')
  }
  if (Buffer.byteLength(data, 'utf8') > MAX_SVG_BYTES) throw new Error('刀模 SVG 超过 20 MB')
  if (!/<svg[\s>]/.test(data) || !/<\/svg>\s*$/.test(data)) throw new Error('刀模 SVG 结构不完整')
  // Illustrator 会解析 SVG 中的事件、外链和实体；即使当前 renderer 只生成内部图形，
  // 主进程仍必须把 IPC 传入的 SVG 当作不可信数据处理，避免未来新增入口时扩大攻击面。
  if (/<(?:script|foreignObject|iframe|object|embed)\b|\bon[a-z][\w-]*\s*=/i.test(data) ||
      /<!(?:DOCTYPE|ENTITY)\b/i.test(data) ||
      /(?:href|xlink:href)\s*=\s*(['"])(?!\s*#)[^'\"]*\1/i.test(data) ||
      /url\(\s*(['"]?)(?!#)[^)\"']+\1\s*\)/i.test(data)) {
    throw new Error('刀模 SVG 含不允许的内容')
  }
  return data
}

export function registerDielineHandlers({
  ipcMain,
  assertMainWindowSender,
  app,
  utilityProcess
}: Pick<MainDeps, 'ipcMain' | 'assertMainWindowSender' | 'app' | 'utilityProcess'>): void {
  ipcMain.handle('dieline:send-illustrator', async (event, payload) => {
    assertMainWindowSender(event)
    const svg = normalizeSvg(payload)
    if (process.platform === 'darwin') {
      await openInMacAdobe(app.getPath('temp'), 'illustrator', 'dieline', svg)
      return { status: 'opened' }
    }
    const temporaryDirectory = join(app.getPath('temp'), 'moyu-tools-com')
    await mkdir(temporaryDirectory, { recursive: true })
    const inputPath = join(temporaryDirectory, `${randomUUID()}.svg`)
    await writeFile(inputPath, svg, 'utf8')
    try {
      await runComCommand({ app, utilityProcess }, event, 'illustrator-svg', { inputPath }, { timeoutMs: 10 * 60 * 1000 })
      return { status: 'opened' }
    } finally {
      await unlink(inputPath).catch(() => {})
    }
  })
}
