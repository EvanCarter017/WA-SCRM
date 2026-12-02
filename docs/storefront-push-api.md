# WA Desk SCRM 独立站弃单 / 下单推送 API 接入文档

> **版本**：v1.2（支持后台电话图标一键深链跳转建档 + 服务端自动推送 API + 自动过滤未注册 WA）  
> **服务端推送接口**：`POST https://scrm.lunhuiyan.com/api/hooks/store`  
> **前端一键跳转建档**：`https://scrm.lunhuiyan.com/#new-customer?phone=...&name=...`（或 `?phone=...&name=...`）  
> **运维与密钥管理后台**：`https://scrm.lunhuiyan.com/tech` → **「独立站接入 API」**

---

## 1. 功能概览

本接口用于将独立站（自研独立站、Shopify Flow、WooCommerce、Shopline、n8n、Zapier 等）产生的 **弃单（Abandoned Checkout）**、**新下单（Order Created）**、**已付款（Order Paid）**、**取消/退款（Order Cancelled）** 客户信息实时推送到 WA Desk SCRM。

推送进入 SCRM 后，系统会自动完成以下动作：

1. **精准路由到对应员工子站**：**生产强烈推荐「Token 固定绑定子站」作为主路由**（与员工 WhatsApp 换号/封号彻底解耦），同时也兼容 `waPhone`、`site` 与老客手机号兜底。
2. **自动过滤未注册 WhatsApp 号码**：对于新客户手机号，后端会通过目标子站的 OpenWA 实时检测是否已注册 WhatsApp（10 分钟同号缓存；老客直接跳过检测）：
   - **已注册**：携带核验后的 `waChat` 自动建档入库；
   - **未注册 WhatsApp**：直接忽略，**不写入 SCRM 客户档案与会话列表**，仅在 `/tech` 推送日志中记一条 **`未注册WA已忽略`**，并向独立站返回 `200 {"ok": true, "skipped": true, "reason": "wa-not-registered"}`（防止 Webhook 死循环重试）。
3. **自动建档或合并老客户**：按归一化后的国际手机号自动匹配；新客户自动建档，已有老客户自动合并补充资料（不覆盖员工已修改的客户备注名）。
4. **自动写入订单 / 弃单明细**：商品明细、金额币种、店铺域名、收货地址、下单邮箱、客户留言、弃单恢复结账链接均自动呈现在 360° 客户档案的「订单追踪」与「全部轨迹」中。
5. **自动打标与转化升级**：
   - 弃单自动打 **`独立站弃单`** 标签；
   - 下单 / 已付款自动打 **`独立站下单`** 标签，并自动移除该客户原有的 **`独立站弃单`** 标签（同一 `checkoutId` 或单号会直接把弃单卡片升级为正式订单）；
   - 取消 / 退款自动打 **`独立站取消`** 标签；
   - 仅建档、写明细与打标，**不会自动创建跟进待办**。
6. **零冲突异步入档**：采用独立事件队列（`store-events.db` + `storeCursor`），员工正在聊天时 **5 秒内静默自动同步**，绝不触发 `409` 页面冲突；员工离线时事件持久化排队，下次打开页面立刻补齐。

```mermaid
flowchart LR
    A["独立站 / n8n / Zapier"] -->|"POST /api/hooks/store (Bearer / X-API-Key)"| B["WA Desk SCRM 网关"]
    B --> C{"路由决策引擎"}
    C -->|"1. Token 固定绑定"| D["指定员工子站"]
    C -->|"2. 匹配员工 WA 号"| D
    C -->|"3. 显式 site 参数"| D
    C -->|"4. 老客手机号归属"| D
    D --> E["幂等去重并落盘 store-events.db"]
    E -->|"员工在线 5s 内 / 上线即同步"| F["客户建档合并 + 订单追踪 + 自动打标"]
```

---

## 2. 接入前准备（生成 API Token）

