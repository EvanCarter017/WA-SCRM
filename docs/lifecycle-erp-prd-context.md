# WA-SCRM × 独立站客户生命周期全链路：前置架构上下文（供 PRD 阶段直接复用）

> **文档用途**：用于带入专门的 PRD 评审/编写流程，统一上下文、消除背景信息偏差。  
> **数据口径**：基于截至 `2026-12-04` 对本地 `d:\SCRM` 及线上 `aws187` / `aws4635` 的**只读实勘**，不含任何凭证或客户敏感 PII。

---

## 一、核心结论：到底需不需要一个独立的「类 ERP」服务？

**结论：需要，但定位必须是轻量的「全渠道订单与 17TRACK 物流追溯中枢（Order & Tracking Hub）」，而不是重型进销存/财务 ERP。**

核心依据有 4 条：

1. **填补独立站 HQ 管不到的业务盲区**：现有 `aws4635` HQ（`wp-supply-fulfillment-hub` + `PeptideHq\Logistics`）只覆盖 6 个独立站的已付履约单；**不含**各店铺库里约 3,855 条弃单明细，**不含**客服在 WhatsApp 直接成交收款的纯私域线下单，也**不面向**未来新增的非投流私域站或其他站点。
2. **保证 WA-SCRM 绝对解耦、不腐化**：WA-SCRM 核心价值是「人跟人沟通（WhatsApp + 1对1 邮件）与跟进协作」，且依赖 OpenWA 独立容器做防封风控隔离。把多站订单状态机、跨站身份归并、17TRACK 异步 Webhook/重试、断网对账补拉拆到独立服务，可做到**独立部署、独立演进、故障互不波及**。
3. **统一 17TRACK 实时推送并避免重复扣额度**：当前 HQ 侧每 3 小时轮询一次 17TRACK，异常滞后且只覆盖独立站单；由独立类 ERP 统一接入 **17TRACK v2.2（运单自动注册 + 实时 Webhook）**，可让清关滞留/派送失败/长期无更新秒级触达客服，并可分步下线 HQ 轮询省去双边重复计费。
4. **收口多站接入成本**：后续每新增一个独立站或私域站，只需按统一契约对接类 ERP 一个入口，WA-SCRM 端无需重复改造。

> **关于「邮件服务器」的关键架构提醒（带去 PRD 阶段重点拍板）**：  
> 拥有各站域名的 Cloudflare 管理权非常适合做**自主可控的邮件通道**，但强烈建议区分「**业务邮件服务**（集成进 WA-SCRM：多域名路由、会话串联、AI 翻译、跟进状态）」与「**底层发信基础设施（MTA）**」。在云主机自建传统 SMTP 服务器（Postfix/Mailcow/Postal）极易遇到 **AWS 25 端口受限、新 IP 预热周期长、rDNS/退信治理重、直接进 Gmail/Outlook 垃圾箱**的问题；更优实践通常是：**WA-SCRM 内置邮件业务模块 + Cloudflare DNS（SPF/DKIM/DMARC）+ AWS SES 或 Resend 发信 API + Cloudflare Email Worker 实时收信**。

---

## 二、已锁定的架构决策与红线（PRD 阶段直接沿用）

| 维度 | 已锁定结论 |
| :--- | :--- |
| **板块 1：客户邮件跟进** | **集成进 WA-SCRM 本体**（与 WhatsApp 会话、AI 翻译/改写、客户待跟进闭环统一在一个工作台内）；团队掌握所有独立站域名的 Cloudflare 管理权。 |
| **板块 2：订单完整追溯与物流** | **彻底解耦为独立运行的「类 ERP 服务」**，不耦合进 WA-SCRM，也不耦合进 WordPress 独立站。 |
| **类 ERP 纳管范围** | **全渠道全生命周期订单**：独立站所有订单（弃单 + 待付 + 已付 + 退款/补发）+ 纯 WA 私域线下成交单，按规范化手机号（E.164）/ 小写邮箱跨站统一关联追溯。 |
| **17TRACK 归属策略** | 由**独立类 ERP 统一接入 17TRACK v2.2**（运单号入库即自动注册 + 接收实时 Webhook）；给独立站方的 PRD 只要求推送「订单/弃单 + 运单号 + 承运商」，并建议后续分步关闭 HQ 原有 3 小时轮询。 |
| **协作与代码权限红线** | **`aws187` 与 `aws4635` 对本侧保持绝对只读**；凡涉及独立站前台/后台/HQ 的改造，均通过输出 PRD 交由独立站研发团队落地。 |
| **工程交付约束** | 1）核心主链路可交付、可闭环优先，不以清零历史技术债为前提；2）所有增量改造必须先核清上下游双向依赖链，严禁覆盖既有功能或导致多站/双机版本互斥。 |

