import { open, rename, stat, unlink } from 'node:fs/promises'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_RETRY_DELAYS_MS = [40, 80, 160, 320] as const

let tempSequence = 0

export interface WriteFileAtomicOptions {
  /** 为 true 时若目标文件已存在则拒绝覆盖并清理临时文件。 */
  exclusive?: boolean
  /** 仅用于测试或诊断的错误阶段标签，默认 save-output。 */
  stage?: string
  /** 可选依赖注入（供单元测试模拟 Windows 瞬时锁、重试与清理行为）。 */
  deps?: {
    open?: typeof open
    rename?: typeof rename
    unlink?: typeof unlink
    stat?: typeof stat
    sleep?: (ms: number) => Promise<void>
    retryDelaysMs?: readonly number[]
    platform?: NodeJS.Platform
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorCodeOf(error: unknown): string {
  return typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
    ? String((error as NodeJS.ErrnoException).code)
    : ''
}

function tagStageError(error: unknown, stage: string): Error {
  const err = error instanceof Error ? error : new Error(String(error))
  const target = err as Error & { stage?: string }
  if (!target.stage) target.stage = stage
  return target
}

/**
 * 原子写：先写同目录下的短名临时文件，fsync 后再 rename 落盘。
 *
 * - 任意阶段（创建、写入、同步、关闭、改名）失败都会尝试清理本次临时文件。
 * - 在 Windows（或测试显式模拟）遇到 EPERM / EBUSY / EACCES（如 Defender 扫描、
 *   索引器或同步盘短暂占用）时做有限次短延迟重试，绝不无限重试。
 * - 传入 exclusive: true 时若目标已存在则拒绝覆盖并抛 EEXIST。
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {}
): Promise<void> {
  const stage = options.stage || 'save-output'
  const platform = options.deps?.platform ?? process.platform
  const openFn = options.deps?.open ?? open
  const renameFn = options.deps?.rename ?? rename
  const unlinkFn = options.deps?.unlink ?? unlink
  const statFn = options.deps?.stat ?? stat
  const sleepFn = options.deps?.sleep ?? defaultSleep
  const retryDelays = options.deps?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  tempSequence = (tempSequence + 1) % 1_000_000
  const temporary = `${filePath}.${process.pid.toString(36)}-${tempSequence.toString(36)}.tmp`
  let created = false

  try {
    const handle = await openFn(temporary, 'wx')
    created = true
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }

    if (options.exclusive) {
      const exists = await statFn(filePath).then(() => true).catch(() => false)
      if (exists) {
        const err = new Error('目标文件已存在，已拒绝覆盖') as NodeJS.ErrnoException & { stage?: string }
        err.code = 'EEXIST'
        err.stage = stage
        throw err
      }
    }

    const maxRetries = platform === 'win32' ? retryDelays.length : 0
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFn(temporary, filePath)
        created = false
        return
      } catch (error) {
        const code = errorCodeOf(error)
        if (attempt < maxRetries && RETRYABLE_RENAME_CODES.has(code)) {
          await sleepFn(retryDelays[attempt])
          continue
        }
        throw error
      }
    }
  } catch (error) {
    if (created) {
      await unlinkFn(temporary).catch(() => {})
    }
    throw tagStageError(error, stage)
  }
}
