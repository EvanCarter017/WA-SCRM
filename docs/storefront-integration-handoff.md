# 独立站矩阵 & HQ 直连 WA-SCRM V2 对接清单（v2.0 · 方案 A：取消独立 OMS）

> **更新日期**：`2026-12-05`（基于对 `aws4635` 与 `aws187` 最新代码的只读实勘）  
> **架构拍板（方案 A）**：**取消独立 `OMS` Web 平台**，采用极简两系统直连架构：
> - **唯一订单与履约中枢 = 现有 HQ**（`wp-supply-fulfillment-hub v2.12.0` + `vc-admin-fluid-ui v2.0.0` + `vc-flagship-bridge v2.0.0`），统一承载 6 个 WooCommerce 独立站 + `v2.vialcovepeptides.com`（Astro 5 旗舰站 #2）+ `reship` 补发单 + `chat_sale` 私域单。
> - **唯一客户与沟通中枢 = WA-SCRM V2**（`crm.db` 统一客户主档、WhatsApp 原生工作台、12 项站内行为指纹、自动待办引擎、即将上线的 1v1 邮件工作台）。
> - **17TRACK 归属（✅ 2026-12-06 双方已拍板）**：统一复用 HQ 现有 **`17TRACK API v2.4`**（`peptide-hq/includes/class-track17.php`），单边注册避免双边重复消耗 `$119 / 5,000` 单额度；Webhook 接收端点建在独立旁路插件 `vc-hq-scrm-sync` 内（零改 `peptide-hq` 核心），切换 Webhook 前同步兼容转发轮询写入 `pchq_logistics` 的状态变更。

---

## 一、必须遵守的 4 条工程防雷约束（`SF-001`）

1. **零侵入独立旁路插件**：新建独立插件（HQ 侧建议 `vc-hq-scrm-sync`，店铺侧建议 `vc-store-scrm-bridge`），**严禁修改** `peptide-core`、`peptide-hq`、`vc-cro-phase1`、`wp-supply-fulfillment-hub`、`vc-flagship-bridge` 核心源码，仅通过 WordPress / WooCommerce Hooks 与只读查表实现。
2. **双机同步落盘防停用**：`aws187` 与 `aws4635` 共享 6 个店铺库 `wp_options.active_plugins`。店铺侧新插件必须在双机 `/srv/vialcove/store-plugins/<store>/` 同步落盘且保持版本号一致。
3. **前台 100% 异步非阻塞**：下单、弃单留资、访客复访 Hook 仅写本地异步队列表 / Action Scheduler，**严禁在买家结账同步 HTTP 请求里直接发外网 Webhook**。
4. **沙箱先行**：所有接口先在 `vialcove-sandbox` 跑通，再灰度上线生产。

> **顺带发现的线上插件版本漂移（建议同步拉齐）**：
> - `wp-supply-fulfillment-bridge`：`s0001`、`s0008` 为 `v1.3.0`（含实时回收站/删单/退款生命周期同步），`s0006/s0007/s0009/s0010` 仍在 `v1.1.0`。
> - `vc-admin-fluid-ui`（Studio OS `v2.0.0`）：当前仅部署在 HQ 与 `s0001`，`s0006~s0010` 尚未安装。

---

## 二、7 站基准映射与全局鉴权规范

### 2.1 `storeId` / `storeDomain` 基准表

> `storeDomain` 统一剥离 `www.` 并全小写。

| `storeId` | 类型 | 归属投手 (`mediaBuyer`) | `storeDomain` | 管理后台 / 来源 | 数据所在库 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `s0001` | WooCommerce | `digua`（地瓜） | `vialcovepeptides.com` | `s0001.vialcoveresearch.com` | `vialcove_web01` |
| `s0006` | WooCommerce | `lijun`（李军） | `sarnovea.com` | `s0006.vialcoveresearch.com` | `vc_s0006` |
| `s0007` | WooCommerce | `yang`（阳） | `rovkazar.com` | `s0007.vialcoveresearch.com` | `vc_s0007` |
| `s0008` | WooCommerce | `guanghui`（光辉） | `lumornea.com` | `s0008.vialcoveresearch.com` | `vc_s0008` |
| `s0009` | WooCommerce | `laomao`（老毛） | `korgavex.com` | `s0009.vialcoveresearch.com` | `vc_s0009` |
| `s0010` | WooCommerce | `mangguo`（芒果） | `dalhoben.com` | `s0010.vialcoveresearch.com` | `vc_s0010` |
| `v2` | **Astro 5 SSR**（旗舰 #2） | `digua`（旗舰站 v2） | `v2.vialcovepeptides.com` | HQ `vc-flagship-bridge v2.0.0` | `vialcove_hq`（`pchq_orders` + `pchq_logistics` + `vc2_*`） |

