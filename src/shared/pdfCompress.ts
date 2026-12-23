/**
 * PDF 压缩共享类型、参数预设与纯校验逻辑。
 *
 * 供主进程（pdfCompress.ts）、渲染进程（pdfCompress.js）与测试共同复用，
 * 避免前后端对压缩等级、目标大小范围、状态枚举与安全预检规则出现分歧。
 */

export type PdfCompressLevel = 'low' | 'medium' | 'high'

export type PdfCompressItemStatus = 'pending' | 'processing' | 'done' | 'failed' | 'cancelled'

export type PdfCompressStage =
  | 'read-input'
  | 'qpdf-init'
  | 'qpdf-exec'
  | 'inspect-images'
  | 'sharp-optimize'
  | 'pdf-validate'
  | 'save-output'
  | 'show-output'

export interface PdfCompressLevelSpec {
  id: PdfCompressLevel
  label: string
  hint: string
  qpdfCompressionLevel: number
  recompressFlate: boolean
  optimizeImages: boolean
  oiMinSize: number
  jpegQuality: number
  maxDimension: number
}

export interface PdfCompressImageAttempt {
  quality: number
  maxDimension: number
}

export interface PdfCompressInputItem {
  id: string
  name: string
  size: number
  dir: string
}

export interface PdfCompressImageSafetyReport {
  safe: boolean
  imageCount: number
  safeImageCount: number
  grayscaleOnly: boolean
  reasons: string[]
}

export const PDF_COMPRESS_MAX_FILES = 100
export const PDF_COMPRESS_MAX_FILE_BYTES = 150 * 1024 * 1024
export const PDF_COMPRESS_MAX_IMAGE_PIXELS = 64_000_000
export const PDF_COMPRESS_MAX_IMAGE_DIM = 4096
export const DEFAULT_TARGET_SIZE_MB = 10
export const MIN_TARGET_SIZE_MB = 0.1
export const MAX_TARGET_SIZE_MB = 500
export const MAX_TARGET_ATTEMPTS = 6
export const TARGET_EARLY_STOP_RATIO = 0.01

/**
 * 三档压缩预设：
 * - low：低压缩强度（高画质优先），仅做基础流/对象流压缩与温和图片参数
 * - medium：均衡（默认），启用 qpdf 重压缩与图片优化，图片质量 68 / 最大边 1800px
 * - high：高压缩强度（小体积优先），Flate 9 级 + 图片质量 48 / 最大边 1280px
 */
export const PDF_COMPRESS_LEVELS: Readonly<Record<PdfCompressLevel, PdfCompressLevelSpec>> = Object.freeze({
  low: {
    id: 'low',
    label: '低',
    hint: '高画质',
    qpdfCompressionLevel: 6,
    recompressFlate: false,
    optimizeImages: false,
    oiMinSize: 200,
    jpegQuality: 82,
    maxDimension: 2400
  },
  medium: {
    id: 'medium',
    label: '中',
    hint: '均衡',
    qpdfCompressionLevel: 6,
    recompressFlate: true,
    optimizeImages: true,
    oiMinSize: 100,
    jpegQuality: 68,
    maxDimension: 1800
  },
  high: {
    id: 'high',
    label: '高',
    hint: '小体积',
    qpdfCompressionLevel: 9,
    recompressFlate: true,
    optimizeImages: true,
    oiMinSize: 64,
    jpegQuality: 48,
    maxDimension: 1280
  }
})

/** 目标大小模式下的有限轮次逼近阶梯（从较高画质逐步降到最低安全参数）。 */
export const TARGET_SIZE_LADDER: readonly PdfCompressImageAttempt[] = Object.freeze([
  { quality: 76, maxDimension: 2000 },
  { quality: 65, maxDimension: 1650 },
  { quality: 52, maxDimension: 1350 },
  { quality: 42, maxDimension: 1150 },
  { quality: 32, maxDimension: 960 },
  { quality: 24, maxDimension: 800 }
])

