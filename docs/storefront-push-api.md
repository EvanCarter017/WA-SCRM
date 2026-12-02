# WA Desk SCRM 独立站一键跳转建档接入协议文档

> **协议版本**：`v1.0`（线上已生效，对应 WA Desk SCRM `https://scrm.lunhuiyan.com`）  
> **接入方式**：纯浏览器 Deep-Link 跳转协议（**免 API Token · 免绑定员工 WhatsApp 号码 · 按员工本机登录 Cookie 自动归属子站**）

---

## 1. 架构与核心设计

独立站后台（如 VialCove、Shopify、自研订单/弃单管理系统）只需在客户或订单手机号旁挂载一个电话图标超链接。员工点击后：

1. **零配置归属子站**：直接沿用员工浏览器中已登录的 WA Desk SCRM 会话 Cookie，自动归属当前员工子站；独立站无需保存任何密钥或员工映射关系。
2. **彻底免疫 WhatsApp 封号 / 换号**：弹窗内「归属接待号」默认选中当前子站**在线**的 WhatsApp 号码（多号子站可下拉切换）；员工封号换号时，独立站端零改动。
3. **复用已开标签页，零刷屏**：固定使用 `target="wa_scrm_desk"`（不要加 `rel="noopener"`）配合 `#new-customer?...` 锚点，已打开 SCRM 时 0 秒唤起弹窗，不重载页面、不断开 OpenWA；若本机尚未登录，系统自动保留参数并在登录后立即弹窗。
4. **全链路自动防重 + 防污染**：老客直达聊天，未注册 WhatsApp 红字拦截不可建档，所有跳转结果自动上报脱敏审计日志至 `/tech`。

```mermaid
flowchart LR
  A["独立站订单/客户页<br/>点击电话图标 (target=wa_scrm_desk)"] --> B{"本机是否已登录 SCRM?"}
  B -- 未登录 --> C["保留 #new-customer?... 参数<br/>员工完成登录后自动继续"]
  B -- 已登录 --> D{"本子站客户列表<br/>是否已有该手机号?"}
  C --> D
  D -- 是 (老客) --> E["不弹窗，直接定位并打开聊天会话<br/>上报日志: existing"]
  D -- 否 (新客) --> F["打开「新增 WhatsApp 客户档案」<br/>自动预填全部字段 + 触发 OpenWA 核验"]
  F --> G{"手机号是否注册 WhatsApp?"}
  G -- 未注册 --> H["红字拦截「未注册 WhatsApp」<br/>禁止创建 · 上报日志: unregistered"]
  G -- 已注册 --> I["绿标展示 WA 头像/昵称<br/>点「创建」一步建档写订单打标 · 上报日志: created"]
```

---

## 2. 跳转协议地址与完整参数规范

### 2.1 入口地址格式

- **推荐格式（Hash 锚点，支持已开标签页 0 秒复用）**：
  ```text
  https://scrm.lunhuiyan.com/#new-customer?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&...
  ```
- **兼容格式（Query 查询串，适合无法使用 Hash 的场景）**：
  ```text
  https://scrm.lunhuiyan.com/?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&...
  ```
  > 两种格式在进入工作台后都会自动清理浏览器地址栏（`history.replaceState`），刷新不会重复弹窗；生产 Nginx 网关日志不记录 query string，不泄露客户手机号。

### 2.2 全量 URL 参数表

所有参数均通过标准 `URLSearchParams` / `encodeURIComponent` 编码；触发条件为带有 `#new-customer?...`、`action=new-customer` 或包含手机号参数之一。

