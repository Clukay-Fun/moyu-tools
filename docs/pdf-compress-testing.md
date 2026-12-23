# PDF 压缩测试与验收说明

## 1. 测试文件位置与不入库原因

根据仓库规范，`AGENTS.md` 第 9 条与 [`development.md`](development.md) 明确规定测试代码不随产品源码提交，[`.gitignore`](../.gitignore) 已忽略 `tests/` 与 `scope/`。因此本功能测试保留在本地 `tests/` 目录，不强制提交至 Git：

- `tests/pdf/vitest.config.ts`：PDF 压缩 Vitest 独立配置（不修改既有 `tests/erp/vitest.config.ts`）。
- `tests/pdf/pdfCompress.test.ts`：共享纯函数与主进程安全写入、`sharp` 过滤逻辑单元测试。
- `tests/verify-pdf-compress.mjs`：真实 Electron 端到端测试（涵盖 `qpdf-run` WASM、`sharp`、`pdfjs-dist` 与主进程 IPC）。

## 2. 夹具生成方式（无私有路径与用户素材）

所有测试夹具均在运行时通过 `node:os` 的 `tmpdir()` 与 `mkdtemp()` 动态生成，结束后自动 `rm(..., { recursive: true, force: true })` 清理，不包含任何绝对路径、私有路径或用户私有 PDF：

- **普通紧凑文字 PDF**：`pdf-lib` 生成 4 页含可搜索文字文档并启用 `useObjectStreams: true`。
- **未压缩文本 PDF**：`pdf-lib` 生成 20 页重复文本内容流并禁用 `useObjectStreams`。
- **损坏 PDF**：写入截断无效的 `%PDF-1.7` 头部与非法 xref 字节。
- **AES-256 加密 PDF**：端到端测试通过应用内「加密 PDF」功能（`qpdf-run`）动态生成口令保护文档。
- **纯扫描大图 PDF（> 10 MB）**：`node:crypto` `randomBytes` + `sharp` 编码 3 页 `1600×1200` 高质量 JPEG 合成约 14.9 MB 纯图像 PDF。
- **混合文字 + 图片 PDF**：同一页面内嵌 `1000×800` 高质量 JPEG 与可搜索文字 `SEARCHABLE_TEXT_MUST_SURVIVE`。
- **取消任务夹具**：12 页 `1200×900` JPEG 合成多页 PDF。
- **透明通道图片**：`sharp` 动态生成带 `alpha: 0.4` 的 PNG，校验跳过有损重编码。

## 3. 覆盖矩阵

