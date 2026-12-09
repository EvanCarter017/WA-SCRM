# WA Desk SCRM — Design System Specification (`DESIGN.md`)

> Single source of truth for visual identity, color discipline, form controls, navigation architecture, and component contracts across **WA Desk SCRM（全渠道客户跟进工作台）**. Synthesized from Swiss-minimal high-density B2B SaaS principles (`ui-ux-pro-max`), strict craft/contrast discipline (`design-taste-frontend`), and editorial layout precision (`frontend-design`).

---

## 1. Visual Theme & Product Positioning

- **Product Identity**: Omnichannel Customer-Centric SCRM (**全渠道客户跟进工作台**), NOT a "WhatsApp Business Plus" wrapper.
- **Core Mental Model**: **Customer Profile (`客户档案`)** is the hub; **WhatsApp 会话** and **邮件管理** are peer engagement channels radiating from customer lifecycle management (`客户列表` → `跟进闭环` → `双渠道建联`).
- **Surface Philosophy**: High-density Swiss-minimal light mode (`density-8`). Crisp `#FFFFFF` work panels over a restrained `#F8FAFC` canvas, separated by `1px solid #E2E8F0` hairlines instead of heavy drop shadows or cluttered card stacks.

---

## 2. Color System & Strict Prohibitions

### 2.1 Semantic Palette

| Role | Hex | Usage |
| :--- | :--- | :--- |
| Canvas Background | `#F8FAFC` | Page canvas, drawer backdrop sheet, muted input backgrounds |
| Primary Surface | `#FFFFFF` | Cards, panels, tables, inputs, active workbenches |
| Secondary Surface | `#F1F5F9` | Table headers, quiet badges, segmented control tracks, hover tints |
| Hairline Border | `#E2E8F0` | Structural borders, panel dividers, list separators |
| Control Border | `#CBD5E1` | Form input / select / button resting borders (`#94A3B8` on hover) |
| Primary Ink | `#0F172A` | Primary headings, customer names, body copy, input values |
| Secondary Ink | `#475569` | Form labels, subtitles, table headers, secondary controls |
| Muted Ink | `#64748B` | Timestamps, placeholders, helper metadata (`>= 4.5:1` on white) |
| Primary Action Accent | `#2563EB` | Single primary action blue (`hover: #1D4ED8`, `soft: #EFF6FF`, `border: #BFDBFE`) |
| Channel / Success Green | `#059669` | WhatsApp channel actions, paid/converted status (`soft: #ECFDF5`, `text: #065F46`) |
| Warning / Recovery Amber | `#D97706` | Abandoned checkout, awaiting action, route discrepancy callouts (`soft: #FFFBEB`, `text: #92400E`) |
| Danger / Suppression Red | `#DC2626` | Hard-bounce, unsubscribed lock, logistics exceptions, destructive confirm (`soft: #FEF2F2`, `text: #991B1B`) |

### 2.2 Strict Color Prohibitions

- **ZERO Violet / Indigo / Lavender Chrome**: Never use `#4F46E5`, `#5436E9`, `#6D28D9`, or purple-blue gradients on primary buttons, badges, unread pills, or topbar chrome (the sole exception is the established B-tier customer rank artwork).
- **No Screaming Saturated Blocks**: Email translations use an editorial `border-left: 3px solid #2563EB` on `#F8FAFC` surface — never loud `#DCFCE7`/`#F0FDF4` green boxes.

---

## 3. Typography & Numeric Hygiene

- **Font Stack**: `"HarmonyOS Sans SC", system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", "SCRM Emoji", sans-serif`
- **Monospace**: `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` (for email addresses, order IDs, tracking numbers, customer IDs)
- **Type Scale**:
  - Page Heading: `18px / 700 / -0.02em`
  - Section / Card Title: `14px / 700 / #0F172A`
  - Body / Email Prose: `13.5px / 1.65 / #0F172A`
  - Form Input / Button: `13px / 500`
  - Form Label: `12px / 600 / #334155`
  - Caption / Metadata: `11.5px / 400 / #64748B`
- **Tabular Numerals**: Always apply `font-variant-numeric: tabular-nums` on KPIs, counts, timestamps, money, and pagination.

---

## 4. Form Controls & Component Geometry

Unified across both `.crm2-*` and `.fid-*` layers so there is zero visual mismatch between pages or drawers:

- **Control Height**: `36px` standard (`32px` compact toolbar filter variant; `28px` small inline badge/action).
- **Border Radius**: `8px` for inputs, selects, buttons, textareas; `10px–12px` for cards & modals; `999px` strictly for status capsules and filter chips.
- **Select Styling**: Custom `appearance: none` with crisp `14px` SVG chevron (`#64748B`), `padding: 0 32px 0 12px`, preventing ugly browser-native dropdown chrome.
- **Focus Ring**: `border-color: #2563EB; box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14); outline: none;` on `:focus` / `:focus-visible`.
- **Read-Only Semantic Field**: Never render a disabled `<select>` as primary visible UI for read-only team-shared attributes (such as non-supervisor `客户流转状态`). Display a calm `.crm2-readonly-field` status strip with semantic pill + `团队自动识别` badge.
- **Interactive Tag Chip Editor (`.crm2-tag-editor`)**: Replaces comma-separated raw text inputs with removable `#EFF6FF` / `#1D4ED8` chips + inline keyboard input (`Enter` / `,` to add, `×` or `Backspace` to remove).

---

## 5. Navigation & Information Architecture

Sidebar sections flow from **Customer Core → Omnichannel Engagement → Sales Tools**:

1. **工作概览**: `首页` (`/dashboard`)
2. **客户中心** *(primary axis, always expanded)*:
   - `客户列表` (`/customers`)
   - `跟进闭环` (`/followups`)
   - `标签管理` (`/tags`)
   - `标签统计` (`/tag-stats`)
3. **客户建联** *(peer omnichannel engagement)*:
   - `WhatsApp 会话` (`/inbox`)
   - `邮件管理` (`/emails`)
   - `聊天记录` (`/chat-records`)
   - `号码管理` (`/numbers`)
4. **销售工具**:
   - `价格表` (`/prices`)
   - `素材管理` (`/materials`)

All existing URLs remain 100% unchanged for zero bookmark or deep-link breakage.

---

## 6. Core Component Contracts

### 6.1 Unified Customer Picker Modal (`WA_CRM_V2.openCustomerPicker`)
- Replaces **all** customer `<select>` dropdowns site-wide (`邮件管理` compose-new & `安排跟进` modal).
- Width `min(680px, calc(100vw - 32px))`, instant debounced search (name / alias / phone / email / store / tags), quick facet chips (`全部` / `有邮箱` / `纯邮箱` / `S/A 级` / `待转化弃单`), full keyboard support (`↑` / `↓` / `Enter` / `Esc`), rich rows with avatar, tier badge, contact channels, and store tags.

### 6.2 Email Management 3-Pane Workbench (`/emails` · `邮件管理`)
- **Left Pane (`316px`)**: Compact integrated filter tabs (`全部` / `待回复` / `未读` / `已发出` / `已退订`), store selector, search bar, and rich thread rows with avatar, tier dot, unread blue dot, relative time, subject, snippet, and status pills.
- **Center Pane (`1fr`)**:
  - Explicit **Source & Route Header** displaying `收件店铺` (`storeId · domain`), `From`, `To`, and an amber callout when `Reply-To ≠ From`.
  - Clean message stream with refined left-accent bilingual translation block (`复制译文` / `收起译文` / `重新翻译`) and sandboxed `srcdoc` HTML toggle.
  - **Sticky Compact Bottom Reply Dock**: single-line collapsible sender identity pill (`发件身份: jessica@dalhoben.com · 切换`), auto-focusable body box (`Ctrl/Cmd+Enter` to send), attachment chips, AI translate/polish, and suppression control.
  - **Dedicated 「写新邮件」 Mode**: uses `openCustomerPicker` trigger card; explicitly decouples recipient customer binding when `toEmail` is edited away from the picked customer's emails (submitting `resolveByEmail: true` so the thread binds to the true owner of `toEmail`).
- **Right Pane (`288px`, collapsible)**: Live customer context summary (tier, status, copyable phone/email, store badges, order/abandoned KPIs, **Storefront Auto-Email Recovery Tracking Capsule**, one-click 「打开完整档案」 & 「发 WhatsApp」).

### 6.3 Storefront Auto-Email Tracking Status Capsules (Privacy-Safe)
- Strictly **status-only** metadata from `wp_pc_recovery` / `wp_pc_email_log` (**ZERO** email subject or body stored or rendered).
- Displays compact status pills on abandoned checkout cards, follow-up todo rows, footprint blocks, and the Email Management right-hand customer context pane (e.g., `挽回邮件 2/3 · 已点击`, `浏览提醒 ×1`, `VIP欢迎信已发`, `待触发自动挽回`).
