# PRD：独立站 / HQ 与 WA-SCRM 订单价格明细补齐 & 产品报价快照架构升级

> **文档版本**：`v1.0`  
> **编写日期**：`2026-12-17`  
> **适用系统**：VialCove 独立站矩阵（`s0001` / `s0006`–`s0010` / `v2`）+ HQ 中枢（`vc-hq-scrm-sync`）↔ WA-SCRM V3（`scrm.lunhuiyan.com`）  
> **架构总原则**：**独立站 / HQ 是唯一的商品目录、价格与订单明细真源（Single Source of Truth）；SCRM 侧不再手工维护/上传 Excel 价格表，仅保存从独立站 / HQ 拉取的只读报价快照，并消费订单完整明细与费用结构。**

---

## 1. 背景与痛点

### 1.1 订单明细与费用结构缺口（阻塞 SCRM 客户档案订单明细卡）
实勘当前生产 HQ 接口 `GET /wp-json/scrm-bridge/v1/orders` 与推送事件 `POST /api/hq-sync/events` 后发现：
1. `items[]` 中 **每件商品的 `unitPrice` 均固定为 `"0.00"`**（例如 `#US20261212629` 实付 `$312.90`，两条商品均返回 `"unitPrice": "0.00"`）。
2. 缺失商品级展示字段：`spu`、`productName`、`spec`、`imageUrl`（缩略图）、`lineTotal`、`isGift`（满赠赠品标记）、`giftLabel`。
3. 缺失订单费用拆解字段：`subtotal`（商品总价）、`shippingFee`（运费）、`shippingMethod`（物流方式名称）、`protectionFee`（Shipping & Customs Protection）、`discount`（优惠金额）、`couponCodes`、`tax`（税费）。

> **SCRM 侧已完成前置适配（2026-12-17 上线）**：`scrm_orders_mirror` 已新增幂等 `pricing_json` 字段并完整透传 `items[]` 扩展字段；客户档案抽屉的「在途物流速览」与「订单与物流」卡片已内嵌**默认收起、点击展开**的订单明细小卡。HQ 一旦补推以下字段，SCRM 前端无需发版即可自动点亮完整图样（含缩略图、SPU/SKU/规格、满赠赠品徽标、单价 × 数量、小计、运费、Shipping & Customs Protection、优惠、税费与订单总价）。

### 1.2 报价表双源漂移痛点（SCRM 废弃 Excel 上传，改为只读消费独立站报价快照）
当前 SCRM 通过主管/子站手工上传 Excel（`VialCove_最新对外报价单.xlsx`，存于 `sharedPriceList` / `priceList`）驱动客服聊单报价弹窗与 AI 报价上下文，存在 4 类结构性隐患：
1. **价格与 SKU 漂移**：独立站调价、改规格、上下架新品、缺货或调整满赠门槛后，SCRM 手工表滞后，易导致客服报错价。
2. **运费与优惠规则割裂**：SCRM「确认报价」弹窗支持编辑运费与添加优惠券，但目前全靠客服手动输入，无法读取独立站真实运费档位、包邮门槛、Shipping & Customs Protection 费用及生效优惠码。
3. **无商品缩略图 / SPU 映射**：历史老单或缺少 `imageUrl` 的订单无法按 `SKU / SPU` 从本地快照补全商品缩略图。
4. **跨站价格差异无法表达**：7 个独立站未来若出现分站定价或分站活动，单一手工 Excel 难以按 `storeId` / `storeDomain` 精确映射。

---

## 2. 工程约束与鉴权规范（沿用现役 `SF-001`）

