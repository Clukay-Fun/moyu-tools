import {
  app,
  Menu,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  shell,
  utilityProcess
} from 'electron'
import { initUpdater, updateApi } from './updater'
import { getApplicationVersion } from './appVersion'
import { registerBoardHandlers } from './modules/board'
import { registerComWorkerHandlers, terminateComWorker } from './modules/comWorker'
import { registerBarcodeHandlers } from './modules/barcode'
import { recordDiagnostic, registerDiagnostics } from './modules/diagnostics'
import { registerIllustratorHandlers } from './modules/illustrator'
import { bindOwnerSessionCleanup, registerDropAndOfficeHandlers } from './modules/dropAndOffice'
import { registerPdfCompressHandlers } from './modules/pdfCompress'
import { registerDielineHandlers } from './modules/dieline'
import { registerProfileHandlers } from './modules/profile'
import { registerFormatFactoryHandlers } from './modules/formatFactory'
import { registerVideoQrHandlers } from './modules/videoQr'
import {
  closeAllScreenshotWindows,
  ensureScreenCaptureKitBinary,
  ensureScreenshotOverlay,
  initCaptureShortcutFromSettings,
  registerCaptureShortcut,
  registerScreenshotHandlers,
  terminateOcrWorker
} from './modules/screenshot'
import { handleMoyuFileProtocol, registerMoyuFileScheme } from './erp/protocol'
import { state as erpState } from './erp/appState'
import { registerErpIpc } from './erp/ipc'
import { syncPsdPluginSettings } from './erp/psdIo'
import { setErpMainWindowGetter } from './erp/window'
import { refreshPhotoshopStatus, registerPhotoshopHandlers } from './photoshop'
import type { BrowserWindowConstructorOptions, IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { messageOf } from './lib/deps'
import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

// 启动埋点（F-018 验收）：记录进程启动时刻，供 renderer 回报首帧可交互耗时。
// 用进程启动后的最早可用时刻近似"双击 EXE"起点，比 app.ready 更靠前。
const startupBootEpoch = Date.now()
let startupReported = false
function recordStartupReady() {
  if (startupReported) return
  startupReported = true
  const elapsed = Date.now() - startupBootEpoch
  recordDiagnostic('startup-ready', { elapsedMs: elapsed })
  console.log(`startup-ready: ${elapsed}ms`)
  try {
    const logPath = join(app.getPath('userData'), 'startup-log.txt')
    writeFileSync(logPath, `${new Date().toISOString()} startup-ready: ${elapsed}ms\n`, { flag: 'a' })
  } catch (error) {
    console.warn('启动日志写入失败：', messageOf(error) || error)
  }
}

ipcMain.on('startup:report-ready', () => {
  recordStartupReady()
})

// moyu-file:// 必须在 ready 之前注册为特权协议（库存 / 定制的图片与附件）
registerMoyuFileScheme()

let mainWindow: BrowserWindow | null = null
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

function assertMainWindowSender(event: IpcMainInvokeEvent | IpcMainEvent) {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('此操作只允许从主窗口发起')
  }
}

/**
 * 窗口图标。
 * 开发环境用项目内 PNG（assets/app-icon.png）；
 * Windows 打包后用随包资源的 ICO —— 任务栏与窗口标题栏取的是它。
 * macOS 的 Dock 图标由 app bundle 决定，不受此处影响。
 */
function resolveWindowIcon() {
  const candidates = app.isPackaged
    ? [
        join(process.resourcesPath, 'icon.ico'),
        join(process.resourcesPath, 'app-icon.png')
      ]
    : [
        join(__dirname, '../../build/icon.ico'),
        join(__dirname, '../../assets/app-icon.png')
      ]
  for (const candidate of candidates) {
    if (process.platform !== 'win32' && candidate.endsWith('.ico')) continue
    if (!existsSync(candidate)) continue
    const image = nativeImage.createFromPath(candidate)
    if (!image.isEmpty()) return image
  }
  return undefined
}

/** 顶栏高度与外壳顶栏 CSS 保持一致；Windows 系统按钮的覆盖层也按它对齐。 */
const TITLEBAR_HEIGHT = 44
const TITLEBAR_THEMES: Record<'light' | 'dark', { color: string; symbolColor: string }> = {
  // 顶栏透明、显露外层底色；这里是浅灰背景（--shell-bg）的值，其他背景由渲染进程按右上角颜色另传
  light: { color: '#EFF0F5', symbolColor: '#252734' },
  dark: { color: '#0B1018', symbolColor: '#EDF3FB' }
}