*HQ `wp_pchq_supply_reships` 中 `site_id = 0` 的虚拟单（`reship` 补发单 / `chat_sale` 私域单）：若关联了原店铺 `source_site_id`，传对应 `storeId`；纯手工无归属店铺时可按操作人/指定站点传对应 `storeId`（`orderRelationType` 分别传 `reship` / `chat_sale`）。*

### 2.2 Server-to-Server HMAC-SHA256 签名规范（通用）

- **必带请求头**（接收端兼容 `X-Hub-*` 与 `X-SCRM-*` 前缀）：
  - `Content-Type: application/json; charset=utf-8`（POST 时）
  - `X-Hub-Timestamp`：Unix 秒级整数时间戳（容忍 `±300s`，超时返回 `401`）
  - `X-Hub-Event-Id`：全局唯一事件 ID（如 `evt_hq_ord98217_1764841200`，POST 必传，30 天幂等去重）
  - `X-Hub-Signature`：`sha256=<hex>`
- **签名原文**：
  - **POST**：`"{timestamp}.{rawJsonBodyString}"`
  - **GET**：`"{timestamp}.{pathname}?{按 key/value 字典序排序并 RFC3986 编码的 queryString}"`
- **PHP 参考实现**：
  ```php
  $ts = (string) time();
  $rawBody = wp_json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
  $sig = 'sha256=' . hash_hmac('sha256', $ts . '.' . $rawBody, $sharedSecret);
  // 校验端必须使用 hash_equals($expected, strtolower($headerSig))
  ```
- **重试策略**：仅对超时（10s）、`429`、`5xx` 退避重试（`10s → 30s → 2m → 10m → 30m`，最多 5 次）；`400/401/403/422` 严禁重试。
- **手机号 & 邮箱归一化**：10 位无 `+` 北美/波多黎各号码（首位 `2-9`，含 `787/939`）必须补 `+1`；邮箱 `strtolower(trim($email))`。

---

## 三、开发任务 1（P0）：HQ 单点推送全渠道订单 & 17TRACK v2.4 物流

> **1 个出口覆盖全部 7 站 + 补发单 + 私域单**，无需各独立站重复推送已付订单。

- **目标 URL**：`POST https://scrm.lunhuiyan.com/api/hq-sync/events`（HMAC 密钥环境变量：`WA_SCRM_HQ_SECRET`；同时向后兼容 `/api/oms-sync/events`）
- **数据来源（均已在 `aws4635` HQ 就绪）**：
  1. `pchq_orders` + `pchq_logistics`：6 站已付/退款/取消单 + **`v2.vialcovepeptides.com` 父单与 `-A/-B` 多包裹**
  2. `wp_pchq_supply_reships`：`Supply Hub v2.12.0` 的 **`reship`（`` `$0` `` 售后补发单）** 与 **`chat_sale`（WhatsApp/私域成交线下单）**
  3. `/vc-supply/v1/store/order-lifecycle`：实时回收站/删除/还原/取消/退款事件（`trash` / `deleted` 在 SCRM 侧自动映射为 `cancelled`）
  4. **明文买家邮箱/手机号**：*注意 `pchq_customer_links` 仅存打码邮箱，推送载荷需取订单收件信息（`pchq_logistics` / `wp_pchq_supply_reships` / `vc2_*` 中的真实 `phone`、`email`、`name` 与 `shippingAddress`）*。
