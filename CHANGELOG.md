# 变更记录

## 2.3.8 — 2026-12-25

### [2026-12-25 13:15:00] fix: 修复内存占用持续增长且点击清理无法清除问题（两级内存回收 + 深度重建工作台）

- 根因：
  - 原 `src/main/memory.js` 仅清理磁盘 HTTP/字节码/DNS 缓存，未清理渲染进程 Blink 内存图片缓存（`webFrame.clearCache()`），也未触发 V8 GC 或 Chromium 临界内存压力通知，后台自动守护甚至跳过 HTTP 缓存，导致点击清理或自动清理后内存数值几乎不动；
  - 远端 Clink 客服 SPA 长时间运行后在渲染进程累积强引用对象，单靠常规 GC 无法回收，此前缺少保留登录态销毁重建 `WebContentsView` 的通道；
  - `src/main/session-setup.js` 的预检跟踪表与 `src/site-preload.js` 的图片提示集合存在长期运行防残留改进空间。
- 变更：
  1. **一级无感深度回收**：升级 `src/main/memory.js`、`src/preload.js`、`src/site-preload.js`，清理渲染层 `webFrame.clearCache()`、在未占用调试器时执行 CDP `HeapProfiler.collectGarbage` 与 `Memory.simulatePressureNotification({ level: 'critical' })`（带 3s 超时）、主进程隔离 VM V8 GC，并等待 400ms 释放落盘后再采样；自动守护升级为 10 分钟/420 MB 触发真实内存级回收；
  2. **二级深度释放（重建工作台进程且保留登录态）**：`src/main/view.js` 新增 `recycleSiteView()` 彻底销毁旧 `WebContentsView` 并重建新视图；手动常规清理后若仍 `>= 520 MB` 且释放不足 30 MB，提示 10 秒内再次点击内存胶囊即可重建工作台彻底释放，同时在设置与托盘菜单提供直达入口；
  3. **防残留与统计明细**：加固 `session-setup.js`（`onCompleted` + 容量/超时驱逐）与 `site-preload.js`（`try/finally` 清空 `pending`），内存统计补齐 `otherMB` 分项展示；
  4. 新增 `tests/memory.test.mjs` 5 组单元测试并完成真实 Electron 45 端到端回收实测。
- 验证：`npm run check`（63/63）、`npm test`（25/25）、Electron 45 端到端实测（443MB → 405MB → 243MB）、Ed25519 签名热更新补丁构建与验签。

---

## 2.3.7 — 2026-12-16

### [2026-12-16 18:50:00] fix: 修复 Ctrl+V 粘贴 50MB+ 大文件竞态降级走 chat_media 报 502 Bad Gateway 问题

- 根因（由 `livechat-bj.clink.cn` 在线客服子应用前端源码与 F12 报错实证）：
  - Clink 切换会话时默认将 `uploadFile.options` 初始化为服务端中转接口 `POST /api/livechat/chat_media`（50MB+ 文件触发网关 502 且无 CORS 头）；
  - 手动拖拽上传会显式 `await initNewFile()` 等 `GET /api/media/upload-url` 返回阿里云 OSS 预签名地址后再 `PUT` 直传；
  - 此前 `Ctrl+V` 触发 `#tinetFileLoader` 预热点击后仅固定等待 220ms 即派发 `change`，当 `upload-url` 响应超过 220ms 时，上传在 OSS 凭证就绪前启动并降级走 `chat_media` 触发 502。
- 变更：
  1. `src/inject/paste-files-hook.js` 新增 `primeFileInputAndWait(input, onReady)`：仅在预热 `click` 同步派发窗口临时捕获 `/api/media/upload-url` 的 `XMLHttpRequest`（按 `prototype` 去重并在 `finally` 中逆序立即恢复），等待该 XHR `loadend`（+ 30ms 缓冲，最长 4 秒兜底超时）后再派发 `change` 触发 OSS 直传；
  2. `tests/features.test.mjs` 新增回归单测，覆盖慢速 `upload-url` 等待逻辑与 `XMLHttpRequest.prototype.open` 恢复校验；
  3. 同步合入 `v2.3.3~v2.3.6` 线上热更新源码改动（工作台网络诊断、慢预检连接隔离、窗口还原修复等），避免版本回退。
- 验证：`npm run check`、`npm test`、Ed25519 签名热更新补丁构建与验签。

---

## 2.3.2 — 2026-12-02

### [2026-12-02 22:26:00] feat: 图片另存为默认文件名统一使用时间格式命名（YYYY-MM-DD_HH-mm-ss）