| 参数名 | 必填 | 兼容别名 | 最大长度 | 示例 | 线上实际解析规则 |
| :--- | :---: | :--- | :---: | :--- | :--- |
| `phone` | **是** | `tel`、`whatsapp`、`mobile` | 24 | `+17876744579` | 建议带 `+` 和国家区号；未带 `+` 的 10 位及以上纯数字也会按国际号自动拆分识别区号 |
| `name` | 否 | `customerName`、`customer_name` | 50 | `Michael Reyes Garcia` | 自动预填进弹窗「客户称呼」；若未传 `name`，自动使用 `firstName` + 空格 + `lastName`；均留空时建档默认用手机号 |
| `firstName` | 否 | `first_name` | — | `Michael` | 当 `name` 为空时与 `lastName` 自动拼接为客户称呼 |
| `lastName` | 否 | `last_name` | — | `Reyes Garcia` | 当 `name` 为空时与 `firstName` 自动拼接为客户称呼 |
| `country` | 否 | — | — | `US` / `United States (US)` | 支持 ISO 2 字母代码、括号含码形式或常见英文国名；自动匹配「国家地区」下拉项与默认区号 |
| `state` | 否 | `province`、`region` | — | `PR` / `TX` / `CA` | 州/省代码；若为 `PR` / `Puerto Rico` / `波多黎各`（或手机号为 `+1 787`/`939`），自动切为 **波多黎各 +1** |
| `city` | 否 | — | 60 | `las piedras` | 写入客户档案城市字段，并与 `address`、`state` 拼入订单收货地址 |
| `address` | 否 | `shippingAddress`、`shipping_address` | 240 | `52 Calle Luis Pales Matos` | 写入订单收货地址 |
| `email` | 否 | `customerEmail` | 120 | `buyer@example.com` | 写入客户档案及订单邮箱字段 |
| `order` | 否 | `orderNumber`、`order_number`、`checkoutId`、`checkout_id` | 48 | `#10482` | 传入后在建档时自动生成 1 条订单/弃单记录并展示在客户档案中 |
| `amount` | 否 | `total`、`totalPrice` | 24 | `382.00` | 订单/弃单金额（字符串数字，不含币种符号） |
| `currency` | 否 | — | 12 | `USD` | 币种代码（自动转大写）；传入 `amount` 且未传 `currency` 时默认 `USD` |
| `event` | 否 | `type` | — | `abandoned_checkout` / `order_created` / `order_paid` | 含 `abandon` 或 `checkout` → 弃单（自动打标 **「独立站弃单」**）；含 `paid` → 已付订单；含 `order` 或带 `order` 参数 → 下单（自动打标 **「独立站下单」**） |
| `store` | 否 | `domain`、`shop` | 80 | `vialcove.com` | 独立站域名，写入订单店铺信息与脱敏跳转日志 |
| `source` | 否 | `utm_source` | 40 | `fb` / `ig` / `Facebook 广告` | **客户来源字段**：精确匹配 `fb`/`facebook` → **`Facebook 广告`**；精确匹配 `ig`/`instagram` → **`Instagram 广告`**；其他非空文本原样保留；未传时默认 **`独立站`** |
| `campaign` | 否 | `utm_campaign` | 120 | `120256561976470285` | 写入客户档案的广告系列（`campaign`）字段 |
| `ad` | 否 | `ad_name`、`utm_content` | 120 | `MG_PR_ABO_C0008_SingleMedia_1128` | 写入客户档案的广告素材（`ad`）字段 |
| `language` | 否 | `lang` | — | `es` / `en` / `pt` / `西班牙语` / `none` | 预选弹窗「沟通语言」；支持简写与中英文别名（见第 3.3 节）；未传或无法识别时默认 **`英语（默认）`** |
| `demand` | 否 | `note`、`notes` | 300 | `老站两单合并转入` | 预填弹窗「初步需求」并存入客户备注；留空时自动由 `订单号 · 金额 · 城市, 州` 拼出摘要 |
| `checkoutUrl` | 否 | `checkout_url` | 500 | `https://shop.com/checkouts/xxx` | 弃单恢复链接（仅接受 `http://` 或 `https://`），在客户订单卡片中支持一键复制 |
| `tags` | 否 | — | 每标 30 字符，最多 8 个 | `老站转入,两单合包` | 英文逗号 `,` 或中文逗号 `，` 分隔，建档时自动创建并挂载到客户 |

> 可选高级参数：`account`（子站内接待号 ID）与 `waPhone`（员工 WA 号）仅用于多号子站预选下拉默认项，**一般无需传递**，留空即自动选中第一个在线接待号。

---

## 3. 关键业务规则与实战注意事项

### 3.1 已经在 WhatsApp 添加过的客户，跳转后会怎么样？

| 客户当前状态 | 跳转后的实际行为 | 对原档案的影响 |
| :--- | :--- | :--- |
| **已在当前子站 SCRM 列表内**（通过 OpenWA 同步进来的历史聊天，或之前手动建过档，且记录了 `phone`） | **不弹出「新增客户」窗口**，直接切换到收件箱并打开该老客的聊天会话；底部提示「该号码已是客户「XXX」，已为您打开聊天会话」；上报日志 `existing` | **只读直达，不覆写原有称呼/来源，也不会自动补挂本次跳转带的新订单或标签**（如需记录新单号，可在右侧档案手动新增订单） |
| **仅在手机 WA 通讯录保存过，但从未发过消息**（尚未进入 SCRM 客户列表） | 按新客弹出预填表单并自动通过 WA 核验；员工点「创建」即可入档并发消息 | 正常建档，写入订单、来源、归因与标签 |
| **旧聊天为 WhatsApp 隐私 LID 且无手机号**（极少数情况 `c.phone` 为空） | 本地按手机号无法匹配，按新客弹出预填表单；建档并发送消息时 OpenWA 会自动与原 WA 会话合并去重 | 自动合并，不丢历史消息 |

