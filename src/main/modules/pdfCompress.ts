import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { loadSharp } from '../lib/lazyModules'
import { messageOf, showOpenDialogFor, type MainDeps } from '../lib/deps'
import { recordDiagnostic } from './diagnostics'
import {
  PDF_COMPRESS_MAX_FILE_BYTES,
  PDF_COMPRESS_MAX_FILES,
  PDF_COMPRESS_MAX_IMAGE_DIM,
  PDF_COMPRESS_MAX_IMAGE_PIXELS,
  sanitizeDiagnosticText,
  type PdfCompressInputItem,
  type PdfCompressStage
} from '@shared/pdfCompress'
import type { IpcMainInvokeEvent, WebContents } from 'electron'

/**
 * PDF 压缩主进程服务（仅负责输入会话、取消令牌、sharp 安全图像优化与阶段诊断）。
 *
 * 输出目录会话、防覆盖冲突命名、原子写盘与打开目录全部收口复用
 * dropAndOffice.ts（pdf:choose-output / pdf:release-output / pdf:save-file / pdf:show-item）
 * 以及 lib/outputPath.ts 与 lib/atomicWrite.ts，避免平行维护第二套输出链路。
 */

export interface PdfCompressInputSession extends PdfCompressInputItem {
  ownerId: number
  path: string
}

export interface PdfCompressTaskSession {
  id: string
  ownerId: number
  cancelled: boolean
  reservedPaths: Set<string>
}

const VALID_STAGES = new Set<PdfCompressStage>([
  'read-input',
  'qpdf-init',
  'qpdf-exec',
  'inspect-images',
  'sharp-optimize',
  'pdf-validate',
  'save-output',
  'show-output'
])

const inputSessions = new Map<string, PdfCompressInputSession>()
const taskSessions = new Map<string, PdfCompressTaskSession>()

const SCAN_MAX_ROOTS = 1000
const MAX_OPTIMIZE_IMAGE_BYTES = 80 * 1024 * 1024

export function purgePdfCompressSessions(ownerId: number): void {
  for (const [id, entry] of inputSessions) {
    if (entry.ownerId === ownerId) inputSessions.delete(id)
  }
  for (const [id, task] of taskSessions) {
    if (task.ownerId !== ownerId) continue
    task.cancelled = true
    taskSessions.delete(id)
  }
}

export function getPdfCompressInputSession(
  event: IpcMainInvokeEvent,
  inputId: unknown
): PdfCompressInputSession {
  if (typeof inputId !== 'string' || !inputId) throw new Error('PDF 文件标识无效')
  const entry = inputSessions.get(inputId)
  if (!entry || entry.ownerId !== event.sender.id) {
    throw new Error('PDF 文件会话不存在或无权访问')
  }
  return entry
}

export function getPdfCompressTaskSession(
  event: IpcMainInvokeEvent,
  taskId: unknown
): PdfCompressTaskSession {
  if (typeof taskId !== 'string' || !taskId) throw new Error('压缩任务标识无效')
  const task = taskSessions.get(taskId)
  if (!task || task.ownerId !== event.sender.id) {
    throw new Error('压缩任务会话不存在或已结束')
  }
  return task
}

function recordCompressDiagnostic(
  app: MainDeps['app'],
  payload: {
    stage: string
    code?: string
    inputBytes?: number
    outputBytes?: number
    detail?: unknown
  }
): void {
  const stage: PdfCompressStage = VALID_STAGES.has(payload.stage as PdfCompressStage)
    ? (payload.stage as PdfCompressStage)
    : 'qpdf-exec'
  recordDiagnostic('pdf-compress-stage', {
    stage,
    code: sanitizeDiagnosticText(payload.code || 'UNKNOWN', 64),
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    inputBytes: Number.isFinite(Number(payload.inputBytes)) ? Math.max(0, Math.round(Number(payload.inputBytes))) : 0,
    outputBytes: Number.isFinite(Number(payload.outputBytes)) ? Math.max(0, Math.round(Number(payload.outputBytes))) : 0,
    detail: sanitizeDiagnosticText(payload.detail, 240)
  })
}