1. **零侵入旁路插件**：所有新增或增强接口均落于 HQ 旁路插件 `vc-hq-scrm-sync`（及必要时店铺侧只读快照桥接），**不修改** `peptide-core` / `peptide-hq` / `wp-supply-fulfillment-hub` 核心源码。
2. **统一鉴权（零新增密钥）**：沿用现役 `WA_SCRM_HQ_SECRET` 的 **HMAC-SHA256** 签名规范：
   - **GET 签名原文**：`"{timestamp}.{pathname}?{按参数名 ASCII 升序排列并 RFC3986 编码的 queryString}"`
   - **POST 签名原文**：`"{timestamp}.{rawJsonBodyString}"`
   - 请求头：`X-Hub-Timestamp`（Unix 秒，容忍 `±300s`）、`X-Hub-Signature: sha256=<hex>`（POST 另附 `X-Hub-Event-Id` 幂等键）。
3. **图片 URL 可直连原则**：商品 `imageUrl` 必须为**公开 HTTPS CDN / 店铺静态图直链**，禁止依赖后台登录 Cookie 或短期失效 Token；建议提供 `<= 320px` 缩略图尺寸以保证抽屉加载速度。
4. **全量异步非阻塞**：报价或订单变更推送仅走后台队列 / Action Scheduler，严禁阻塞前台结账与后台保存。

---

## 3. 需求模块 A（P0）：订单同步契约补齐（`items[]` + `pricing`）

### 3.1 涉及接口（双向保持一致）
- **实时推送**：`POST https://scrm.lunhuiyan.com/api/hq-sync/events`（`eventType`: `hq.order.upserted`）
- **拉取对账**：`GET https://vialcoveresearch.com/wp-json/scrm-bridge/v1/orders?cursor=<n>&limit=100`

### 3.2 `order.items[]` 字段契约（向后兼容增量）

| 字段 | 类型 | 必填 | 示例 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `sku` | string | 必填 | `"BB30"` | SKU 编码 |
| `spu` | string | **新增建议** | `"11265"` | SPU / 商品主编号 |
| `productName` | string | **新增建议** | `"BPC-157 + TB-500"` | 纯商品主名称（不含规格与赠品后缀） |
| `spec` | string | **新增建议** | `"30mg*10vials"` | 规格/变体文本 |
| `title` | string | 必填（保留兼容） | `"BPC-157 + TB-500 - 30mg*10vials"` | 完整标题（旧版兼容兜底） |
| `imageUrl` | string | **新增建议** | `"https://cdn.dalhoben.com/.../bb30-160.webp"` | 商品缩略图公开 HTTPS URL（缺省可为空串） |
| `qty` | int | 必填 | `1` | 数量（`>= 1`） |
| `unitPrice` | string | **修正必填** | `"279.00"` | **真实成交单价**（2 位小数字符串；赠品传 `"0.00"`，严禁将正常付费品传 `"0.00"`） |
| `lineTotal` | string | **新增建议** | `"279.00"` | 行小计（`unitPrice × qty` 或折后行小计，2 位小数字符串） |
| `isGift` | boolean | **新增建议** | `true` / `false` | 是否为满赠/附赠商品 |
| `giftLabel` | string | 可选 | `"满赠赠品"` | 赠品徽标文案（默认 `"满赠赠品"`） |

### 3.3 `order.pricing` 费用结构契约（向后兼容增量）

> SCRM 同时兼容嵌套对象 `order.pricing.*` 与扁平顶层字段（优先读取 `order.pricing`）。所有金额均使用 **2 位小数字符串**，币种复用 `order.currency`（默认 `"USD"`）。

