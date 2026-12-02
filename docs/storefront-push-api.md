# WA Desk SCRM 独立站一键跳转建档协议文档

> **核心理念：免 API Token · 免绑定员工 WhatsApp 号码 · 按本机登录态自动归属子站**
>
> 独立站后台（如 VialCove / Shopify / 自研订单后台）只需要在客户/订单手机号旁放一个电话图标链接。员工点击后直接跳入自己已登录的 WA Desk SCRM 标签页，自动弹出**「新增 WhatsApp 客户档案」**并预填全部字段、实时核验 WhatsApp 注册状态，只需点一下**「创建」**即可入档开聊。

---

## 1. 为什么这样设计？

- **零配置、零密钥泄露风险**：独立站无需保存任何 API Token，也不用关心 SCRM 里有多少员工或子站。
- **彻底免疫 WhatsApp 封号 / 换号**：点击后由浏览器本机 Cookie 自动决定归属当前员工子站；弹窗内「归属接待号」默认选中当前在线的 WhatsApp 账号（多号子站可下拉切换），换号完全无需改独立站配置。
- **复用已开标签页，零刷屏**：固定 `target="wa_scrm_desk"` + `#new-customer?...` 锚点，已打开 SCRM 时 0 秒唤起弹窗且不重载页面、不断开 OpenWA；未登录时参数也会自动保留，登录后立刻弹窗。
- **老客防撞单 + 未注册自动拦截**：
  - 子站已有该手机号 → 直接定位并打开老客聊天会话，不重复建档；
  - 新客未注册 WhatsApp → 自动红字提示「未注册 WhatsApp」，按钮置灰拦截，绝不污染客户列表；
  - 新客已注册 WhatsApp → 展示对方 WA 头像/昵称（可一键填入称呼），点击「创建」一步建档、自动写入订单号/金额/地址并打标。

---

## 2. 跳转协议格式

### 推荐格式（Hash 锚点，支持已开标签页 0 秒复用）

```text
https://scrm.lunhuiyan.com/#new-customer?phone=<手机号>&name=<客户姓名>&...
```

> 兼容格式：`https://scrm.lunhuiyan.com/?phone=<手机号>&name=<客户姓名>&...`（查询串方式同样支持，入口自动清理地址栏防止刷新重复弹窗，且 Nginx 网关不记录 query string）。

### 支持的全部 URL 参数

所有参数均需标准 `encodeURIComponent` / `URLSearchParams` 编码：

| 参数名 | 必填 | 兼容别名 | 示例 | 说明 |
| :--- | :---: | :--- | :--- | :--- |
| `phone` | **是** | `tel`、`whatsapp`、`mobile` | `+17876744579` | 客户手机号，建议带 `+` 和国家区号；未带 `+` 的 10+ 位纯数字也会自动按国际号识别 |
| `name` | 否 | `customerName`、`firstName`+`lastName` | `Michael Reyes Garcia` | 客户称呼；留空时建档默认使用手机号 |
| `country` | 否 | — | `US` / `United States (US)` | 国家二字码或英文名，自动匹配「国家地区」下拉项 |
| `state` | 否 | `province`、`region` | `PR` / `TX` / `CA` | 州/省代码；`PR` 或 `787`/`939` 号段自动切换为 **波多黎各 +1** |
| `city` | 否 | — | `las piedras` | 城市（写入客户档案城市字段与收货地址） |
| `address` | 否 | `shippingAddress` | `52 Calle Luis Pales Matos` | 街道收货地址（写入订单收货信息） |
| `email` | 否 | `customerEmail` | `buyer@example.com` | 客户邮箱 |
| `order` | 否 | `orderNumber`、`checkoutId` | `#10482` | 订单号或弃单号；传入后自动写入客户档案订单列表 |
| `amount` | 否 | `total`、`totalPrice` | `382.00` | 订单金额 |
| `currency` | 否 | — | `USD` | 币种（传入 `amount` 时默认 `USD`） |
| `event` | 否 | `type` | `abandoned_checkout` / `order_created` / `order_paid` | 事件类型：`abandoned_checkout` 自动打标「独立站弃单」；下单事件自动打标「独立站下单」 |
| `store` | 否 | `domain`、`shop` | `vialcove.com` | 独立站域名 |
| `source` | 否 | `utm_source` | `fb` / `Facebook 广告` | 来源渠道；`fb`/`facebook` 自动规范为 `Facebook 广告`，`ig` 自动规范为 `Instagram 广告`，默认 `独立站` |
| `campaign` | 否 | `utm_campaign` | `120256561976470285` | 广告系列 ID / 归因 |
| `ad` | 否 | `ad_name`、`utm_content` | `MG_PR_ABO_C0008` | 广告素材名 |
| `language` | 否 | `lang` | `en` / `es` / `English` / `Español` | 沟通语言（支持 `en`/`es`/`pt`/`fr`/`de`/`zh` 等简写），留空默认英语 |
| `demand` | 否 | `note`、`notes` | `高意向大单` | 初步需求/备注；留空时自动由订单号 + 金额 + 城市拼出摘要 |
| `checkoutUrl` | 否 | `checkout_url` | `https://shop.com/checkouts/xxx` | 弃单恢复链接（仅接受 `http://` / `https://`） |
| `tags` | 否 | — | `老站转入,两单合包` | 额外标签，英文或中文逗号分隔（最多 8 个） |

---

## 3. 独立站前端接入代码（复制即用）

### 通用 URL 拼接函数（JavaScript / TypeScript / Vue / React 通用）

