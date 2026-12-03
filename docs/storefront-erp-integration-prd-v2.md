# 独立站 / ERP 系统对接 WA-SCRM 标准开发需求文档（V2）

> **文档状态**：评审定稿版（可直接发给独立站 / ERP 技术团队评估排期）  
> **文档目标**：定义独立站矩阵、ERP/17TRACK 物流模块及 CRO 邮件系统与 WA-SCRM 中控数据池之间的标准数据契约、Webhook 推送协议、只读补拉 API 及鉴权规范。  
> **配套阅读**：WA-SCRM 内部架构改造详见 [wa-scrm-v2-architecture-plan.md](file:///d:/SCRM/docs/wa-scrm-v2-architecture-plan.md)

---

## 1. 项目背景与系统职责边界

当前 WA-SCRM 仅通过浏览器跳转链接承接部分已注册 WhatsApp 的客户，存在三个业务断点：
1. **客户指纹残缺**：客服无法在 SCRM 内看到客户完整的站内行为指纹（浏览足迹、收藏/关注商品、购物车商品、历史购单、归属投手、多站点记录）。
2. **非 WhatsApp 客户流失**：未注册 WhatsApp（或仅留邮箱）的弃单/成交客户无法进入跟进闭环。
3. **订单与物流脱节**：未注册 WhatsApp 的订单无法追踪，17TRACK 物流异常/妥投节点无法触达客服做主动安抚与复购跟进。

### 职责边界划分（严格单向真相源，避免双边数据打架）

| 能力域 | 唯一数据源（Source of Truth） | 职责说明 |
| :--- | :--- | :--- |
| **站内客户行为指纹**（浏览/加购/收藏/进站/投手归因） | **独立站** | 站内采集与聚合；随关键事件推送完整快照，并提供按需单客快照查询 API |
| **订单全生命周期 & 物流追踪**（下单 → 发货 → 17TRACK → 妥投/异常） | **独立站 / ERP** | 管理库存、打单、发货及 17TRACK 对接；状态变更时单向增量推送给 SCRM，并提供按时间补拉对账 API |
| **自动化 CRO 营销邮件**（弃单序列/营销活动/A-B 测试） | **独立站 CRO 邮件系统** | 负责规则驱动的自动化营销触达；需将系统已发邮件记录同步至 SCRM 时间线，避免与客服人工跟进撞车 |
| **人工多渠道跟进闭环**（WhatsApp + 1对1 邮件 + 跟进任务 + 协作者权限） | **WA-SCRM** | 消费上述数据并落库至主站统一幂等池，驱动客服催付、异常安抚、签收复购与跨客服协作 |

```mermaid
flowchart LR
  subgraph SF["独立站矩阵 / ERP / 17TRACK"]
    S1["站内埋点与客户档案<br/>(多独立子站)"]
    S2["订单与 ERP 履约<br/>(17TRACK 物流状态)"]
    S3["CRO 自动化邮件系统"]
  end

  subgraph SCRM["WA-SCRM 主站数据中控池"]
    W["统一 Webhook 接收网关<br/>POST /api/hub/events<br/>(HMAC-SHA256 + 幂等去重)"]
    DB[("统一幂等核心库 crm.db<br/>原子客户 / 全局订单 / 权限节点")]
    PULL["对账与手动同步拉取器"]
  end

  S1 -- "强事件 + 节流复访 Webhook" --> W
  S2 -- "订单/17TRACK 变更实时 Webhook" --> W
  S3 -- "系统发信时间线 Webhook (防撞车)" --> W
  W --> DB
  PULL -. "只读补拉 API (手动刷新 / 断网对账)" .-> S1
  PULL -. "只读订单补拉 API" .-> S2
```

---

## 2. 鉴权、安全与传输铁律（Server-to-Server）

全系统采用 **1 组主站级共享密钥（HMAC-SHA256）**，**不再按员工子站分配多套 Token**。

### 2.1 推送端点与请求头

- **统一接收地址**：`POST https://scrm.lunhuiyan.com/api/hub/events`
- **编码格式**：`Content-Type: application/json; charset=utf-8`
- **必带请求头**：

| Header | 必填 | 说明 |
| :--- | :---: | :--- |
| `X-SCRM-Timestamp` | **是** | Unix 秒级时间戳（整数），SCRM 仅接受前后 **±300 秒**以内的请求（防重放） |
| `X-SCRM-Event-Id` | **是** | 全局唯一事件 ID（建议 UUIDv7 或 `evt_<store>_<bizId>_<ver>`），用于**严格幂等去重** |
| `X-SCRM-Signature` | **是** | `sha256=<hex>`，计算方式：`HMAC_SHA256(SECRET, timestamp + "." + rawRequestBody)` |

### 2.2 响应、幂等与重试约定

- **成功响应**：`HTTP 200 OK`，返回 `{"ok": true, "eventId": "...", "duplicate": false, "customerId": "..."}`。
- **重复投递**：同一 `X-SCRM-Event-Id` 重复推送时，SCRM 直接返回 `HTTP 200 OK` + `{"ok": true, "duplicate": true}`，不重复写入。
- **乱序保护（关键！）**：所有对象均携带 ISO-8601 `updatedAt` 时间戳；SCRM 只在 `incoming.updatedAt >= existing.updatedAt` 时覆盖状态，防止网络延迟导致旧物流状态覆盖新状态。
- **独立站侧重试策略**：
  - 仅在网络超时（建议单次超时 10s）、`HTTP 429` 或 `HTTP 5xx` 时按指数退避重试（如 `10s → 30s → 2m → 10m → 30m`，最多 5 次）；
  - `HTTP 400 / 401 / 403` 属于参数或签名错误，**不要无限重试**，记入独立站告警日志。
  - 若重试耗尽仍失败，通过第 5 节的只读补拉 API 进行定时对账兜底。

---

## 3. 原子客户 12 项完整指纹规范（JSON Schema）

SCRM 主站按 **「规范化 E.164 手机号 > 规范化小写邮箱 > `storeDomain + storeCustomerId`」** 的优先级，将来自多独立子站的事件归并到同一个原子客户，并自动记录该客户所有来源子站。

### 3.1 业务字段对齐表

| # | 业务需求字段 | Schema 字段名 | 类型 | 必填 | 当前数据就绪度 & 规范说明 |
| :-: | :--- | :--- | :--- | :---: | :--- |
| 0 | 客户索引（唯一关联键） | `storeCustomerId` | `string` | 推荐 | 独立子站内客户主键，与 `storeDomain` 组合形成兜底唯一键 |
| 1 | 邮箱 | `email` | `string \| null` | 手机/邮箱至少其一 | 自动去空格转小写 |
| 2 | 手机号 | `phone` | `string \| null` | 手机/邮箱至少其一 | 强烈建议 E.164 格式（如 `+17876744579`） |
| 3 | 姓名 | `name` / `firstName` / `lastName` | `string \| null` | 否 | 传全名或拆分名姓均可 |
| 4 | 地址 | `address` (`street`, `city`, `state`, `country`) | `object \| null` | 否 | `country` 传 ISO-2（如 `US`），`state` 传省/州代码（如 `PR`） |
| 5 | 邮编 | `postalCode` | `string \| null` | 否 | 独立字段，方便物流区域与复购筛选 |
| 6 | 关注商品 | `followedProducts` | `ProductRef[]` | 否 | 已有数据：收藏夹 / Wishlist / 到货提醒商品列表（最多保留最近 30 条） |
| 7 | 购买商品 | `purchasedProducts` | `PurchasedProduct[]` | 否 | 已有数据：历史已购商品汇总（含累计件数与最近购买时间，最多 50 条） |
| 8 | 购物车商品 | `cartItems` | `CartItem[]` | 否 | 已有数据：当前未结账购物车商品快照（含加购时间、单价、数量） |
| 9 | 访问过什么产品 | `viewedProducts` | `ViewedProduct[]` | 否 | 已有数据：最近浏览商品足迹（按最近访问倒序，最多 30 条，含浏览次数与最后访问时间） |
| 10 | 进站时间 | `firstVisitedAt` / `lastVisitedAt` | `ISO-8601 \| null` | 否 | 已有数据：首次进站时间与最近一次复访进站时间 |
| 11 | 客户生日 | `birthday` | `YYYY-MM-DD \| null` | **预留可空** | **投流站当前传 `null`**；后续非投流私域营销站上线收集后直接回传，SCRM 端也支持客服手工补录 |
| 12 | 归属于哪个投手 | `mediaBuyer` | `string \| null` | **强推荐** | 已有数据：投手标识（如 `MG` / `lijun` / `guanghui`），同步附带 `attribution`（首次/末次 UTM、`placement`、`campaign`、`adName`） |
| 13 | 来源独立子站 | `storeDomain` / `storeId` | `string` | **必填** | 如 `vialcove.com`、`dalhoben.com`；用于区分来源独立站、员工认领与跨店协作成交统计 |

### 3.2 标准 `CustomerSnapshot` JSON Schema（Draft 2020-12）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://scrm.lunhuiyan.com/schemas/hub-customer-snapshot-v2.json",
  "title": "CustomerSnapshot",
  "type": "object",
  "required": ["storeDomain", "updatedAt"],
  "anyOf": [
    { "required": ["phone"] },
    { "required": ["email"] },
    { "required": ["storeCustomerId"] }
  ],
  "properties": {
    "storeId": { "type": "string", "maxLength": 64, "description": "独立站内部站点 ID（可选）" },
    "storeDomain": { "type": "string", "maxLength": 120, "description": "独立子站主域名，如 vialcove.com" },
    "storeCustomerId": { "type": ["string", "null"], "maxLength": 80 },
    "phone": { "type": ["string", "null"], "maxLength": 24, "description": "E.164 格式优先，如 +17876744579" },
    "email": { "type": ["string", "null"], "maxLength": 160 },
    "name": { "type": ["string", "null"], "maxLength": 80 },
    "firstName": { "type": ["string", "null"], "maxLength": 40 },
    "lastName": { "type": ["string", "null"], "maxLength": 40 },
    "birthday": { "type": ["string", "null"], "pattern": "^\\d{4}-\\d{2}-\\d{2}$", "description": "预留可空，待私域营销站采集" },
    "language": { "type": ["string", "null"], "maxLength": 16, "description": "客户站内语言，如 en / es" },
    "address": {
      "type": ["object", "null"],
      "properties": {
        "country": { "type": ["string", "null"], "maxLength": 8, "description": "ISO-2 国家码，如 US" },
        "state": { "type": ["string", "null"], "maxLength": 40, "description": "州/省代码，如 PR / TX" },
        "city": { "type": ["string", "null"], "maxLength": 80 },
        "street": { "type": ["string", "null"], "maxLength": 240 },
        "postalCode": { "type": ["string", "null"], "maxLength": 24 }
      }
    },
    "mediaBuyer": { "type": ["string", "null"], "maxLength": 60, "description": "归属投手代号/姓名" },
    "attribution": {
      "type": ["object", "null"],
      "properties": {
        "firstTouchSource": { "type": ["string", "null"] },
        "lastTouchSource": { "type": ["string", "null"] },
        "placement": { "type": ["string", "null"], "description": "如 Facebook_Mobile_Reels / Instagram_Reels" },
        "utmSource": { "type": ["string", "null"] },
        "utmMedium": { "type": ["string", "null"] },
        "utmCampaign": { "type": ["string", "null"] },
        "adName": { "type": ["string", "null"] },
        "landingUrl": { "type": ["string", "null"], "maxLength": 1000 }
      }
    },
    "firstVisitedAt": { "type": ["string", "null"], "format": "date-time" },
    "lastVisitedAt": { "type": ["string", "null"], "format": "date-time" },
    "followedProducts": {
      "type": "array",
      "maxItems": 30,
      "items": {
        "type": "object",
        "required": ["sku", "title"],
        "properties": {
          "productId": { "type": "string" },
          "sku": { "type": "string" },
          "title": { "type": "string" },
          "price": { "type": ["string", "number", "null"] },
          "currency": { "type": ["string", "null"] },
          "url": { "type": ["string", "null"] },
          "imageUrl": { "type": ["string", "null"] },
          "followedAt": { "type": ["string", "null"], "format": "date-time" }
        }
      }
    },
    "viewedProducts": {
      "type": "array",
      "maxItems": 30,
      "items": {
        "type": "object",
        "required": ["title"],
        "properties": {
          "productId": { "type": "string" },
          "sku": { "type": ["string", "null"] },
          "title": { "type": "string" },
          "url": { "type": ["string", "null"] },
          "viewCount": { "type": "integer", "minimum": 1 },
          "lastViewedAt": { "type": "string", "format": "date-time" }
        }
      }
    },
    "cartItems": {
      "type": "array",
      "maxItems": 30,
      "items": {
        "type": "object",
        "required": ["title", "qty"],
        "properties": {
          "productId": { "type": "string" },
          "sku": { "type": ["string", "null"] },
          "title": { "type": "string" },
          "variant": { "type": ["string", "null"] },
          "qty": { "type": "integer", "minimum": 1 },
          "unitPrice": { "type": ["string", "number"] },
          "currency": { "type": "string" },
          "addedAt": { "type": ["string", "null"], "format": "date-time" }
        }
      }
    },
    "purchasedProducts": {
      "type": "array",
      "maxItems": 50,
      "items": {
        "type": "object",
        "required": ["title", "totalQty"],
        "properties": {
          "productId": { "type": "string" },
          "sku": { "type": ["string", "null"] },
          "title": { "type": "string" },
          "variant": { "type": ["string", "null"] },
          "totalQty": { "type": "integer", "minimum": 1 },
          "lastPurchasedAt": { "type": "string", "format": "date-time" }
        }
      }
    },
    "tags": {
      "type": "array",
      "maxItems": 16,
      "items": { "type": "string", "maxLength": 40 }
    },
    "updatedAt": { "type": "string", "format": "date-time" }
  }
}
```

---

## 4. 订单流转与 17TRACK 物流状态规范

### 4.1 强制双状态枚举（支付/订单状态 与 物流状态分离）

**禁止把支付状态和物流状态混在同一个字段里**，独立站 / ERP 推送订单时必须按以下标准枚举映射：

#### `orderStatus`（交易状态）
| 枚举值 | 含义 | SCRM 联动动作 |
| :--- | :--- | :--- |
| `abandoned` | 弃单 / 支付未完成 | 触发催付跟进线索，展示结账恢复链接 `checkoutUrl` |
| `pending_payment` | 已下单待付款（如银行卡风控/待换链接） | 提醒客服发备用付款链接 |
| `paid` | 已付款成交 | 自动结清同单弃单状态，更新已购商品指纹 |
| `partially_refunded` | 部分退款 | 标记售后状态 |
| `refunded` | 全额退款 | 标记退款，供复盘分析 |
| `cancelled` | 订单已取消 | 关闭催付，记入客户时间线 |

#### `fulfillmentStatus`（17TRACK 标准化物流状态）
| 枚举值 | 对应 17TRACK 状态 | SCRM 订单中心联动 |
| :--- | :--- | :--- |
| `unfulfilled` | 未发货 / 备货中 | 正常展示 |
| `label_created` | `InfoReceived`（已打单/待揽收） | 展示运单号与承运商 |
| `in_transit` | `InTransit`（运输中） | 展示最新物流节点与时间 |
| `out_for_delivery` | `OutForDelivery`（派送中） | 高亮提示即将送达 |
| `delivered` | `Delivered`（已妥投签收） | 记录妥投时间，可触发签收关怀与复购提醒 |
| `exception` | `DeliveryFailure` / `Exception`（投递失败/清关滞留/退件） | **自动标红高亮 + 通知归属客服立即安抚处理** |
| `expired` | `Expired`（长期无轨迹更新） | **自动标黄预警，提示客服核查物流** |

### 4.2 标准 `OrderPayload` 结构

```json
{
  "storeDomain": "vialcove.com",
  "externalOrderId": "ord_9821734",
  "orderNumber": "#hang-141206101",
  "checkoutId": "chk_88921",
  "checkoutUrl": "https://vialcove.com/checkouts/chk_88921",
  "orderStatus": "paid",
  "fulfillmentStatus": "in_transit",
  "amount": "507.00",
  "currency": "USD",
  "mediaBuyer": "MG",
  "placedAt": "2026-12-03T13:20:00Z",
  "paidAt": "2026-12-03T13:35:00Z",
  "shippedAt": "2026-12-04T02:10:00Z",
  "deliveredAt": null,
  "items": [
    {
      "productId": "prod_tr40",
      "sku": "TR40",
      "title": "Tirzepatide - 40mg*10vials",
      "variant": "40mg x 10",
      "qty": 3,
      "unitPrice": "135.00"
    }
  ],
  "shipments": [
    {
      "trackingNumber": "9400111899223847123456",
      "carrier": "USPS",
      "carrierCode": "21051",
      "provider": "17TRACK",
      "status": "in_transit",
      "lastEventText": "Arrived at USPS Regional Facility, SAN JUAN PR",
      "lastEventAt": "2026-12-05T11:40:00Z",
      "trackingUrl": "https://t.17track.net/en#nums=9400111899223847123456"
    }
  ],
  "shippingAddress": {
    "name": "Jaime Rey",
    "phone": "+19192713434",
    "country": "US",
    "state": "PR",
    "city": "Caguas",
    "street": "123 Example Ave",
    "postalCode": "00725"
  },
  "updatedAt": "2026-12-05T11:42:00Z"
}
```

---

## 5. 标准事件清单与推送节奏控制

所有推送统一发往 `POST https://scrm.lunhuiyan.com/api/hub/events`，统一信封格式：