async function registerPdfPath(filePath: string, ownerId: number): Promise<PdfCompressInputItem> {
  if (extname(filePath).toLowerCase() !== '.pdf') {
    throw new Error(`${basename(filePath)} 不是 PDF 文件`)
  }
  const info = await stat(filePath)
  if (!info.isFile()) throw new Error(`${basename(filePath)} 不是有效文件`)
  if (info.size === 0) throw new Error(`${basename(filePath)} 是空文件`)
  if (info.size > PDF_COMPRESS_MAX_FILE_BYTES) {
    throw new Error(`${basename(filePath)} 超过 150 MB 单文件上限`)
  }
  const id = randomUUID()
  const session: PdfCompressInputSession = {
    id,
    ownerId,
    path: filePath,
    name: basename(filePath),
    size: info.size,
    dir: dirname(filePath)
  }
  inputSessions.set(id, session)
  return {
    id: session.id,
    name: session.name,
    size: session.size,
    dir: session.dir
  }
}

async function scanPdfPaths(paths: string[], ownerId: number) {
  const collected: string[] = []
  let skipped = 0
  let truncated = false
  const errors: string[] = []

  async function walk(current: string): Promise<void> {
    if (collected.length >= PDF_COMPRESS_MAX_FILES) {
      truncated = true
      return
    }
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      errors.push(`${basename(current)}：${sanitizeDiagnosticText(messageOf(error), 120)}`)
      return
    }
    if (info.isSymbolicLink()) {
      skipped += 1
      return
    }
    if (info.isDirectory()) {
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
      } catch (error) {
        errors.push(`${basename(current)}：${sanitizeDiagnosticText(messageOf(error), 120)}`)
        return
      }
      for (const entry of entries) {
        if (collected.length >= PDF_COMPRESS_MAX_FILES) {
          truncated = true
          break
        }
        await walk(join(current, entry.name))
      }
      return
    }
    if (!info.isFile()) {
      skipped += 1
      return
    }
    if (extname(current).toLowerCase() !== '.pdf' || info.size === 0 || info.size > PDF_COMPRESS_MAX_FILE_BYTES) {
      skipped += 1
      return
    }
    collected.push(current)
  }

  for (const root of paths) {
    if (collected.length >= PDF_COMPRESS_MAX_FILES) {
      truncated = true
      break
    }
    await walk(root)
  }

  const files: PdfCompressInputItem[] = []
  for (const filePath of collected) {
    try {
      files.push(await registerPdfPath(filePath, ownerId))
    } catch (error) {
      errors.push(`${basename(filePath)}：${sanitizeDiagnosticText(messageOf(error), 120)}`)
    }
  }
  return { status: 'selected', files, skipped, errors, truncated }
}

export interface OptimizeImageRequest {
  data: Uint8Array
  quality: number
  maxDimension: number
  grayscale?: boolean
}

export type OptimizeImageResult =
  | { status: 'optimized'; data: Uint8Array; width: number; height: number }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; stage: 'sharp-optimize'; code: string; reason: string }

/**
 * 使用 sharp 对已由 qpdf JSON 与 pdfjs-dist 确认安全的图像进行受控缩放与 JPEG 重编码。
 * 区分 sharp 原生模块加载失败（failed）与图像内容本身不安全跳过（skipped）。
 */