### 3.2 客户来源与 Facebook / Instagram 精准区分

- SCRM 内置来源下拉选项：`未知来源`、`独立站`、`Facebook 广告`、`Instagram 广告`、`广告投流`、`网站询盘`、`老客转介绍`、`社媒自然流`、`展会或其他`（传入其他自定义文本也会自动作为临时选项展示）。
- **Meta 投流实战必看**：在 Meta 广告体系中，落地页的 `utm_source` 经常统一写死为 `fb`（或归因串形如 `fb/paid/...`），而真正区分流量来自 Facebook 还是 Instagram 的是版位字段 `placement`（例如 `Instagram_Reels` / `Instagram_Stories` vs `Facebook_Mobile_Reels`）。
- **SCRM 当前只按 `source` / `utm_source` 的精确值归一化**（`fb`/`facebook` → `Facebook 广告`，`ig`/`instagram` → `Instagram 广告`）。因此**独立站前端拼链接时，请优先检查 `placement`（或落地页 URL 中的 `placement` 参数）**，命中 `instagram` / `ig` 时传 `source=ig`，命中 `facebook` / `fb` 时传 `source=fb`（见第 5 节参考代码中的 `resolveAdSource()`，可直接复用）。

### 3.3 地区识别与沟通语言规则

- **支持的国家/地区与区号（21 个主流地区 + 其他）**：`US`、`PR`（波多黎各 `+1`）、`CA`、`GB`、`AU`、`DE`、`FR`、`ES`、`IT`、`NL`、`MX`、`BR`、`AE`、`SA`、`SG`、`MY`、`JP`、`KR`、`HK`、`TW`、`CN`、`OTHER`。
- **波多黎各（PR）专项处理**：只要 `state=PR`（或 `country` 含 `PR`/`Puerto Rico`），即使 `country=United States (US)`，也会自动切为 **`+1 波多黎各`** 并识别 `787`/`939` 号段。
- **沟通语言不会自动按地区推导**：
  - SCRM 当前逻辑为：**显式传了 `language` 才切换，未传一律默认 `英语（默认）`**。
  - `language` 支持的别名：`en`/`english`（英语默认）、`es`/`spanish`/`español`（西班牙语）、`pt`/`portuguese`（葡萄牙语）、`fr`/`french`（法语）、`de`/`german`（德语）、`it`（意大利语）、`ar`（阿拉伯语）、`ru`（俄语）、`ja`（日语）、`ko`（韩语）、`vi`（越南语）、`id`（印尼语）、`zh`（中文），以及 `none`（不翻译发原文）。
  - 如果独立站希望按收货地区自动预选沟通语言（如 `PR`/`MX`/`ES`/`CO`/`CL` 预选西班牙语、`BR` 预选葡萄牙语），只需在独立站前端拼链接时通过 `COUNTRY_TO_LANG` 映射并传入 `language` 即可（见第 5 节代码）。

### 3.4 客户称呼填充规则

- 优先取 `name`（或 `customerName` / `customer_name`）；
- 若未传全名，自动用 `[firstName, lastName].filter(Boolean).join(' ')` 拼接（同时兼容 `first_name` / `last_name`）；
- 截断至最多 50 字符，直接预填在弹窗「客户称呼」输入框，员工仍可手动修改；
- WhatsApp 核验通过后，若对方设置了 WA 公开昵称，核验卡上还会提供「填入称呼」快捷按钮一键采用。

---

## 4. 独立站前端数据契约（JSON Schema）