---

## 三、三方系统架构全景（现状实勘基准）

```mermaid
flowchart LR
  subgraph SF["独立站矩阵 (aws187 前台 + aws4635 后台与HQ · 只读边界)"]
    FE["6个独立站买家前台与店铺DB"]
    HQ["HQ总后台 (peptide-hq + supply-fulfillment-hub)"]
    FE --> HQ
  end

  subgraph ERP["新建：独立类 ERP 服务 (解耦运行)"]
    HUB["全渠道订单与运单中枢"]
    T17["17TRACK v2.2 统一对接与Webhook"]
    HUB <--> T17
  end

  subgraph SCRM["WA-SCRM 工作台 (scrm.lunhuiyan.com)"]
    WB["客服工作台 (WA + 集成邮件跟进 + 客户/订单视图)"]
    OWA["OpenWA 物理风控隔离容器组"]
    MAIL["内置邮件模块 (Cloudflare收信 + 发信网关)"]
    WB <--> OWA
    WB <--> MAIL
  end

  SF -- "标准化Webhook与补拉API (通过PRD交付独立站实现)" --> HUB
  HUB -- "订单与物流状态实时推送 / 只读查询API" --> WB
  WB -- "纯WA线下单录入与运单回写" --> HUB
```

---

### 3.1 WA-SCRM 现状（本侧可掌控开发）

- **线上域名与代码仓**：`https://scrm.lunhuiyan.com`，本地仓库 `d:\SCRM`（当前为纯净 V1 基线，Node 24 + SQLite，无外部重型中间件）。
- **核心架构**：
  - 主站 `wa-scrm-master` + 5 个员工独立 OpenWA 容器（物理隔离 Chromium 指纹、登录会话与内存风险）；
  - `/tech` 运维端与业务 PII 后端硬隔离（403 禁止访问明文客户数据）。
- **已有业务能力**：
  - WhatsApp 收发、AI 实时双向翻译与改写、客户 360° 档案（已有手工录入的「订单追踪」页签，字段仅含订单号/时间/四态物流）、待跟进闭环、标签与备注；
  - 已支持纯浏览器 Deep-Link 一键跳转建档协议（[`docs/storefront-push-api.md`](./storefront-push-api.md)），并已在全部 6 个生产站上线独立零侵入插件 `vc-scrm-jump` v1.0.0（[`integrations/vc-scrm-jump/vc-scrm-jump.php`](../integrations/vc-scrm-jump/vc-scrm-jump.php)）。
- **V1 已知底座瓶颈（PRD 必须正视）**：
  - 当前 V1 采用**「一员工一业务库 `site-*.db`」**：同一客户跨站进来会分裂成重复记录；未注册 WhatsApp（仅留邮箱）的客户和订单目前无处落库；跨客服协作需要引入统一幂等底座与细粒度权限节点（前序曾形成参考草案 `wa-scrm-v2-architecture-plan.md` 与 `storefront-erp-integration-prd-v2.md`，PRD 阶段可按新解耦架构裁剪复用）。

---

### 3.2 独立站矩阵现状（`aws187` + `aws4635`，只读，改源码走 PRD）