- 变更：
  1. `src/main/image-fetch.js` 将 `stamp()` 升级为 Windows 文件名安全的补零时间格式 `YYYY-MM-DD_HH-mm-ss`（例如 `2026-12-02_22-22-21`），`guessFileName()` 统一生成 `<时间>.<真实扩展名>`，优先依据响应 MIME 推断扩展名并在 MIME 缺失时回退 URL 后缀；
  2. `src/main/context-menu.js` 与 `src/main/image-save.js` 不再预先截取 URL 原文件名，确保右键「图片另存为…」在获取真实图片类型后弹出以当前时间命名的默认文件名；
  3. `tests/features.test.mjs` 新增默认时间命名格式、扩展名推断与 Windows 非法字符防回归单元测试。
- 文件：`src/main/image-fetch.js`、`src/main/image-save.js`、`src/main/context-menu.js`、`tests/features.test.mjs`、`package.json`、`src/index.html`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Ed25519 签名热补丁构建验签。

---

## 2.3.1 — 2026-11-30

### [2026-11-30 17:26:00] fix: 修复 Electron 45 下图片右键另存为报 net::ERR_BLOCKED_BY_CLIENT 失败问题

- 根因：
  - Electron 45 底层 Chromium `URLLoader` 禁止在 `session.fetch(url, { headers })` 中手动传入 `Referer` 请求头，此前 `src/main/image-fetch.js` 主动设置 `headers.Referer` 导致所有 `http(s)` 图片另存为均被直接拦截并抛出 `net::ERR_BLOCKED_BY_CLIENT`。
- 变更：
  1. `src/main/image-fetch.js` 移除 `session.fromPartition(PARTITION).fetch` 中的手动 `Referer` 请求头并显式启用 `credentials: 'include'`，完整保留工作台会话 Cookie 与 302 重定向能力；
  2. 若个别外链图片因严格防盗链返回 HTTP 403，自动回退使用 Node 原生 `fetch` 携带 `Referer` 重试获取原图；
  3. `tests/features.test.mjs` 新增防回归校验，确保 `session.fetch` 不再传入禁用 `Referer` 头。
- 文件：`src/main/image-fetch.js`、`tests/features.test.mjs`、`package.json`、`src/index.html`、`CHANGELOG.md`
- 验证：本机 Electron 45.2.3 实测验证、`npm run check`、`npm test`、Ed25519 签名热补丁构建验签。

---

## 2.3.0 — 2026-11-30

### [2026-11-30 16:25:00] release: 定版 v2.3.0 正式版，移除任务栏图标与粘贴链路两个临时调试日志模块

- 变更：
  1. **移除图标调试日志（`icon-diag`）**：删除 `src/main/icon-diag.js`，移除启动自动采集快照、托盘与设置菜单「查看图标诊断日志」入口及相关 IPC/事件埋点，完整保留 Windows 多尺寸 DPI 图标加载、`com.local.techchat` AppUserModelId 与快捷方式图标迁移能力；
  2. **移除粘贴调试日志（`paste-diag`）**：删除 `src/main/paste-diag.js`，移除 `Ctrl+V` 剪贴板快照观测、`site:paste-diag`/`__cwPasteDiag` 通道、页面 DOM 审计埋点、托盘与设置菜单「查看粘贴诊断日志」入口，完整保留非图片文件捕获阶段接管、内存固化、200MB 大文件支持与 `#tinetFileLoader` 静默 `click` 预热防 OSS 405 修复；
  3. **定版 v2.3.0 并发布全量包与热更新包**：同步发布 Windows 安装版（`KefuOnline-2.3.0-Setup-x64.exe`）、便携版（`KefuOnline-2.3.0-Portable-x64.exe`）及 Ed25519 签名热更新补丁（`hot-patch-2.3.0.json.gz`）。
- 文件：`package.json`、`src/index.html`、`src/preload.js`、`src/site-preload.js`、`src/renderer/settings.js`、`src/inject/paste-files-hook.js`、`src/main/window-icon.js`、`src/main/window.js`、`src/main/shortcut.js`、`src/main/clipboard-files.js`、`src/main/view-events.js`、`src/main/ipc.js`、`src/main/tray-menu.js`、`CHANGELOG.md`（删除 `src/main/icon-diag.js`、`src/main/paste-diag.js`）
- 验证：`npm run check`、`npm test`、全量安装包（Setup + Portable）构建及 Ed25519 签名热补丁构建验签。

---

## 2.2.11 — 2026-11-30

### [2026-11-30 15:56:00] fix: 粘贴写入文件上传框前静默触发按钮 click 预热 upload-url，彻底修复 OSS 405 偶发上传失败