| 字段 | 类型 | 必填 | 示例 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `pricing.subtotal` | string | **新增必填** | `"279.00"` | 商品价格小计（未含运费/保护费/税） |
| `pricing.shippingFee` | string | **新增必填** | `"19.00"` | 运费金额（包邮传 `"0.00"`） |
| `pricing.shippingMethod` | string | 建议 | `"Standard Tracked Air · FedEx (5-7 Business Days)"` | 运费渠道/时效描述 |
| `pricing.shippingDetail` | string | 可选 | `"基础运费 $19.00"` | 可选运费明细说明 |
| `pricing.protectionFee` | string | **新增建议** | `"14.90"` | 运输与清关保障费（无购买传 `"0.00"` 或省略） |
| `pricing.protectionLabel` | string | 可选 | `"Shipping & Customs Protection"` | 保障费展示名称 |
| `pricing.discount` | string | 建议 | `"0.00"` | 优惠券 / 满减总折扣正数金额（无折扣传 `"0.00"`） |
| `pricing.couponCodes` | string[] | 可选 | `["VIPFIRST10"]` | 订单使用的优惠码列表 |
| `pricing.tax` | string | 建议 | `"0.00"` | 税费金额 |
| `pricing.fees` | array | 可选 | `[{ "label": "Express Handling", "amount": "5.00" }]` | 其他附加费扩展项（如有） |

### 3.4 完整订单载荷示例（对应 `#US20261212629`）

```json
{
  "storeId": "s0010",
  "storeDomain": "dalhoben.com",
  "externalOrderId": "wc_12116",
  "orderNumber": "US20261212629",
  "orderRelationType": "normal",
  "orderStatus": "paid",
  "fulfillmentStatus": "label_created",
  "currency": "USD",
  "amount": "312.90",
  "refundedAmount": "0.00",
  "paymentMethod": "Credit Card",
  "placedAt": "2026-12-12T09:55:04.000Z",
  "paidAt": "2026-12-12T09:55:32.000Z",
  "updatedAt": "2026-12-12T09:56:00.000Z",
  "customerIdentity": {
    "storeCustomerId": "4821",
    "phone": "+17875551234",
    "email": "buyer@example.com",
    "name": "Benjamin Hanna"
  },
  "items": [
    {
      "spu": "11265",
      "sku": "BB30",
      "productName": "BPC-157 + TB-500",
      "spec": "30mg*10vials",
      "title": "BPC-157 + TB-500 - 30mg*10vials",
      "imageUrl": "https://dalhoben.com/wp-content/uploads/bb30-thumb.webp",
      "qty": 1,
      "unitPrice": "279.00",
      "lineTotal": "279.00",
      "isGift": false
    },
    {
      "spu": "11423",
      "sku": "BA10",
      "productName": "Bacteriostatic Water 0.9%",
      "spec": "10ml*10vials",
      "title": "Bacteriostatic Water 0.9% - 10ml*10vials",
      "imageUrl": "https://dalhoben.com/wp-content/uploads/ba10-thumb.webp",
      "qty": 1,
      "unitPrice": "0.00",
      "lineTotal": "0.00",
      "isGift": true,
      "giftLabel": "满赠赠品"
    }
  ],
  "pricing": {
    "subtotal": "279.00",
    "shippingFee": "19.00",
    "shippingMethod": "Standard Tracked Air · FedEx (5-7 Business Days)",
    "protectionFee": "14.90",
    "protectionLabel": "Shipping & Customs Protection",
    "discount": "0.00",
    "couponCodes": [],
    "tax": "0.00"
  },
  "shipments": [
    {
      "carrier": "FedEx",
      "trackingNumber": "386628253366",
      "status": "label_created"
    }
  ]
}
```

### 3.5 存量历史订单静默补齐要求
- HQ 侧补齐上述字段后，建议对**近 90 天内已付订单**执行一次批量静默回填（或推进 `changeSeq`）：
  - 若通过 Webhook 推送，**务必传 `isHistoricalBackfill: true`**，SCRM 将静默补全 `items_json` 与 `pricing_json`，不会重复触发新单通知、待办或等级变动。
  - 若仅后续追踪事件 (`hq.tracking.updated`) 推送时未携带 `items`/`pricing`，SCRM 侧已做防覆盖保护（不会清空已落库的明细与价格）。

---

## 4. 需求模块 B（P1）：产品报价快照架构升级（废弃 SCRM 手工报价表）

### 4.1 架构定位与职责边界