export function isPdfCompressLevel(value: unknown): value is PdfCompressLevel {
  return value === 'low' || value === 'medium' || value === 'high'
}

export function normalizeTargetSizeMb(value: unknown): number | null {
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  if (num < MIN_TARGET_SIZE_MB || num > MAX_TARGET_SIZE_MB) return null
  return Math.round(num * 100) / 100
}

export function formatPdfBytes(bytes: unknown): string {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(2)} MB`
}

export function formatCompressionRatio(originalBytes: number, outputBytes: number): string {
  if (!Number.isFinite(originalBytes) || originalBytes <= 0) return '—'
  if (!Number.isFinite(outputBytes) || outputBytes < 0) return '—'
  const delta = originalBytes - outputBytes
  if (delta <= 0) return '0%'
  const percent = (delta / originalBytes) * 100
  if (percent < 0.1) return '< -0.1%'
  return `-${percent.toFixed(1)}%`
}

/**
 * 构造 qpdf-run 的结构压缩参数。
 * 注意：qpdf 11.10.0 支持 --compress-streams、--recompress-flate、
 * --compression-level、--object-streams=generate、--optimize-images。
 */
export function buildQpdfCompressArgs(
  level: PdfCompressLevel,
  inputName: string,
  outputName: string
): string[] {
  const spec = PDF_COMPRESS_LEVELS[level] || PDF_COMPRESS_LEVELS.medium
  const args = [
    '--compress-streams=y',
    `--compression-level=${spec.qpdfCompressionLevel}`,
    '--object-streams=generate'
  ]
  if (spec.recompressFlate) args.push('--recompress-flate')
  if (spec.optimizeImages) {
    args.push(
      '--optimize-images',
      `--oi-min-width=${spec.oiMinSize}`,
      `--oi-min-height=${spec.oiMinSize}`,
      `--oi-min-area=${spec.oiMinSize * spec.oiMinSize}`
    )
  }
  args.push('--', inputName, outputName)
  return args
}

/** 构造 qpdf JSON 元数据预检参数（用于安全识别图片色彩空间、遮罩与编码）。 */
export function buildQpdfInspectJsonArgs(inputName: string, outputName: string): string[] {
  return ['--json', '--json-output=2', '--', inputName, outputName]
}

const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** 规范化 PDF 输出基础文件名，规避保留设备名并预留 -compressed 与防冲突编号空间。 */
export function pdfCompressBaseName(fileName: string): string {
  const withoutExt = String(fileName || 'pdf-output').replace(/\.pdf$/i, '')
  let cleaned = withoutExt
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!cleaned) cleaned = 'pdf-output'
  if (WINDOWS_RESERVED_DEVICE_RE.test(cleaned)) cleaned = `_${cleaned}`
  cleaned = cleaned.slice(0, 64).replace(/[. ]+$/g, '').trim() || 'pdf-output'
  if (WINDOWS_RESERVED_DEVICE_RE.test(cleaned)) cleaned = `_${cleaned}`.slice(0, 64)
  return cleaned
}

/** 脱敏诊断文本：移除完整用户路径与换行，仅保留阶段诊断所需的错误摘要。 */
export function sanitizeDiagnosticText(value: unknown, maxLength = 240): string {
  return String(value ?? '')
    .replace(/[a-zA-Z]:\\(?:[^\\/:*?"<>|\r\n]+\\)+/g, '<path>\\')
    .replace(/\/(?:Users|home|var|private|tmp|Volumes)\/(?:[^/\s:]+\/)+/g, '<path>/')
    .replace(/file:\/\/\/[^\s)'"]+/gi, '<file-url>')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

export interface QpdfFailureClassification {
  stage: 'qpdf-init' | 'qpdf-exec' | 'pdf-validate'
  code: string
  userMessage: string
  detail: string
  encrypted: boolean
}

/**
 * 将 qpdf-run 错误分类为明确的阶段与脱敏中文提示，避免非加密错误被吞成“可跳过”。
 */
export function classifyQpdfFailure(error: unknown, operation = '结构压缩'): QpdfFailureClassification {
  const errObj = (error && typeof error === 'object' ? error : {}) as {
    code?: unknown
    message?: unknown
    stderr?: unknown
  }
  const code = typeof errObj.code === 'string' && errObj.code ? errObj.code : 'QPDF_UNKNOWN'
  const message = String(errObj.message ?? error ?? '')
  const stderrLines = Array.isArray(errObj.stderr) ? errObj.stderr.map((line) => String(line)) : []
  const stderrTail = stderrLines.at(-1) || ''
  const combined = `${message} ${stderrLines.join(' ')}`.toLowerCase()

  if (combined.includes('encrypt') || combined.includes('password') || combined.includes('invalid password')) {
    return {
      stage: 'pdf-validate',
      code: 'PDF_ENCRYPTED',
      userMessage: '该 PDF 已加密或受密码保护，请先使用「解密 PDF」移除口令后再压缩',
      detail: sanitizeDiagnosticText(stderrTail || message || 'encrypted'),
      encrypted: true
    }
  }

  const isWasmFailure = /wasm|webassembly|importscripts|failed to fetch|networkerror|compileerror/i.test(combined)
  if (code === 'QPDF_INIT_FAILED' || isWasmFailure) {
    return {
      stage: 'qpdf-init',
      code: isWasmFailure && code !== 'QPDF_INIT_FAILED' ? 'QPDF_WASM_LOAD_FAILED' : code,
      userMessage: isWasmFailure
        ? `${operation}失败：qpdf WASM 资源加载失败（qpdf-init），请检查应用安装包是否完整`
        : `${operation}失败：qpdf Worker 初始化失败（qpdf-init）`,
      detail: sanitizeDiagnosticText(stderrTail || message || code),
      encrypted: false
    }
  }

  if (code === 'QPDF_TIMEOUT') {
    return {
      stage: 'qpdf-exec',
      code,
      userMessage: `${operation}失败：qpdf 处理超时（qpdf-exec），请拆分大文件或稍后重试`,
      detail: sanitizeDiagnosticText(message || code),
      encrypted: false
    }
  }

  if (code === 'QPDF_OUTPUT_MISSING') {
    return {
      stage: 'qpdf-exec',
      code,
      userMessage: `${operation}失败：qpdf 未生成输出文件（qpdf-exec）`,
      detail: sanitizeDiagnosticText(stderrTail || message || code),
      encrypted: false
    }
  }

  return {
    stage: 'qpdf-exec',
    code,
    userMessage: `${operation}失败：qpdf 执行异常（qpdf-exec / ${code}）`,
    detail: sanitizeDiagnosticText(stderrTail || message || code),
    encrypted: false
  }
}

function isObjectRef(value: unknown): value is string {
  return typeof value === 'string' && /^\d+\s+\d+\s+R$/.test(value)
}

function resolveDictValue(
  value: unknown,
  objects: Record<string, Record<string, unknown>>,
  depth = 0
): unknown {
  if (depth > 4 || !isObjectRef(value)) return value
  const entry = objects[`obj:${value}`]
  if (!entry || typeof entry !== 'object') return undefined
  const inner = entry.value
  if (inner === undefined) return undefined
  return resolveDictValue(inner, objects, depth + 1)
}

function normalizeFilterNames(rawFilter: unknown): string[] | null {
  if (rawFilter === undefined || rawFilter === null) return []
  if (typeof rawFilter === 'string') return [rawFilter]
  if (Array.isArray(rawFilter) && rawFilter.every((item) => typeof item === 'string')) {
    return rawFilter as string[]
  }
  return null
}

function pushUnique(target: string[], reason: string): void {
  if (!target.includes(reason)) target.push(reason)
}

/**
 * 基于 qpdf 官方 --json=2 公开结构输出，严格检查 PDF 图片对象与文档结构是否安全。
 *
 * 设计准则：宁可保守跳过，绝不误判。
 * - 不触碰 pdf-lib 的任何私有 PDFRawStream、对象字典、/Filter 或 /Length。
 * - 任一图片存在透明遮罩（/SMask、/Mask、/ImageMask）、非 DeviceRGB/DeviceGray 色彩空间、
 *   非 8-bit 位深、多 Filter/特殊编码（JPX/JBIG2/CCITT 等）或 /DecodeParms（predictor），
 *   即判定为不安全，保留原图并记录原因。
 */
export function inspectQpdfJsonImageSafety(jsonText: string): PdfCompressImageSafetyReport {
  const reasons: string[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return {
      safe: false,
      imageCount: 0,
      safeImageCount: 0,
      grayscaleOnly: false,
      reasons: ['无法解析 qpdf JSON 元数据，已保留原图片']
    }
  }

  const root = parsed as { qpdf?: unknown[] }
  if (!root || !Array.isArray(root.qpdf) || root.qpdf.length < 2) {
    return {
      safe: false,
      imageCount: 0,
      safeImageCount: 0,
      grayscaleOnly: false,
      reasons: ['qpdf JSON 结构非预期格式，已保留原图片']
    }
  }

  const objects = root.qpdf[1]
  if (!objects || typeof objects !== 'object' || Array.isArray(objects)) {
    return {
      safe: false,
      imageCount: 0,
      safeImageCount: 0,
      grayscaleOnly: false,
      reasons: ['qpdf JSON 缺少对象表，已保留原图片']
    }
  }

  const objectMap = objects as Record<string, Record<string, unknown>>
  const trailer = objectMap.trailer?.value as Record<string, unknown> | undefined
  if (!trailer || typeof trailer !== 'object') {
    return {
      safe: false,
      imageCount: 0,
      safeImageCount: 0,
      grayscaleOnly: false,
      reasons: ['无法读取 PDF trailer，已保留原图片']
    }
  }

  if (trailer['/Encrypt'] !== undefined) {
    pushUnique(reasons, '文件包含加密字典')
  }

  const catalog = resolveDictValue(trailer['/Root'], objectMap) as Record<string, unknown> | undefined
  if (catalog && typeof catalog === 'object') {
    if (catalog['/Outlines'] !== undefined) pushUnique(reasons, '文档包含书签/大纲结构')
    if (catalog['/AcroForm'] !== undefined) pushUnique(reasons, '文档包含表单字段')
    if (catalog['/OCProperties'] !== undefined) pushUnique(reasons, '文档包含可选图层（OCG）')
  }

  let imageCount = 0
  let safeImageCount = 0
  let hasColorImage = false

  for (const [key, entry] of Object.entries(objectMap)) {
    if (!key.startsWith('obj:') || !entry || typeof entry !== 'object') continue
    const rawValue = entry.value as Record<string, unknown> | undefined
    const stream = entry.stream as { dict?: Record<string, unknown> } | undefined
    const dict = stream?.dict || (rawValue && typeof rawValue === 'object' ? rawValue : null)
    if (!dict) continue

    if (dict['/Type'] === '/Page' && dict['/Annots'] !== undefined) {
      const annots = resolveDictValue(dict['/Annots'], objectMap)
      if (Array.isArray(annots) && annots.length > 0) {
        pushUnique(reasons, '页面包含批注或超链接')
      }
    }

    if (dict['/Subtype'] !== '/Image') continue
    imageCount += 1
    let thisImageSafe = true

    if (dict['/ImageMask'] === true) {
      pushUnique(reasons, '检测到图像遮罩（ImageMask）')
      thisImageSafe = false
    }
    if (dict['/SMask'] !== undefined || dict['/Mask'] !== undefined) {
      pushUnique(reasons, '检测到透明遮罩（SMask / Mask）')
      thisImageSafe = false
    }

    const colorSpace = resolveDictValue(dict['/ColorSpace'], objectMap)
    if (colorSpace === '/DeviceRGB') {
      hasColorImage = true
    } else if (colorSpace !== '/DeviceGray') {
      const label = typeof colorSpace === 'string'
        ? colorSpace
        : Array.isArray(colorSpace) && typeof colorSpace[0] === 'string'
          ? colorSpace[0]
          : '未知'
      pushUnique(reasons, `图片色彩空间（${label}）暂不支持安全重编码`)
      thisImageSafe = false
    }

    const bits = resolveDictValue(dict['/BitsPerComponent'], objectMap)
    if (bits !== 8) {
      pushUnique(reasons, `图片位深（${bits ?? '未知'} bit）暂不支持安全重编码`)
      thisImageSafe = false
    }

    const filters = normalizeFilterNames(resolveDictValue(dict['/Filter'], objectMap))
    if (!filters) {
      pushUnique(reasons, '无法可靠识别图片编码 Filter')
      thisImageSafe = false
    } else if (filters.length > 1) {
      pushUnique(reasons, `图片使用多重编码（${filters.join(' + ')}）`)
      thisImageSafe = false
    } else if (filters.length === 1 && !['/DCTDecode', '/FlateDecode'].includes(filters[0])) {
      pushUnique(reasons, `图片编码（${filters[0]}）已原样保留`)
      thisImageSafe = false
    }

    if (dict['/DecodeParms'] !== undefined) {
      pushUnique(reasons, '图片包含 DecodeParms / predictor 参数，已原样保留')
      thisImageSafe = false
    }

    if (thisImageSafe) safeImageCount += 1
  }

  if (imageCount === 0) {
    pushUnique(reasons, '未检测到可优化的独立位图对象')
  }

  return {
    safe: reasons.length === 0 && imageCount > 0 && safeImageCount === imageCount,
    imageCount,
    safeImageCount,
    grayscaleOnly: imageCount > 0 && !hasColorImage && reasons.length === 0,
    reasons
  }
}

export interface CompressOutcomeDecision {
  shouldWrite: boolean
  targetMet: boolean | null
  notice: string
}

/** 统一决策压缩结果是否应写盘、是否达成目标以及提示文案。 */
export function evaluateCompressCandidate({
  originalBytes,
  candidateBytes,
  targetEnabled,
  targetBytes,
  reasons = []
}: {
  originalBytes: number
  candidateBytes: number | null
  targetEnabled: boolean
  targetBytes: number | null
  reasons?: string[]
}): CompressOutcomeDecision {
  const reasonSuffix = reasons.length ? `；原因：${reasons.slice(0, 3).join('、')}` : ''

  if (targetEnabled && targetBytes !== null && originalBytes <= targetBytes) {
    return {
      shouldWrite: false,
      targetMet: true,
      notice: `原文件（${formatPdfBytes(originalBytes)}）已小于或等于目标 ${formatPdfBytes(targetBytes)}，无需压缩，已保留原文件`
    }
  }

  if (candidateBytes === null || candidateBytes >= originalBytes) {
    if (targetEnabled && targetBytes !== null) {
      return {
        shouldWrite: false,
        targetMet: false,
        notice: `无法进一步缩小（原文件 ${formatPdfBytes(originalBytes)}，目标 ${formatPdfBytes(targetBytes)}），未生成更大的输出文件${reasonSuffix}`
      }
    }
    return {
      shouldWrite: false,
      targetMet: null,
      notice: `无法进一步缩小（原文件已较紧凑），未生成更大的输出文件${reasonSuffix}`
    }
  }

  if (targetEnabled && targetBytes !== null) {
    if (candidateBytes <= targetBytes) {
      return {
        shouldWrite: true,
        targetMet: true,
        notice: `已压缩至 ${formatPdfBytes(candidateBytes)}，达到目标 ${formatPdfBytes(targetBytes)}`
      }
    }
    return {
      shouldWrite: true,
      targetMet: false,
      notice: `已压缩至 ${formatPdfBytes(candidateBytes)}，未达到目标 ${formatPdfBytes(targetBytes)}${reasonSuffix}`
    }
  }

  return {
    shouldWrite: true,
    targetMet: null,
    notice: reasons.length ? `已通过结构压缩完成（${reasons.slice(0, 2).join('、')}）` : ''
  }
}