建议独立站前端将订单/弃单详情整理为如下统一 JSON 对象，再交由第 5 节的 `buildScrmJumpUrl(payload)` 转换为 SCRM 跳转链接：

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://scrm.lunhuiyan.com/schemas/storefront-jump-v1.json",
  "title": "ScrmStorefrontJumpPayload",
  "description": "独立站订单/客户页跳转到 WA Desk SCRM 一键建档的标准前端输入对象",
  "type": "object",
  "required": ["phone"],
  "additionalProperties": false,
  "properties": {
    "phone": {
      "type": "string",
      "minLength": 7,
      "maxLength": 24,
      "description": "客户手机号（必填，强烈建议 E.164 含区号，如 +17876744579）"
    },
    "name": {
      "type": "string",
      "maxLength": 50,
      "description": "客户全名（优先填充「客户称呼」）"
    },
    "firstName": {
      "type": "string",
      "maxLength": 30,
      "description": "名（name 为空时与 lastName 自动拼接）"
    },
    "lastName": {
      "type": "string",
      "maxLength": 30,
      "description": "姓（name 为空时与 firstName 自动拼接）"
    },
    "email": {
      "type": "string",
      "maxLength": 120,
      "description": "客户邮箱"
    },
    "country": {
      "type": "string",
      "maxLength": 60,
      "description": "国家二字码或英文名，如 US、United States (US)、MX、BR"
    },
    "state": {
      "type": "string",
      "maxLength": 40,
      "description": "州/省代码，如 PR、TX、CA（PR 自动识别波多黎各 +1）"
    },
    "city": {
      "type": "string",
      "maxLength": 60,
      "description": "收货城市"
    },
    "address": {
      "type": "string",
      "maxLength": 240,
      "description": "街道收货地址"
    },
    "language": {
      "type": "string",
      "maxLength": 20,
      "description": "沟通语言（如 es/en/pt/fr/de/zh/none；留空默认英语，前端也可按地区推导后填入）"
    },
    "event": {
      "type": "string",
      "enum": ["abandoned_checkout", "order_created", "order_paid", "general"],
      "default": "general",
      "description": "业务场景类型：abandoned_checkout 自动打标「独立站弃单」，order_* 自动打标「独立站下单」"
    },
    "order": {
      "type": "string",
      "maxLength": 48,
      "description": "订单号或弃单号，如 #10482 / CHK-88921"
    },
    "amount": {
      "type": ["string", "number"],
      "description": "订单或弃单金额，如 382.00"
    },
    "currency": {
      "type": "string",
      "maxLength": 12,
      "default": "USD",
      "description": "ISO 币种代码"
    },
    "checkoutUrl": {
      "type": "string",
      "format": "uri",
      "maxLength": 500,
      "description": "弃单结账恢复链接（仅支持 http/https）"
    },
    "store": {
      "type": "string",
      "maxLength": 80,
      "description": "独立站域名，如 vialcove.com"
    },
    "source": {
      "type": "string",
      "maxLength": 40,
      "description": "客户来源（fb / ig / Facebook 广告 / Instagram 广告 / 独立站等）"
    },
    "placement": {
      "type": "string",
      "maxLength": 80,
      "description": "仅前端辅助字段：Meta 广告版位（如 Instagram_Reels / Facebook_Mobile_Reels），用于精准区分 FB 与 IG"
    },
    "landingUrl": {
      "type": "string",
      "maxLength": 1000,
      "description": "仅前端辅助字段：原始落地页 URL，前端工具函数可自动提取 utm_source / placement / utm_campaign / ad_name"
    },
    "campaign": {
      "type": "string",
      "maxLength": 120,
      "description": "广告系列 ID 或名称"
    },
    "ad": {
      "type": "string",
      "maxLength": 120,
      "description": "广告素材名称（ad_name / utm_content）"
    },
    "demand": {
      "type": "string",
      "maxLength": 300,
      "description": "初步需求或商家备注（留空时 SCRM 自动按单号+金额+城市生成摘要）"
    },
    "tags": {
      "type": "array",
      "maxItems": 8,
      "items": {
        "type": "string",
        "maxLength": 30
      },
      "description": "附加客户标签列表，最多 8 个"
    }
  }
}
```

### 数据样例（对应订单详情页）

```json
{
  "phone": "+17876744579",
  "name": "Michael Reyes Garcia",
  "country": "United States (US)",
  "state": "PR",
  "city": "las piedras",
  "address": "52 Calle Luis Pales Matos",
  "event": "order_created",
  "order": "#10482",
  "amount": "382.00",
  "currency": "USD",
  "store": "vialcove.com",
  "landingUrl": "https://www.dalhoben.com/product-category/bestselling/?utm_source=fb&utm_medium=paid&utm_campaign=120256561976470285&placement=Facebook_Mobile_Reels&ad_name=MG_PR_ABO_C0008_SingleMedia_1128",
  "demand": "老站两单合并转入",
  "tags": ["老站转入", "两单合包"]
}
```

---

## 5. 开箱即用的独立站前端接入代码

### 5.1 完整工具模块（`scrmJump.js`，零外部依赖）

内置了 **Meta 落地页 / `placement` 自动分辨 Facebook vs Instagram**，以及**可选的按地区自动预填沟通语言**（按需开启 `autoLanguageByRegion`）：

```js
const SCRM_ORIGIN = 'https://scrm.lunhuiyan.com';

