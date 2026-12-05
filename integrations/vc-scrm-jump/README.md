# VialCove SCRM One-Click Jump (`vc-scrm-jump`)

零侵入旁路 WordPress 插件，用于在 VialCove 独立站后台手机号旁挂载 **WA Desk SCRM 一键跳转建档图标**（遵循 [storefront-push-api.md](../../docs/storefront-push-api.md) `v1.0`）。

## 覆盖入口

1. **订单详情页**（`admin.php?page=pc-order&id=...`）：收货地址与账单地址的「电话」行右侧挂载绿色电话图标（兼容中/英文切换，兼容管理员及投手 `Staff_Buyer` 视角）。
2. **订单列表页**（`admin.php?page=wc-orders`）：`操作` 列末尾对含手机号订单挂载绿色电话图标。
3. **弃单列表页**（`admin.php?page=pc-recovery`）：`电话` 列右侧挂载绿色电话图标（自动带 `event=abandoned_checkout` 与恢复/付款链接）。
4. **弃单详情页**（`admin.php?page=pc-recovery&view=...` / `&rec=...`）：右侧「购买人信息」及左侧「收货/账单地址」电话旁均挂载绿色电话图标（兼容中/英文切换）。
5. **WooCommerce 原生订单编辑页**（`pc_native=1`）：账单/收货地址下方提供快捷跳转按钮。

## 工程防线

- **买家前台零开销**：入口处 `if ( ! is_admin() ) return;`，`aws187` 买家前台请求零 Hook、零 SQL、零 DOM 改动。
- **不改核心代码**：独立部署在 `/srv/vialcove/store-plugins/<store>/vc-scrm-jump/` 并软链到各店 `wp-content/plugins/`，不受 `peptide-core` 发版或 `vc-cro-phase1` 并行迭代影响。
- **固定标签页复用**：统一使用 `target="wa_scrm_desk"`（无 `rel="noopener"`）+ `#new-customer?...` 锚点，已打开 SCRM 时 0 秒唤起弹窗且不重载页面。
- **可选配置**：默认跳转 `https://scrm.lunhuiyan.com`，如需覆写可在 `wp-config.php` 定义 `VC_SCRM_ORIGIN`。
