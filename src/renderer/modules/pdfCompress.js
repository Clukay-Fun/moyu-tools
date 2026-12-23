// @ts-check
import { PDFDocument } from 'pdf-lib'
import { getDocument, ImageKind, OPS } from 'pdfjs-dist'
import {
  DEFAULT_TARGET_SIZE_MB,
  MAX_TARGET_ATTEMPTS,
  MAX_TARGET_SIZE_MB,
  MIN_TARGET_SIZE_MB,
  PDF_COMPRESS_LEVELS,
  PDF_COMPRESS_MAX_FILES,
  PDF_COMPRESS_MAX_IMAGE_DIM,
  TARGET_EARLY_STOP_RATIO,
  TARGET_SIZE_LADDER,
  buildQpdfCompressArgs,
  buildQpdfInspectJsonArgs,
  classifyQpdfFailure,
  evaluateCompressCandidate,
  formatCompressionRatio,
  formatPdfBytes,
  inspectQpdfJsonImageSafety,
  isPdfCompressLevel,
  normalizeTargetSizeMb,
  sanitizeDiagnosticText
} from '@shared/pdfCompress'
import { cleanIpcError } from '../comErrors.js'

/**
 * @typedef {import('@shared/pdfCompress').PdfCompressLevel} PdfCompressLevel
 * @typedef {import('@shared/pdfCompress').PdfCompressItemStatus} PdfCompressItemStatus
 * @typedef {import('@shared/pdfCompress').PdfCompressImageSafetyReport} PdfCompressImageSafetyReport
 *
 * @typedef {Object} CompressQueueItem
 * @property {string} id
 * @property {string} name
 * @property {number} size
 * @property {string} dir
 * @property {PdfCompressLevel} level
 * @property {PdfCompressItemStatus} status
 * @property {number | null} outputSize
 * @property {string} outputPath
 * @property {string} outputDir
 * @property {string} phase
 * @property {string} notice
 * @property {string} error
 * @property {boolean | null} targetMet
 */

const ALLOWED_SCAN_OPS = new Set([
  OPS.dependency,
  OPS.save,
  OPS.restore,
  OPS.transform,
  OPS.paintImageXObject,
  OPS.paintInlineImageXObject
])

const STATUS_LABELS = Object.freeze({
  pending: '等待处理',
  processing: '压缩中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
})

/**
 * @param {HTMLCanvasElement} canvas
 * @param {string} type
 * @param {number | undefined} quality
 * @returns {Promise<Blob>}
 */
function canvasToBlob(canvas, type, quality = undefined) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('图像编码失败'))
    }, type, quality)
  })
}

/**
 * @param {any} page
 * @param {string} objectId
 * @returns {Promise<any>}
 */