| 验收项 | 覆盖脚本 |
| :--- | :--- |
| 添加、移除、批量设置与单行等级切换 | `tests/verify-pdf-compress.mjs` |
| 单文件压缩（低 / 中 / 高三档）与页数校验 | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 批量压缩（混合成功 / 跳过 / 损坏 / 加密） | `tests/verify-pdf-compress.mjs` |
| 加密 PDF 与损坏 PDF 失败且不写盘 | `tests/verify-pdf-compress.mjs` |
| 输出文件名冲突自动递增 `-2` / `-3`（含超长 `-compressed` 文件名） | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 小文件不生成更大的输出文件 | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 原文件不会被覆盖或修改（SHA-256 前后比对） | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 目标 `10 MB` 模式成功达标并保留全部页数 | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 目标大小无法达到时的提示与可搜索文字保留 | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 取消任务（Worker 中止、状态收敛、主进程不写盘） | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 打开输出目录与定位单文件 IPC（`shell.openPath` / `shell.showItemInFolder`） | `tests/verify-pdf-compress.mjs` |
| `qpdf --json=2` 元数据安全预检与 `sharp` 透明像素跳过 | `tests/pdf/pdfCompress.test.ts` |
| `qpdf` 错误分类与诊断文本脱敏 | `tests/pdf/pdfCompress.test.ts` |
| `writeFileAtomic` Windows `EPERM`/`EBUSY`/`EACCES` 短重试、失败清理 `.tmp` 与 `exclusive` 防覆盖 | `tests/pdf/pdfCompress.test.ts` |
| Windows 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`）、长文件名保留扩展名与中文/空格路径 | `tests/pdf/pdfCompress.test.ts`、`tests/verify-pdf-compress.mjs` |
| 已移除平行输出 IPC（统一复用 `pdf:choose-output` / `pdf:release-output` / `pdf:save-file` / `pdf:show-item`） | `tests/verify-pdf-compress.mjs` |
| `beginTask` 与 `save-output` 异常后按钮与取消态恢复、`finishTask` 缺失 `taskId` 安全返回 | `tests/verify-pdf-compress.mjs` |
| 拖拽目录扫描 IPC（`addDroppedPdfCompressPaths`） | `tests/verify-pdf-compress.mjs` |

## 4. 完整运行命令

先执行静态检查与构建：

```bash
npm run typecheck
npm run build
npm run lint:css
git diff --check
```

再运行单元测试、端到端测试与回归脚本：

```bash
npx vitest run -c tests/pdf/vitest.config.ts
npx electron tests/verify-pdf-compress.mjs
node tests/verify-pdf-cancel.mjs
node tests/verify-output-collision.mjs
node tests/verify-module-smoke.mjs
npx electron tests/m3-pdf-lite-smoke.mjs
npx electron tests/m7-pdf-deep-smoke.mjs
npx electron tests/m7b-pdf-encryption-smoke.mjs
```

`tests/verify-file-drop.mjs` 仅覆盖 Illustrator / 格式工厂 / 画布拖入且依赖历史 `/tmp` 路径与预启动调试端口 `9430`；PDF 压缩拖拽扫描 IPC 已由 `tests/verify-pdf-compress.mjs` 独立覆盖。

## 5. Windows 打包静态核查与待实机验证项

### 已完成的静态检查
- `package.json` 的 `build.asarUnpack` 已包含 `node_modules/sharp/**/*` 与 `node_modules/@img/**/*`；`build.files` 已包含 `out/**/*`。
- `out/renderer/assets/` 构建产物已包含 `qpdf-*.wasm`、`qpdf-*.js`、`worker-*.js` 与 `pdf.worker.min-*.mjs`，均通过 `new URL(..., import.meta.url)` 相对解析。
- 输出目录会话、冲突递增、保留设备名、路径长度预算、原子写盘（Windows `EPERM`/`EBUSY`/`EACCES` 有限重试 + 失败清理 `.tmp`）与打开目录全部收口复用 `src/main/modules/dropAndOffice.ts`、`src/main/lib/outputPath.ts` 与 `src/main/lib/atomicWrite.ts`。
- 诊断日志统一走 `src/main/modules/diagnostics.ts`，记录阶段（`read-input` / `qpdf-init` / `qpdf-exec` / `inspect-images` / `sharp-optimize` / `pdf-validate` / `save-output` / `show-output`）、平台、架构、`packaged` 状态、字节数与脱敏错误摘要。
- `pdf:show-item` 统一调用跨平台 Electron API `shell.openPath`（校验 `isDirectory()`）与 `shell.showItemInFolder`。

### 未在 Windows x64 实机验证
- 当前开发环境为 macOS，`node_modules/@img/` 仅存在 `sharp-darwin-arm64` / `sharp-libvips-darwin-arm64` / `sharp-wasm32`，未安装 `@img/sharp-win32-x64` 与 `@img/sharp-libvips-win32-x64`，且缺少 `build/ffmpeg/` 目录。
- Windows x64 下 `npm run build:win:nsis` / `npm run build:win:portable` 打包与产物 SHA-256 核对。
- 安装包 / Portable 包运行态中 `sharp.node`、`libvips` DLL、`qpdf.wasm`、`pdf.worker.min-*.mjs` 的实际加载表现。
- Windows 文件管理器（`explorer.exe`）下 `shell.openPath` / `shell.showItemInFolder`、NTFS 瞬时占用锁及中文/空格/长路径实测。
