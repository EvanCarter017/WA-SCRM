# 独立站矩阵对接 OMS & WA-SCRM V2 开发清单（Part C：`SF-001` ~ `SF-005`）

> **适用对象**：独立站研发团队（`aws187` 买家前台/店铺库 + `aws4635` 管理后台/HQ + `vialcove-sandbox` 沙箱）  
> **联调边界**：本侧已按冻结契约完成 `OMS`（Phase 1）与 `WA-SCRM V2` 订单/物流/12 项客户指纹接收端（Phase 2），独立站团队可**立即在 `vialcove-sandbox` 启动开发**，与本侧 Phase 3（邮件工作台）并行推进。  
> **邮件模块特别备注**：`SF-004` 当前按 V1.0 PRD「模式 A（走独立站邮件网关）」列出标准契约；如独立站最新邮件系统已有现成发信 API / 收信 Webhook / 漏斗表结构，可先将接口文档同步给本侧，本侧可优先适配现有接口以减少独立站重复开发。

---

## 一、必须遵守的 4 条工程防雷约束（`SF-001`）

1. **零侵入独立旁路插件**：新建独立插件（建议目录 `vc-oms-scrm-bridge`），**严禁修改** `peptide-core`、`peptide-site`、`peptide-hq`、`vc-cro-phase1`、`wp-supply-fulfillment-hub` 源码，仅通过 WordPress / WooCommerce 标准 Action/Filter Hooks 及只读查表实现。
2. **双机同步落盘防停用**：`aws187` 与 `aws4635` 共享各店铺库 `wp_options.active_plugins`。新插件必须在双机 `/srv/vialcove/store-plugins/<store>/` 同步落盘且保持版本号一致，避免 WordPress 在另一台机器因找不到文件而静默停用插件。
3. **前台 100% 异步非阻塞发信**：前台下单、弃单留资、访客复访等 Hook 仅写本地异步任务队列（如 Action Scheduler 或轻量发信队列表 + Cron 秒级消费），**严禁在买家结账同步 HTTP 请求里直接发外网 Webhook**。
4. **沙箱先行**：所有接口与双机部署脚本先在 `vialcove-sandbox` 跑通联调，再灰度上线 6 个生产站。

---

## 二、6 站基准映射与全局鉴权/规范（三端统一）

### 2.1 6 站 `storeId` / `storeDomain` 基准表

> `storeDomain` 统一剥离 `www.` 并全小写。

| `storeId` | 归属投手 (`mediaBuyer`) | `storeDomain` | 管理后台域名 | 店铺库名 |
| :--- | :--- | :--- | :--- | :--- |
| `s0001` | `digua`（地瓜） | `vialcovepeptides.com` | `s0001.vialcoveresearch.com` | `vialcove_web01` |
| `s0006` | `lijun`（李军） | `sarnovea.com` | `s0006.vialcoveresearch.com` | `vc_s0006` |
| `s0007` | `yang`（阳） | `rovkazar.com` | `s0007.vialcoveresearch.com` | `vc_s0007` |
| `s0008` | `guanghui`（光辉） | `lumornea.com` | `s0008.vialcoveresearch.com` | `vc_s0008` |
| `s0009` | `laomao`（老毛） | `korgavex.com` | `s0009.vialcoveresearch.com` | `vc_s0009` |
| `s0010` | `mangguo`（芒果） | `dalhoben.com` | `s0010.vialcoveresearch.com` | `vc_s0010` |

### 2.2 Server-to-Server HMAC-SHA256 签名规范（所有 Webhook 与拉取 API 通用）

- **必带请求头**（接收端兼容 `X-Hub-*` 与 `X-SCRM-*` 两种前缀）：
  - `Content-Type: application/json; charset=utf-8`（POST 时）
  - `X-Hub-Timestamp`：Unix 秒级整数时间戳（容忍误差 `±300s`，超时返回 `401`）
  - `X-Hub-Event-Id`：全局唯一事件 ID（如 `evt_s0010_ord98217_1764841200`，POST 必传，用于 30 天幂等去重；GET 免传）
  - `X-Hub-Signature`：`sha256=<hex>`