```mermaid
flowchart LR
  SF["独立站矩阵 / HQ 商品与价格真源\n(SKU / SPU / 售价 / 规格 / 缩略图 / 运费 / 满赠 / 优惠码)"]
  API["HQ 只读报价快照接口\nGET /wp-json/scrm-bridge/v1/catalog/snapshot\n+ 可选变更通知 catalog.snapshot.updated"]
  CACHE["WA-SCRM 报价快照缓存表\ncrm_catalog_snapshots (SQLite + PG 只读缓存)"]
  QUOTE["SCRM 聊单报价弹窗\n(自动带入最新售价/运费档/保护费/生效优惠码)"]
  AI["SCRM AI 助手报价上下文\n(拒绝过期 Excel 幻觉报价)"]
  MINI["SCRM 订单明细小卡\n(SKU/SPU 缺图时按快照自动补全缩略图)"]

  SF --> API
  API -->|"定时拉取 + ETag + 变更触发"| CACHE
  CACHE --> QUOTE
  CACHE --> AI
  CACHE --> MINI
```

- **真源归属**：独立站 / HQ 负责全部商品上下架、SKU/SPU 维护、售价调整、运费模板、保障费比例、满赠规则与公开优惠码管理。
- **SCRM 侧定位**：
  - **不再提供**主管/子站手工上传或编辑 Excel 价格表入口（改造落地并验证稳定后下线原有 `priceList` Excel 上传 UI，历史手动表只读归档/平滑退役）。
  - **仅保存只读快照**：SCRM 后台定时拉取（建议每 `15–30` 分钟 + 支持 `If-None-Match` / `version` 304 轻量检测）+ 支持 HQ 商品改价后主动推送轻量失效通知 + 主管/客服界面提供一键「立即同步报价快照」按钮。
  - **高可用降级**：快照持久化落盘于 SCRM 本地 `crm.db`（并影子同步至 PG），即使 HQ 瞬时维护/超时，SCRM 报价弹窗与 AI 仍可继续读取最近一次成功快照，并在界面诚实标注 `报价快照同步于 MM-DD HH:mm`（超过 24 小时提示「快照较旧，建议核对独立站」）。

### 4.2 HQ 侧需暴露的只读报价快照接口

#### 接口 1：`GET /wp-json/scrm-bridge/v1/catalog/snapshot`
- **鉴权**：HMAC-SHA256 GET（复用 `WA_SCRM_HQ_SECRET`）。
- **可选 Query 参数**：
  - `storeId`：可选；不传则返回全局基准报价快照 + 可选分站覆盖（`storeOverrides`），传入如 `s0010` 时返回该站生效的完整合并视图。
  - `ifVersion`（或标准 `If-None-Match`）：可选；若当前 `snapshotVersion` 未变化，直接返回 `304 Not Modified`（或 `200 { "ok": true, "unchanged": true, "snapshotVersion": "..." }`），零带宽开销。
- **响应 JSON 契约**：