- **事件类型 `eventType`**：
  - `hq.order.upserted`：新已付单、`reship`、`chat_sale`、`v2` 订单、金额/状态/运单号更新
  - `hq.order.lifecycle`：移入回收站、删除、取消、退款
  - `hq.tracking.updated`：**17TRACK v2.4 轨迹状态变更**（推荐 HQ 在 `class-track17.php` 同侧新增 17TRACK v2.4 Webhook 回调接收端点，仅当状态推进或进入 `exception` / `expired` / `delivered` 时实时推给 SCRM；未迁 Webhook 前，3h 轮询有实质变化也可先推）
- **核心 `order` 字段**（SCRM 支持省略 `order.id`，会自动按 `"{storeId}:{externalOrderId || checkoutId || orderNumber}"` 生成确定性幂等主键；金额同时兼容 `amount` 与 `totalAmount`）：
  - `storeId`, `storeDomain`, `externalOrderId`, `orderNumber`
  - `orderRelationType`：`normal` | `reship`（**豁免弃单自动销账**） | `chat_sale`（私域成交） | `addon` | `manual_wa`
  - `parentOrderNumber`（`reship` 必填，如原单号）
  - `orderStatus`：`pending_payment` | `paid` | `partially_refunded` | `refunded` | `cancelled`（或 `trash`/`deleted`）
  - `fulfillmentStatus`：`unfulfilled` | `label_created` | `in_transit` | `out_for_delivery` | `delivered` | `exception` | `expired`
  - `currency`, `amount`（或 `totalAmount`）, `refundedAmount`, `placedAt`, `paidAt`, `shippedAt`, `deliveredAt`, `updatedAt`
  - `customerIdentity`：`{ storeCustomerId, phone, email, name }`
  - `items[]`：`[{ sku, title, variant, qty, unitPrice }]`
  - `shipments[]`：`[{ trackingNumber, carrier, status, lastEventText, lastEventAt }]`（多包裹 `-A/-B` 放同一数组）
  - `shippingAddress`：`{ name, phone, country, state, city, street, postalCode }`
  - 顶层 `isHistoricalBackfill`：实时事件 `false`；**历史存量导入必须传 `true`（SCRM 静默落库，不触发待办/复购标签轰炸）**。
- **只读补拉接口（用于断网对账，HQ 侧暴露 1 套即可）**：
  - `GET /wp-json/scrm-bridge/v1/orders?updatedSince=...&cursor=...&limit=100`
  - `GET /wp-json/scrm-bridge/v1/health`

---

## 四、开发任务 2（P0/P1）：各店铺（+ `v2`）直推弃单明细 & 12 项客户行为指纹

> **为什么需要店铺侧直推**：HQ `pchq_abandoned` 只存每日弃单汇总数，不含单条弃单的买家邮箱/手机号/加购商品/恢复链接；12 项站内浏览与留资数据（`wp_pc_track_*`、`wp_vc_email_leads`、`wp_pc_recovery`）也在 `aws187` 店铺库中。

- **统一目标 URL**：`POST https://scrm.lunhuiyan.com/api/hub/events`（HMAC 密钥环境变量：`WA_SCRM_STOREFRONT_SECRET`）
- **支持 3 类事件（同一个 URL + 同一个密钥）**：
  1. **`checkout.abandoned`（P0 · 弃单明细）**：`wp_pc_recovery` 捕获到含有效 `phone` 或 `email` 的弃单时推送（带 `order.checkoutId`、`order.checkoutUrl`、`order.totalAmount`、`order.items[]`、`order.customerIdentity`；SCRM 内置 **25 分钟冷却延迟**，若期间买家在同站正常下单或 `chat_sale` 成交会自动销账，`` `$0` `` `reship` 补发单不会误销）。
  2. **`customer.identified`（P1 · 身份识别/留资）**：`vc-cro-phase1 v1.9.25`（6 站双机实勘已升级，原记录 `v1.5.7`）4 层留资（`wp_vc_email_leads`）、注册、结账 blur 留资或资料更新时实时推完整 12 项 `customer` 快照（`v2` 站由 `vc-flagship-bridge` / `vialcove_hq` `vc2_*` 同步推送）。
  3. **`customer.revisited`（P1 · 老客复访足迹）**：**仅限已识别身份**（有 `phone` / `email` / 已绑定 `storeCustomerId`）的老客复访、浏览、加购、关注时推送：
     - **硬防线 1**：同一客户 **每 30–60 分钟最多推 1 次**；
     - **硬防线 2**：**严禁推送纯匿名游客**（SCRM 返回 `422 ANONYMOUS_VISITOR_REJECTED`）。