```json
{
  "eventId": "evt_vialcove_ord9821734_20261205114200",
  "eventType": "order.updated",
  "occurredAt": "2026-12-05T11:42:00Z",
  "storeDomain": "vialcove.com",
  "customer": { "...CustomerSnapshot..." },
  "order": { "...OrderPayload（订单类事件必填）..." },
  "emailLog": { "...系统邮件记录（仅 email.storefront_sent 必填）..." }
}
```

### 5.1 六类标准事件触发时机

| `eventType` | 触发时机 | 节流 / 去重规则 | 是否附带完整 `customer` 快照 |
| :--- | :--- | :--- | :---: |
| `customer.identified` | 新客首次留资（注册/留邮箱/留手机号）或修改个人资料 | 实时推送 | **是** |
| `customer.revisited` | **已识别老客**重新访问独立站、更新购物车或收藏商品 | **强制节流：同一客户每 30–60 分钟最多推 1 次；匿名访客严禁推送** | **是** |
| `checkout.abandoned` | 客户进入结账页留资后超时未支付（建议 15–30 分钟判定） | 同一 `checkoutId` 仅推 1 次 | **是** |
| `order.created` | 客户创建订单（含支付失败/待支付订单） | 实时推送 | **是** |
| `order.updated` | 订单支付成功、取消、退款，或 **17TRACK 物流状态变更** | 每次状态实质变化时实时推送（仅定时空跑无变化不要重复推） | 推荐带精简索引（或完整快照） |
| `email.storefront_sent` | 独立站 / CRO 系统向客户发出了自动营销信或订单通知信 | 实时或 1 分钟内聚合推送（防与 SCRM 人工邮件撞车） | 只需带客户索引（`phone`/`email`/`storeCustomerId`） |