1. 打开 Tech 运维控制台：`https://scrm.lunhuiyan.com/tech`（独立运维密码登录，不影响主站业务账号）。
2. 在左侧导航点击 **「独立站接入 API」**。
3. 在 **「独立站 API Token 管理」** 区域填写信息并点击 **「生成 API Token」**：
   - **Token 备注名**（必填）：例如 `欧美站-光辉专属` 或 `独立站总推送通道`。
   - **路由绑定方式**：
     - **模式 A（推荐单店/单销售）**：直接固定绑定到某个员工子站（如 `guanghui`、`mango`、`lijun`）。独立站推送时无需关心子站名；若该子站绑定了多个 WhatsApp 号码，可在「绑定指定员工 WA 号」处指定默认号，或在每次请求里传 `waPhone` 动态落到对应号。
     - **模式 B（推荐多销售/单独立站绑定多 WA 号）**：选择「全站动态路由」，同一个 Token 可供所有独立站共用，每次推送通过请求里的 `waPhone`（员工 WhatsApp 号）或 `site` 字段自动路由到对应子站。
   - **默认店铺域名**（选填）：例如 `vialcove.com`，当请求未传 `store` 字段时自动补全。
4. **立即复制保存明文 Token**（以 `scrm_live_` 开头）。出于安全要求，服务端仅保存其 SHA-256 哈希，明文**仅在创建成功时展示一次**；如需更换可随时停用或删除旧 Token。

---

## 3. 请求基础规范

| 项目 | 说明 |
| :--- | :--- |
| **Endpoint** | `POST https://scrm.lunhuiyan.com/api/hooks/store` |
| **Content-Type** | `application/json`（必填，否则返回 `400`） |
| **鉴权头（二选一）** | `Authorization: Bearer scrm_live_xxx` 或 `X-API-Key: scrm_live_xxx` |
| **单次请求体上限** | `128 KB`（超出返回 `413`） |
| **频率限制** | 单 Token `120 次 / 分钟`（超出返回 `429`） |
| **超时建议** | 调用方建议设置 `10s` 超时，遇 `5xx` 或网络抖动可带相同 `eventId` 安全重试 |

---

## 4. 子站路由优先级

系统按以下严格顺序决定推送进入哪个员工子站及哪个 WhatsApp 接待号：

| 优先级 | 触发条件 | 响应 `routeBy` 值 | 异常行为 |
| :---: | :--- | :--- | :--- |
| **①** | **Token 固定绑定了子站** | `token` | 若请求里同时传了不同的 `site`，返回 `403 site-mismatch` 防止越权跨站；若目标子站已停用返回 `422 site-disabled`。若请求传了 `waPhone` 且匹配该子站下的某个 WA 号，会精准绑定到该接待号。 |
| **②** | **全站 Token + 请求传了员工 WA 号**（`waPhone` 等） | `wa-phone` | 自动清洗 `+`、空格、短横线等符号并匹配全部启用子站已绑定的员工 WhatsApp 号，精准落到该子站和该接待号。未匹配到任何启用子站时返回 `422 wa-phone-not-found`。 |
| **③** | **全站 Token + 请求传了子站 ID**（`site` 等） | `site` | 匹配启用中的员工子站 ID（如 `guanghui`、`mango`）。子站不存在或已停用返回 `422 unknown-site`。 |
| **④** | **全站 Token 且未传 `waPhone`/`site`** | `existing-customer` | 扫描所有启用子站查找该客户手机号是否已建档；若唯一命中 1 个子站则自动归入原销售，否则返回 `422 route-unresolved`。 |

---

## 5. 请求参数详解

接口同时兼容 **标准嵌套结构**（`customer: {...}`, `order: {...}`）与 **顶层平铺结构**（适合 n8n / Zapier / 简易脚本），并对常见电商平台字段名做了别名兼容。

### 5.1 顶层字段

