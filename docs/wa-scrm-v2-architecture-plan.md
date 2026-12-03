# WA-SCRM V2 架构升级与零中断迁移定稿方案

> **文档状态**：V2 架构升级（Step 1 – Step 3 + OpenWA v0.35.0 滚动升级 + 直连 Webhook + 全员切流）**已全部上线生效**，等待 Step 4 外部独立站 / 邮件网关 / 17TRACK 点亮接入  
> **核心定位**：将 WA-SCRM 从「按员工分库、账号绑人的单通道工具（V1）」升级为**「统一幂等客户数据底座（`cuid`）+ 细粒度权限节点 + 池化无主 WhatsApp 通信中间件 + 邮件双通道跟进 + 全局订单流转中心（V2）」**，并做到 **V1 → V2 全程零重启现有 OpenWA 容器、零重新扫码、10 秒可回滚**。  
> **配套阅读**：独立站 / ERP 对接规范详见 [storefront-erp-integration-prd-v2.md](file:///d:/SCRM/docs/storefront-erp-integration-prd-v2.md)

---

## 1. 核心架构升级：数据面大一统，传输面池化隔离

### 1.1 V1 架构瓶颈
V1 采用「一员工一业务库（`site-<员工>.db`）+ 一固定绑定 OpenWA 容器」的紧耦合结构：
- **跨店客户分裂**：同一客户进入多个独立站或不同员工通道，会被写进多个隔离库；
- **归属权与号码强耦合**：客服请假、离职、跨站复购或封号换号时，上下文搬迁与客户交接成本极高；
- **无 WA 客户无法纳管**：仅留邮箱的独立站访客/弃单/成交单无法建档和闭环跟进；
- **新号封号死循环**：死 1 个老号 → 补 1 个新号硬加数百老客 → 新号瞬间触发风控秒封。

### 1.2 V2 目标架构（Data Plane / Transport Plane 彻底解耦）
1. **唯一幂等业务真源（Master `crm.db`）**：
   - 全站只有一套原子客户主表（全局不可变主键 `cuid`）、身份防重索引、权限节点表（ACL）、全局订单中心、统一跨通道消息流与通知中心；
   - **客户归属权变更 = 修改 `owner_user_id` 与权限节点**，客户手机侧仍是同一号码、同一对话框，**0 感知、0 上下文流失**。
2. **WhatsApp 彻底池化为无主通信中间件（`wa_slots` + 粘性路由）**：
   - WhatsApp 号码资产归公司池化运维，客服不再操心扫码、掉线与容器状态；
   - 保留 `wa-scrm-openwa-<slot>` 独立容器与独立会话卷作为**物理风控隔离层**，防止单号 Chromium 内存膨胀或风控波及全站；
   - 路由遵循 **`cuid <-> openwa_slot` 双向粘性锁死**（已建联客户始终走锁定通道；新客首触与抢救重绑按「品牌池 + 养号期保护 + 首触配额 + 最低负载」智能调度）。
3. **两层客户属性真源模型**：
   - **Layer 1（全局业务真源，挂在 `cuid` 上，转移永不封存）**：客户等级（`S/A/B/C/D`）、客户状态、团队公共标签、聊天/邮件全量记录、跟进记录、备注、订单与独立站 12 项指纹；归属权转移时仅变更新旧客服的可视与操作权限，新客服即刻继承完整画像。
   - **Layer 2（客服个人工作台视图，挂在 `(user_id, cuid)` 独立表）**：私建会话分组（`chatGroups`）、私人标签（`private`）、个人置顶（`pinned`）、草稿与个人未读计数；转出后自动隐藏且静默留档，不污染新客服工作台，转回时仍可恢复。
4. **Tech 运维零明文 PII 硬隔离基线不变**：
   - `/tech` 仅访问脱敏号池运行指标、AI 配置、Webhook 审计与号池生命周期操作（报废/养号切换），后端对所有业务客户/订单/消息表强制 `403`。

```mermaid
flowchart TB
  subgraph EXT["外部渠道与业务源（Step 4 点亮接入）"]
    SF["独立站矩阵 / ERP / 17TRACK<br/>(HMAC Webhook + 只读补拉)"]
    CF["Cloudflare Email Worker<br/>(客户回信入站)"]
    MAIL["发信网关<br/>(Resend / SES / 独立站代理)"]
  end

  subgraph CORE["WA-SCRM 统一中控层 (wa-scrm-master)"]
    API["统一 V2 API & ACL 权限拦截器<br/>(RBAC + customer_permissions)"]
    ROUTER["WA 池化粘性路由器 & 风控闸门<br/>(cuid <-> slot 锁死 / 养号保护 / 首触限流)"]
    ING["幂等事件与黑匣子入站引擎<br/>(公海空窗期 0 丢消息 / 撞单协作通知)"]
    CRM[("统一幂等库 crm.db<br/>cuid 客户 / 身份索引 / 号池 / 路由 / ACL / 个人视图 / 订单 / 消息")]
    AUTH[("认证库 auth.db<br/>用户 / 角色 / 工作邮箱")]
  end

  subgraph POOL["OpenWA 物理风控隔离池（零重启保留会话卷）"]
    O1["wa-scrm-openwa-digua (active)"]
    O2["wa-scrm-openwa-guanghui (active)"]
    O3["wa-scrm-openwa-mango (active)"]
    O4["wa-scrm-openwa-yang (active)"]
    O5["wa-scrm-openwa-lijun (warming/offline, quota=0)"]
  end

  SF --> ING
  CF --> ING
  ING --> CRM
  API --> CRM
  API --> AUTH
  API --> MAIL
  API --> ROUTER
  ROUTER -- "双向粘性路由 & 首触限流" --> O1
  ROUTER --> O2
  ROUTER --> O3
  ROUTER --> O4
  ROUTER -. "养号静默保护 (0 主动流量)" .-> O5
```

---

## 2. 统一幂等数据库模型（`crm.db`）

采用 Node 内置 `node:sqlite`（WAL 模式 + `busy_timeout = 5000` + `PRAGMA foreign_keys = ON` + 标准关系 SQL），全部存储访问收敛在 `crm-v2-store.cjs`，未来可零业务重写平滑迁至 PostgreSQL。

### 核心数据表与职责
1. **`customers`（原子客户主档）**
   - 主键 `cuid`（全局不可变，如 `cuid_<ulid>`）；
   - 基础与占位字段：`name`、`primary_phone`（E.164）、`primary_email`（小写）、`address_json`、`postal_code`、`birthday`（可空占位）、`language`、`wa_status`（`registered | unregistered | unknown`）；
   - 归属与公海字段：`owner_user_id`（公海为 `NULL`）、`previous_owner_user_id`（封号释放/过户溯源）、`pool_status`（`assigned | public_pool | rescue_pool`）、`pool_reason`、`rescue_priority`（`P0 | P1 | P2 | ''`）；
   - 全局业务真源：`tier`（`'' | S | A | B | C | D`）、`customer_status`、`engagement`、`notes`、`team_tags_json`、`last_activity_at`。
2. **`customer_identities`（全局身份防重索引）**
   - 主键 `PRIMARY KEY (kind, normalized_value)`，`kind ∈ ('phone', 'email', 'store_cid', 'wa_lid')`，数据库层保证任何入口永不裂档。
3. **`legacy_customer_map`（V1 旧 ID 映射表）**
   - 主键 `PRIMARY KEY (site_id, legacy_id)` → `cuid`，100% 兼容 V1 历史引用与旧链接。
4. **`wa_slots`（OpenWA 号池资产与养号风控表）**
   - 主键 `slot_id`；字段：`pool_tag`（默认 `default`，后续按独立站品牌分组）、`display_name`、`phone_e164`、`lifecycle_stage`（`warming | active | paused | dead`）、`connection_state`（`online | offline | attention_needed | dead`）、`warming_until`、`hourly_cold_limit`、`daily_cold_limit`、`cold_hour_bucket`、`cold_hour_used`、`cold_day_bucket`、`cold_day_used`、`retired_at`、`retired_by`、`retired_reason`。
5. **`customer_wa_routes` & `wa_jid_aliases`（双向粘性路由与防裂号别名表）**
   - `customer_wa_routes`：记录 `cuid <-> slot_id` 粘性关系及状态机（`active | slot_dead | migrated_out`），部分唯一索引约束同 `(cuid, brand_tag)` 仅存在 1 条 `active` 路由，换号时不物理删旧记录，完整留痕并承接旧号解封回流消息；
   - `wa_jid_aliases`：`PRIMARY KEY (slot_id, jid)` → `cuid`，彻底杜绝 `@c.us` 与 `@lid` 切换导致客户分裂。
6. **`customer_permissions`（细粒度 ACL 权限节点表）**
   - `PRIMARY KEY (cuid, user_id)`：`role_type`（`owner | collaborator | viewer`）、`can_view`、`can_message`、`can_followup`、`can_edit`、`granted_reason`、`granted_by`、`granted_at`。
7. **`user_customer_prefs` & `user_workspace_defs`（Layer 2 客服个人视图隔离表）**
   - `PRIMARY KEY (user_id, cuid)`：保存该客服自己的 `chat_groups_json`、`private_tags_json`、`pinned`、`draft_text`、`unread_count`、`last_read_at`，与全局业务真源彻底隔离。
8. **`customer_store_profiles`、`orders`、`order_shipments`、`followups`、`channel_messages`、`notifications`、`webhook_events`、`audit_log`**
   - Step 1 一次性建全全部表结构与索引；外部独立站/邮件/17TRACK 未接入前前端优雅展示占位状态，后续直接灌入数据即点亮。

---

## 3. WhatsApp 号池风控、养号护航与人工报废公海流程

### 3.1 新号养号保护与「老号扛抢救」调度原则
* **新号默认进入 `warming`（养号期，默认 14 天，后台可调或手动提前转正）**：
  - **敞开接客户主动发来的入站消息**（0 封号风险、快速积累真实双向权重）；
  - **严格限制主动首触陌生人配额**（默认每日 `5` 人，每小时 `2` 人；如 `lijun` 正在风控养号期可锁死为 `0`）。
* **成熟主力号 `active`**：默认陌生首触配额每小时 `8` 人 / 每日 `30` 人（后台可调），路由器优先把主动首触与老客抢救分摊给同池内余量最充足、活跃负载最低的成熟号；**已锁死活跃路由的老客正常来回聊天绝不受首触配额限制**。
* **现有 5 个线上号迁移初始化基线**：
  - `digua` / `guanghui` / `mango` / `yang`：`pool_tag = 'default'`，`lifecycle_stage = 'active'`；
  - **`lijun`**：`pool_tag = 'default'`，`lifecycle_stage = 'warming'`，`connection_state = 'offline'`，`hourly_cold_limit = 0`，`daily_cold_limit = 0`（容器与会话卷零改动，历史客户资料完整导入 `crm.db`）。

### 3.2 严格的人机边界：系统只告警不踢公海，报废释放 100% 人工确认
1. **系统自动动作（检测到掉线 / 登出 / 容器异常）**：
   - 仅将 `wa_slots.connection_state` 置为 `offline` / `attention_needed` 并推送告警给管理员；
   - 受影响客户会话顶部弹出轻量提示条，暂缓经该通道发消息；**绝不自动拆绑、绝不自动释放公海**（避免误伤临时断线或 12–24 小时可申诉解封的账号）。
2. **管理员手动动作（确认实体手机永久封禁 / 申诉无望后）**：
   - 在控制台查看「报废影响预览（自动统计 P0/P1/P2 客户数）」并二次确认执行「标记永久报废（`dead`）」；
   - 手动二选一处理模式：
     - **默认（公海抢救模式 `release_to_pool`）**：名下活跃路由标为 `slot_dead`，清空 `owner_user_id` 释放至「公海 · 换号抢救池」，保留 `previous_owner_user_id` 与自动分级（`P0` 近 7 天活跃/未完单、`P1` 近 30 天、`P2` 30 天以上沉睡客），交由主管批量分配或客服按需自取；
     - **可选（保留原客服模式 `keep_owner`）**：保留原 `owner_user_id`，仅重置通道状态待原客服用健康号重绑续聊。
3. **空窗期 `cuid` 黑匣子零丢消息保障**：
   - 客户处于公海待认领态（`owner_user_id IS NULL`）期间，无论发生旧号解封回流消息、客户点独立站新 WA 按钮来聊、独立站新下单/弃单、或客户回复邮件，全部直接落盘到原 `cuid`，自动标为「🔥紧急待认领」置顶公海并推送通知给主管与原归属客服。

---

## 4. V1 → V2 四步零中断「绞杀者模式」迁移路线图

> **底线铁律**：现网 5 个 `wa-scrm-openwa-*` 容器环境变量中绑定了 `SSRF_ALLOWED_HOSTS=wa-scrm-site-<id>`。为确保迁移全程 **0 重启 OpenWA、0 掉线、0 重新扫码**，V1 现有 `site-*` 与 OpenWA 保持完整不动，通过 Master 增量上线 + 离线演练 + 灰度切流完成平滑升级。

| 阶段 | 核心交付 | 现网影响与回滚保障 |
| :--- | :--- | :--- |
| **Step 1：V2 底座、风控路由与前端占位体系（✅ 已上线）** | 1. 在 `wa-scrm-master` 增量落盘 `crm-v2-store.cjs`、`crm-v2-router.cjs`、`crm-v2-migrate.cjs`、`crm-v2-api.cjs`（挂载 `/api/v2/*`、`/tech/api/v2/*`、占位 `/api/hub/events`）<br>2. 前端增量挂载非阻断 V2 占位工作台入口（公海抢救池、号池养号/报废控制台、订单中心与 12 项指纹/邮件占位面板）<br>3. 全量 V1 + V2 自动化单元测试全绿 | **影响：0**<br>完全不改动现有 V1 `/api/data`、`/api/wa/*`、`site-*.db` 与 OpenWA 容器 |
| **Step 2：离线幂等迁移 + OpenWA 无重启桥接 + 实时探活（✅ 已上线）** | 1. 完成生产 5 个 `site-*.db` 幂等归并（428 → 373 唯一 `cuid`、44 组跨站撞单合并、8,793 消息、218 互动轨迹、`repName` 保留），零丢客零丢消息<br>2. Master 影子桥接与 `/api/sessions` 实时探活、过滤 `@newsletter` 频道噪音、多号容器精准回源路由与主站媒体/头像代理 | **影响：0**<br>支持多次幂等增量同步（`/api/v2/migration/sync`） |
| **Step 3：V2 完整工作台 + OpenWA `v0.35.0` 双 SSRF 直连 + 全员切流（✅ 已上线）** | 1. V2 统一工作台补齐毫秒级长轮询事件推送（`/api/v2/events`）、主站直连 Webhook（`/api/v2/wa/hook/:slotId`，Nginx 外网层 404 隔离）、语音转文字 STT、已读双勾回执与表情回应、发送保护、首页大盘与公共价格表<br>2. 停机静默归档卷备份（`/home/ubuntu/workspace/backups/v2-cutover-20261204/`）后，已将 `digua`/`yang`/`mango`/`guanghui` 滚动升至 `wa-scrm-openwa:0.35.0-ctwa` 并开通双 SSRF 与直连 Master Webhook（0 重扫码）；**`lijun` 全程未重启且锁定 `warming`（0/0 配额）** | **回滚基线**：`/home/ubuntu/workspace/backups/v2-cutover-20261204/`（4 份静默停机 OpenWA 卷归档 2.2 GB + 16 份 DB 快照） |
| **Step 3.5：原版 V1 UI 零差异切换 + 搜索修复 + Pure-V2 清退 V1（✅ 已完成）** | 1. **100% 保留原版 V1 交互界面**：新增 `crm-v2-compat.cjs`（`/api/v2/compat/data` 与 `/api/v2/compat/wa/*`）与 `fidelity-v2-native.js`（原生风格公海抢救池 `/pool`、全局订单 `/orders` 与客户抽屉 ACL 卡片），底层完全运行在统一 `crm.db` + 池化 OpenWA 路由<br>2. **彻底修复 `vialcove` 搜索框缺陷**：移除 `account(c.account)?.name` 误匹配并新增格式化手机号纯数字匹配与姓名优先排序（`mango` 实测搜索 `vialcove` 从 102 人精准收敛为 2 人）<br>3. **真号 E2E 全链路自动化验证通过**：在 `mango` 对授权测试号 `+86 187-6138-8693` 完成实时文本发送、引用回复、👍 表情回应、PNG 上传与沙箱媒体代理鉴权、双层属性写回、OpenWA 直连 Master Webhook 与长轮询推送全链路实测（Linux Node 24 回归 168/168 全绿）<br>4. **V1 彻底清退为 Pure-V2 8 容器架构**：设置 `WA_SCRM_PURE_V2=1`，Gateway 全量直连 Master，Provisioner 仅管理 OpenWA 容器，清理 3 条旧 V1 Webhook 并下线全部 5 个 `wa-scrm-site-*` 容器；**`wa-scrm-openwa-lijun` 全程未重启（Up 32h+，HTTP 只读轮询兜底）** | **完整 V1 回退基线已永久归档**：<br>• Git 标签：`v1-final-baseline`（`ff8c0f8`）<br>• Docker 镜像标签：`wa-scrm-server:v1-baseline`<br>• 主机快照目录：`/home/ubuntu/workspace/backups/v1-rollback-baseline-20261204/`（17 份 SQLite 一致性 `VACUUM INTO` 快照 + V1 `gateway.conf`/`compose.yml`/`platform.env` + 一键回退脚本 `rollback-to-v1.sh` + 2.2 GB OpenWA 卷归档软链） |
| **Step 4：ERP / 独立站 / 邮件中控服务接入（✅ V2 底座已就绪，待外部服务接入）** | 外部 ERP 与邮件中控服务按 `docs/storefront-erp-integration-prd-v2.md` 对接 `POST /api/hub/events`（HMAC 签名 + `eventId` 幂等去重），配置 `WA_SCRM_HUB_SECRET` / 邮件网关 / 17TRACK 后自动点亮全局订单、12 项独立站指纹与邮件协同面板 | **影响：低**<br>Pure-V2 底座已稳，纯增量灌流 |