- **技术栈**：多租户 WordPress 7.1.4 + WooCommerce 11.2.1（HPOS 订单表）+ PHP 8.3 FPM + MySQL 8，核心自研框架为 `peptide-core v0.34.29`、`peptide-site`、`peptide-hq`、`vc-cro-phase1`、`wp-supply-fulfillment-hub v2.8.2`。
- **物理前后台分离拓扑**：
  - **`aws187`**：承载 6 个买家前台 + **全部 6 个店铺 MySQL 数据库**（前台下单、弃单、埋点、弹窗留资都在此触发）；
  - **`aws4635`**：承载 HQ 总后台（`vialcoveresearch.com`，本地库 `vialcove_hq`）+ 6 个店铺隔离管理后台（通过 SSH 隧道 `127.0.0.1:13361` 共享访问 `aws187` 的店铺库）+ 全套沙箱环境（`vialcove-sandbox`）+ 货代发货 WA 机器人（`vialcove-openwa` / `vialcove-wa-bridge`，仅对货代群，与客服 SCRM 无关）。
- **线上 6 个活跃独立站清单（1 站 = 1 投手）**：

| 站点代码 | 归属投手 | 买家前台域名（`aws187`） | 店铺后台域名（`aws4635`） | 店铺库名 | 实勘存量（订单 / 弃单 / 访客） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `s0001` | 地瓜 | `www.vialcovepeptides.com` | `s0001.vialcoveresearch.com` | `vialcove_web01` | 76 / 152 / 121 |
| `s0006` | 李军 | `www.sarnovea.com` | `s0006.vialcoveresearch.com` | `vc_s0006` | 49 / 127 / 656 |
| `s0007` | 阳 | `www.rovkazar.com` | `s0007.vialcoveresearch.com` | `vc_s0007` | 20 / 53 / 429 |
| `s0008` | 光辉 | `www.lumornea.com` | `s0008.vialcoveresearch.com` | `vc_s0008` | 58 / 1,861 / 1,054 |
| `s0009` | 老毛 | `www.korgavex.com` | `s0009.vialcoveresearch.com` | `vc_s0009` | 23 / 86 / 435 |
| `s0010` | 芒果 | `www.dalhoben.com` | `s0010.vialcoveresearch.com` | `vc_s0010` | 63 / 1,576 / 823 |

- **独立站侧已有的现成数据表（写独立站 PRD 时可直接引用，无需重造）**：
  - **跨站客户编号**：`PeptideCore\Customer_Id` 已按「规范化邮箱优先 → 手机号后 10 位兜底」生成跨站一致的 `C+7位` 编号；
  - **正式订单与收货地址**：各店库 `wp_wc_orders`、`wp_wc_order_addresses`、`wp_wc_order_product_lookup`；
  - **弃单与静默留资**：各店库 `wp_pc_recovery`（约 3,855 条）+ `vc-cro-phase1` 的 `wp_vc_email_leads`（表结构已预留 `synced_to_crm` 字段）；
  - **访客归因与站内行为**：各店库 `wp_pc_track_visitors`（进站/复访/购物车）、`wp_pc_track_visits`（UTM / Meta `placement` / 广告名 / 地区）、`wp_pc_track_events`（浏览/收藏/加购明细）；
  - **履约与运单回写**：HQ `wp-supply-fulfillment-hub` 统一汇集已付单、配货、处理补发单，并将货代运单号回写至店铺 WooCommerce；HQ `wp_pchq_logistics` 存有已付单明文收货信息与当前 17TRACK 结果；
  - **数据分布边界**：**弃单明细与访客行为仅在 `aws187` 各店铺库中**，HQ 的 `wp_pchq_abandoned` 只有日汇总数字、不含明文记录；`wp_pchq_orders` 亦刻意不存明文 PII。

- **独立站现网邮件真实瓶颈（务必纳入邮件方案考量）**：
  - **发信严重过载**：6 站目前统一走 HQ `POST /peptide-hq/v1/mail`（FluentSMTP 绑定个人微软邮箱，日限约 280 封），`wp_pchq_mail_log` 实测统计为 **`sent=694 / failed=1,327 / refused=13`（失败率约 65%）**，绝对不能直接承载客服 1对1 跟进；
  - **收信尚未启用**：`peptide-core` 虽已合入 Cloudflare Email Worker 收信代码（`class-mail-inbox.php` → `wp_pc_mail_inbox`），但线上各站尚未配置启用（表行数为 `0`）。