```json
{
  "ok": true,
  "snapshotVersion": "cat_20261217_010000_9f3a2c",
  "generatedAt": "2026-12-17T01:00:00.000Z",
  "currency": "USD",
  "source": "vialcove-hq",
  "items": [
    {
      "spu": "11265",
      "sku": "BB30",
      "shortCode": "BB30",
      "productName": "BPC-157 + TB-500",
      "spec": "30mg*10vials",
      "displayTitle": "BPC-157 + TB-500 30mg*10vials",
      "category": "Peptide Blends",
      "imageUrl": "https://dalhoben.com/wp-content/uploads/bb30-thumb.webp",
      "unitPrice": "279.00",
      "compareAtPrice": "319.00",
      "currency": "USD",
      "status": "active",
      "stockStatus": "in_stock",
      "isGiftEligible": false,
      "aliases": ["BPC+TB 30mg", "BB30"],
      "tierPricing": [
        { "minQty": 3, "unitPrice": "265.00" },
        { "minQty": 5, "unitPrice": "250.00" }
      ],
      "sortOrder": 10,
      "updatedAt": "2026-12-16T18:20:00.000Z"
    },
    {
      "spu": "11001",
      "sku": "TR5",
      "shortCode": "TR5",
      "productName": "Tirzepatide",
      "spec": "5mg*10vials",
      "displayTitle": "Tirzepatide 5mg*10vials",
      "category": "GLP-1",
      "imageUrl": "https://dalhoben.com/wp-content/uploads/tr5-thumb.webp",
      "unitPrice": "42.00",
      "compareAtPrice": null,
      "currency": "USD",
      "status": "active",
      "stockStatus": "in_stock",
      "isGiftEligible": false,
      "aliases": ["Tirz 5", "TR5"],
      "tierPricing": [],
      "sortOrder": 1,
      "updatedAt": "2026-12-16T18:20:00.000Z"
    }
  ],
  "shippingRules": [
    {
      "code": "standard_air_fedex",
      "label": "Standard Tracked Air · FedEx (5-7 Business Days)",
      "fee": "19.00",
      "freeThreshold": "300.00",
      "isDefault": true,
      "regions": ["US", "PR"]
    },
    {
      "code": "express_fedex",
      "label": "Express Priority · FedEx (3-5 Business Days)",
      "fee": "35.00",
      "freeThreshold": null,
      "isDefault": false,
      "regions": ["US", "PR"]
    }
  ],
  "protectionRule": {
    "enabled": true,
    "label": "Shipping & Customs Protection",
    "mode": "percent_or_flat",
    "ratePercent": 5.0,
    "minFee": "9.90",
    "maxFee": "29.90",
    "defaultSelected": false
  },
  "giftRules": [
    {
      "id": "gift_ba10_over_150",
      "label": "满 $150 赠 Bacteriostatic Water 0.9% (BA10)",
      "minSubtotal": "150.00",
      "giftSku": "BA10",
      "giftQty": 1
    }
  ],
  "couponPresets": [
    {
      "code": "VIPFIRST10",
      "label": "首单立减 10%",
      "type": "percent",
      "value": "10",
      "minSubtotal": "0.00",
      "expiresAt": null
    }
  ],
  "storeOverrides": {
    "s0007": {
      "priceAdjustments": {},
      "disabledSkus": []
    }
  }
}
```

#### 接口 2（可选增强）：实时失效通知 `POST https://scrm.lunhuiyan.com/api/hq-sync/events`
- 当独立站 / HQ 修改商品售价、上下架状态、运费规则或优惠码时，可异步发送 1 条轻量事件通知 SCRM 立即拉取最新快照（避免等 15 分钟轮询周期）：
```json
{
  "eventId": "evt_cat_20261217_010000",
  "eventType": "hq.catalog.updated",
  "occurredAt": "2026-12-17T01:00:00.000Z",
  "storeId": "all",
  "snapshotVersion": "cat_20261217_010000_9f3a2c"
}
```

### 4.3 SCRM 侧消费规划（独立站 / HQ 接口就绪后 SCRM 立即对接）

| SCRM 模块 | 当前实现 | 接入报价快照后的目标行为 |
| :--- | :--- | :--- |
| **聊单「报价」&「确认报价」弹窗** | 读取手工上传的 `sharedPriceList` Excel；运费和优惠券靠客服手工填写 | 自动展示快照商品（含缩略图、`SKU`/`SPU`、实时单价、缺货警告徽标）；自动预填对应地区/满额包邮的默认运费档位、可选勾选保障费、自动提示满赠赠品与可用优惠码（仍保留客服单次聊单内手工微调金额的能力，不写回真源） |
| **AI 助手 / 自动报价参考** | 读取手工 Excel 行文本 | 直接注入最新 `active` 且 `in_stock` 快照条目，自动规避已下架/缺货 SKU 报错价 |
| **客户档案订单明细小卡** | 优先展示订单行自带 `imageUrl`；无图时显示 SKU 首字母徽标 | 若历史订单行未带 `imageUrl` 或 `spu`，按 `sku` 从本地报价快照自动补全缩略图与 `SPU`（**注：历史订单的成交单价与总价永远以订单真源 `scrm_orders_mirror` 为准，绝不用当前目录价覆盖历史实付单价**） |
| **价格表管理页（导航栏「价格表」）** | 允许上传/删除 `.xlsx` 文件 | 改为只读「独立站报价快照视图」：展示同步时间、版本号、各品类 SKU/售价/库存/运费/满赠/优惠码 + 一键「立即刷新快照」按钮，彻底移除手工 Excel 上传入口 |

