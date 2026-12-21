import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { writeFileAtomic } from '../lib/atomicWrite'
import { loadSharp } from '../lib/lazyModules'
import { availableOutputPath } from '../lib/outputPath'
import { messageOf, showOpenDialogFor, type MainDeps } from '../lib/deps'
import {
  PDF_COMPRESS_MAX_FILE_BYTES,
  PDF_COMPRESS_MAX_FILES,
  PDF_COMPRESS_MAX_IMAGE_DIM,
  PDF_COMPRESS_MAX_IMAGE_PIXELS,
  pdfCompressBaseName,
  type PdfCompressInputItem
} from '@shared/pdfCompress'
import type { IpcMainInvokeEvent, WebContents } from 'electron'

/**
 * PDF 压缩主进程服务。
 *
 * 边界分工：
 * - 主进程负责输入会话、按 sender 校验归属、读取源文件、sharp 安全图片重编码、
 *   任务取消令牌、防覆盖命名与原子写盘。
 * - 渲染进程复用现有 qpdf-run Web Worker 与 pdfjs-dist 公开 API 完成结构压缩与安全检查。
 * - 本模块绝不修改源文件，也不向 renderer 暴露任意路径写盘能力。
 */

interface PdfCompressInputSession extends PdfCompressInputItem {
  ownerId: number
  path: string
}

interface PdfCompressOutputDirSession {
  id: string
  ownerId: number
  path: string
}

interface PdfCompressTaskSession {
  id: string
  ownerId: number
  cancelled: boolean
  reservedPaths: Set<string>
}

const inputSessions = new Map<string, PdfCompressInputSession>()
const outputDirSessions = new Map<string, PdfCompressOutputDirSession>()
const taskSessions = new Map<string, PdfCompressTaskSession>()

const SCAN_MAX_ROOTS = 1000
const MAX_OPTIMIZE_IMAGE_BYTES = 80 * 1024 * 1024
const MAX_OUTPUT_PDF_BYTES = 500 * 1024 * 1024

export function purgePdfCompressSessions(ownerId: number): void {
  for (const [id, entry] of inputSessions) {
    if (entry.ownerId === ownerId) inputSessions.delete(id)
  }
  for (const [id, entry] of outputDirSessions) {
    if (entry.ownerId === ownerId) outputDirSessions.delete(id)
  }
  for (const [id, task] of taskSessions) {
    if (task.ownerId !== ownerId) continue
    task.cancelled = true
    taskSessions.delete(id)
  }
}

function getInputSession(event: IpcMainInvokeEvent, inputId: unknown): PdfCompressInputSession {
  if (typeof inputId !== 'string' || !inputId) throw new Error('PDF 文件标识无效')
  const entry = inputSessions.get(inputId)
  if (!entry || entry.ownerId !== event.sender.id) {
    throw new Error('PDF 文件会话不存在或无权访问')
  }
  return entry
}

function getTaskSession(event: IpcMainInvokeEvent, taskId: unknown): PdfCompressTaskSession {
  if (typeof taskId !== 'string' || !taskId) throw new Error('压缩任务标识无效')
  const task = taskSessions.get(taskId)
  if (!task || task.ownerId !== event.sender.id) {
    throw new Error('压缩任务会话不存在或已结束')
  }
  return task
}

function getOutputDirSession(event: IpcMainInvokeEvent, outputDirId: unknown): PdfCompressOutputDirSession {
  if (typeof outputDirId !== 'string' || !outputDirId) throw new Error('输出目录会话无效')
  const entry = outputDirSessions.get(outputDirId)
  if (!entry || entry.ownerId !== event.sender.id) {
    throw new Error('输出目录会话不存在或已失效')
  }
  return entry
}

function normalizedPathKey(filePath: string): string {
  const full = resolve(filePath)
  return process.platform === 'win32' ? full.toLocaleLowerCase('en-US') : full
}