// 可选：按国家/州自动推导沟通语言（不想自动切语言时将 autoLanguageByRegion 设为 false）
const REGION_TO_LANG = {
  PR: 'es', MX: 'es', ES: 'es', CO: 'es', CL: 'es',
  BR: 'pt',
  FR: 'fr',
  DE: 'de',
  IT: 'it',
  AE: 'ar', SA: 'ar',
  JP: 'ja',
  KR: 'ko',
};

function parseLandingParams(landingUrl) {
  if (!landingUrl) return null;
  try {
    return new URL(landingUrl).searchParams;
  } catch {
    return null;
  }
}

// 优先依据 placement 精准识别 Instagram vs Facebook，再回退到 source / utm_source
function resolveAdSource(rawSource, placement, landingParams) {
  const pl = String(placement || landingParams?.get('placement') || '').toLowerCase();
  if (pl.includes('instagram') || pl.startsWith('ig')) return 'ig';
  if (pl.includes('facebook') || pl.startsWith('fb')) return 'fb';

  const src = String(rawSource || landingParams?.get('utm_source') || '').trim();
  const low = src.toLowerCase();
  if (!low) return '';
  if (low === 'ig' || low === 'instagram' || low.startsWith('ig/') || low.includes('instagram')) return 'ig';
  if (low === 'fb' || low === 'facebook' || low.startsWith('fb/') || low.includes('facebook')) return 'fb';
  return src;
}

function inferLanguageByRegion(country, state) {
  const st = String(state || '').trim().toUpperCase();
  if (REGION_TO_LANG[st]) return REGION_TO_LANG[st];
  const raw = String(country || '').trim();
  const paren = raw.match(/\(([A-Z]{2})\)/i);
  const code = (paren ? paren[1] : raw).trim().toUpperCase();
  return REGION_TO_LANG[code] || '';
}

/**
 * 将符合 ScrmStorefrontJumpPayload 的对象转换为 WA Desk SCRM 一键跳转链接
 * @param {object} c - 订单/客户数据对象
 * @param {{ autoLanguageByRegion?: boolean }} [opts]
 * @returns {string}
 */
export function buildScrmJumpUrl(c, { autoLanguageByRegion = false } = {}) {
  const p = new URLSearchParams();
  const lp = parseLandingParams(c.landingUrl);

  const phone = String(c.phone || '').trim();
  if (phone) p.set('phone', phone);

  const fullName = String(c.name || [c.firstName, c.lastName].filter(Boolean).join(' ')).trim();
  if (fullName) p.set('name', fullName);
  if (c.email) p.set('email', String(c.email).trim());
  if (c.country) p.set('country', String(c.country).trim());
  if (c.state) p.set('state', String(c.state).trim());
  if (c.city) p.set('city', String(c.city).trim());
  if (c.address) p.set('address', String(c.address).trim());

  const lang = String(c.language || (autoLanguageByRegion ? inferLanguageByRegion(c.country, c.state) : '')).trim();
  if (lang) p.set('language', lang);

  if (c.event && c.event !== 'general') p.set('event', String(c.event).trim());
  if (c.order) p.set('order', String(c.order).trim());
  if (c.amount !== undefined && c.amount !== null && String(c.amount).trim() !== '') {
    p.set('amount', String(c.amount).trim());
    p.set('currency', String(c.currency || 'USD').trim().toUpperCase());
  }
  if (c.checkoutUrl) p.set('checkoutUrl', String(c.checkoutUrl).trim());
  if (c.store) p.set('store', String(c.store).trim());

  const source = resolveAdSource(c.source, c.placement, lp);
  if (source) p.set('source', source);

  const campaign = String(c.campaign || lp?.get('utm_campaign') || '').trim();
  if (campaign) p.set('campaign', campaign);

  const ad = String(c.ad || lp?.get('ad_name') || lp?.get('utm_content') || '').trim();
  if (ad) p.set('ad', ad);

  if (c.demand) p.set('demand', String(c.demand).trim());
  if (Array.isArray(c.tags) && c.tags.length) {
    p.set('tags', c.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 8).join(','));
  }

  return `${SCRM_ORIGIN}/#new-customer?${p.toString()}`;
}
```

### 5.2 在订单详情页手机号旁挂载电话图标

> **关键提醒**：必须使用固定 `target="wa_scrm_desk"`，**不要**使用 `_blank`，也**不要**加 `rel="noopener"`，否则浏览器无法复用已经打开的 SCRM 窗口，每次点击都会新开一个标签页。

**原生 HTML 示例：**

```html
<a
  href="https://scrm.lunhuiyan.com/#new-customer?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&country=US&state=PR&city=las%20piedras&address=52%20Calle%20Luis%20Pales%20Matos&event=order_created&order=%2310482&amount=382.00&currency=USD&store=vialcove.com&source=fb&campaign=120256561976470285&ad=MG_PR_ABO_C0008_SingleMedia_1128&tags=%E8%80%81%E7%AB%99%E8%BD%AC%E5%85%A5,%E4%B8%A4%E5%8D%95%E5%90%88%E5%8C%85"
  target="wa_scrm_desk"
  title="跳转 WA Desk SCRM 一键建档"