- **给独立站出 PRD 时必须写明的 3 条防雷约束**：
  1. **严禁改核心插件源码**：`aws187` / `aws4635` 上有其他团队高频并行迭代 `vc-cro-phase1` 与 `wp-supply-fulfillment-hub`，独立站对接类 ERP 必须采用**独立旁路插件 + WooCommerce/WordPress 标准 Hook**；
  2. **双机同步落盘**：因 `aws187` 与 `aws4635` 共享各店 `wp_options.active_plugins`（且当前其他插件已有双机版本漂移），新旁路插件必须在双机 `/srv/vialcove/store-plugins/<store>/` 同步落盘软链，且必须先在 `vialcove-sandbox` 沙箱验收；
  3. **跨国手机号归一化与乱序幂等**：无 `+` 的 10 位北美/波多黎各号码需规范化为 `+1XXXXXXXXXX`（防误判为 `+7` 俄罗斯），Webhook 需带唯一 `Event-Id`（幂等去重）、HMAC-SHA256 签名与 `updatedAt`（防乱序覆盖）。

---

## 四、带入 PRD 讨论阶段的核心待决问题清单（Open Questions）

去专门聊 PRD 时，按顺序拍板以下 6 个问题即可快速收敛出完整、可落地的三端 PRD（**独立类 ERP PRD + WA-SCRM 升级/邮件 PRD + 给独立站方的极简对接 PRD**）：

1. **邮件底层基础设施选型**：
   - WA-SCRM 集成的邮件模块，底层是选 **「Cloudflare DNS + AWS SES / Resend API 发信 + Cloudflare Email Worker 实时收信」**（推荐，高送达率、免 25 端口/IP 预热运维），还是**全自建开源 SMTP 服务器（如 Postal / Mailcow）**？
2. **邮件与独立站系统信 / CRO 的边界**：
   - 新邮件模块是**仅负责客服 1对1 人工跟进**，还是顺带**接管/替换独立站目前 65% 失败率的订单通知信与弃单自动信**？
   - 若两边分管，如何防撞车（独立站已发系统信同步到 WA-SCRM 时间线 + 客服人工介入时回调独立站静默 CRO 自动序列）？
3. **多站点发件域名与身份策略**：
   - 发件人是否按订单来源站自动切换专属域名（如 `support@dalhoben.com` 或独立发信子域 `care@mail.dalhoben.com` 以保护主域信誉），还是按客服个人邮箱区分？老客跨多站下单时默认用哪一站点发信？
4. **独立类 ERP 的交互形态 & 纯 WA 线下单入口**：
   - 类 ERP 是作为**无头中枢服务（Headless API）+ 极简运维/对账台**（客服录纯 WA 线下单、看订单和 17TRACK 异常全部在 WA-SCRM 界面内完成），还是需要**一套独立的类 ERP Web 工作台**（支持运营/财务登录查全局订单、录单、改运单、导报表）？
   - 纯 WA 线下单的发货/补发是否需要流转给现有 `wp-supply-fulfillment-hub` 配货，还是由客服/运营在类 ERP 直接填运单号？
5. **客户主档归属 & 站内行为指纹范围**：
   - **客户主档（含未注册 WA 的纯邮箱客户、跨站合并与客服权限节点）**是以 WA-SCRM 统一库为真相源（类 ERP 专职订单与物流），还是由类 ERP 统一维护客户+订单主档、WA-SCRM 作为前端消费？
   - 独立站 `wp_pc_track_*` 中的浏览足迹/收藏/购物车等 12 项完整行为指纹，是放在一期同步，还是先只打通「客户基础信息/投手归因 + 弃单 + 订单 + 运单/17TRACK」闭环？
6. **部署拓扑与存量历史数据迁移**：
   - 独立类 ERP 部署在现有 SCRM 宿主机（独立 Docker Compose/独立数据库隔离）还是单独一台轻量云/VPS？
   - 6 站存量历史订单（约 289 单）、历史弃单（约 3,855 条）以及 WA-SCRM V1 现有手工订单是否需要一次性初始化导入回溯？