- **签名原文**：
  - **POST**：`"{timestamp}.{rawJsonBodyString}"`
  - **GET**：`"{timestamp}.{pathname}?{按 key/value 字典序排序并 RFC3986 编码的 queryString}"`（无参数时仅 `"{timestamp}.{pathname}"`）
- **PHP 参考实现**：
  ```php
  $ts = (string) time();
  $rawBody = wp_json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
  $sig = 'sha256=' . hash_hmac('sha256', $ts . '.' . $rawBody, $sharedSecret);
  // 校验端必须使用 hash_equals($expected, strtolower($headerSig))
  ```
- **重试策略**：仅对超时（单次 10s）、`429`、`5xx` 做指数退避重试（`10s → 30s → 2m → 10m → 30m`，最多 5 次）；收到 `400 / 401 / 403 / 422` 严禁重试，直接入死信日志告警。
- **手机号 & 邮箱归一化**：
  - 10 位无 `+` 北美/波多黎各号码（首位 `2-9`，含 `787`/`939`）必须补 `+1`（如 `(787) 674-4579` → `+17876744579`，严禁误判为 `+7`）；
  - 邮箱统一 `strtolower(trim($email))`。

---

## 三、开发任务 1（P0）：对接 OMS 订单/弃单/运单（`SF-002`）

> **重要**：独立站**不需要**自己查 17TRACK 或拼接物流轨迹，只需把原始 `trackingNumber` + `carrier` 推给 OMS，由 OMS 统一对接 17TRACK v2.2。

### 3.1 后台手拉单新增 2 个 Order Meta 表单项
在店铺后台 / HQ 手工创建或编辑订单页面新增：
- `_vc_order_relation_type`（下拉，默认 `normal`）：
  - `normal`：正常单
  - `reship`：售后补发单（常见 `$0` 补发；OMS/SCRM 会豁免弃单销账，避免误销客户未付款新弃单）
  - `addon`：老客额外加购单
  - `manual_wa`：WhatsApp 私域成交后后台手拉单
- `_vc_parent_order_number`（文本输入框，如 `#DH-10982`；选 `reship` 时提示必填）

### 3.2 主动向 OMS 推送 3 类事件
- **目标 URL**：`POST {OMS_BASE_URL}/api/oms/v1/webhooks/storefront`（正式上线/沙箱联调前由本侧下发地址与 `OMS_WEBHOOK_SECRET`）
- **事件类型 `eventType`**：
  1. `checkout.abandoned`：`wp_pc_recovery` 捕获到含有效手机号或邮箱的弃单时推送（带 `checkoutId` 与 `checkoutUrl` 结账恢复链接；后续补充手机号或购物车实质变化时再推一次）。
  2. `order.created`：正式 WooCommerce 订单创建时推送。
  3. `order.updated`：订单付款成功、取消、部分/全额退款，**以及 `aws4635` HQ 通过 SSH 隧道回写货代运单号（`trackingNumber` + `carrier`）时必须入队触发推送**。
- **核心字段清单**（完整 JSON 见 PRD 第 6.3 节）：
  - 顶层信封：`eventId`, `eventType`, `occurredAt`, `isHistoricalBackfill`（实时事件固定 `false`）, `storeId`, `storeDomain`, `order`
  - `order` 必含：`externalOrderId`（弃单传 `null`）, `checkoutId`, `orderNumber`, `orderRelationType`, `parentOrderNumber`, `orderStatus`（`abandoned` / `pending_payment` / `paid` / `partially_refunded` / `refunded` / `cancelled`）, `fulfillmentStatus`（无运单传 `unfulfilled`；已有运单传 `label_created`；仅历史回溯已知签收传 `delivered`）, `currency`, `subtotal`, `shippingFee`, `discountTotal`, `totalAmount`, `checkoutUrl`, `placedAt`, `paidAt`, `shippedAt`, `updatedAt`, `customerIdentity`（`storeCustomerId` / `phone` / `email` / `name`）, `items[]`, `shipments[]`（`trackingNumber`, `carrier`, 可选 `carrierCode`）, `shippingAddress`