- **12 项原子客户字段对应**（`customer` 对象）：
  - `name`、`phone`、`email`、`address`（含独立 **`postalCode` 邮编**）、`followedProducts[]`（关注商品）、`purchasedProducts[]`（购买商品）、`cartItems[]`（购物车商品）、`viewedProducts[]`（浏览商品）、`firstVisitedAt`（进站时间）、`lastVisitedAt`、`birthday`（客户生日）、`mediaBuyer`（归属投手）、`attribution`（来源/UTM/广告素材）。
- **单客实时快照查询 API（供 SCRM 客服点「刷新最新足迹」）**：
  - `GET /wp-json/scrm-bridge/v1/customers/snapshot?phone=...`（`phone` / `email` / `storeCustomerId` 三选一；同样兼容 `/api/scrm/customers/snapshot`）。

---

## 五、邮件系统实勘现状与 `SCRM-007`（Phase 3）待拍板项

**2026-12-05 实勘核实**：
- HQ 已有 `peptide-hq/includes/class-mail.php`（`POST /peptide-hq/v1/mail`）+ `class-mail-domains.php`（**Cloudflare Email Sending + FluentSMTP**，新站自动创建 `orders@域名` 发信连接）。
- `vc-cro-phase1 v1.9.25`（全 6 站双机已升级）负责 4 层前端抓邮箱（`wp_vc_email_leads`）。
- **当前缺失**：HQ `class-mail.php` 为**纯单向代发且不保存正文**，**暂无** `email.inbound` 收信转发、**暂无** `emailFunnel` 自动化邮件漏斗推送插件。

**Phase 3（`SCRM-007` 1v1 邮件工作台）拍板结论（✅ 2026-12-06 已确认选路径 1）**：
1. **路径 1（✅ 已选定，独立站零改造）**：发信直接走 **Cloudflare Email Sending / HQ 现有 `orders@域名`（或 `support@域名`）**，收信由 **Cloudflare Email Worker 实时转发**到 WA-SCRM Webhook（`POST /api/email/inbound`），1v1 邮件正文、线程（`In-Reply-To`）、附件与退订硬锁全在 SCRM `crm.db` 闭环；独立站后续若上营销漏斗再单向推 `email.funnel_updated`。
   - **重要边界备注（独立站实勘补充）**：`class-mail-domains.php` 第 145 行对**托管在投手独立 Cloudflare 账号里的域名**不会在 HQ 主 CF 账号自动创建 `orders@` 连接；Phase 3 开通发信与 Email Worker 收信路由前，须先按 7 个域名所属 CF 账号逐个核对配置。
2. ~~路径 2（原 PRD 模式 A，已放弃）~~：由独立站侧新建完整邮件网关代理（`POST /wp-json/scrm-bridge/v1/email/send`）+ 收信转发 + `email.storefront_sent` + `email.funnel_updated` 推送。

---

## 六、上线切流 Checklist（`SF-005`）

1. `vialcove-sandbox` 跑通：`hq.order.upserted`（含 `reship` / `chat_sale` / `v2` 多包裹）、`hq.order.lifecycle`（`trash`/`refunded`）、`hq.tracking.updated`（17TRACK v2.4）、`checkout.abandoned`、`customer.identified` / `customer.revisited`。
2. 确认 6 站 `wp-supply-fulfillment-bridge` 统一至 `v1.3.0+`，双机 `/srv/vialcove/store-plugins/` 文件一致。
3. 生产启用旁路插件 → 以 `isHistoricalBackfill: true` 分批回灌存量订单与客户 → 校验 0 误触发待办、0 匿名游客报错、0 双边 17TRACK 重复扣额。