```js
const SCRM_ORIGIN = 'https://scrm.lunhuiyan.com';

export function buildScrmJumpUrl(c) {
  const p = new URLSearchParams();
  p.set('phone', c.phone);                           // 必填，建议含区号如 +17876744579
  if (c.name)        p.set('name', c.name);
  if (c.country)     p.set('country', c.country);
  if (c.state)       p.set('state', c.state);        // PR 自动识别波多黎各 +1
  if (c.city)        p.set('city', c.city);
  if (c.address)     p.set('address', c.address);
  if (c.email)       p.set('email', c.email);
  if (c.order)       p.set('order', c.order);
  if (c.amount)      p.set('amount', String(c.amount));
  if (c.currency)    p.set('currency', c.currency);
  if (c.event)       p.set('event', c.event);        // abandoned_checkout | order_created | order_paid
  if (c.store)       p.set('store', c.store);
  if (c.source)      p.set('source', c.source);
  if (c.campaign)    p.set('campaign', c.campaign);
  if (c.ad)          p.set('ad', c.ad);
  if (c.tags?.length) p.set('tags', c.tags.join(','));
  if (c.note)        p.set('demand', c.note);
  if (c.checkoutUrl) p.set('checkoutUrl', c.checkoutUrl);
  return `${SCRM_ORIGIN}/#new-customer?${p.toString()}`;
}
```

### 在订单详情页电话旁挂载图标按钮

**重要**：请始终给 `<a>` 标签加上固定 `target="wa_scrm_desk"`（不要用 `_blank`），并且**不要加 `rel="noopener"`**——这样每次点电话图标都会直接切回已经打开的 SCRM 窗口并 0 秒弹窗，不会每点一次就多开一个新标签页：

```html
<a
  href="https://scrm.lunhuiyan.com/#new-customer?phone=%2B17876744579&name=Michael%20Reyes%20Garcia&country=US&state=PR&city=las%20piedras&address=52%20Calle%20Luis%20Pales%20Matos&order=%2310482&amount=382.00&currency=USD&source=fb&tags=%E8%80%81%E7%AB%99%E8%BD%AC%E5%85%A5,%E4%B8%A4%E5%8D%95%E5%90%88%E5%8C%85"
  target="wa_scrm_desk"
  title="在 WA Desk SCRM 中一键建档 / 联系客户"
>
  📞 WhatsApp 建档
</a>
```

**React / Vue 组件示例（以订单详情页为例）：**

```tsx
const jumpUrl = buildScrmJumpUrl({
  phone: order.shippingAddress.phone,          // "+1787..."
  name: order.shippingAddress.fullName,        // "Michael Reyes Garcia"
  country: order.shippingAddress.countryCode,  // "US"
  state: order.shippingAddress.provinceCode,   // "PR"
  city: order.shippingAddress.city,            // "las piedras"
  address: order.shippingAddress.address1,     // "52 Calle Luis Pales Matos"
  email: order.email,
  order: order.orderNumber,                    // "#10482"
  amount: order.totalPrice,                    // "382.00"
  currency: order.currency,                    // "USD"
  event: order.isAbandoned ? 'abandoned_checkout' : 'order_created',
  store: window.location.hostname,
  source: order.utmSource,                     // "fb"
  campaign: order.utmCampaign,
  ad: order.adName,
  tags: order.tags,                            // ["老站转入", "两单合包"]
});

<a href={jumpUrl} target="wa_scrm_desk" className="scrm-phone-btn" title="跳转 SCRM 建档">
  <PhoneIcon />
</a>
```

---

## 4. 点击后的完整交互行为

| 场景 | SCRM 实际表现 | 审计日志状态 |
| :--- | :--- | :--- |
| **该手机号已是本子站老客** | 不弹窗，直接定位并打开该客户的聊天会话 + 底部提示「该号码已是客户 XXX，已为您打开聊天会话」 | `老客直达聊天` (`existing`) |
| **新客，且已注册 WhatsApp** | 自动打开「新增 WhatsApp 客户档案」并预填所有字段 → 实时核验通过（绿标 + WA 头像/昵称）→ 员工点「创建」一步入档，同时写入订单、标签和跟进动态 | `已创建客户` (`created`) |
| **新客，未注册 WhatsApp** | 弹窗内自动核验返回红字「未注册 WhatsApp，无法创建客户档案」，「创建」按钮保持禁用 | `未注册WA拦阻` (`unregistered`) |
| **本机尚未登录 SCRM** | 展示登录页且自动保留 `#new-customer?...` 参数；员工输入账号密码登录后立即自动弹出预填表单 | 建档/核验后正常记录 |

---

## 5. Tech 运维中心：协议调试与脱敏审计日志

打开独立运维控制台 `https://scrm.lunhuiyan.com/tech` → 左侧导航进入 **「独立站跳转协议」**：

1. **跳转链接生成器 & 一键试跳**：可现场填写任意手机号、姓名、州/城市、订单号，实时预览生成的 `#new-customer?...` 链接，并点击「一键试跳到 SCRM」直接验证。
2. **独立站前端接入代码**：一键复制标准 `buildScrmJumpUrl` 工具函数。
3. **最近 50 条独立站跳转日志（脱敏）**：实时记录各子站的跳转结果（`已创建客户` / `老客直达聊天` / `未注册WA拦阻`）、单号、金额、店铺与**脱敏手机号**（如 `+1787****579`），遵循 Tech 运维零明文 PII 隔离基线，不存储客户明文手机号或聊天内容。