- 根因（由 `F12` Console/Network 实机截图证实）：
  - 手动点击文件夹按钮上传时，Clink 会先在按钮 `click` 阶段请求 `https://chat-ws-bj.clink.cn/api/media/upload-url` 预热上传凭证，再在 `change` 时以 `PUT` 正常上传 OSS；
  - 此前 `Ctrl+V` 直接跳过 `click` 派发 `change`，导致部分情况下上传凭证未初始化/过期，站点发错为 `POST` 并被阿里云 OSS 返回 `405 (Method Not Allowed)`。
- 变更：
  - `src/inject/paste-files-hook.js` 新增 `primeFileInputClick(input)`：写入文件前先向 `#tinetFileLoader` 派发冒泡 `click`（捕获阶段 `preventDefault()` 阻止弹出系统文件选择框并防重入死循环），激活站点 `.feature-btn` 的 `upload-url` 预热回调，220ms 后再写入文件并派发 `change`。
- 文件：`src/inject/paste-files-hook.js`、`package.json`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Ed25519 签名热补丁构建验签。

---

## 2.2.10 — 2026-11-30

### [2026-11-30 14:15:00] fix: 固化粘贴文件内存副本避免 NAS/大文件偶发上传失败，并放宽单文件上限至 200MB

- 变更：
  1. **粘贴文件内存固化**：`src/inject/paste-files-hook.js` 对 ≤ 80MB 的粘贴文件先通过 `file.arrayBuffer()` 克隆为独立不可变内存 `File` 后再写入 `#tinetFileLoader`，避免局域网 NAS 路径或连续复制切换剪贴板时句柄失效导致偶发上传失败；
  2. **精简事件派发**：写入 `<input type="file">` 仅派发标准 `change` 事件，消除冗余 `input` 事件干扰；
  3. **放宽大文件上限**：原生 `Ctrl+V` 单文件上限由 50MB 提升至 200MB（单次总计 300MB），支持直接粘贴大型安装包。
- 文件：`src/inject/paste-files-hook.js`、`package.json`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Ed25519 签名热补丁构建验签。

---

## 2.2.9 — 2026-11-30

### [2026-11-30 13:48:00] fix: 调整文件粘贴优先级为优先写入页面 `<input type="file">`，避免被 #editArea 空 drop.preventDefault 拦截

- 根因（由 `v2.2.8` 实机日志 `native-drop-try` 定位）：
  - `#editArea` 对合成 `drop` 调用了 `preventDefault()`（仅阻止浏览器导航，未执行文件上传），导致 `v2.2.8` 在 Strategy 1 提前返回、从未执行 `<input type="file">` 匹配写入。
- 变更：
  1. `src/inject/paste-files-hook.js` 将文件分发优先级调整为 **先匹配写入页面文件上传 `<input type="file">`**（支持严格 `accept` 优先 + 聊天区非图片专用框宽松回退，并完整记录 `inputs-census` 与 `assign-batch`），仅当页面无 `<input type="file">` 时才回退 `drop`；
  2. 新增对真实鼠标拖拽（`e.isTrusted`）的只读观测日志 `real-os-drop`，记录站点真实拖拽上传命中的 DOM 元素。
- 文件：`src/inject/paste-files-hook.js`、`package.json`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Ed25519 签名热补丁构建验签。

---

## 2.2.8 — 2026-11-30

### [2026-11-30 13:39:00] fix: 修复 Word/exe/bat 等非图片文件 Ctrl+V 被站点 #editArea stopPropagation 吞掉无法粘贴的问题

- 根因（由 `v2.2.7` 实机 `paste-diag.log` 精准定位）：
  - `agent-bj.clink.cn` 聊天输入框 `<pre id="editArea" class="edit-area">` 的 `paste` 监听器在目标阶段调用了 `e.stopPropagation()` 且仅处理图片，导致此前挂在冒泡阶段的本地文件接管逻辑一次都未触发；而站点本身原生支持拖拽 `drop` 上传任意文件。
- 变更：
  1. **捕获阶段精准接管非图片文件**：`src/inject/paste-files-hook.js` 将非图片本地文件接管前移至 `paste` 捕获阶段（`true`），在 `#editArea` 调用 `stopPropagation()` 前拦截并交由我们分发；纯文本与纯图片（截图）依然 100% 放行不干扰；
  2. **优先触发站点原生拖拽 `drop` 上传**：接管后优先向当前编辑区（`#editArea`）派发携带原生 `File` 的 `dragenter`/`dragover`/`drop` 冒泡事件，直接复用站点原生文件上传通道（兼容 `.docx`/`.pdf`/`.exe`/`.bat`/`.ini`/`.log` 等全类型与当前激活会话）；若站点未消费 `drop`，则自动回退匹配页面 `<input type="file">`。
- 文件：`src/inject/paste-files-hook.js`、`package.json`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Electron 45.2.3 合成 `DragEvent('drop')` 实测通过、Ed25519 签名热补丁构建验签。