### 3.3 暴露 2 个只读接口（供 OMS 每 15 分钟增量对账与 5 分钟健康探针）
本侧 OMS 已同时兼容 `/wp-json/scrm-bridge/v1/*` 与 `/api/scrm/*` 两种前缀，推荐按 WordPress 原生 REST 注册：
1. **增量订单补拉**：`GET /wp-json/scrm-bridge/v1/orders`（HMAC GET 鉴权）
   - 入参：`updatedSince`（ISO-8601 UTC）、`cursor`、`limit`（最大 `100`）、可选 `includeAbandoned=true`
   - 出参：`{ "ok": true, "storeId": "s0010", "storeDomain": "dalhoben.com", "items": [OrderPayload...], "nextCursor": "..." }`（按 `updatedAt` 升序）
2. **健康探针**：`GET /wp-json/scrm-bridge/v1/health`
   - 出参：`{ "ok": true, "storeId": "s0010", "version": "1.0.0", "time": "2026-12-05T00:00:00Z" }`

---

## 四、开发任务 2（P1）：对接 WA-SCRM 12 项客户行为指纹（`SF-003`）

> 全部数据均已在 `aws187` 各店铺库现成表中（`PeptideCore\Customer_Id`、`wp_pc_track_visitors`、`wp_pc_track_visits`、`wp_pc_track_events`、`wp_vc_email_leads`、`wp_pc_recovery`、`wp_wc_orders`），无需新建埋点。

### 4.1 主动直推 WA-SCRM 网关
- **目标 URL**：`POST https://scrm.lunhuiyan.com/api/hub/events`（HMAC POST 鉴权，使用双方约定的 `SCRM_HUB_SECRET`）
- **2 类事件**：
  1. `customer.identified`：弹窗留邮箱（`wp_vc_email_leads`）、注册、结账留资或资料更新时实时推完整 12 项 `CustomerSnapshot`（推送成功后可将 `wp_vc_email_leads.synced_to_crm` 置为 `1`）。
  2. `customer.revisited`：**仅限已识别身份（有 phone 或 email 或已绑定 `storeCustomerId`）的老客**复访、浏览、加购、收藏时推送；
     - **硬防线 1**：同一客户 **每 30–60 分钟最多推 1 次**（源头节流）；
     - **硬防线 2**：**严禁推送纯匿名游客**（无 phone、无 email、无已绑定客户号，SCRM 会直接返回 `422` 拒收）。
- **12 项 `customer` 快照字段**（完整样例见 PRD 第 6.2 节）：
  - `storeId`, `storeDomain`, `storeCustomerId`（`C+7位`）, `phone`, `email`, `name`, `firstName`, `lastName`, `birthday`（目前传 `null`）, `language`
  - `address`（`country`, `state`, `city`, `street`, `postalCode`）
  - `mediaBuyer`
  - `attribution`（`firstTouchSource`, `lastTouchSource`, `placement`, `utmSource`, `utmMedium`, `utmCampaign`, `adName`, `landingUrl`）
  - `firstVisitedAt`, `lastVisitedAt`
  - `followedProducts[]`, `viewedProducts[]`（含 `viewCount` / `lastViewedAt`）, `cartItems[]`, `purchasedProducts[]`, `updatedAt`

### 4.2 暴露单客实时快照查询 API（供客服点「刷新最新足迹」）
- **接口**：`GET /wp-json/scrm-bridge/v1/customers/snapshot`（HMAC GET 鉴权；同样兼容 `/api/scrm/customers/snapshot`）
- **入参**：`phone` / `email` / `storeCustomerId` 三选一
- **出参**：`{ "ok": true, "customer": CustomerSnapshot | null }`

---

## 五、开发任务 3（P0）：邮件网关对接（`SF-004`，待结合最新独立站邮件架构核对）

> **说明**：以下为 PRD 冻结的「模式 A（独立站统一做发信/收信网关）」标准契约。待本侧确认独立站最新邮件系统实现细节后，如有路径或字段需对齐，双方快速确认一版即可。