function hasPdfHeader(buffer: Buffer): boolean {
  if (buffer.byteLength < 5) return false
  // PDF 规范允许文件头前有少量前导空白或备注，取前 1024 字节查找 %PDF-。
  return buffer.subarray(0, Math.min(1024, buffer.byteLength)).includes(Buffer.from('%PDF-'))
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
      errors.push(`${basename(current)}：${messageOf(error)}`)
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
        errors.push(`${basename(current)}：${messageOf(error)}`)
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
      errors.push(`${basename(filePath)}：${messageOf(error)}`)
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

/**
 * 使用 sharp 对已由 qpdf JSON 与 pdfjs-dist 确认安全的图像进行受控缩放与 JPEG 重编码。
 * 可单独被测试直接调用，不依赖 Electron 窗口。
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

  const sharp = await loadSharp()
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

/**
 * 将压缩后 PDF 字节原子写入目标目录，严格保证不膨胀、不覆盖源文件、不冲突。
 * 可单独被测试直接调用。
 */
export async function saveCompressedPdfAtomic({
  sourcePath,
  sourceName,
  sourceSize,
  outputDirectory,
  data,
  reservedPaths,
  isCancelled
}: {
  sourcePath: string
  sourceName: string
  sourceSize: number
  outputDirectory: string
  data: Uint8Array
  reservedPaths?: Set<string>
  isCancelled?: () => boolean
}): Promise<
  | { status: 'saved'; path: string; size: number; directory: string }
  | { status: 'skipped-not-smaller' }
  | { status: 'cancelled' }
> {
  if (isCancelled?.()) return { status: 'cancelled' }
  if (!(data instanceof Uint8Array) || data.byteLength === 0) {
    throw new Error('压缩结果为空，未写入文件')
  }
  if (data.byteLength > MAX_OUTPUT_PDF_BYTES) {
    throw new Error('压缩结果超过 500 MB 上限，已拒绝写入')
  }
  if (data.byteLength >= sourceSize) {
    return { status: 'skipped-not-smaller' }
  }
  const buffer = Buffer.from(data)
  if (!hasPdfHeader(buffer)) {
    throw new Error('压缩结果不是有效的 PDF 文件，已拒绝写入')
  }

  await mkdir(outputDirectory, { recursive: true })
  // 预占位源文件路径，避免极长文件名或大小写差异路径与源文件碰撞。
  const effectiveReserved = reservedPaths ?? new Set<string>()
  effectiveReserved.add(normalizedPathKey(sourcePath))
  const baseName = `${pdfCompressBaseName(sourceName)}-compressed`
  const outputPath = await availableOutputPath(outputDirectory, baseName, 'pdf', effectiveReserved)
  if (normalizedPathKey(outputPath) === normalizedPathKey(sourcePath)) {
    throw new Error('输出路径与源文件相同，已拒绝覆盖原文件')
  }
  if (isCancelled?.()) return { status: 'cancelled' }

  await writeFileAtomic(outputPath, buffer)
  return {
    status: 'saved',
    path: outputPath,
    size: buffer.byteLength,
    directory: outputDirectory
  }
}

export function registerPdfCompressHandlers({
  ipcMain,
  dialog,
  BrowserWindow,
  assertMainWindowSender,
  bindOwnerSessionCleanup
}: Pick<MainDeps, 'ipcMain' | 'dialog' | 'BrowserWindow' | 'assertMainWindowSender'> & {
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
    const entry = getInputSession(event, inputId)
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
  })

  ipcMain.handle('pdf-compress:choose-output-dir', async (event) => {
    assertMainWindowSender(event)
    bindOwnerSessionCleanup(event.sender)
    const ownerWindow = BrowserWindow.fromWebContents(event.sender)
    const result = await showOpenDialogFor(dialog, ownerWindow, {
      title: '选择 PDF 压缩输出目录',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate']
    })
    if (result.canceled || !result.filePaths[0]) {
      return { status: 'cancelled' }
    }
    const id = randomUUID()
    const outputPath = result.filePaths[0]
    outputDirSessions.set(id, { id, ownerId: event.sender.id, path: outputPath })
    return { status: 'selected', id, path: outputPath }
  })

  ipcMain.handle('pdf-compress:release-output-dir', (event, outputDirId) => {
    assertMainWindowSender(event)
    if (typeof outputDirId !== 'string') return { status: 'missing' }
    const entry = outputDirSessions.get(outputDirId)
    if (!entry || entry.ownerId !== event.sender.id) return { status: 'missing' }
    outputDirSessions.delete(outputDirId)
    return { status: 'released' }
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
    const task = getTaskSession(event, payload?.taskId)
    if (task.cancelled) return { status: 'cancelled' }
    const result = await optimizeSafePdfImage({
      data: payload?.data,
      quality: payload?.quality,
      maxDimension: payload?.maxDimension,
      grayscale: Boolean(payload?.grayscale)
    })
    if (task.cancelled) return { status: 'cancelled' }
    return result
  })

  ipcMain.handle('pdf-compress:save-output', async (event, payload) => {
    assertMainWindowSender(event)
    const task = getTaskSession(event, payload?.taskId)
    if (task.cancelled) return { status: 'cancelled' }
    const input = getInputSession(event, payload?.inputId)
    const outputDirectory = payload?.outputDirId
      ? getOutputDirSession(event, payload.outputDirId).path
      : input.dir
    return saveCompressedPdfAtomic({
      sourcePath: input.path,
      sourceName: input.name,
      sourceSize: input.size,
      outputDirectory,
      data: payload?.data,
      reservedPaths: task.reservedPaths,
      isCancelled: () => task.cancelled
    })
  })
}