---

## 2.2.7 — 2026-11-30

### [2026-11-30 13:33:00] feat: 新增文件粘贴全链路诊断日志（捕获 exe/Word 等文件无法粘贴的完整现场）

- 变更：
  1. **新增粘贴诊断日志模块**（`src/main/paste-diag.js`）：自动滚动记录至 `%APPDATA%\clink-wechat\paste-diag.log`（上限 200KB，绝不记录文本内容与密码），设置弹窗与托盘菜单均新增「查看粘贴诊断日志」一键定位文件；
  2. **主进程只观察不拦截**：`src/main/view-events.js` 与 `src/main/clipboard-files.js` 在 `Ctrl+V` 与右键「粘贴文件」时异步记录剪贴板原始 `itemTypes` 与解析出的本地文件路径，绝不阻止原生粘贴；
  3. **页面全链路埋点**：`src/inject/paste-files-hook.js` 通过受信任帧单向通道 `site:paste-diag` 记录 `paste` 捕获/冒泡阶段 `clipboardData.types/items/files`、站点是否提前调用 `defaultPrevented`、页面及 iframe 内所有 `<input type="file">` 的 `accept`/位置/评分/跳过原因，以及聊天工具栏文件/图片按钮特征。
- 文件：`src/main/paste-diag.js`、`src/main/clipboard-files.js`、`src/main/view-events.js`、`src/inject/paste-files-hook.js`、`src/site-preload.js`、`src/main/ipc.js`、`src/preload.js`、`src/main/tray-menu.js`、`src/index.html`、`src/renderer/settings.js`、`package.json`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Ed25519 签名热补丁构建验签。

---

## 2.2.6 — 2026-11-30

### [2026-11-30 13:12:00] fix: 更换全新 AppUserModelId（com.local.techchat）彻底绕过 Windows 11 任务栏旧 ID 图标缓存

- 变更：
  1. **更换全新 `AppUserModelId`**：将 `src/main/config.js` 的 `APP_ID` 与 `package.json` 的 `build.appId` 切换为全新 `com.local.techchat`（保留 `name: "clink-wechat"` 确保 `%APPDATA%\clink-wechat` 本地数据与 DPAPI 加密账号无缝保留），使 Windows 11 任务栏彻底抛弃旧 ID `com.local.clinkwechat` 的损坏图标缓存并重新建立索引；
  2. **兼容迁移旧 ID 快捷方式并直接使用 EXE 内嵌图标**：`src/main/shortcut.js` 通过 `LEGACY_APP_IDS` 识别并更新旧 `com.local.clinkwechat` 快捷方式为 `com.local.techchat`，且对已打包的 `技术chat.exe` 直接复用其内嵌图标，不再将公共桌面/开始菜单快捷方式指向 `%APPDATA%` 私有路径；`src/main/window-icon.js` 同步将 `setAppDetails.appIconPath` 指向 `技术chat.exe`。
- 文件：`src/main/config.js`、`src/main/shortcut.js`、`src/main/window-icon.js`、`package.json`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、全量安装包与签名热补丁构建验签。

---

## 2.2.5 — 2026-11-30

### [2026-11-30 12:26:00] feat: 新增全链路任务栏图标 Win32 诊断日志与一键定位入口，并优化 Windows DPI 图标加载

- 变更：
  1. **新增图标全链路诊断日志**（`src/main/icon-diag.js`）：
     - 启动窗口展示 1.8 秒后自动采集完整诊断快照写入 `%APPDATA%\clink-wechat\icon-diag.log`（自动限容滚动，不阻塞界面），记录版本/热更新状态、多屏 DPI、PNG/ICO 帧结构、`app-icon-<hash8>.ico`、桌面/公共桌面/开始菜单/任务栏固定快捷方式属性、Win32 `HWND` 样式与 `WM_GETICON`/`GCLP_HICON` 像素检测、`SHGetPropertyStoreForWindow` 实际属性值、`LoadImageW`/`ExtractIconExW` 加载结果、显卡驱动版本与系统 `iconcache_*.db` 状态；
     - 设置弹窗与右下角托盘菜单均新增「查看图标诊断日志」一键采集并在资源管理器中直接定位 `icon-diag.log`。
  2. **优化 Windows 运行时 `win.setIcon` 策略**（`src/main/window-icon.js`）：
     - Windows 平台优先直传内容哈希多尺寸 `.ico` 路径给 `win.setIcon(icoPath)`，使系统直接按当前 DPI 创建精确尺寸的 `ICON_BIG` 与 `ICON_SMALL`，同时保留 `nativeImage` 兜底与全链路日志埋点。