1. **提供客服 1v1 人工发信代理 API**：`POST /wp-json/scrm-bridge/v1/email/send`（或 HQ 统一发信网关端点，HMAC POST 鉴权）
   - 入参：`idempotencyKey`, `storeId`, `storeDomain`, `fromAddress`（如 `support@dalhoben.com`）, `fromName`, `toAddress`, `subject`, `inReplyTo`, `references[]`, `textBody`, `htmlBody`, `attachments[]`（单封总上限 10MB，`filename`/`contentType`/`contentBase64`）
   - 成功返回 `200`：`{ "ok": true, "messageId": "<...@dalhoben.com>", "sentAt": "..." }`
   - 收件人已退订/硬退信/投诉时返回 `409 Conflict`：`{ "ok": false, "code": "RECIPIENT_SUPPRESSED", "deliverability": "unsubscribed" }`
2. **系统自动信 `Reply-To` 与推送**：订单信/CRO 自动信建议统一设 `Reply-To: support@<对应主域名>`，发出后异步向 WA-SCRM `POST /api/hub/events` 推 `email.storefront_sent`（含 `emailMessage` 摘要）。
3. **买家回信实时转发**：收信通道收到买家回复后，解析 `messageId`、`inReplyTo`、`references`、正文与附件签名下载 URL，向 WA-SCRM `POST /api/hub/events` 推 `email.inbound`。
4. **单向推送邮件漏斗与退订状态**：客户发生 `opened` / `clicked` / `unsubscribed` / `bounced` / `complained` 时，向 WA-SCRM `POST /api/hub/events` 推 `email.funnel_updated`（含 `emailFunnel` 结构；WA-SCRM 仅单向展示 + 对 `unsubscribed`/`bounced`/`complained` 做人工发信硬锁，**不反向干预独立站邮件漏斗**）。

---

## 六、开发任务 4（P1，Phase 4 切流件）：历史回溯与 HQ 17TRACK 关停开关（`SF-005`）

1. **一次性历史存量订单回溯脚本**（约 289 笔正式单 + 有效弃单）：
   - 推送至 OMS 或通过 `/wp-json/scrm-bridge/v1/orders` 分页供 OMS 拉取；
   - **铁律 1**：顶层必须显式带 `"isHistoricalBackfill": true`（防止 SCRM 弹几百条历史待办刷屏）；
   - **铁律 2**：**必须保留订单真实的 `placedAt` 与 `shippedAt`**（严禁填成导入当天时间，否则会绕过 OMS 45 天老单熔断白烧 17TRACK 额度），且已知妥投的历史单请带上 `fulfillmentStatus: "delivered"`。
2. **HQ 17TRACK 轮询开关**：
   - 在 `aws4635` HQ（`PeptideHq\Logistics`）增加 `wp-config` / 后台开关 `PCHQ_ENABLE_17TRACK_CRON`（默认保持 `true`）；
   - 等 Phase 4 上线并与 OMS 对账稳定运行 **48 小时**后，再手动置为 `false` 停用 HQ 原有 3 小时轮询，彻底消除双边重复查询。

---

## 七、建议推进顺序与联调检查点

1. **现在立刻开工**：`SF-001`（旁路插件框架）+ `SF-002`（推 OMS + 补拉 API + 手拉单 2 个 Meta）+ `SF-003`（12 项客户快照）先上 `vialcove-sandbox`。
2. **同步对齐邮件接口**：独立站团队提供最新邮件系统的实际架构/接口文档，双方敲定 `SF-004` 最终路径与字段映射。
3. **Phase 4 沙箱联合验收**：双方交换联调域名与 HMAC Secret，按 PRD 第 13 章验收 10 项核心场景（验签/幂等/乱序、北美 `+1` 归一化、`$0` `reship` 不误销弃单、17TRACK 异常 3 秒标红、12 项指纹刷新、1v1 邮件收发与退订硬锁）→ 双机发布 → 跑历史回溯 → 48 小时后关停 HQ 17TRACK 轮询。