function getPdfPageObject(page, objectId) {
  return new Promise((resolve) => page.objs.get(objectId, resolve))
}

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function hasPdfMagicHeader(bytes) {
  const limit = Math.min(1024, bytes.byteLength)
  const signature = [0x25, 0x50, 0x44, 0x46, 0x2d] // %PDF-
  for (let i = 0; i <= limit - signature.length; i += 1) {
    let matched = true
    for (let j = 0; j < signature.length; j += 1) {
      if (bytes[i + j] !== signature[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/**
 * @param {Error | unknown} error
 * @returns {boolean}
 */
function isEncryptionError(error) {
  const text = String((/** @type {any} */ (error))?.message ?? error ?? '').toLowerCase()
  const stderr = Array.isArray((/** @type {any} */ (error))?.stderr)
    ? (/** @type {any} */ (error)).stderr.join(' ').toLowerCase()
    : ''
  const combined = `${text} ${stderr}`
  return combined.includes('encrypt') || combined.includes('password') || combined.includes('encrypted')
}

/**
 * @typedef {import('@shared/pdfCompress').PdfCompressStage} PdfCompressStage
 *
 * 构造带阶段和错误码的结构化错误，便于 UI 展示与诊断上报。
 * @param {PdfCompressStage} stage
 * @param {string} code
 * @param {string} userMessage
 * @param {unknown} [rawError]
 * @returns {Error & { stage: PdfCompressStage, code: string, detail: string }}
 */
function createStageError(stage, code, userMessage, rawError = undefined) {
  const err = /** @type {Error & { stage: PdfCompressStage, code: string, detail: string }} */ (new Error(userMessage))
  err.stage = stage
  err.code = code
  err.detail = sanitizeDiagnosticText(
    (/** @type {any} */ (rawError))?.message ?? rawError ?? userMessage
  )
  return err
}

/**
 * @param {PdfCompressStage} stage
 * @param {string} code
 * @param {unknown} detail
 * @param {number} [inputBytes]
 * @param {number} [outputBytes]
 */
function reportStageDiagnostic(stage, code, detail, inputBytes = 0, outputBytes = 0) {
  void window.api.reportPdfCompressDiagnostic({
    stage,
    code,
    inputBytes,
    outputBytes,
    detail: sanitizeDiagnosticText(detail)
  }).catch(() => {})
}

/**
 * @param {string} dirPath
 * @returns {string}
 */
function parentDirLabel(dirPath) {
  return dirPath || '各源文件同级目录'
}

/**
 * @param {object} deps
 * @param {any} deps.state
 * @param {(message: string) => void} deps.showToast
 * @param {(element: Element, onDrop: (files: FileList) => void) => void} deps.bindFileDropZone
 * @param {(files: FileList) => string[]} deps.droppedFilePaths
 * @param {() => Promise<any>} deps.getQpdfRunner
 * @param {() => Promise<void>} deps.resetQpdfRunner
 * @param {(message: string, status?: string) => void} deps.setPdfResult
 * @param {HTMLButtonElement} deps.pdfRunButton
 * @param {HTMLButtonElement} deps.pdfAddFilesButton
 * @param {HTMLButtonElement} deps.pdfClearFilesButton
 * @param {HTMLButtonElement} deps.pdfChooseOutputButton
 * @param {HTMLElement} deps.pdfOutputPath
 * @param {HTMLButtonElement} deps.pdfOpenOutputButton
 * @param {HTMLButtonElement} deps.pdfCancelButton
 * @param {HTMLElement} deps.pdfOptions
 */
export function initPdfCompress({
  state,
  showToast,
  bindFileDropZone,
  droppedFilePaths,
  getQpdfRunner,
  resetQpdfRunner,
  setPdfResult,
  pdfRunButton,
  pdfAddFilesButton,
  pdfClearFilesButton,
  pdfChooseOutputButton,
  pdfOutputPath,
  pdfOpenOutputButton,
  pdfCancelButton,
  pdfOptions
}) {
  const workbench = /** @type {HTMLElement} */ (document.querySelector('#pdf-compress-workbench'))
  const fileBody = /** @type {HTMLElement} */ (document.querySelector('#pdf-compress-file-body'))
  const emptyState = /** @type {HTMLElement} */ (document.querySelector('#pdf-compress-empty'))

  /** @type {CompressQueueItem[]} */
  let items = []
  /** @type {PdfCompressLevel} */
  let batchLevel = 'medium'
  let targetEnabled = false
  let targetMb = DEFAULT_TARGET_SIZE_MB
  /** @type {{ id: string, path: string } | null} */
  let outputDirSession = null
  let lastOutputDir = ''
  let activeTaskId = ''
  let cancelRequested = false
  let active = false

  function isTargetValid() {
    if (!targetEnabled) return true
    return normalizeTargetSizeMb(targetMb) !== null
  }

  function resolveDisplayOutputDir() {
    if (outputDirSession?.path) return outputDirSession.path
    if (!items.length) return '默认输出到源文件同级目录'
    const uniqueDirs = [...new Set(items.map((item) => item.dir))]
    return uniqueDirs.length === 1 ? uniqueDirs[0] : '各源文件同级目录'
  }

  function resolveOpenableOutputDir() {
    if (outputDirSession?.path) return outputDirSession.path
    if (lastOutputDir) return lastOutputDir
    if (items.length === 1 && items[0].dir) return items[0].dir
    const saved = items.find((item) => item.outputDir)
    if (saved) return saved.outputDir
    const uniqueDirs = [...new Set(items.map((item) => item.dir).filter(Boolean))]
    return uniqueDirs.length === 1 ? uniqueDirs[0] : ''
  }

  function syncOutputUi() {
    if (!active) return
    const text = resolveDisplayOutputDir()
    pdfOutputPath.textContent = text
    pdfOutputPath.title = text
    pdfChooseOutputButton.textContent = outputDirSession ? '恢复默认' : '更改'
    pdfOpenOutputButton.disabled = !resolveOpenableOutputDir()
  }

  function syncControls() {
    if (!active) return
    const hasItems = items.length > 0
    const targetValid = isTargetValid()
    pdfRunButton.disabled = Boolean(state.pdfBusy) || !hasItems || !targetValid
    pdfRunButton.textContent = state.pdfBusy ? '压缩中…' : '开始压缩'
    pdfClearFilesButton.disabled = Boolean(state.pdfBusy) || !hasItems
    pdfAddFilesButton.disabled = Boolean(state.pdfBusy)
    pdfChooseOutputButton.disabled = Boolean(state.pdfBusy)
    pdfOpenOutputButton.setAttribute('aria-label', '打开输出目录')
    pdfOpenOutputButton.title = '打开输出目录'
    syncOutputUi()

    const batchButtons = pdfOptions.querySelectorAll('[data-compress-batch-level]')
    batchButtons.forEach((button) => {
      const el = /** @type {HTMLButtonElement} */ (button)
      const isSelected = el.dataset.compressBatchLevel === batchLevel
      el.setAttribute('aria-pressed', String(isSelected))
      el.disabled = Boolean(state.pdfBusy)
    })

    const targetToggle = /** @type {HTMLInputElement | null} */ (pdfOptions.querySelector('#pdf-compress-target-toggle'))
    const targetInputWrap = /** @type {HTMLElement | null} */ (pdfOptions.querySelector('#pdf-compress-target-wrap'))
    const targetInput = /** @type {HTMLInputElement | null} */ (pdfOptions.querySelector('#pdf-compress-target-mb'))
    if (targetToggle) targetToggle.disabled = Boolean(state.pdfBusy)
    if (targetInputWrap) targetInputWrap.hidden = !targetEnabled
    if (targetInput) {
      targetInput.disabled = Boolean(state.pdfBusy) || !targetEnabled
      targetInput.setAttribute('aria-invalid', targetEnabled && !targetValid ? 'true' : 'false')
    }
  }

  function updateIdleSummary() {
    if (!active || state.pdfBusy) return
    if (!items.length) {
      setPdfResult('0 个文件 · 等待添加')
      return
    }
    const doneItems = items.filter((item) => item.status === 'done')
    const failedCount = items.filter((item) => item.status === 'failed').length
    const cancelledCount = items.filter((item) => item.status === 'cancelled').length
    const totalOriginal = items.reduce((sum, item) => sum + item.size, 0)
    if (!doneItems.length && !failedCount && !cancelledCount) {
      setPdfResult(`${items.length} 个文件 · ${formatPdfBytes(totalOriginal)}`)
      return
    }
    const savedBytes = doneItems.reduce((sum, item) => {
      if (item.outputSize !== null && item.outputSize < item.size) return sum + (item.size - item.outputSize)
      return sum
    }, 0)
    const parts = [`已完成 ${doneItems.length} / ${items.length}`]
    if (savedBytes > 0) parts.push(`节省 ${formatPdfBytes(savedBytes)}`)
    if (failedCount) parts.push(`${failedCount} 个失败`)
    if (cancelledCount) parts.push(`${cancelledCount} 个已取消`)
    const status = failedCount > 0 && doneItems.length === 0 ? 'error' : doneItems.length > 0 ? 'success' : ''
    setPdfResult(parts.join(' · '), status)
  }

  function renderOptions() {
    pdfOptions.replaceChildren()
    pdfOptions.innerHTML = `
      <span class="pdf-option-label">批量等级</span>
      <div class="m-segmented m-segmented--sm pdf-compress-batch-level" role="group" aria-label="批量设置压缩等级">
        <button type="button" data-compress-batch-level="low" aria-pressed="${batchLevel === 'low'}" title="低压缩（高画质）">低</button>
        <button type="button" data-compress-batch-level="medium" aria-pressed="${batchLevel === 'medium'}" title="中压缩（均衡）">中</button>
        <button type="button" data-compress-batch-level="high" aria-pressed="${batchLevel === 'high'}" title="高压缩（小体积）">高</button>
      </div>
      <label class="m-switch pdf-compress-target-switch">
        <input id="pdf-compress-target-toggle" type="checkbox" ${targetEnabled ? 'checked' : ''} />
        <span class="m-switch-track m-switch-track--sm"></span>
        <span>目标大小</span>
      </label>
      <span class="m-field-unit pdf-compress-target-field" id="pdf-compress-target-wrap" ${targetEnabled ? '' : 'hidden'}>
        <input id="pdf-compress-target-mb" type="number" min="${MIN_TARGET_SIZE_MB}" max="${MAX_TARGET_SIZE_MB}" step="0.5" value="${targetMb}" aria-label="目标大小（MB）" />
        <em>MB</em>
      </span>
    `

    const batchGroup = pdfOptions.querySelector('.pdf-compress-batch-level')
    batchGroup?.addEventListener('click', (event) => {
      const button = /** @type {HTMLButtonElement | null} */ ((/** @type {Element} */ (event.target)).closest('[data-compress-batch-level]'))
      if (!button || state.pdfBusy) return
      const level = button.dataset.compressBatchLevel
      if (!isPdfCompressLevel(level)) return
      batchLevel = level
      items.forEach((item) => {
        item.level = level
      })
      renderFiles()
      syncControls()
      showToast(`已将全部文件设为「${PDF_COMPRESS_LEVELS[level].label}（${PDF_COMPRESS_LEVELS[level].hint}）」`)
    })

    const targetToggle = /** @type {HTMLInputElement | null} */ (pdfOptions.querySelector('#pdf-compress-target-toggle'))
    targetToggle?.addEventListener('change', () => {
      targetEnabled = Boolean(targetToggle.checked)
      syncControls()
    })

    const targetInput = /** @type {HTMLInputElement | null} */ (pdfOptions.querySelector('#pdf-compress-target-mb'))
    targetInput?.addEventListener('input', () => {
      targetMb = Number(targetInput.value)
      if (targetEnabled && !isTargetValid()) {
        setPdfResult(`目标大小需在 ${MIN_TARGET_SIZE_MB}–${MAX_TARGET_SIZE_MB} MB 之间`, 'error')
      } else {
        updateIdleSummary()
      }
      syncControls()
    })
  }

  function renderFiles() {
    fileBody.replaceChildren()
    emptyState.classList.toggle('hidden', items.length > 0)

    const fragment = document.createDocumentFragment()
    items.forEach((item, index) => {
      const row = document.createElement('div')
      row.className = 'pdf-file-row pdf-compress-grid'
      row.dataset.index = String(index)

      const nameCell = document.createElement('span')
      nameCell.className = 'cell-name pdf-file-name'
      const nameText = document.createElement('span')
      nameText.textContent = item.name
      nameText.title = item.name
      const detail = document.createElement('small')
      if (item.error) {
        detail.textContent = item.error
        detail.title = item.error
        detail.className = 'pdf-compress-detail-error'
      } else if (item.outputPath) {
        detail.textContent = item.notice ? `${item.outputPath} · ${item.notice}` : item.outputPath
        detail.title = detail.textContent
      } else if (item.notice) {
        detail.textContent = item.notice
        detail.title = item.notice
      } else {
        detail.textContent = parentDirLabel(item.dir)
        detail.title = item.dir
      }
      nameCell.append(nameText, detail)

      const originalSizeCell = document.createElement('span')
      originalSizeCell.className = 'pdf-compress-cell-num'
      originalSizeCell.textContent = formatPdfBytes(item.size)

      const levelCell = document.createElement('span')
      levelCell.className = 'pdf-compress-cell-level'
      const levelSelect = document.createElement('select')
      levelSelect.className = 'pdf-compress-level-select'
      levelSelect.dataset.compressIndex = String(index)
      levelSelect.setAttribute('aria-label', `${item.name} 压缩等级`)
      levelSelect.disabled = Boolean(state.pdfBusy)
      ;(['low', 'medium', 'high']).forEach((id) => {
        const spec = PDF_COMPRESS_LEVELS[/** @type {PdfCompressLevel} */ (id)]
        const option = document.createElement('option')
        option.value = spec.id
        option.textContent = `${spec.label}（${spec.hint}）`
        option.selected = item.level === spec.id
        levelSelect.append(option)
      })
      levelCell.append(levelSelect)

      const outputSizeCell = document.createElement('span')
      outputSizeCell.className = 'pdf-compress-cell-num'
      if (item.outputSize !== null) {
        outputSizeCell.textContent = item.outputPath
          ? formatPdfBytes(item.outputSize)
          : `${formatPdfBytes(item.outputSize)}（未写出）`
      } else {
        outputSizeCell.textContent = '—'
      }

      const ratioCell = document.createElement('span')
      ratioCell.className = 'pdf-compress-cell-num'
      if (item.outputSize !== null) {
        ratioCell.textContent = formatCompressionRatio(item.size, item.outputSize)
      } else {
        ratioCell.textContent = '—'
      }

      const statusCell = document.createElement('span')
      statusCell.className = 'cell-progress'
      statusCell.textContent = item.status === 'processing' && item.phase
        ? item.phase
        : STATUS_LABELS[item.status]
      statusCell.title = item.error || item.notice || statusCell.textContent
      statusCell.classList.toggle('success', item.status === 'done' && item.targetMet !== false)
      statusCell.classList.toggle('busy', item.status === 'processing' || (item.status === 'done' && item.targetMet === false))
      statusCell.classList.toggle('error', item.status === 'failed')

      const actionCell = document.createElement('span')
      actionCell.className = 'pdf-compress-cell-action'
      if (item.outputPath) {
        const locateButton = document.createElement('button')
        locateButton.type = 'button'
        locateButton.className = 'm-btn m-btn--sm pdf-compress-locate'
        locateButton.dataset.locateIndex = String(index)
        locateButton.setAttribute('aria-label', `定位 ${item.name} 的输出文件`)
        locateButton.textContent = '定位'
        actionCell.append(locateButton)
      }
      const removeButton = document.createElement('button')
      removeButton.type = 'button'
      removeButton.className = 'pdf-remove-file'
      removeButton.dataset.removeIndex = String(index)
      removeButton.setAttribute('aria-label', `移除 ${item.name}`)
      removeButton.textContent = '×'
      removeButton.disabled = Boolean(state.pdfBusy)
      actionCell.append(removeButton)

      row.append(nameCell, originalSizeCell, levelCell, outputSizeCell, ratioCell, statusCell, actionCell)
      fragment.append(row)
    })

    fileBody.append(fragment)
    syncControls()
    updateIdleSummary()
  }

  /**
   * @param {Array<{ id: string, name: string, size: number, dir: string }>} incoming
   */
  function appendIncomingFiles(incoming) {
    if (!incoming.length) return
    const remaining = Math.max(0, PDF_COMPRESS_MAX_FILES - items.length)
    const accepted = incoming.slice(0, remaining)
    const rejectedIds = incoming.slice(remaining).map((item) => item.id)
    if (rejectedIds.length) void window.api.removePdfCompressInputs(rejectedIds)

    accepted.forEach((entry) => {
      items.push({
        id: entry.id,
        name: entry.name,
        size: entry.size,
        dir: entry.dir,
        level: batchLevel,
        status: 'pending',
        outputSize: null,
        outputPath: '',
        outputDir: '',
        phase: '',
        notice: '',
        error: '',
        targetMet: null
      })
    })
    renderFiles()
    if (rejectedIds.length) {
      showToast(`已达到 ${PDF_COMPRESS_MAX_FILES} 个文件上限，已跳过 ${rejectedIds.length} 个`)
    }
  }

  async function pickFiles() {
    if (state.pdfBusy) return
    try {
      const result = await window.api.pickPdfCompressFiles()
      if (result.status !== 'selected') return
      appendIncomingFiles(result.files || [])
      if (result.skipped || result.errors?.length || result.truncated) {
        showToast(`已添加 ${result.files.length} 个 PDF（跳过 ${result.skipped || 0}、错误 ${result.errors?.length || 0}）`)
      }
    } catch (error) {
      setPdfResult(`选择文件失败：${cleanIpcError(/** @type {any} */ (error)?.message ?? error)}`, 'error')
    }
  }

  /**
   * @param {FileList} fileList
   */
  async function handleDropFiles(fileList) {
    if (state.pdfBusy) return
    const paths = droppedFilePaths(fileList)
    if (!paths.length) return
    try {
      const result = await window.api.addDroppedPdfCompressPaths(paths)
      if (!result.files?.length) {
        setPdfResult('未找到有效的 PDF 文件', 'error')
        return
      }
      appendIncomingFiles(result.files)
      if (result.skipped || result.errors?.length || result.truncated) {
        showToast(`已添加 ${result.files.length} 个 PDF（跳过 ${result.skipped || 0}、错误 ${result.errors?.length || 0}）`)
      }
    } catch (error) {
      setPdfResult(`拖入失败：${cleanIpcError(/** @type {any} */ (error)?.message ?? error)}`, 'error')
    }
  }

  async function clearFiles() {
    if (state.pdfBusy) return
    const ids = items.map((item) => item.id)
    items = []
    lastOutputDir = ''
    if (ids.length) void window.api.removePdfCompressInputs(ids)
    renderFiles()
  }

  async function chooseOrResetOutputDir() {
    if (state.pdfBusy) return
    if (outputDirSession) {
      const oldId = outputDirSession.id
      outputDirSession = null
      void window.api.releasePdfOutput(oldId).catch(() => {})
      syncOutputUi()
      showToast('已恢复默认输出到各源文件同级目录')
      return
    }
    try {
      const result = await window.api.choosePdfOutput({ mode: 'directory' })
      if (result.status !== 'selected') return
      outputDirSession = { id: result.id, path: result.path }
      syncOutputUi()
      showToast('已设置统一输出目录')
    } catch (error) {
      const detail = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
      reportStageDiagnostic('save-output', 'CHOOSE_DIR_FAILED', detail)
      setPdfResult(`无法选择输出目录（save-output）：${detail}`, 'error')
    }
  }

  async function openOutputDir() {
    const dir = resolveOpenableOutputDir()
    if (!dir) {
      showToast('请先添加文件或选择输出目录')
      return
    }
    try {
      await window.api.showPdfOutput({ path: dir, directory: true })
    } catch (error) {
      const detail = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
      reportStageDiagnostic('show-output', 'OPEN_DIR_FAILED', detail)
      setPdfResult(`无法打开输出目录（show-output）：${detail}`, 'error')
    }
  }

  /**
   * 运行 qpdf-run 结构压缩；区分初始化、WASM 加载与执行错误，不吞掉非加密故障。
   * @param {Uint8Array} bytes
   * @param {PdfCompressLevel} level
   * @param {number} originalSize
   * @returns {Promise<Uint8Array>}
   */
  async function runQpdfCompress(bytes, level, originalSize) {
    let runner
    try {
      runner = await getQpdfRunner()
    } catch (error) {
      if (cancelRequested) throw error
      const classified = classifyQpdfFailure(error, '压缩组件初始化')
      reportStageDiagnostic('qpdf-init', classified.code, classified.detail, originalSize, 0)
      throw createStageError('qpdf-init', classified.code, classified.userMessage, error)
    }
    try {
      return await runner.runOne({
        input: bytes,
        inputName: 'input.pdf',
        outputName: 'output.pdf',
        args: buildQpdfCompressArgs(level, 'input.pdf', 'output.pdf')
      })
    } catch (error) {
      if (cancelRequested) throw error
      const classified = classifyQpdfFailure(error, '结构压缩')
      reportStageDiagnostic(classified.stage, classified.code, classified.detail, originalSize, 0)
      throw createStageError(classified.stage, classified.code, classified.userMessage, error)
    }
  }

  /**
   * 通过 qpdf --json=2 公开 CLI 检查图片色彩空间、透明遮罩、编码和 predictor。
   * Worker 初始化 / WASM 加载失败会直接抛出，不再静默伪装成“可跳过”。
   * @param {Uint8Array} bytes
   * @param {number} originalSize
   * @returns {Promise<PdfCompressImageSafetyReport>}
   */
  async function inspectImagesWithQpdfJson(bytes, originalSize) {
    let runner
    try {
      runner = await getQpdfRunner()
    } catch (error) {
      if (cancelRequested) throw error
      const classified = classifyQpdfFailure(error, '元数据预检初始化')
      reportStageDiagnostic('qpdf-init', classified.code, classified.detail, originalSize, 0)
      throw createStageError('qpdf-init', classified.code, classified.userMessage, error)
    }
    try {
      const jsonBytes = await runner.runOne({
        input: bytes,
        inputName: 'input.pdf',
        outputName: 'info.json',
        args: buildQpdfInspectJsonArgs('input.pdf', 'info.json')
      })
      const jsonText = new TextDecoder('utf-8').decode(jsonBytes)
      return inspectQpdfJsonImageSafety(jsonText)
    } catch (error) {
      if (cancelRequested) throw error
      const classified = classifyQpdfFailure(error, '图片元数据预检')
      reportStageDiagnostic(classified.stage, classified.code, classified.detail, originalSize, 0)
      if (classified.stage === 'qpdf-init' || classified.encrypted || classified.code === 'QPDF_TIMEOUT') {
        throw createStageError(classified.stage, classified.code, classified.userMessage, error)
      }
      reportStageDiagnostic('inspect-images', classified.code, classified.detail, originalSize, 0)
      return {
        safe: false,
        imageCount: 0,
        safeImageCount: 0,
        grayscaleOnly: false,
        reasons: [`无法获取 qpdf 对象元数据（inspect-images / ${classified.code}），已保留原图片`]
      }
    }
  }

  /**
   * 使用 pdfjs-dist 公开 API 检查文档与每一页是否为纯安全扫描图像页（无文字、无矢量、无遮罩、无批注/表单/书签）。
   * 仅当全部通过时才返回每页渲染信息；否则返回不安全原因，绝不光栅化。
   * @param {Uint8Array} bytes
   * @returns {Promise<{ safe: boolean, pageCount: number, reason: string }>}
   */
  async function verifyPureScanPagesWithPdfjs(bytes) {
    let pdfDocument = null
    try {
      const task = getDocument({ data: bytes.slice() })
      pdfDocument = await task.promise

      const outline = await pdfDocument.getOutline().catch(() => null)
      if (Array.isArray(outline) && outline.length > 0) {
        return { safe: false, pageCount: pdfDocument.numPages, reason: '文档包含书签/大纲，已保留原结构' }
      }
      const fields = await pdfDocument.getFieldObjects().catch(() => null)
      if (fields && Object.keys(fields).length > 0) {
        return { safe: false, pageCount: pdfDocument.numPages, reason: '文档包含交互表单字段，已保留原结构' }
      }
      const ocg = await pdfDocument.getOptionalContentConfig().catch(() => null)
      if (ocg && typeof ocg.getOrder === 'function') {
        const order = ocg.getOrder()
        if (Array.isArray(order) && order.length > 0) {
          return { safe: false, pageCount: pdfDocument.numPages, reason: '文档包含可选图层，已保留原结构' }
        }
      }

      for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
        if (cancelRequested) throw new Error('CANCELLED')
        const page = await pdfDocument.getPage(pageNumber)
        try {
          const annots = await page.getAnnotations()
          if (Array.isArray(annots) && annots.length > 0) {
            return { safe: false, pageCount: pdfDocument.numPages, reason: '检测到批注或链接，已保留原结构' }
          }
          const textContent = await page.getTextContent()
          const hasText = textContent.items.some((entry) => 'str' in entry && String(entry.str || '').trim().length > 0)
          if (hasText) {
            return { safe: false, pageCount: pdfDocument.numPages, reason: '检测到可搜索文字，已保留文字与原图片' }
          }
          const operatorList = await page.getOperatorList()
          let imageDrawCount = 0
          for (let i = 0; i < operatorList.fnArray.length; i += 1) {
            const op = operatorList.fnArray[i]
            if (!ALLOWED_SCAN_OPS.has(op)) {
              return { safe: false, pageCount: pdfDocument.numPages, reason: '检测到矢量路径、文字或透明度指令，已保留原页面' }
            }
            if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject) {
              imageDrawCount += 1
              const imageData = op === OPS.paintImageXObject
                ? await getPdfPageObject(page, operatorList.argsArray[i]?.[0])
                : operatorList.argsArray[i]?.[0]
              if (!imageData) {
                return { safe: false, pageCount: pdfDocument.numPages, reason: '无法读取页面图片对象，已原样保留' }
              }
              const hasRawKind = imageData.kind === ImageKind.RGB_24BPP || imageData.kind === ImageKind.RGBA_32BPP
              const hasBitmap = typeof ImageBitmap !== 'undefined' && imageData.bitmap instanceof ImageBitmap
              const hasImageData = typeof ImageData !== 'undefined' && imageData instanceof ImageData
              if (!hasRawKind && !hasBitmap && !hasImageData) {
                return { safe: false, pageCount: pdfDocument.numPages, reason: '图片像素格式无法确认安全，已原样保留' }
              }
              if (imageData.kind === ImageKind.RGBA_32BPP && imageData.data) {
                for (let alpha = 3; alpha < imageData.data.length; alpha += 4) {
                  if (imageData.data[alpha] !== 255) {
                    return { safe: false, pageCount: pdfDocument.numPages, reason: '检测到透明像素，已原样保留' }
                  }
                }
              } else if (hasImageData && imageData.data) {
                for (let alpha = 3; alpha < imageData.data.length; alpha += 4) {
                  if (imageData.data[alpha] !== 255) {
                    return { safe: false, pageCount: pdfDocument.numPages, reason: '检测到透明像素，已原样保留' }
                  }
                }
              }
              // ImageBitmap 已在前面的 qpdf --json 预检中确认无 /SMask、无 /Mask、无 /ImageMask，
              // 且色彩空间为 DeviceRGB / DeviceGray、8-bit、DCTDecode 或无 predictor 的 FlateDecode。
            }
          }
          if (imageDrawCount !== 1) {
            return { safe: false, pageCount: pdfDocument.numPages, reason: '页面包含多张图片或非纯扫描页，已原样保留' }
          }
        } finally {
          page.cleanup()
        }
      }
      return { safe: true, pageCount: pdfDocument.numPages, reason: '' }
    } catch (error) {
      if (cancelRequested) throw error
      return { safe: false, pageCount: 0, reason: '无法安全分析页面内容，已保留原图片' }
    } finally {
      if (pdfDocument) await pdfDocument.destroy().catch(() => {})
    }
  }

  /**
   * 仅在已通过 qpdf --json 与 pdfjs-dist 双重安全校验的纯扫描 PDF 上执行 sharp 重编码 + pdf-lib 公开 API 合成。
   * 绝不修改 pdf-lib 私有 PDFRawStream、对象字典、/Filter 或 /Length。
   * @param {Uint8Array} sourceBytes
   * @param {{ quality: number, maxDimension: number, grayscale: boolean, taskId: string }} options
   * @returns {Promise<{ status: 'ok', bytes: Uint8Array } | { status: 'skipped', reason: string }>}
   */
  async function rebuildSafeScanPdfWithSharp(sourceBytes, options) {
    let pdfDocument = null
    try {
      pdfDocument = await getDocument({ data: sourceBytes.slice() }).promise
      const output = await PDFDocument.create()
      const maxDim = Math.min(PDF_COMPRESS_MAX_IMAGE_DIM, options.maxDimension)

      for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
        if (cancelRequested) throw new Error('CANCELLED')
        const page = await pdfDocument.getPage(pageNumber)
        try {
          const natural = page.getViewport({ scale: 1 })
          const scale = Math.min(1, maxDim / Math.max(natural.width, natural.height, 1))
          const viewport = page.getViewport({ scale: Math.max(0.1, scale) })
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(viewport.width))
          canvas.height = Math.max(1, Math.round(viewport.height))
          const context = canvas.getContext('2d')
          if (!context) return { status: 'skipped', reason: '无法创建画布上下文' }
          context.fillStyle = '#ffffff'
          context.fillRect(0, 0, canvas.width, canvas.height)
          await page.render({ canvas, canvasContext: context, viewport }).promise
          const pngBlob = await canvasToBlob(canvas, 'image/png')
          const pngBytes = new Uint8Array(await pngBlob.arrayBuffer())
          canvas.width = 0
          canvas.height = 0

          const optimized = await window.api.optimizePdfCompressImage({
            taskId: options.taskId,
            data: pngBytes,
            quality: options.quality,
            maxDimension: maxDim,
            grayscale: options.grayscale
          })
          if (optimized.status === 'cancelled') throw new Error('CANCELLED')
          if (optimized.status === 'failed') {
            reportStageDiagnostic('sharp-optimize', optimized.code || 'SHARP_FAILED', optimized.reason, sourceBytes.byteLength, 0)
            return { status: 'skipped', reason: `${optimized.reason || 'sharp 图片优化失败'}（sharp-optimize）` }
          }
          if (optimized.status !== 'optimized') {
            return { status: 'skipped', reason: optimized.reason || 'sharp 跳过该图像' }
          }
          const jpg = await output.embedJpg(optimized.data)
          const targetPage = output.addPage([natural.width, natural.height])
          targetPage.drawImage(jpg, {
            x: 0,
            y: 0,
            width: natural.width,
            height: natural.height
          })
        } finally {
          page.cleanup()
        }
      }

      const rebuiltBytes = await output.save({ useObjectStreams: true })
      const qpdfOptimized = await runQpdfCompress(rebuiltBytes, 'high', sourceBytes.byteLength).catch(() => rebuiltBytes)
      return {
        status: 'ok',
        bytes: qpdfOptimized.byteLength < rebuiltBytes.byteLength ? qpdfOptimized : rebuiltBytes
      }
    } catch (error) {
      if (cancelRequested) throw error
      return { status: 'skipped', reason: `图片优化已跳过：${cleanIpcError(/** @type {any} */ (error)?.message ?? error)}` }
    } finally {
      if (pdfDocument) await pdfDocument.destroy().catch(() => {})
    }
  }

  /**
   * 校验候选 PDF 可被公开 API 正常加载且页数未减少。
   * @param {Uint8Array} candidateBytes
   * @param {number} expectedPages
   * @returns {Promise<boolean>}
   */
  async function verifyPdfIntegrity(candidateBytes, expectedPages) {
    try {
      const checkDoc = await PDFDocument.load(candidateBytes, { ignoreEncryption: false })
      return checkDoc.getPageCount() === expectedPages
    } catch {
      return false
    }
  }

  /**
   * @param {CompressQueueItem} item
   * @param {string} taskId
   * @param {number | null} targetBytes
   */
  async function compressOneItem(item, taskId, targetBytes) {
    item.status = 'processing'
    item.phase = '读取中'
    item.notice = ''
    item.error = ''
    item.outputPath = ''
    item.outputSize = null
    item.outputDir = ''
    item.targetMet = null
    renderFiles()

    let loaded
    try {
      loaded = await window.api.readPdfCompressInput(item.id)
    } catch (error) {
      const detail = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
      reportStageDiagnostic('read-input', 'READ_FAILED', detail, item.size, 0)
      throw createStageError('read-input', 'READ_FAILED', `读取文件失败（read-input）：${detail}`, error)
    }
    const originalBytes = loaded.bytes instanceof Uint8Array
      ? loaded.bytes
      : new Uint8Array(loaded.bytes)
    const originalSize = originalBytes.byteLength
    item.size = originalSize

    if (!hasPdfMagicHeader(originalBytes)) {
      reportStageDiagnostic('pdf-validate', 'INVALID_PDF_HEADER', 'missing %PDF- header', originalSize, 0)
      throw createStageError('pdf-validate', 'INVALID_PDF_HEADER', '文件不是有效的 PDF 文档，可能已损坏（pdf-validate）')
    }

    /** @type {number} */
    let originalPageCount = 0
    try {
      const sourceDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: false })
      originalPageCount = sourceDoc.getPageCount()
    } catch (error) {
      if (isEncryptionError(error)) {
        reportStageDiagnostic('pdf-validate', 'PDF_ENCRYPTED', 'encrypted pdf rejected', originalSize, 0)
        throw createStageError('pdf-validate', 'PDF_ENCRYPTED', '该 PDF 已加密或受密码保护，请先使用「解密 PDF」移除口令后再压缩', error)
      }
      reportStageDiagnostic('pdf-validate', 'PDF_PARSE_FAILED', error, originalSize, 0)
      throw createStageError('pdf-validate', 'PDF_PARSE_FAILED', 'PDF 文件已损坏或结构不受支持，无法压缩（pdf-validate）', error)
    }

    if (originalPageCount < 1) {
      reportStageDiagnostic('pdf-validate', 'PDF_EMPTY_PAGES', '0 pages', originalSize, 0)
      throw createStageError('pdf-validate', 'PDF_EMPTY_PAGES', 'PDF 不包含有效页面（pdf-validate）')
    }

    if (targetEnabled && targetBytes !== null && originalSize <= targetBytes) {
      const decision = evaluateCompressCandidate({
        originalBytes: originalSize,
        candidateBytes: null,
        targetEnabled: true,
        targetBytes
      })
      item.status = 'done'
      item.outputSize = originalSize
      item.targetMet = decision.targetMet
      item.notice = decision.notice
      item.phase = ''
      renderFiles()
      return
    }

    /** @type {string[]} */
    const reasons = []
    /** @type {Uint8Array | null} */
    let bestBytes = null

    if (cancelRequested) throw new Error('CANCELLED')
    item.phase = '结构压缩'
    renderFiles()

    const qpdfLevel = targetEnabled ? 'high' : item.level
    const structural = await runQpdfCompress(originalBytes, qpdfLevel, originalSize)
    if (await verifyPdfIntegrity(structural, originalPageCount)) {
      bestBytes = structural
    } else {
      reportStageDiagnostic('pdf-validate', 'OUTPUT_PAGE_MISMATCH', 'structural output failed integrity check', originalSize, structural.byteLength)
      throw createStageError('pdf-validate', 'OUTPUT_PAGE_MISMATCH', '压缩结果校验未通过（pdf-validate），已保留原文件')
    }

    const needMoreCompression = targetEnabled && targetBytes !== null
      ? !bestBytes || bestBytes.byteLength > targetBytes
      : item.level !== 'low'

    if (needMoreCompression) {
      if (cancelRequested) throw new Error('CANCELLED')
      item.phase = '检查图片'
      renderFiles()

      const jsonReport = await inspectImagesWithQpdfJson(originalBytes, originalSize)
      if (!jsonReport.safe) {
        reasons.push(...jsonReport.reasons)
      } else {
        const scanCheck = await verifyPureScanPagesWithPdfjs(originalBytes)
        if (!scanCheck.safe) {
          reasons.push(scanCheck.reason)
        } else {
          const spec = PDF_COMPRESS_LEVELS[item.level]
          const attempts = targetEnabled && targetBytes !== null
            ? TARGET_SIZE_LADDER.slice(0, MAX_TARGET_ATTEMPTS)
            : [{ quality: spec.jpegQuality, maxDimension: spec.maxDimension }]

          let previousSize = bestBytes ? bestBytes.byteLength : originalSize
          for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
            if (cancelRequested) throw new Error('CANCELLED')
            const attempt = attempts[attemptIndex]
            item.phase = targetEnabled
              ? `第 ${attemptIndex + 1}/${attempts.length} 轮`
              : '图片优化'
            renderFiles()

            const rebuilt = await rebuildSafeScanPdfWithSharp(originalBytes, {
              quality: attempt.quality,
              maxDimension: attempt.maxDimension,
              grayscale: jsonReport.grayscaleOnly,
              taskId
            })
            if (rebuilt.status !== 'ok') {
              reasons.push(rebuilt.reason)
              break
            }
            if (!(await verifyPdfIntegrity(rebuilt.bytes, originalPageCount))) {
              reasons.push('图片优化结果页数校验未通过，已放弃该候选')
              break
            }
            const candidateSize = rebuilt.bytes.byteLength
            if (!bestBytes || candidateSize < bestBytes.byteLength) {
              bestBytes = rebuilt.bytes
            }
            if (targetEnabled && targetBytes !== null && bestBytes.byteLength <= targetBytes) {
              break
            }
            if (targetEnabled && targetBytes !== null) {
              const reduction = (previousSize - candidateSize) / Math.max(1, previousSize)
              if (attemptIndex >= 1 && reduction < TARGET_EARLY_STOP_RATIO) {
                reasons.push('继续降低画质已无明显体积收益，已提前停止')
                break
              }
            }
            previousSize = Math.min(previousSize, candidateSize)
          }
        }
      }
    }

    if (cancelRequested) throw new Error('CANCELLED')

    const decision = evaluateCompressCandidate({
      originalBytes: originalSize,
      candidateBytes: bestBytes ? bestBytes.byteLength : null,
      targetEnabled,
      targetBytes,
      reasons
    })

    if (!decision.shouldWrite || !bestBytes) {
      item.status = 'done'
      item.outputSize = originalSize
      item.targetMet = decision.targetMet
      item.notice = decision.notice
      item.phase = ''
      renderFiles()
      return
    }

    let saved
    try {
      saved = await window.api.savePdfFile({
        type: 'pdf',
        name: item.name,
        data: bestBytes,
        destinationId: outputDirSession?.id || null,
        compress: {
          taskId,
          inputId: item.id
        }
      })
    } catch (error) {
      const detail = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
      reportStageDiagnostic('save-output', 'SAVE_FAILED', detail, originalSize, bestBytes.byteLength)
      throw createStageError('save-output', 'SAVE_FAILED', `保存失败（save-output）：${detail}`, error)
    }

    if (saved.status === 'cancelled' || cancelRequested) {
      item.status = 'cancelled'
      item.phase = ''
      item.notice = '已取消'
      renderFiles()
      return
    }
    if (saved.status === 'skipped-not-smaller') {
      item.status = 'done'
      item.outputSize = originalSize
      item.targetMet = decision.targetMet
      item.notice = decision.notice
      item.phase = ''
      renderFiles()
      return
    }

    item.status = 'done'
    item.outputSize = saved.size
    item.outputPath = saved.path
    item.outputDir = saved.directory
    lastOutputDir = saved.directory
    item.targetMet = decision.targetMet
    item.notice = decision.notice
    item.phase = ''
    renderFiles()
  }

  async function runCompression() {
    if (state.pdfBusy || !items.length) return
    const normalizedTarget = targetEnabled ? normalizeTargetSizeMb(targetMb) : null
    if (targetEnabled && normalizedTarget === null) {
      setPdfResult(`目标大小需在 ${MIN_TARGET_SIZE_MB}–${MAX_TARGET_SIZE_MB} MB 之间`, 'error')
      syncControls()
      return
    }
    const targetBytes = normalizedTarget !== null ? Math.round(normalizedTarget * 1024 * 1024) : null

    state.pdfBusy = true
    cancelRequested = false
    pdfCancelButton.hidden = false
    pdfCancelButton.disabled = false

    items.forEach((item) => {
      item.status = 'pending'
      item.phase = ''
      item.error = ''
      item.notice = ''
      item.outputPath = ''
      item.outputSize = null
      item.targetMet = null
    })
    renderFiles()
    syncControls()

    try {
      const started = await window.api.beginPdfCompressTask()
      if (!started?.taskId) {
        throw createStageError('save-output', 'BEGIN_TASK_FAILED', '无法初始化压缩任务会话，请重试')
      }
      const taskId = started.taskId
      activeTaskId = taskId

      for (let i = 0; i < items.length; i += 1) {
        if (cancelRequested) {
          for (let rest = i; rest < items.length; rest += 1) {
            items[rest].status = 'cancelled'
            items[rest].phase = ''
            items[rest].notice = '已取消'
          }
          renderFiles()
          break
        }
        const item = items[i]
        setPdfResult(`正在压缩 ${i + 1} / ${items.length}：${item.name}`, 'busy')
        try {
          await compressOneItem(item, taskId, targetBytes)
        } catch (error) {
          if (cancelRequested || (error instanceof Error && error.message === 'CANCELLED')) {
            item.status = 'cancelled'
            item.phase = ''
            item.notice = '已取消'
            for (let rest = i + 1; rest < items.length; rest += 1) {
              items[rest].status = 'cancelled'
              items[rest].phase = ''
              items[rest].notice = '已取消'
            }
            renderFiles()
            break
          }
          item.status = 'failed'
          item.phase = ''
          item.error = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
          renderFiles()
        }
      }

      const doneCount = items.filter((item) => item.status === 'done').length
      const failedCount = items.filter((item) => item.status === 'failed').length
      const cancelledCount = items.filter((item) => item.status === 'cancelled').length
      const savedBytes = items.reduce((sum, item) => {
        if (item.status === 'done' && item.outputSize !== null && item.outputSize < item.size) {
          return sum + (item.size - item.outputSize)
        }
        return sum
      }, 0)

      if (cancelRequested) {
        const msg = `已取消：完成 ${doneCount} / ${items.length}${cancelledCount ? ` · 取消 ${cancelledCount}` : ''}`
        setPdfResult(msg, doneCount > 0 ? 'busy' : '')
        showToast('已取消压缩任务')
      } else {
        const parts = [`已完成 ${doneCount} / ${items.length}`]
        if (savedBytes > 0) parts.push(`节省 ${formatPdfBytes(savedBytes)}`)
        if (failedCount) parts.push(`${failedCount} 个失败`)
        const tone = failedCount > 0 && doneCount === 0 ? 'error' : 'success'
        const msg = parts.join(' · ')
        setPdfResult(msg, tone)
        showToast(msg)
      }
    } catch (error) {
      const detail = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
      reportStageDiagnostic('save-output', 'BEGIN_OR_RUN_FAILED', detail)
      setPdfResult(`压缩任务启动失败：${detail}`, 'error')
      showToast('压缩任务启动失败')
    } finally {
      if (activeTaskId) {
        const finishing = activeTaskId
        activeTaskId = ''
        void window.api.finishPdfCompressTask(finishing).catch(() => {})
      }
      state.pdfBusy = false
      cancelRequested = false
      pdfCancelButton.hidden = true
      pdfCancelButton.disabled = false
      syncControls()
    }
  }

  function cancelTask() {
    if (!state.pdfBusy) return
    cancelRequested = true
    pdfCancelButton.disabled = true
    setPdfResult('正在停止压缩任务…', 'busy')
    if (activeTaskId) void window.api.cancelPdfCompressTask(activeTaskId).catch(() => {})
    void resetQpdfRunner()
  }

  function activate() {
    active = true
    workbench.hidden = false
    renderOptions()
    renderFiles()
    syncControls()
    updateIdleSummary()
  }

  function deactivate() {
    active = false
    workbench.hidden = true
  }

  bindFileDropZone(workbench, (files) => {
    void handleDropFiles(files)
  })

  fileBody.addEventListener('change', (event) => {
    const select = /** @type {HTMLSelectElement | null} */ ((/** @type {Element} */ (event.target)).closest('[data-compress-index]'))
    if (!select || state.pdfBusy) return
    const index = Number(select.dataset.compressIndex)
    const item = items[index]
    if (!item || !isPdfCompressLevel(select.value)) return
    item.level = select.value
  })

  fileBody.addEventListener('click', (event) => {
    const target = /** @type {Element} */ (event.target)
    const locateButton = /** @type {HTMLButtonElement | null} */ (target.closest('[data-locate-index]'))
    if (locateButton) {
      const item = items[Number(locateButton.dataset.locateIndex)]
      if (item?.outputPath) {
        void window.api.showPdfOutput({ path: item.outputPath, directory: false }).catch((error) => {
          const detail = cleanIpcError(/** @type {any} */ (error)?.message ?? error)
          reportStageDiagnostic('show-output', 'SHOW_ITEM_FAILED', detail)
          setPdfResult(`无法打开输出文件位置（show-output）：${detail}`, 'error')
        })
      }
      return
    }
    const removeButton = /** @type {HTMLButtonElement | null} */ (target.closest('[data-remove-index]'))
    if (!removeButton || state.pdfBusy) return
    const index = Number(removeButton.dataset.removeIndex)
    const [removed] = items.splice(index, 1)
    if (removed) void window.api.removePdfCompressInputs([removed.id])
    renderFiles()
  })

  return {
    activate,
    deactivate,
    pickFiles,
    clearFiles,
    chooseOrResetOutputDir,
    openOutputDir,
    runCompression,
    cancelTask,
    syncControls
  }
}