- 文件：`src/main/icon-diag.js`、`src/main/window-icon.js`、`src/main/window.js`、`src/main/shortcut.js`、`src/main/ipc.js`、`src/preload.js`、`src/main/tray-menu.js`、`src/index.html`、`src/renderer/settings.js`、`package.json`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、本机 Electron 45.2.3 诊断探针实跑与全量安装包构建。

---

## 2.2.4 — 2026-11-30

### [2026-11-30 11:18:00] fix: 紧急修复 Electron 45 异步 clipboard 变更导致聊天界面复制粘贴失效问题

- 根因：
  - Electron 45 将 `clipboard.has()` 升级为返回 `Promise<boolean>` 并移除 `clipboard.readBuffer()`；此前 `view-events.js` 在同步 `before-input-event` 中判断 `if (hasClipboardFiles())` 时恒将 Promise 判定为真值，导致所有 `Ctrl+V`（含纯文本与截图图片）均被 `event.preventDefault()` 误拦截且后续读剪贴板失败。
- 变更：
  1. **彻底移除 `before-input-event` 对 `Ctrl+V` 的同步拦截**：文本与图片复制粘贴 100% 回归 Chromium 原生行为，绝不再误吞；
  2. **原生 `paste` 冒泡接管非图片文件粘贴**：`src/inject/paste-files-hook.js` 直接监听冒泡阶段 `paste` 事件，纯文本与纯图片完全放行交由网站原生处理，仅在包含非图片本地文件且页面未处理时将 Chromium 原生 `clipboardData.files` 自动路由至文件上传 `<input type="file">`；
  3. **全面适配 Electron 45 异步 `clipboard` API 与右键菜单**：`src/main/clipboard-files.js` 改用异步 `clipboard.has('text/uri-list')` 与 `clipboard.read()` + `fileURLToPath` 读取文件列表（保留 PowerShell 回退）；`src/main/context-menu.js` 改为 `await hasClipboardFiles()` 并将剪切/复制/粘贴/全选改为显式调用 `wc.cut()/copy()/paste()/selectAll()`。
- 文件：`src/main/view-events.js`、`src/main/clipboard-files.js`、`src/main/context-menu.js`、`src/inject/paste-files-hook.js`、`package.json`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Electron 45.2.3 实机剪贴板与原生多文件粘贴实测通过。

---

## 2.2.3 — 2026-11-30

### [2026-11-30 10:36:00] fix: 重新设计「技术chat」新图标、彻底修复运行时任务栏空白图标并全面统一名称

- 变更：
  1. **全新「技术chat」图标视觉升级**：
     - 重新设计 `assets/icon-master.svg`（深海钴蓝至极光青科技渐变圆角底板 + 立体纯白对话气泡 + 高对比 `>_` 技术符号与右上角翠绿在线脉冲徽章），并重新渲染 `assets/icon-v2.png` 与 Windows 标准 7 尺寸 BMP DIB + 256px PNG 混合 `assets/icon-v2.ico`，小尺寸（16/24/32px）任务栏下依然锐利醒目。
  2. **运行时任务栏图标与缓存刷新彻底修复**：
     - `src/main/window-icon.js` 为窗口图标构建多 DPI `nativeImage`（`1.0/1.25/1.5/2.0/4.0` 缩放表示），将稳定 ICO 升级为内容哈希命名 `%APPDATA%\clink-wechat\app-icon-<hash8>.ico` 并自动清理旧缓存文件，彻底绕过 Windows Shell 图标缓存残留；
     - `win.setAppDetails` 补全 `relaunchCommand`（兼容安装版与便携版 `PORTABLE_EXECUTABLE_FILE`）与 `relaunchDisplayName: '技术chat'`，并在窗口显示后追加延迟自愈刷新与 `SHChangeNotify` 外壳刷新通知。
  3. **全面更名为「技术chat」并增强快捷方式迁移**：
     - 将 `package.json` 的 `build.productName`、窗口标题、页面标题与侧栏品牌名、托盘提示与菜单、热更新默认说明全部统一为「技术chat」（保持 `name: "clink-wechat"` 不变，确保 `%APPDATA%\clink-wechat` 本地数据与加密账号无缝继承）；
     - `src/main/shortcut.js` 扩展迁移范围为**用户桌面、公共桌面（`Public\Desktop`）、用户/公共开始菜单、任务栏固定快捷方式**，支持识别便携版 `KefuOnline-*.exe` / `技术chat.exe`，且会自动刷新已存在的 `技术chat.lnk` 图标为新版哈希 ICO 并通知 Windows Explorer 立即重绘。