/** 无边框标题栏按平台取值：macOS 留红黄绿，Windows 用 overlay 让系统按钮落在右上。 */
function platformTitleBarOptions(): BrowserWindowConstructorOptions {
  if (process.platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 15 }
    }
  }
  if (process.platform === 'win32') {
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: { ...TITLEBAR_THEMES.light, height: TITLEBAR_HEIGHT }
    }
  }
  return {}
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 960,
    minHeight: 640,
    show: false,
    icon: resolveWindowIcon(),
    ...platformTitleBarOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow = win

  // 主窗口只允许加载本地应用页面；新窗口请求统一拒绝，外部链接必须经过
  // app:open-external 的固定白名单，避免将任意网页带入带有桥接 API 的上下文。
  win.webContents.on('will-navigate', (event, url) => {
    let allowed = url.startsWith('file://')
    if (process.env.ELECTRON_RENDERER_URL) {
      try {
        allowed = new URL(url).origin === new URL(process.env.ELECTRON_RENDERER_URL).origin
      } catch {
        allowed = false
      }
    }
    if (!allowed) event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (ALLOWED_EXTERNAL_URLS.has(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 窗口从最小化/隐藏恢复后通知渲染端重新激活画布（F-15）。
  // ⚠ 'restore' 与 'show' 都要接：最小化恢复走 restore，
  //   而截图流程用的是 hide/show，走的是 show，两条路都会让
  //   keyup / mouse:up 这类"结束事件"丢失。
  const revive = () => {
    if (win.isDestroyed()) return
    win.webContents.send('window:revive')
  }
  win.on('restore', revive)
  win.on('show', revive)
  win.on('focus', revive)

  win.once('ready-to-show', () => {
    win.show()
  })

  // 全屏时 macOS 红黄绿 / Windows 三键都会隐藏，渲染层要把顶栏左侧的让位收掉。
  const sendFullscreen = (fullscreen: boolean) => {
    if (win.isDestroyed()) return
    win.webContents.send('window:fullscreen', fullscreen)
  }
  win.on('enter-full-screen', () => sendFullscreen(true))
  win.on('leave-full-screen', () => sendFullscreen(false))

  // 未保存的汇总画布：关闭前确认，三选项与新建/打开完全一致（规格 7.2）。
  //
  // 必须异步：选「保存」时要把保存交给 renderer 执行（打包、写盘、
  // 可能弹系统保存对话框），**保存成功才退出**。保存失败或用户在保存
  // 对话框里取消时留在原地——否则等于"点了保存却把改动丢了"。
  // forceClose 标记避免 destroy 后再次触发本处理器造成递归。
  let forceClose = false
  let closing = false
  win.on('close', (event) => {
    if (forceClose || !boardHasUnsavedChanges) return
    event.preventDefault()
    if (closing) return // 已在处理中，忽略重复的关闭请求
    closing = true

    ;(async () => {
      try {
        const choice = await dialog.showMessageBox(win, {
          type: 'warning',
          buttons: ['保存并退出', '不保存并退出', '取消'],
          defaultId: 0,
          cancelId: 2,
          title: '有未保存的画布',
          message: '汇总画布有未保存的改动',
          detail: '选择「保存并退出」会先保存当前工程；保存失败时不会退出。'
        })
        if (choice.response === 2) return // 取消：什么都不做

        if (choice.response === 0) {
          const saved = await requestRendererSave()
          if (!saved) return // 保存失败或用户取消了保存对话框：留在原地
        }
        forceClose = true
        boardHasUnsavedChanges = false
        win.destroy()
      } finally {
        closing = false
      }
    })()
  })
  win.on('closed', () => {
    mainWindow = null
    closeAllScreenshotWindows()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

ipcMain.handle('ping', () => 'pong')
ipcMain.handle('app:info', (event) => {
  assertMainWindowSender(event)
  return { version: getApplicationVersion() }
})

/**
 * 深浅主题切换、换背景时同步 Windows 系统窗口按钮的底色。
 * 只接受主窗口；主题只认 light | dark，颜色只认 #rrggbb；其他平台没有 overlay，直接确认即可。
 */
ipcMain.handle('window:set-titlebar-theme', (event, value) => {
  assertMainWindowSender(event)
  // 兼容旧调用：直接传 'light' | 'dark'；新调用传 { theme, color }，color 是背景在右上角的颜色
  const { theme, color } = typeof value === 'string' ? { theme: value } : (value || {})
  if (theme !== 'light' && theme !== 'dark') throw new Error('不支持的主题')
  if (color !== undefined && !/^#[0-9a-f]{6}$/i.test(String(color))) throw new Error('不支持的颜色')
  if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitleBarOverlay({
      ...TITLEBAR_THEMES[theme as 'light' | 'dark'],
      ...(color ? { color } : {}),
      height: TITLEBAR_HEIGHT
    })
  }
  return { status: 'ok', theme }
})

// ── 检查更新（GitHub Releases）──
ipcMain.handle('update:get-state', (event) => {
  assertMainWindowSender(event)
  return updateApi.getState()
})
ipcMain.handle('update:get-settings', (event) => {
  assertMainWindowSender(event)
  return updateApi.getSettings()
})
ipcMain.handle('update:set-auto-check', (event, enabled) => {
  assertMainWindowSender(event)
  return updateApi.setAutoCheck(enabled)
})
ipcMain.handle('update:check', (event) => {
  assertMainWindowSender(event)
  return updateApi.check()
})
ipcMain.handle('update:download', (event) => {
  assertMainWindowSender(event)
  return updateApi.download()
})
ipcMain.handle('update:install', (event) => {
  assertMainWindowSender(event)
  return updateApi.install()
})
ipcMain.handle('update:skip-version', (event, version) => {
  assertMainWindowSender(event)
  return updateApi.skipVersion(version)
})
ipcMain.handle('update:dismiss-just-updated', (event) => {
  assertMainWindowSender(event)
  return updateApi.dismissJustUpdated()
})
ipcMain.handle('update:open-releases', (event) => {
  assertMainWindowSender(event)
  return updateApi.openReleases()
})

const ALLOWED_EXTERNAL_URLS = new Set([
  'https://github.com/Clukay-Fun/moyu-tools',
  'https://github.com/Clukay-Fun/moyu-tools/issues'
])

ipcMain.handle('app:open-external', async (event, value) => {
  assertMainWindowSender(event)
  const url = String(value || '')
  if (!ALLOWED_EXTERNAL_URLS.has(url)) throw new Error('不允许打开此链接')
  await shell.openExternal(url)
  return { status: 'opened' }
})

// ── 汇总画布项目文件 .moyuboard（F-009 S5）────────────────────
// 文件 IPC（board:save / board:open / recovery:*）已拆到 ./modules/board.ts；
// 这里只留下跟 mainWindow 生命周期强耦合的"未保存改动"关闭握手。
registerBoardHandlers({ ipcMain, dialog, BrowserWindow, app, assertMainWindowSender })

// 格式工厂 IPC（format:*）已拆到 ./modules/formatFactory.ts。
registerFormatFactoryHandlers({ ipcMain, dialog, BrowserWindow, app, assertMainWindowSender })

// 视频转二维码的封面预览（qr:fetch-cover）：读网页 og:image 或用 ffmpeg 截一帧，重新编码后以 data: 返回。
registerVideoQrHandlers({ ipcMain, app, assertMainWindowSender })

// 刀模发送到 Illustrator（dieline:*）：渲染层给 SVG，主进程交给 COM worker 打开。
registerDielineHandlers({ ipcMain, assertMainWindowSender, app, utilityProcess })

// 个人头像（profile:*）：系统选图、256px PNG 落盘，经 moyu-file://avatar/ 读取。
registerProfileHandlers({ ipcMain, dialog, BrowserWindow, app, assertMainWindowSender })

// Office/Adobe COM 联动的公共基础设施（com:probe / com:show-result）已拆到 ./modules/comWorker.ts。
registerComWorkerHandlers({ ipcMain, shell, app, utilityProcess, assertMainWindowSender })

// 条码/图片文件保存 IPC（barcode:* / image:save-file）已拆到 ./modules/barcode.ts。
registerBarcodeHandlers({ ipcMain, dialog, BrowserWindow, clipboard, app, utilityProcess, assertMainWindowSender })
registerDiagnostics({ ipcMain, dialog, BrowserWindow, app, assertMainWindowSender })

// 公共 Photoshop 服务（photoshop:*）：条码与「定制」共用，启动后后台检测一次。
registerPhotoshopHandlers(assertMainWindowSender)

// 库存 / 定制（erp:*，原 ajuan-erp）：只服务主窗口，数据在 userData/erp。
setErpMainWindowGetter(() => mainWindow)
registerErpIpc()

// Illustrator 批处理 IPC（illustrator:*）已拆到 ./modules/illustrator.ts。
registerIllustratorHandlers({
  ipcMain, dialog, BrowserWindow, app, utilityProcess, assertMainWindowSender, bindOwnerSessionCleanup
})

// 统一拖入扫描 + Office 转 PDF + PDF 输出位置管理已拆到 ./modules/dropAndOffice.ts。
registerDropAndOfficeHandlers({ ipcMain, dialog, BrowserWindow, shell, app, utilityProcess, assertMainWindowSender })

// PDF 压缩（pdf-compress:*）：输入会话、取消令牌、sharp 安全图像优化与阶段诊断。
// 输出目录会话、防覆盖原子写盘与打开目录统一复用 dropAndOffice.ts 的 pdf:* IPC。
registerPdfCompressHandlers({ app, ipcMain, dialog, BrowserWindow, assertMainWindowSender, bindOwnerSessionCleanup })

// 区域截图（含 macOS 原生抓屏、覆盖层、钉图、OCR）+ 全局截图快捷键
// 已拆到 ./modules/screenshot.ts。
registerScreenshotHandlers({
  ipcMain,
  dialog,
  BrowserWindow,
  clipboard,
  nativeImage,
  desktopCapturer,
  screen,
  globalShortcut,
  app,
  require,
  __dirname,
  assertMainWindowSender,
  getMainWindow: () => mainWindow
})

/**
 * 汇总画布是否有未保存改动。
 * 由 renderer 上报——关闭确认必须在主进程做：renderer 的 beforeunload 是同步的，
 * 无法在其中等待对话框，也拦不住"退出应用"这条路径。
 */
let boardHasUnsavedChanges = false

/** 关闭流程里等待 renderer 保存结果的握手表。 */
const pendingCloseSaves = new Map<number, (ok: unknown) => void>()
let closeSaveSeq = 0

/**
 * 请 renderer 执行一次保存，等待其结果。
 * @returns {Promise<boolean>} 是否真的保存成功
 *
 * 超时兜底：renderer 卡死时不能让窗口永远关不掉，
 * 但超时按**失败**处理——宁可让用户再点一次，也不能悄悄丢改动。
 */
function requestRendererSave(timeoutMs = 120000): Promise<boolean> {
  const target = mainWindow?.webContents
  if (!target || target.isDestroyed()) return Promise.resolve(false)
  const id = ++closeSaveSeq
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingCloseSaves.delete(id)
      resolve(false)
    }, timeoutMs)
    pendingCloseSaves.set(id, (ok: unknown) => {
      clearTimeout(timer)
      pendingCloseSaves.delete(id)
      resolve(Boolean(ok))
    })
    target.send('board:request-save', id)
  })
}

ipcMain.on('board:save-result', (event, id, ok) => {
  if (event.sender !== mainWindow?.webContents) return
  pendingCloseSaves.get(id)?.(ok)
})

ipcMain.on('board:dirty', (event, dirty) => {
  if (event.sender !== mainWindow?.webContents) return
  boardHasUnsavedChanges = Boolean(dirty)
})

if (hasSingleInstanceLock) app.whenReady().then(() => {
  // 隐藏 Electron 默认原生菜单栏（File/Edit/...），应用使用自身渲染层界面。
  Menu.setApplicationMenu(null)
  try {
    erpState.open()
  } catch (error) {
    // 库存库打不开不影响其他工具；库存 / 定制的请求会各自报错
    console.error('库存数据库打开失败：', messageOf(error) || error)
  }
  handleMoyuFileProtocol()
  // 只检测、不启动 Photoshop；结果通过 photoshop:status 广播
  void refreshPhotoshopStatus().then(() => {
    try {
      syncPsdPluginSettings()
    } catch (error) {
      console.warn('Photoshop 插件目录设置写入失败：', messageOf(error) || error)
    }
  })
  // macOS 首次截图若在点击后才编译 ScreenCaptureKit 侧车，会额外等待约一秒。
  // 启动后后台预热；失败时 promise 会自行复位，真正截图仍会重试并给出明确错误。
  if (process.platform === 'darwin') {
    void ensureScreenCaptureKitBinary({ app, __dirname }).catch((error) => {
      console.warn('ScreenCaptureKit 侧车预热失败：', error?.message || error)
    })
  }
  // BrowserWindow.icon 不控制 macOS Dock；开发模式显式使用项目图标，
  // 方便本机预览与 Windows 打包后的品牌视觉保持一致。
  if (process.platform === 'darwin') {
    const dockIcon = resolveWindowIcon()
    if (dockIcon && !dockIcon.isEmpty()) app.dock?.setIcon(dockIcon)
  }
  createWindow()
  // 传取值函数：macOS 关窗后重建主窗口时，更新状态和任务栏进度跟着新窗口走
  initUpdater(() => mainWindow)
  // 预先加载隐藏的截图壳。后续点击只更新屏幕数据，不再创建窗口或重跑页面初始化。
  void ensureScreenshotOverlay({ BrowserWindow, __dirname }, screen.getPrimaryDisplay()).catch((error) => {
    console.warn('截图覆盖层预加载失败：', error?.message || error)
  })
  // 启动时按用户设置注册；没配过就是默认组合（F-16）
  initCaptureShortcutFromSettings(app)
  registerCaptureShortcut({ app, globalShortcut, getMainWindow: () => mainWindow })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// 退出时释放全局快捷键。will-quit 比 before-quit 更靠后，
// 是 Electron 文档指定的注销时机。
app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  erpState.close()
})

app.on('before-quit', () => {
  terminateOcrWorker()
  terminateComWorker()
})
