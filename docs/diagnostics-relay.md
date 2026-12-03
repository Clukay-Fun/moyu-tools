# 诊断自动回传

诊断开关默认关闭，位于「设置 → 更新与关于」。开启后，应用自动发送窗口加载失败、进程异常以及 macOS 的 Adobe 发送失败。若系统接受请求但 Illustrator 没打开文件，可点「报告未打开」。网络失败时可点「导出日志」。

回传只包含应用版本、操作系统与架构、入口、阶段和预定义错误类别。完整的本地日志通过保存对话框单独导出。

## 部署接收服务

1. 准备一个启用 Issues 的私有仓库。创建 GitHub App，仅安装到这个仓库，授予 Issues 写入权限。
2. 在服务端设置 `GITHUB_APP_CLIENT_ID`、`GITHUB_INSTALLATION_ID`、`GITHUB_APP_KEY_FILE`（私钥文件路径）、`GITHUB_DIAGNOSTICS_REPO`（`owner/repo`）和 `DIAGNOSTICS_INTAKE_KEY`（至少 32 字符的随机密钥）。运行 `node scripts/diagnostics-relay.mjs`。服务默认监听 `127.0.0.1:8787`，可通过 `PORT` 修改。
3. 用 HTTPS 反向代理暴露 `POST /diagnostics`。服务 日志和代理日志均应省略授权头。
4. 构建测试包时设置 `MAIN_VITE_DIAGNOSTICS_URL` 为 HTTPS 接收地址（包含 `/diagnostics`），并将 `MAIN_VITE_DIAGNOSTICS_INTAKE_KEY` 设置成步骤 2 的接收密钥。包内只有接收密钥，可以从包里读到，只用于限量投递诊断。GitHub App 私钥和安装令牌留在服务端。接收密钥泄漏时在服务端轮换，再重新构建测试包。
5. 用测试版打开诊断开关，在没有 Adobe 的 Mac 上点一次发送。确认私有仓库出现 Issue，然后关闭开关再试，确认不会产生新 Issue。验证失败时仍可导出本地 JSON。

接收服务用 GitHub App 的短期安装令牌写 Issue，发 Issue 前检查目标仓库是否仍为私有。未配置接收地址和接收密钥的构建只提供本地诊断。