- 文件：`assets/icon-master.svg`、`assets/icon-v2.png`、`assets/icon-v2.ico`、`src/main/config.js`、`src/main/window-icon.js`、`src/main/window.js`、`src/main/shortcut.js`、`src/main/tray.js`、`src/main/tray-menu.js`、`src/index.html`、`src/renderer/core.js`、`src/renderer/status.js`、`package.json`、`scripts/make-hot-patch.mjs`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、Windows `LoadImageW` 全尺寸校验。

---

## 2.2.2 — 2026-11-29

### [2026-11-29 20:00:00] fix: 修复显卡驱动更新后任务栏空白图标、新增对话框 Ctrl+V 粘贴文件、桌面图标更名为「技术chat」

- 变更：
  1. **任务栏空白图标彻底修复**：
     - 新增纯 Node ICO 构建器 `scripts/build-ico.js` 并更新 `scripts/render-icon.js`，将 `assets/icon-v2.ico` 从全 PNG 帧重建为 Windows 标准混合多尺寸格式（`16/24/32/48/64/128` 均为 32-bit BGRA BMP DIB + 1-bit AND mask，`256` 保留 PNG 帧），消除显卡驱动/DPI 重置后 Win32 无法解码小尺寸 PNG ICO 导致的白纸/空白图标问题；
     - 新增 `src/main/window-icon.js`，窗口创建改用 `icon-v2.png` 加载 `nativeImage`，同步维护稳定路径 `%APPDATA%\clink-wechat\app-icon.ico` 并绑定 `win.setAppDetails({ appId, appIconPath, appIconIndex: 0 })`，同时监听 `show` / `restore` / `display-metrics-changed` / `display-added` / `display-removed` 与 GPU 进程重启事件（`child-process-gone`）防抖自愈刷新图标，关闭窗口时自动解绑防泄漏。
  2. **对话框支持 Ctrl+V（及右键菜单）粘贴本地文件**：
     - 新增 `src/main/clipboard-files.js`，仅在剪贴板存在本地文件（`FileNameW` / `CF_HDROP`）时拦截受信域的 `Ctrl+V`（不干扰纯文本与截图原生粘贴），支持单文件与多文件读取、中文路径、MIME 识别与安全上限校验（单文件 ≤ 50MB、单次 ≤ 10 个、总计 ≤ 100MB、跳过文件夹并明确提示）；
     - 新增 `src/inject/paste-files-hook.js` 与 `src/site-preload.js` 单向推送通道（网页无法主动拉取剪贴板），在主世界构造原生 `File` / `DataTransfer`，按文件类型与 `accept` 智能匹配最合适的文件/图片 `<input type="file">` 触发上传（无匹配 input 时自动回退派发 `paste` / `drop` 事件），内置登录页防误触保护与右下角轻量提示；右键菜单同步新增「粘贴文件 (Ctrl+V)」。
  3. **桌面图标名称改为「技术chat」**：
     - 更新 `package.json` 的 `build.nsis.shortcutName` 与 `src/main/shortcut.js` 的 `SHORTCUT_NAME` 为 `技术chat`，保持 `name: "clink-wechat"` 不变以确保 `%APPDATA%\clink-wechat` 数据与账号无缝兼容；
     - 启动后安全检测并平滑迁移属于本应用的旧桌面快捷方式 `客服在线平台.lnk` 为 `技术chat.lnk` 并刷新图标。
- 文件：`assets/icon-v2.ico`、`scripts/build-ico.js`、`scripts/render-icon.js`、`src/main/window-icon.js`、`src/main/window.js`、`src/main/clipboard-files.js`、`src/inject/paste-files-hook.js`、`src/site-preload.js`、`src/main/view.js`、`src/main/view-events.js`、`src/main/context-menu.js`、`src/main/shortcut.js`、`src/main/index.js`、`package.json`、`tests/features.test.mjs`、`CHANGELOG.md`
- 验证：`npm run check`（62 个源码文件通过）、`npm test`（12/12 通过）。

---

## 2.2.1 — 2026-11-27

### [2026-11-27 19:15:00] fix: 全面安全加固与热更新稳定性修复（修复 Codex 全量审查 21 项问题）