---

## 6. 独立站 / ERP 需提供的 3 个只读查询 API（手动同步与断网对账）

为了支持**客服在 SCRM 里点「手动刷新客户指纹」**以及**网络异常后 100% 订单对账不漏单**，独立站 / ERP 需暴露以下 3 个极简只读接口（使用同一组 `HMAC-SHA256` 或 `X-API-Key` 鉴权）：

| 接口 | 用途 | 核心入参 & 出参 |
| :--- | :--- | :--- |
| `GET /api/scrm/customers/snapshot` | 客服手动点「同步最新指纹」时实时拉取 | 入参：`storeDomain` +（`phone` / `email` / `storeCustomerId` 任一）<br>出参：`{ ok: true, customer: CustomerSnapshot, recentOrders: OrderPayload[] }` |
| `GET /api/scrm/orders` | SCRM 定时/故障恢复按时间窗口补拉漏推订单 | 入参：`updatedSince`（ISO-8601）、`cursor`、`limit`（最大 100）<br>出参：`{ ok: true, items: [{ customer, order }], nextCursor }` |
| `GET /api/scrm/health` | 链路连通性探针（供 `/tech` 监控） | 出参：`{ ok: true, service: "storefront-erp", time: "..." }` |

---

## 7. CRO 邮件系统协同契约（待与独立站团队重点沟通项）