| 字段名 | 类型 | 必填 | 兼容别名 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `event` | string | **是** | `type`, `topic`, `eventType` | 业务事件类型，见 [5.2 支持的事件类型](#52-支持的事件类型) |
| `eventId` | string | 否 | `event_id`, `externalId`, `external_id`, `idempotencyKey` | 幂等去重唯一 ID（最长 80 字符），强烈建议传独立站事件 ID |
| `waPhone` | string | 否 | `wa_phone`, `sellerPhone`, `seller_phone`, `staffPhone`, `staff_phone`, `whatsapp` | 独立站绑定的**员工 WhatsApp 号码**（含国际区号，如 `+13039444124`），用于路由子站及指定接待号 |
| `site` | string | 否 | `siteId`, `site_id`, `owner` | 直接指定目标员工子站 ID（如 `guanghui`） |
| `store` | string | 否 | `domain`, `shop` | 独立站域名或店铺名（最长 80 字符；留空则使用 Token 默认店铺） |
| `source` | string | 否 | — | 客户进线渠道（最长 40 字符，默认 `独立站`） |
| `occurredAt` | string / number | 否 | `occurred_at`, `createdAt` | 弃单或下单时间（ISO 8601 字符串或 Unix 秒/毫秒时间戳；默认服务端接收时间） |
| `tags` | string[] | 否 | — | 额外自定义标签数组（最多 12 个，每个最长 30 字符）；系统会自动叠加 `独立站弃单` / `独立站下单` |
| `customer` | object | 推荐 | 也可直接平铺到顶层 | 客户信息对象，见 [5.3 客户字段](#53-客户字段-customer) |
| `order` | object | 否 | `checkout`（或平铺到顶层） | 订单 / 弃单信息对象，见 [5.4 订单 / 弃单字段](#54-订单--弃单字段-order--checkout) |

### 5.2 支持的事件类型

| 标准值 | 兼容别名 | SCRM 自动标签变化 | 默认支付状态 |
| :--- | :--- | :--- | :--- |
| `abandoned_checkout` | `abandoned`, `abandoned_cart`, `cart_abandoned`, `checkout_abandoned`, `checkout`, `checkouts/create`, `checkouts/update` | 添加 **`独立站弃单`** | `unpaid` |
| `order_created` | `order`, `order_placed`, `new_order`, `checkout_completed`, `orders/create` | 添加 **`独立站下单`**，并自动移除 `独立站弃单` | `pending` |
| `order_paid` | `paid`, `payment_succeeded`, `orders/paid` | 添加 **`独立站下单`**，并自动移除 `独立站弃单` | `paid` |
| `order_cancelled` | `order_canceled`, `cancelled`, `canceled`, `refunded`, `orders/cancelled` | 添加 **`独立站取消`** | `cancelled` |

### 5.3 客户字段（`customer`）

| 字段名 | 类型 | 必填 | 兼容别名（支持顶层平铺） | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `phone` | string | **是** | `whatsapp`, `mobile`, `customerPhone`, `customer_phone` | 客户手机号 / WhatsApp 号，需含国际区号（清洗后 7–15 位数字，如 `+17876744579` 或 `1 (787) 674-4579` 均可自动归一化） |
| `name` | string | 否 | `customerName`, `customer_name`, `first_name` + `last_name` | 客户姓名（最长 60 字符；留空默认以手机号命名） |
| `email` | string | 否 | `customerEmail` | 客户邮箱（最长 120 字符） |
| `country` | string | 否 | — | 国家 / 地区代码或名称（如 `US`、`PR`、`MX`） |
| `city` | string | 否 | — | 城市（最长 60 字符） |
| `language` | string | 否 | — | 客户语言（如 `English`、`Español`） |
| `note` | string | 否 | `order.note`, 顶层 `note` | 客户留言 / 备注（最长 500 字符） |

### 5.4 订单 / 弃单字段（`order` / `checkout`）

| 字段名 | 类型 | 必填 | 兼容别名（支持顶层平铺） | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `number` | string | 否 | `orderNumber`, `order_number`, `orderId`, `order_id`, `id` | 订单号或弃单号（最长 48 字符；留空则使用 `checkoutId` 或自动生成 `CHK-` / `ORD-` 编号） |
| `checkoutId` | string | 否 | `checkout_id` | 弃单唯一 ID（最长 64 字符）。**强烈建议弃单和后续转化订单携带相同的 `checkoutId`**，SCRM 会自动把原弃单卡片原地升级为正式订单 |
| `amount` | number / string | 否 | `total`, `totalPrice`, `total_price` | 总金额（自动保留最多两位小数，如 `189.5` 或 `"189.50"`） |
| `currency` | string | 否 | — | 币种代码（默认有金额时为 `USD`） |
| `paymentStatus` | string | 否 | `payment_status`, `financial_status` | 可选值：`unpaid`、`pending`、`paid`、`refunded`、`cancelled` |
| `checkoutUrl` | string | 否 | `checkout_url`, `abandoned_checkout_url` | 弃单恢复结账链接（仅接受 `http://` 或 `https://`，最长 500 字符）；员工可在档案里一键复制发给客户 |
| `shippingAddress` | string / object | 否 | `shipping_address`, `customer.address` | 收货地址：支持纯字符串，也支持标准地址对象 `{ address1, address2, city, province, zip, country }` 自动拼接 |
| `items` | array | 否 | `line_items`, `lineItems` | 商品列表（最多 50 条），每项支持：`name`（别名 `title`/`productName`）、`sku`、`variant`（别名 `variant_title`/`spec`）、`qty`（别名 `quantity`，默认 `1`）、`price`（别名 `unitPrice`） |

---

## 6. 幂等去重机制

为避免独立站 Webhook 重试造成重复建单或重复时间线记录，接口内置两层幂等去重：

1. **优先按 `eventId` 去重**：去重键为 `eid:<siteId>:<eventId>`。
2. **未传 `eventId` 但传了单号 / `checkoutId`**：去重键为 `ord:<siteId>:<event>:<orderNumber>:<phoneDigits>`。

命中去重时，服务端直接返回 **`HTTP 200`** 且 `duplicate: true`（包含原始 `seq` 与 `receivedAt`），调用方可按正常成功处理，无需重发。

> **提示**：同一个 `checkoutId` 先推 `abandoned_checkout`，客户付款后再推 `order_paid` 时，因为 `event` 不同不会被误判重复；进入员工工作台后，系统会通过相同的 `checkoutId` 自动把那条弃单记录升级为「已付款订单」并切换标签。

---

## 7. 响应格式与错误码

### 7.1 成功响应（`HTTP 200 OK`）

**正常入队（客户已注册 WhatsApp 或为已有老客）**：

```json
{
  "ok": true,
  "duplicate": false,
  "skipped": false,
  "waRegistered": true,
  "waCheck": "registered",
  "waChat": "17876744579@c.us",
  "seq": 12,
  "event": "abandoned_checkout",
  "site": "guanghui",
  "accountId": "amx3h3kv62peh",
  "routeBy": "token",
  "customerPhone": "+17876744579",
  "orderNumber": "CHK-88921",
  "receivedAt": "2026-12-02T08:15:02.123Z"
}
```

**未注册 WhatsApp 被自动忽略（仍返回 `HTTP 200`，避免调用方无效重试）**：

```json
{
  "ok": true,
  "duplicate": false,
  "skipped": true,
  "reason": "wa-not-registered",
  "waRegistered": false,
  "waCheck": "unregistered",
  "seq": 13,
  "event": "abandoned_checkout",
  "site": "guanghui",
  "accountId": "amx3h3kv62peh",
  "routeBy": "token",
  "customerPhone": "+14085550000",
  "orderNumber": "CHK-88922",
  "receivedAt": "2026-12-02T08:16:10.456Z"
}
```

> `waCheck` 取值说明：`existing`（子站已有老客，免检放行）、`registered`（OpenWA 核验已注册 WA）、`unregistered`（核验未注册，已忽略不建档）、`unchecked`（推送瞬间子站 WA 离线，暂入队并在子站页面在线时补检过滤）。

### 7.2 错误响应与排查对照表

错误统一返回 `{ "ok": false, "error": "<错误码>" }`：

| HTTP 状态码 | `error` 错误码 | 原因说明 | 处理建议 |
| :---: | :--- | :--- | :--- |
| `400` | `invalid-request` | 非 JSON 请求体或 `Content-Type` 不是 `application/json` | 确认请求头包含 `Content-Type: application/json` 且 Body 为合法 JSON 对象 |
| `400` | `invalid-event` | 缺少或不支持的 `event` 字段 | 改用 `abandoned_checkout`、`order_created`、`order_paid`、`order_cancelled` |
| `400` | `invalid-phone` | 客户手机号缺失或清洗后不足 7 位 / 超过 15 位 | 传入带国际区号的客户手机号（如 `+17876744579`） |
| `401` | `unauthorized` | 缺少 Token、Token 错误或已被停用/删除 | 检查 `Authorization: Bearer` 或 `X-API-Key` 头，并在 `/tech` 确认 Token 为「启用中」 |
| `403` | `site-mismatch` | 使用固定绑定某子站的 Token，却在请求中传了另一个 `site` | 去掉请求中的 `site` 字段，或改用「全站动态路由」Token |
| `413` | `too-long` | 请求体超过 `128 KB` | 精简冗余字段（`items` 最多保留 50 条） |
| `422` | `wa-phone-not-found` | 请求里的 `waPhone` 未匹配到任何启用子站已绑定的员工 WA 号 | 检查该员工 WA 号是否已在对应子站登录绑定，且区号完整一致 |
| `422` | `unknown-site` | 请求里的 `site` 不存在或对应员工账号已停用 | 在 `/tech` 确认目标子站 ID 拼写正确且处于启用状态 |
| `422` | `site-disabled` | Token 固定绑定的员工子站已被停用 | 更换路由目标或重新启用该员工账号 |
| `422` | `route-unresolved` | 使用全站 Token 且未传 `waPhone`/`site`，同时该客户不是唯一归属的老客 | 改用固定绑定子站的 Token，或在请求中传入 `waPhone` / `site` |
| `429` | `rate-limited` | 单 Token 超过 `120 次 / 分钟` 限流阈值 | 退避几秒后重试（带相同 `eventId`） |

---

## 8. 多语言接入示例

### 8.1 cURL（弃单推送 — 按员工 WhatsApp 号路由）

```bash
curl -X POST "https://scrm.lunhuiyan.com/api/hooks/store" \
  -H "Authorization: Bearer scrm_live_YOUR_TOKEN_HERE" \
  -H "Content-Type: application/json" \
  -d '{
    "event": "abandoned_checkout",
    "eventId": "evt_chk_88921",
    "waPhone": "+13039444124",
    "store": "vialcove.com",
    "customer": {
      "phone": "+17876744579",
      "name": "Maria Lopez",
      "email": "maria@example.com",
      "country": "PR",
      "note": "结账页输入运费后离开"
    },
    "order": {
      "number": "CHK-88921",
      "checkoutId": "chk_88921",
      "amount": 189.50,
      "currency": "USD",
      "checkoutUrl": "https://vialcove.com/checkouts/88921",
      "shippingAddress": "123 Calle Luna, San Juan, PR 00901",
      "items": [
        { "name": "Starter Kit", "sku": "VC-01", "variant": "Black", "qty": 2, "price": 94.75 }
      ]
    },
    "tags": ["高客单"]
  }'
```

### 8.2 cURL（客户完成付款 — Token 已绑定子站时极简平铺写法）

```bash
curl -X POST "https://scrm.lunhuiyan.com/api/hooks/store" \
  -H "X-API-Key: scrm_live_BOUND_SITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "event": "order_paid",
    "eventId": "evt_ord_10482",
    "phone": "+17876744579",
    "name": "Maria Lopez",
    "orderNumber": "#10482",
    "checkoutId": "chk_88921",
    "amount": 189.50,
    "currency": "USD",
    "shippingAddress": "123 Calle Luna, San Juan, PR 00901",
    "items": [
      { "name": "Starter Kit", "qty": 2, "price": 94.75 }
    ]
  }'
```

### 8.3 Node.js（独立站后端 / Cloudflare Worker / Next.js API）

```js
async function pushToScrm({ event, eventId, waPhone, customer, order, store, tags = [] }) {
  const res = await fetch('https://scrm.lunhuiyan.com/api/hooks/store', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.SCRM_STORE_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ event, eventId, waPhone, store, customer, order, tags }),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`SCRM push failed (${res.status}): ${data.error || 'unknown'}`);
  return data;
}
```

### 8.4 PHP（WooCommerce / 自研 PHP 独立站）

```php
<?php
function push_to_scrm(array $payload, string $token): array {
    $ch = curl_init('https://scrm.lunhuiyan.com/api/hooks/store');
    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT        => 10,
        CURLOPT_HTTPHEADER     => [
            'Authorization: Bearer ' . $token,
            'Content-Type: application/json',
        ],
        CURLOPT_POSTFIELDS     => json_encode($payload, JSON_UNESCAPED_UNICODE),
    ]);
    $raw  = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return ['status' => $code, 'body' => json_decode($raw ?: '{}', true)];
}
```

### 8.5 Python（Flask / Django / FastAPI）

```python
import requests

def push_to_scrm(payload: dict, token: str) -> dict:
    resp = requests.post(
        "https://scrm.lunhuiyan.com/api/hooks/store",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        json=payload,
        timeout=10,
    )
    resp.raise_for_status()
    return resp.json()
```

### 8.6 n8n / Zapier / Shopify Flow 低代码配置要点

- **HTTP Request 节点**：Method 选 `POST`，URL 填 `https://scrm.lunhuiyan.com/api/hooks/store`。
- **Authentication**：选 Header Auth，Name 填 `X-API-Key`（或 `Authorization`），Value 填 `scrm_live_...`（用 `Authorization` 时填 `Bearer scrm_live_...`）。
- **字段映射**：直接映射平台触发器中的客户手机号、姓名、邮箱、订单号/弃单 ID、总价、币种、商品数组与结账链接；若独立站页面已记录对应销售的 WhatsApp 号，直接填进 `waPhone` 即可自动分流。

---

## 9. 联调验收与监控

1. **控制台一键模拟测试**：在 `https://scrm.lunhuiyan.com/tech` → **「独立站接入 API」** 的「在线模拟推送测试」卡片中，直接选择目标子站或员工 WA 号、事件类型与测试手机号，点击 **「发送模拟推送」**。
2. **查看推送日志**：页面底部「最近 50 条独立站推送记录（脱敏）」会立即出现新记录，展示序号、事件类型、目标子站、路由方式、单号金额、脱敏手机号与同步状态：
   - `未注册WA已忽略`：已确认该手机号未注册 WhatsApp，自动过滤未写入客户档案；
   - `待子站打开同步`：服务端已安全落盘排队，等待该员工打开页面；
   - `已入客户档案`：员工子站已自动建档、写入订单明细并完成打标。
3. **员工端验收**：打开对应员工工作台，在会话列表或客户列表顶部即可看到新推入的客户（带有 `独立站弃单` 或 `独立站下单` 标签），点开右侧 **360° 档案 → 订单追踪** 可查看完整商品明细与一键复制弃单结账链接，点开会话框可直接向该客户发送 WhatsApp 挽回或跟进消息。

---

## 10. 独立站后台「电话 Logo 一键跳转建档」（Deep Link，无需 Token）

除了上面的服务端自动推送 API，SCRM 同时支持**从独立站订单/客户后台直接点击电话图标跳转建档**：

- **零 Token 风险**：纯前端超链接，不需要在独立站前端放任何密钥；谁在浏览器里登录了哪个员工子站，就自动落到该员工自己的子站，彻底与 WhatsApp 封号换号解耦。
- **复用同一个 SCRM 标签页（0ms 不刷新）**：使用 `#new-customer?...` 搭配固定窗口名 `target="wa_scrm_desk"`，第一次点击会打开 SCRM，后续每点一个客户都会瞬间切回同一个 SCRM 标签页并直接弹出预填弹窗，**不会重复开多个标签页也不会踢掉原页**。
- **自动区分新老客 & 自动核验 WhatsApp**：
  - **新客**：自动打开「新增 WhatsApp 客户档案」弹窗，预填姓名、区号、格式化手机号、国家/波多黎各、来源、需求摘要与订单关联，并**自动立即核验 WhatsApp 注册状态**；绿标通过后员工只需点一下 **「创建并纳入跟进闭环」** 即可开聊。
  - **老客**：如果该手机号已在当前子站建档，直接跳到该客户的聊天会话，避免重复建档。
  - **自动清洗地址栏**：参数读取后立即通过 `history.replaceState` 从浏览器地址栏移除，刷新页面不会重复弹窗，也不在地址栏残留客户手机号。

### 10.1 跳转链接格式（支持 Hash 与 Query 两种写法）

```text
# 推荐写法（配合 target="wa_scrm_desk" 可复用已打开的 SCRM 标签页，0ms 响应不刷新）
https://scrm.lunhuiyan.com/#new-customer?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&country=US&state=PR&city=las%20piedras&address=52%20Calle%20Luis%20Pales%20Matos&order=%2310482&amount=382.00&currency=USD&source=Facebook%20%E5%B9%BF%E5%91%8A

# 也兼容普通 Query 写法（未登录时会保留参数，登录后自动弹出）
https://scrm.lunhuiyan.com/?phone=%2B17876744579&name=Michael%20Reyes%20Garcia
```

### 10.2 支持的 URL 参数

| 参数 | 必填 | 兼容别名 | 自动处理逻辑 |
| :--- | :---: | :--- | :--- |
| `phone` | **是** | `tel`, `whatsapp`, `mobile` | 支持 `+17876744579`、`17876744579`、`+1 (787) 674-4579`（即使未转义 `+` 号也能自动识别）；自动拆分国际区号与本地格式，并立即触发 WhatsApp 注册核验 |
| `name` | 否 | `customerName`, `firstName` + `lastName` | 预填「客户称呼」 |
| `country` / `state` | 否 | `province`, `region` | 支持 `"United States (US)"` / `"US"` / `"PR"` 等；若 `state=PR` 或区号 `787`/`939`，自动识别为 **波多黎各（PR +1）** |
| `city` / `address` | 否 | `shippingAddress` | 建档时自动写入城市与订单收货地址 |
| `language` | 否 | `lang` | 支持 `en`/`es`/`pt`/`fr`/`de`/`西班牙语` 等，自动选中沟通语言 |
| `source` | 否 | `utm_source` | 默认 `独立站`；传入 `fb`/`facebook` 自动映射为 `Facebook 广告`，`ig` 映射为 `Instagram 广告` |
| `demand` | 否 | `note`, `notes` | 预填「初步需求」；留空时自动由 `order` + `amount` + `city/state` 生成摘要 |
| `order` / `amount` / `currency` | 否 | `orderNumber`, `checkoutId`, `total` | 点击创建时自动将该订单/弃单写入 360° 档案「订单追踪」并打标 |
| `event` | 否 | `type` | 传 `abandoned` 标记为弃单并打 `独立站弃单` 标签；传 `order`/`paid` 打 `独立站下单` 标签 |
| `email` / `store` / `campaign` / `ad` | 否 | `utm_campaign`, `ad_name`, `utm_content` | 建档时自动写入客户邮箱、店铺与广告归因字段 |
| `tags` | 否 | — | 逗号分隔的额外标签（如 `老站转入,两单合包`），建档时自动打标 |

### 10.3 独立站前端接入代码（React / Vue / 原生 JS 通用）

```js
// 在独立站订单详情页的手机号旁边渲染一个电话图标链接
function buildScrmQuickAddUrl(order) {
  const params = new URLSearchParams();
  if (order.phone) params.set('phone', order.phone);                         // 如 "+17876744579"
  if (order.fullName) params.set('name', order.fullName);                    // 如 "Michael Reyes Garcia"
  if (order.country) params.set('country', order.country);                   // 如 "United States (US)"
  if (order.state) params.set('state', order.state);                         // 如 "PR"
  if (order.city) params.set('city', order.city);                            // 如 "las piedras"
  if (order.street) params.set('address', order.street);                     // 如 "52 Calle Luis Pales Matos"
  if (order.email) params.set('email', order.email);
  if (order.orderNumber) params.set('order', order.orderNumber);             // 如 "#10482"
  if (order.totalAmount) params.set('amount', String(order.totalAmount));    // 如 "382.00"
  if (order.currency) params.set('currency', order.currency);                // 如 "USD"
  if (order.isAbandoned) params.set('event', 'abandoned');                   // 弃单传 abandoned，已下单可不传或传 paid
  if (order.utmSource) params.set('utm_source', order.utmSource);            // 如 "fb" -> 自动映射为 Facebook 广告
  if (order.utmCampaign) params.set('campaign', order.utmCampaign);
  if (order.adName) params.set('ad', order.adName);
  if (order.note) params.set('demand', order.note);
  if (order.tags?.length) params.set('tags', order.tags.join(','));
  return `https://scrm.lunhuiyan.com/#new-customer?${params.toString()}`;
}
```

```html
<!-- 放到手机号旁边，target 用固定名字 wa_scrm_desk 实现零刷新复用 SCRM 标签页 -->
<a href="https://scrm.lunhuiyan.com/#new-customer?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&country=US&state=PR"
   target="wa_scrm_desk"
   rel="noopener"
   title="在 WA Desk SCRM 中一键新增 WhatsApp 客户">
  📞 添加到 SCRM
</a>
```