export async function optimizeSafePdfImage(request: OptimizeImageRequest): Promise<OptimizeImageResult> {
  if (!(request?.data instanceof Uint8Array) || request.data.byteLength === 0) {
    return { status: 'skipped', reason: '图像数据无效' }
  }
  if (request.data.byteLength > MAX_OPTIMIZE_IMAGE_BYTES) {
    return { status: 'skipped', reason: '单页图像超过处理上限' }
  }
  const quality = Math.max(15, Math.min(95, Math.round(Number(request.quality) || 68)))
  const maxDimension = Math.max(
    400,
    Math.min(PDF_COMPRESS_MAX_IMAGE_DIM, Math.round(Number(request.maxDimension) || 1800))
  )

  let sharp
  try {
    sharp = await loadSharp()
  } catch (error) {
    return {
      status: 'failed',
      stage: 'sharp-optimize',
      code: 'SHARP_LOAD_FAILED',
      reason: `图片优化组件加载失败：${sanitizeDiagnosticText(messageOf(error) || error, 120)}`
    }
  }

  const source = Buffer.from(request.data)
  let metadata
  try {
    metadata = await sharp(source, {
      failOn: 'error',
      animated: false,
      limitInputPixels: PDF_COMPRESS_MAX_IMAGE_PIXELS
    }).metadata()
  } catch {
    return { status: 'skipped', reason: 'sharp 无法安全读取该图像' }
  }

  if (!metadata.width || !metadata.height) {
    return { status: 'skipped', reason: '无法识别图像尺寸' }
  }
  if (metadata.space && !['srgb', 'b-w', 'grey16'].includes(metadata.space)) {
    return { status: 'skipped', reason: `图像色彩空间（${metadata.space}）已原样保留` }
  }

  // 若存在 alpha 通道，必须逐像素确认不存在任何半透明或全透明像素，避免压出黑底。
  if (metadata.hasAlpha) {
    const raw = await sharp(source, {
      failOn: 'error',
      animated: false,
      limitInputPixels: PDF_COMPRESS_MAX_IMAGE_PIXELS
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const channels = raw.info.channels
    if (channels < 4) {
      return { status: 'skipped', reason: '无法可靠校验透明通道' }
    }
    for (let index = 3; index < raw.data.length; index += channels) {
      if (raw.data[index] !== 255) {
        return { status: 'skipped', reason: '检测到透明像素，已原样保留' }
      }
    }
  }

  const pipeline = sharp(source, {
    failOn: 'error',
    animated: false,
    limitInputPixels: PDF_COMPRESS_MAX_IMAGE_PIXELS
  })
    .flatten({ background: '#ffffff' })
    .resize({
      width: maxDimension,
      height: maxDimension,
      fit: 'inside',
      withoutEnlargement: true
    })

  const useGrayscale = Boolean(request.grayscale) || metadata.space === 'b-w' || metadata.channels === 1
  if (useGrayscale) {
    pipeline.grayscale()
  }

  const result = await pipeline
    .jpeg({
      quality,
      mozjpeg: true,
      chromaSubsampling: quality >= 75 ? '4:4:4' : '4:2:0'
    })
    .toBuffer({ resolveWithObject: true })

  return {
    status: 'optimized',
    data: new Uint8Array(result.data),
    width: result.info.width,
    height: result.info.height
  }
}

export function registerPdfCompressHandlers({
  app,
  ipcMain,
  dialog,
  BrowserWindow,
  assertMainWindowSender,
  bindOwnerSessionCleanup
}: Pick<MainDeps, 'app' | 'ipcMain' | 'dialog' | 'BrowserWindow' | 'assertMainWindowSender'> & {
  bindOwnerSessionCleanup: (sender: WebContents) => void
}): void {
  ipcMain.handle('pdf-compress:pick-files', async (event) => {
    assertMainWindowSender(event)
    bindOwnerSessionCleanup(event.sender)
    const ownerWindow = BrowserWindow.fromWebContents(event.sender)
    const result = await showOpenDialogFor(dialog, ownerWindow, {
      title: '选择需要压缩的 PDF 文件',
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
      properties: ['openFile', 'multiSelections']
    })
    if (result.canceled || !result.filePaths.length) {
      return { status: 'cancelled', files: [], skipped: 0, errors: [], truncated: false }
    }
    return scanPdfPaths(result.filePaths, event.sender.id)
  })

  ipcMain.handle('pdf-compress:add-paths', async (event, paths) => {
    assertMainWindowSender(event)
    bindOwnerSessionCleanup(event.sender)
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > SCAN_MAX_ROOTS) {
      throw new Error(`一次只能拖入 1–${SCAN_MAX_ROOTS} 个路径`)
    }
    const cleanPaths = paths.filter((item): item is string => typeof item === 'string' && Boolean(item))
    if (!cleanPaths.length) {
      return { status: 'selected', files: [], skipped: paths.length, errors: [], truncated: false }
    }
    return scanPdfPaths(cleanPaths, event.sender.id)
  })

  ipcMain.handle('pdf-compress:remove-inputs', (event, inputIds) => {
    assertMainWindowSender(event)
    if (!Array.isArray(inputIds)) return { removed: 0 }
    let removed = 0
    for (const id of inputIds) {
      if (typeof id !== 'string') continue
      const entry = inputSessions.get(id)
      if (!entry || entry.ownerId !== event.sender.id) continue
      inputSessions.delete(id)
      removed += 1
    }
    return { removed }
  })

  ipcMain.handle('pdf-compress:read-input', async (event, inputId) => {
    assertMainWindowSender(event)
    const entry = getPdfCompressInputSession(event, inputId)
    try {
      const info = await stat(entry.path).catch(() => null)
      if (!info?.isFile()) {
        throw new Error(`${entry.name} 不存在或已被移动`)
      }
      if (info.size > PDF_COMPRESS_MAX_FILE_BYTES) {
        throw new Error(`${entry.name} 超过 150 MB 单文件上限`)
      }
      const buffer = await readFile(entry.path)
      return {
        id: entry.id,
        name: entry.name,
        size: buffer.byteLength,
        dir: entry.dir,
        bytes: new Uint8Array(buffer)
      }
    } catch (error) {
      recordCompressDiagnostic(app, {
        stage: 'read-input',
        code: String((error as NodeJS.ErrnoException)?.code || 'READ_FAILED'),
        inputBytes: entry.size,
        detail: messageOf(error) || error
      })
      throw error
    }
  })

  ipcMain.handle('pdf-compress:begin-task', (event) => {
    assertMainWindowSender(event)
    bindOwnerSessionCleanup(event.sender)
    const id = randomUUID()
    taskSessions.set(id, {
      id,
      ownerId: event.sender.id,
      cancelled: false,
      reservedPaths: new Set()
    })
    return { taskId: id }
  })

  ipcMain.handle('pdf-compress:cancel-task', (event, taskId) => {
    assertMainWindowSender(event)
    const task = taskSessions.get(String(taskId || ''))
    if (!task || task.ownerId !== event.sender.id) return { status: 'missing' }
    task.cancelled = true
    return { status: 'cancelling' }
  })

  ipcMain.handle('pdf-compress:finish-task', (event, taskId) => {
    assertMainWindowSender(event)
    const task = taskSessions.get(String(taskId || ''))
    if (!task || task.ownerId !== event.sender.id) return { status: 'missing' }
    taskSessions.delete(task.id)
    return { status: 'finished' }
  })

  ipcMain.handle('pdf-compress:optimize-image', async (event, payload) => {
    assertMainWindowSender(event)
    const task = getPdfCompressTaskSession(event, payload?.taskId)
    if (task.cancelled) return { status: 'cancelled' }
    try {
      const result = await optimizeSafePdfImage({
        data: payload?.data,
        quality: payload?.quality,
        maxDimension: payload?.maxDimension,
        grayscale: Boolean(payload?.grayscale)
      })
      if (task.cancelled) return { status: 'cancelled' }
      if (result.status === 'failed') {
        recordCompressDiagnostic(app, {
          stage: result.stage,
          code: result.code,
          inputBytes: payload?.data instanceof Uint8Array ? payload.data.byteLength : 0,
          detail: result.reason
        })
      }
      return result
    } catch (error) {
      if (task.cancelled) return { status: 'cancelled' }
      recordCompressDiagnostic(app, {
        stage: 'sharp-optimize',
        code: String((error as NodeJS.ErrnoException)?.code || 'SHARP_EXEC_FAILED'),
        inputBytes: payload?.data instanceof Uint8Array ? payload.data.byteLength : 0,
        detail: messageOf(error) || error
      })
      return {
        status: 'failed',
        stage: 'sharp-optimize',
        code: 'SHARP_EXEC_FAILED',
        reason: `图片优化失败：${sanitizeDiagnosticText(messageOf(error) || error, 120)}`
      }
    }
  })

  ipcMain.handle('pdf-compress:report-diagnostic', (event, payload) => {
    assertMainWindowSender(event)
    if (!payload || typeof payload !== 'object') return { recorded: false }
    recordCompressDiagnostic(app, {
      stage: String((payload as Record<string, unknown>).stage || 'qpdf-exec'),
      code: String((payload as Record<string, unknown>).code || 'UNKNOWN'),
      inputBytes: Number((payload as Record<string, unknown>).inputBytes || 0),
      outputBytes: Number((payload as Record<string, unknown>).outputBytes || 0),
      detail: (payload as Record<string, unknown>).detail
    })
    return { recorded: true }
  })
}