> 鉴于独立站侧可能规划复杂的 **CRO 自动化邮件系统**，为避免两套系统各自发信骚扰客户，本次对接先锁定以下**协同原则与两种可选落地模式**，待你与独立站团队沟通后二选一：

### 必选底线（无论选哪种模式都必须满足）
1. **防撞车时间线同步（`email.storefront_sent`）**：CRO 系统每向客户发出一封自动邮件（弃单召回、订单确认、物流播报、促销活动），均需推送精简元数据给 SCRM：
   ```json
   {
     "messageId": "<abc123@vialcove.com>",
     "from": "support@vialcove.com",
     "to": "buyer@example.com",
     "subject": "You left something in your cart",
     "category": "cro_abandoned_cart",
     "flowName": "Abandoned Checkout #1",
     "sentAt": "2026-12-03T14:00:00Z",
     "textPreview": "Hi Michael, we saved your items..."
   }
   ```
2. **人工介入静默信号（强烈建议预留）**：当 SCRM 客服对某个客户发起人工 1对1 邮件跟进或 WhatsApp 已回复成交时，SCRM 可回调独立站 `POST /api/scrm/cro/suppress`（如 `{ email, reason: "agent_active_followup", ttlHours: 72 }`），让 CRO 自动弃单序列暂停 72 小时，防止一边聊着一边收系统催单垃圾信。