- 变更：
  1. **高危安全底线加固**：
     - 更新链路引入 Ed25519 发布清单公钥验签（`src/main/update-verify.js`、`scripts/make-hot-patch.mjs`）、GitHub Releases HTTPS 来源白名单、强制 64 位 SHA-256 校验与安装包启动前二次核验；
     - 自动填充严格限制为受信任 HTTPS 域名逐帧校验与完整登录表单特征，拦截 `will-redirect` 外部跳转；
     - 远端视图摄像头/麦克风权限申请与检查均绑定受信 HTTPS 来源与媒体类型；
     - 密码加密（`src/main/crypto.js`）取消静默降级明文 Base64，加密不可用时明确拒绝保存并支持历史记录自动迁移；
     - 集中校验高权限 IPC 发送方为主窗口本地壳主框架、站点 IPC 为受信帧来源，统一限制 `shell.openExternal` 为安全协议白名单（`https:`/`http:`/`mailto:`）。
  2. **热更新、并发与数据落盘可靠性**：
     - 热补丁改为下载暂存至唯一不可变目录，点击重启生效时才原子切换 `active.json` 并保留 `previous` 上一版本；支持清单版本/补丁版本/包内 `package.json` 三方一致校验、解压 32MB 防炸弹上限及全量包自动回退；
     - 引导器单实例锁前置（避免第二实例消耗试运行次数）并改为渲染进程版本绑定握手确认启动；
     - 全链路下载超时与流式体积上限、安装包 `stream.pipeline` 背压写盘；
     - 会话 Cookie 仅限受信域且保留 `hostOnly` 属性，与清除登录态共用串行队列消除竞态；
     - 自动填充与弹窗引入任务代次防覆盖、多企业账号改 `(cno, account)` 复合键与登录后确认落盘；
     - 图片另存为补齐网络流式 / `data:` / `blob:` 50MB 上限；账号与设置写盘失败不提交内存缓存并真实提示；托盘不可用时点关闭不再隐藏窗口失联。
  3. **体验与工具脚本收尾**：
     - 分离已就绪更新与后台检查状态，网络波动不再隐藏更新入口，合法新清单支持撤回/换摘要刷新；
     - 内存清理主进程合并并发请求并透传真实成功/部分失败状态；
     - 修复 `scripts/changelog-add.mjs` 兼容 CRLF 与缺失「未发布」区块，修复 `scripts/png_tool.py` 拒绝 Adam7 交错图，移除 `scripts/check-syntax.mjs` 旧 100 行硬限制。
- 原因：落实 Codex 深度静态安全审查检出的全部 21 项问题及回归复审发现，消除安全隐患与并发竞态并推送热更新。
- 文件：`src/main/*`、`src/preload.js`、`src/renderer/*`、`scripts/make-hot-patch.mjs`、`scripts/check-syntax.mjs`、`scripts/changelog-add.mjs`、`scripts/png_tool.py`、`tests/core.test.mjs`、`tests/updater.test.mjs`、`package.json`、`CHANGELOG.md`
- 验证：`npm run check`（59 个源码文件通过）、`npm test`（8/8 通过）、Codex 回归复审修复闭环、`npm run patch` 签名验证通过。

---

## 2.2.0 — 2026-11-26

### [2026-11-26 17:55:00] feat: 新增后台自动推送与秒级热更新系统（含防崩溃回滚与流式全量兜底）

- 变更：
  1. **热更新引导与防崩溃回滚**（`src/main/boot.js`）：主入口升级为轻量引导器，启动时自动加载已激活的高版本本地热更包；若连续 2 次启动未能正常渲染主窗口则自动回滚至内置版本；安装新版 `.exe` 后自动清理旧热更残留。
  2. **双层后台静默更新引擎**（`src/main/updater.js`、`src/main/hot-apply.js`、`src/main/update-download.js`、`src/main/semver.js`）：
     - 启动 15 秒后及每 4 小时自动检查 GitHub Releases `update-manifest.json`（定时器全托管，退出即清理）；
     - 常规 UI/脚本更新自动后台拉取 ~25 KB `hot-patch.json.gz`，严格校验 SHA-256 与白名单相对路径（拦截路径穿越），原子替换并自动清理旧版本；
     - Electron 内核升级场景自动流式下载全量 `.exe`（避免大缓冲占内存）并校验 SHA-256。
  3. **前端与托盘交互**（`src/renderer/updater-ui.js`、`src/index.html`）：标题栏在更新就绪时显示渐变胶囊「↑ 热更 vX.Y.Z · 重启生效」，设置菜单新增「后台自动推送与热更新」开关及「检查更新…」入口，托盘菜单同步新增「检查更新」。
  4. **热补丁打包脚本与自动化测试**（`scripts/make-hot-patch.mjs`、`tests/updater.test.mjs`）：一键生成 `hot-patch-*.json.gz`、`update-manifest.json` 与 `SHA256SUMS.txt`，补充 SemVer、SHA-256 篡改拒绝与路径穿越拦截单元测试。