>
  📞 WhatsApp 建档
</a>
```

**React / Vue 订单详情页示例：**

```tsx
const scrmUrl = buildScrmJumpUrl(
  {
    phone: order.shippingAddress.phone,
    name: order.shippingAddress.fullName,
    firstName: order.shippingAddress.firstName,
    lastName: order.shippingAddress.lastName,
    email: order.email,
    country: order.shippingAddress.country,
    state: order.shippingAddress.stateCode,
    city: order.shippingAddress.city,
    address: order.shippingAddress.street,
    event: order.isAbandoned ? 'abandoned_checkout' : 'order_created',
    order: order.orderNumber,
    amount: order.totalPrice,
    currency: order.currency,
    checkoutUrl: order.recoveryUrl,
    store: window.location.hostname,
    source: order.attributionChannel,
    landingUrl: order.landingPageUrl,
    demand: order.merchantNote,
    tags: order.tags,
  },
  { autoLanguageByRegion: false } // 若希望 PR/MX 等自动切西班牙语，改为 true
);

<a href={scrmUrl} target="wa_scrm_desk" className="scrm-phone-link" title="在 SCRM 中建档/联系客户">
  <PhoneIcon />
</a>
```

---

## 6. Tech 运维审计日志与安全基线

登录独立运维入口 `https://scrm.lunhuiyan.com/tech` → 左侧 **「独立站跳转协议」**：

- **在线链接生成器 & 一键试跳**：可实时拼装测试 URL 并直接跳入同浏览器已登录的员工工作台验证。
- **最近 50 条跳转日志（脱敏）**：记录每次真实跳转的员工子站、事件类型、单号/店铺、金额、脱敏手机号（如 `+1787****579`）与处理结果：
  - `已创建客户`（`created`）：WA 核验通过并完成建档；
  - `老客直达聊天`（`existing`）：命中现有客户，直接定位会话；
  - `未注册WA拦阻`（`unregistered`）：核验确认未开通 WhatsApp，已拦截建档。
- **零明文 PII 隔离**：跳转日志表仅保存脱敏掩码手机号，不落库客户明文手机号与业务聊天内容；日志接口 `POST /api/site/store-jump` 仅允许已登录员工调用，`GET /tech/api/site/tech/store-jumps` 仅允许 Tech 运维角色只读访问。

---

## 7. 上线联调验收清单

1. **已开标签页复用**：先登录员工工作台 `https://scrm.lunhuiyan.com`，再在独立站点击电话图标，确认直接切回该 SCRM 标签页且页面未重载、OpenWA 未断连。
2. **新客预填与波多黎各识别**：使用 `state=PR` + `+1787...` 测试，确认区号自动切为 `+1 波多黎各`、称呼/来源/需求自动预填、自动触发 WhatsApp 核验。
3. **FB / IG 来源识别**：分别使用 `placement=Facebook_Mobile_Reels` 与 `placement=Instagram_Reels` 生成链接，确认弹窗来源下拉分别选中 `Facebook 广告` 与 `Instagram 广告`。
4. **未注册 WA 拦截**：使用未开通 WhatsApp 的手机号测试，确认红字提示不可点击「创建」，并在 `/tech` 出现 `未注册WA拦阻` 日志。
5. **老客直达聊天**：对已建档/已聊过天的手机号再次点击电话图标，确认不弹窗、直接打开老客会话，并在 `/tech` 出现 `老客直达聊天` 日志。
