# WA Desk SCRM 智能跳转桥（Chrome / Edge 扩展）

极简内部浏览器扩展（Manifest V3、零第三方依赖、最小权限），用于彻底突破浏览器的跨站标签页焦点隔离限制：

- **0 闪屏 / 0 新标签页**：在独立站管理后台（`*.vialcoveresearch.com` 及各独立站域名）点击绿色 WA Desk SCRM 跳转按钮时，在捕获阶段 0ms 拦截，连临时页的闪烁都不会出现。
- **跨窗口强制聚焦**：无论 SCRM 标签页是书签手动打开的、固定标签页、放在副屏另一个浏览器窗口里，还是独立站刚刚刷新过，点击后都会**瞬间置顶并切换焦点到已有 SCRM 标签页**。
- **0 页面刷新 / 不丢草稿**：直接调用 SCRM 内的 `window.WA_SCRM_DEEPLINK.handleUrl(url)`，原地弹出预填建档弹窗（老客直接跳到聊天会话），不刷新页面、不触发「已在其他页面打开」。
- **安全最小权限**：仅申请 `tabs`、`scripting` 权限与 `https://scrm.lunhuiyan.com/*` 主机权限，不读取 Cookie、不访问任何无关网站、不向外部上报任何数据。
- **快捷切回**：点击浏览器工具栏上的扩展图标，可随时从任意页面一键切回 SCRM 标签页。

## 安装步骤（10 秒完成，Edge / Chrome 通用）

1. 打开浏览器扩展管理页：
   - **Edge**：地址栏输入 `edge://extensions/`
   - **Chrome**：地址栏输入 `chrome://extensions/`
2. 打开页面中的 **「开发人员模式（Developer mode）」** 开关。
3. 点击 **「加载解压缩的扩展（Load unpacked）」**，选择本目录：
   `d:\SCRM\tools\scrm-tab-bridge-ext`（或将压缩包解压后的文件夹直接拖入扩展管理页）。
4. 刷新一下当前打开的独立站后台页面即可立即生效（SCRM 标签页无需刷新）。