- 原因：免除后续版本更新每次手动重新下载安装包的麻烦，实现后台静默推送与 1 秒热更新生效。
- 文件：`src/main/boot.js`、`src/main/semver.js`、`src/main/hot-apply.js`、`src/main/update-download.js`、`src/main/updater.js`、`src/renderer/updater-ui.js`、`scripts/make-hot-patch.mjs`、`tests/updater.test.mjs`、`src/main/config.js`、`src/main/store.js`、`src/main/window.js`、`src/main/index.js`、`src/main/ipc.js`、`src/main/tray-menu.js`、`src/preload.js`、`src/index.html`、`src/styles/titlebar-controls.css`、`src/renderer/settings.js`、`src/renderer/app.js`、`package.json`
- 验证：`npm run check`、`npm test`（7/7 通过）、v2.2.0 打包态实机冒烟测试与热更清单发布核验通过。

---

## 2.1.0 — 2026-11-26

### [2026-11-26 17:25:00] style: 全新极光渐变立体桌面图标 + 全局更名为「客服在线平台」

- 变更：
  1. **全新高精度桌面图标**：新增矢量源文件 `assets/icon-master.svg` 与 Electron 离屏渲染脚本 `scripts/render-icon.js`，采用青翠极光渐变圆角方框 + 柔光磨砂对话气泡 + 立体白玉耳麦 + 悬浮在线状态珠，并生成含 256/128/64/48/32/16 六种清晰分辨率的 `assets/icon-v2.ico` 与 `assets/icon-v2.png`。
  2. **品牌与名称统一为「客服在线平台」**：同步更新应用标题、标题栏品牌名、托盘提示与菜单、桌面快捷方式名称、NSIS 安装向导名称及打包产物名（`客服在线平台-2.1.0-Setup-x64.exe` / `客服在线平台-2.1.0-Portable-x64.exe`），同时保留原有 `%APPDATA%\clink-wechat` 本地数据目录以确保老用户账号与登录态无缝继承。
- 原因：提升桌面视觉识别度与美观度，统一品牌名称为「客服在线平台」并发布更新。
- 文件：`assets/icon-master.svg`、`assets/icon-v2.png`、`assets/icon-v2.ico`、`scripts/render-icon.js`、`package.json`、`src/index.html`、`src/main/window.js`、`src/main/tray.js`、`src/main/tray-menu.js`、`src/main/shortcut.js`、`src/renderer/core.js`、`src/renderer/status.js`、`README.md`、`CHANGELOG.md`
- 验证：`npm run check`、`npm test`、新图标成图视觉审阅及打包版实机冒烟测试通过。

---

## 2.0.0 — 2026-11-26

### [2026-11-26 15:06:00] feat: 全新渐变美学 UI 重构 + 低内存防泄漏模块化架构

- 变更：
  1. **模块化架构重构**：将原 1635 行单文件 `src/main.js` 拆分为 `src/main/`、`src/renderer/`、`src/styles/` 等高内聚小模块，所有源码文件严格控制在 100 行以内。
  2. **渐变美学前端 UI**：新增 4 套渐变主题（极光翠绿 / 暮光靛紫 / 晴空蔚蓝 / 暖阳琥珀），全新渐变侧栏、柔光渐变标题栏、实时内存胶囊、可重置缩放徽章、滑动开关设置弹层与渐变卡片快捷账号弹窗。
  3. **内存与 CPU 深度优化 / 防泄漏**：
     - 彻底移除 `activity-hook.js` 中的两个常驻 `setInterval`（标题检测迁至主进程 `page-title-updated` 事件，登录捕获改为纯事件驱动 + FNV-1a 摘要去重，移除 `innerText` 同步重排并立即清除明文密码）；
     - 主进程所有定时器纳入 `state.js` 集中追踪与销毁，修复 SPA 多次加载导致的 `autofill`/`cookie` 定时器重叠与 `will-download` 监听重复绑定；
     - 为 Chromium 配置磁盘/媒体缓存上限与 V8 堆上限，新增标题栏一键释放内存与后台闲置自动裁剪缓存守护；
     - 渲染进程全部 IPC 与 DOM 监听在 `beforeunload`/`unload` 自动解绑，内存统计仅在窗口可见时采样，窗口隐藏即停止轮询。
  4. **100% 保留原有功能**：兼容 `%APPDATA%\clink-wechat` 本地数据与 DPAPI 加密账号、图片右键防盗链另存为（新增 50MB 安全上限与异步写盘）、托盘管理、新消息闪烁角标、快捷登录与多屏坐标校验。
- 原因：重新设计程序界面并采用渐变色美化，保留全部原有功能的同时降低长期运行的 CPU 与内存占用，消除内存泄漏风险。
- 文件：`src/main/*`、`src/renderer/*`、`src/styles/*`、`src/index.html`、`src/preload.js`、`src/site-preload.js`、`src/inject/activity-hook.js`、`scripts/check-syntax.mjs`、`tests/core.test.mjs`、`package.json`
- 验证：`npm run check`、`npm test` 及 Electron 实机运行截图与内存自检验证。