### 1对1 人工客服邮件通道：两种可选架构（沟通时拍板）

| 对比维度 | 方案 A：SCRM 独立 1对1 邮件通道（推荐） | 方案 B：统一走独立站/CRO 邮件网关 |
| :--- | :--- | :--- |
| **发信方式** | SCRM 直连 Resend / AWS SES（用子站域名或专属子域如 `care@mail.vialcove.com`） | SCRM 调独立站 `POST /api/scrm/email/send` |
| **收信方式** | Cloudflare Email Routing + Email Worker 实时转发回 SCRM | 独立站接收客户回信后推 `email.inbound` Webhook 到 SCRM |
| **对独立站开发量** | **极低**（独立站只需推 `email.storefront_sent`，零发信/收信改造） | **中等**（独立站需维护发信代理、线程 `In-Reply-To` 与回信转发） |
| **与 CRO 融合度** | 通过 `suppress` 接口避免撞车；营销信和人工客服信天然域名/信誉隔离 | 全部在独立站同一发信体系下统一管控退订与黑名单 |

---

## 8. 联调与验收清单

- [ ] **鉴权与防重放**：正确签名返回 `200`；错误签名或时间戳超 5 分钟返回 `401`。
- [ ] **幂等去重**：同一 `X-SCRM-Event-Id` 连续重推 3 次，SCRM 仅落库 1 条记录，后 2 次返回 `duplicate: true`。
- [ ] **乱序保护**：先推 `delivered (12:00)` 再推旧事件 `in_transit (10:00)`，SCRM 保留 `delivered` 不回退。
- [ ] **12 项指纹完整落库**：无 WhatsApp 仅留邮箱的弃单客户推送后，SCRM 客户池正常建档并展示购物车/浏览足迹/关注商品/投手/来源独立站，`birthday: null` 不报错。
- [ ] **跨子站同一客户归并**：同一手机号先后在 `vialcove.com` 和 `dalhoben.com` 触发事件，SCRM 合并为 1 个原子客户，保留两笔独立订单与各自来源店铺/投手，并触发原客服与新客服协作通知。
- [ ] **复访节流**：同一客户 5 分钟内浏览 15 个商品页，独立站仅推送 1 次 `customer.revisited`。
- [ ] **17TRACK 异常预警**：推送 `fulfillmentStatus: "exception"` 后，SCRM 订单中心自动标红并通知归属客服。
- [ ] **手动刷新与断网对账**：SCRM 调用 `GET /api/scrm/customers/snapshot` 与 `GET /api/scrm/orders?updatedSince=...` 可实时拉回最新快照与漏推订单。