---

## 5. 分阶段落地与联调验收清单

### Phase 1（P0 · 预计 0.5–1 天）：订单明细与费用结构补推
- [ ] **HQ 侧**：在 `vc-hq-scrm-sync` 的 `hq.order.upserted` 与 `GET /wp-json/scrm-bridge/v1/orders` 中补全 `items[]` 真实 `unitPrice`、`lineTotal`、`spu`、`productName`、`spec`、`imageUrl`、`isGift` 及 `pricing`（`subtotal`/`shippingFee`/`shippingMethod`/`protectionFee`/`discount`/`couponCodes`/`tax`）。
- [ ] **HQ 侧**：对近 90 天存量已付单执行一次带 `isHistoricalBackfill: true` 的静默回填（或推进游标）。
- [ ] **联调验收**：打开 SCRM 客户档案抽屉（如 `#US20261212629`），展开物流追踪与订单卡片内的折叠明细小卡，核对：
  1. 商品缩略图、名称、`满赠赠品` 徽标、`SPU / SKU / 规格` 完整展示；
  2. `单价 × 数量`、`小计`、`商品价格`、`运费`、`Shipping & Customs Protection`、`税费`、`订单总价` 与 HQ 后台误差为 `$0.00`；
  3. 后续 17TRACK 物流状态更新推送不会覆盖已存商品与价格明细。

### Phase 2（P1 · 预计 1–2 天）：产品报价快照接入与手工报价表退役
- [ ] **HQ / 独立站侧**：上线 `GET /wp-json/scrm-bridge/v1/catalog/snapshot`（支持 `ifVersion` 304 与可选 `storeId`），可选开启 `hq.catalog.updated` 轻量推送。
- [ ] **SCRM 侧**：新增 `crm_catalog_snapshots` 只读缓存表与 15 分钟轮询 + 手动刷新按钮；聊单报价弹窗、AI 上下文、订单缺图补全切换至报价快照；平滑下线手工 Excel 报价表上传入口。
- [ ] **联调验收**：
  1. 独立站调整任一 SKU 价格/缺货状态后，SCRM 在触发同步（或 15 分钟内）自动反映新价格与库存状态；
  2. 聊单报价弹窗可自动套用快照运费规则、保障费与优惠码，并生成带明细的待发送报价文案（不自动直发）；
  3. 模拟 HQ 503/超时时，SCRM 报价弹窗仍可稳定读取本地缓存快照并显示上次同步时间提示。

---

## 6. 双方待确认的小问题（交接核对项）

1. **分站价格一致性**：当前 7 个站点（`s0001`/`s0006`–`s0010`/`v2`）的 SKU 售价、运费与优惠码是否全局统一？如存在单站独立定价，请确认由 `storeOverrides[storeId]` 返回差异还是按 `?storeId=` 分站拉取。
2. **历史 WooCommerce 订单费用字段名**：不同站点中 `Shipping & Customs Protection` 在 WooCommerce `order_item_fee` 中的元数据键名是否统一（避免部分站点漏提取保护费）？
3. **缩略图 CDN 访问策略**：商品图 URL 是否受 Cloudflare Hotlink Protection / 防盗链限制？如有限制，请放行 `scrm.lunhuiyan.com` Referer 或提供无 Referer 限制的公共缩略图 URL。
