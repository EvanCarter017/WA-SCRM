# WA-SCRM V2 · Cloudflare Email Worker 收信接入指南

`worker.js` 为**零依赖单文件 ES Module**，无需 `npm install` 或 `wrangler`，可直接粘贴到每个域名所属的 Cloudflare 账号网页编辑器部署。

## 5 分钟接入步骤（每个独立 Cloudflare 账号操作一次）

1. **在 SCRM 运维后台生成入站密钥**
   - 登录 `https://scrm.lunhuiyan.com/tech/email`，点击「生成 / 轮换入站密钥」，复制一次性显示的 64 位密钥（`SCRM_EMAIL_SECRET`）。
2. **开启域名 Email Routing（补齐根域 MX）**
   - 进入该域名的 Cloudflare 控制台 → **Email → Email Routing** → 若尚未启用，一键开启并添加系统提示的 `route1/2/3.mx.cloudflare.net` MX 记录。
   - *注：`sarnovea.com` 与 `dalhoben.com` 已具备根域 MX，可直接跳至第 3 步。*
3. **新建 Email Worker**
   - **Workers & Pages → Create Worker**（如命名 `scrm-email-inbound`），将 `worker.js` 完整粘贴覆盖保存并 **Deploy**。
   - 在 **Settings → Variables and Secrets** 添加：
     - `SCRM_INBOUND_URL`（Text）：`https://scrm.lunhuiyan.com/api/email/inbound`
     - `SCRM_EMAIL_SECRET`（Secret）：第 1 步复制的 64 位密钥
     - `FALLBACK_EMAIL`（可选 Text）：兜底转发邮箱（SCRM 偶发超时/5xx 时防丢信）
4. **绑定收信规则**
   - 回到 **Email → Email Routing → Routing rules**：
   - **推荐（兼容客服英文名前缀，如 `jessica@dalhoben.com`）**：将 **Catch-All address** 设为 `Send to a Worker → scrm-email-inbound` 并启用。
   - 或按需为 `support@`、`orders@` 及具体客服英文名添加 **Custom addresses → Send to a Worker**。
5. **配置发信凭据**
   - 在 Cloudflare 后台创建具备 `Account → Email Sending → Write` 权限的 API Token。
   - 回到 SCRM `https://scrm.lunhuiyan.com/tech/email`，填入对应店铺的 `Account ID`、`API Token`、默认发件前缀（默认 `support`，可开启「自动使用客服英文名」），点击 **DNS 体检** 与 **测试发信** 即可。
