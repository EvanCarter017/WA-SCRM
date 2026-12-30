import SwiftUI
import UIKit

struct CustomerCardSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    private let initialChat: ChatSummary?
    private let initialCrmCustomerId: String?
    private let initialListItem: CRMCustomerListItem?

    init(chat: ChatSummary) {
        self.initialChat = chat
        self.initialCrmCustomerId = nil
        self.initialListItem = nil
    }

    init(crmCustomerId: String, initialListItem: CRMCustomerListItem? = nil) {
        self.initialChat = nil
        self.initialCrmCustomerId = crmCustomerId
        self.initialListItem = initialListItem
    }

    enum DossierTab: String, CaseIterable {
        case info = "信息与跟进"
        case orders = "订单追踪"
        case timeline = "互动轨迹"
    }

    enum MediaSubTab: String, CaseIterable {
        case media = "影音"
        case links = "链接"
        case docs = "文档"
    }

    @State private var activeTab: DossierTab = .info
    @State private var mediaSubTab: MediaSubTab = .media
    @State private var mediaExpanded = false
    @State private var expandedOrderIds: Set<String> = []
    @State private var expandedShipmentIds: Set<String> = []
    @State private var timelineVisibleLimit = 30

    // V2 360 Single Source of Truth State
    @State private var crm360: CRMCustomer360?
    @State private var loading360 = false
    @State private var error360: String?
    @State private var refreshingOrderId: String?
    @State private var resolvingTodoId: String?
    @State private var deletingOrderId: String?

    // Editable fields
    @State private var notesDraft = ""
    @State private var hasEditedNotes = false
    @State private var editingName = false
    @State private var nameDraft = ""
    @State private var showGradeHint = false
    @State private var showAssignTags = false
    @State private var showAssignGroups = false
    @State private var showScheduleFollowup = false
    @State private var showCloseEngagement = false
    @State private var completingTask: FollowupTask?
    @State private var galleryPresentation: MediaGalleryPresentation?
    @State private var quickLookPresentation: MediaFilePresentation?
    @State private var loadingDocId: String?
    @State private var posterRequest: OrderPosterRequest?

    // V2 Manual Order Pinned Form (POST /api/crm/customers/:id/manual-orders)
    @State private var showManualOrderForm = false
    @State private var manualOrderType = "chat_sale" // chat_sale | legacy_backfill
    @State private var manualOrderAmount = ""
    @State private var manualOrderDate = Date()
    @State private var manualOrderNumber = ""
    @State private var manualOrderItemSummary = ""
    @State private var submittingManualOrder = false

    private var linkedChat: ChatSummary? {
        let _ = appState.storeRevision
        if let initialChat {
            return appState.mockStore.customerProfile(for: initialChat.chatId)?.chat ?? initialChat
        }
        let cid = crm360?.id ?? initialCrmCustomerId ?? initialListItem?.id ?? ""
        let waChat = crm360?.waTouchpoints.first?.waChatId ?? initialListItem?.waAvatarChat ?? ""
        let phone = crm360?.primaryPhone ?? initialListItem?.primaryPhone ?? ""
        return appState.findChatForCRMCustomer(customerId: cid, waChat: waChat, phone: phone)
    }

    private var profile: CustomerDetailProfile? {
        let _ = appState.storeRevision
        guard let chat = linkedChat else { return nil }
        return appState.mockStore.customerProfile(for: chat.chatId)
    }

    private var mediaBundle: ChatMediaBundle {
        let _ = appState.storeRevision
        guard let chat = linkedChat else {
            return ChatMediaBundle(mediaMessages: [], docMessages: [], links: [])
        }
        return appState.mockStore.extractChatMediaBundle(chatId: chat.chatId)
    }

    private var effectiveCrmId: String {
        if let id = crm360?.id, !id.isEmpty { return id }
        if let id = initialCrmCustomerId, !id.isEmpty { return id }
        if let id = initialListItem?.id, !id.isEmpty { return id }
        return ""
    }

    private var cacheLookupKey: String {
        if let chat = initialChat { return appState.customer360CacheKey(chat: chat) }
        if !effectiveCrmId.isEmpty { return "cid:\(effectiveCrmId)" }
        return ""
    }

    private var displayName: String {
        if let n = crm360?.displayName, !n.isEmpty { return n }
        if let n = linkedChat?.name, !n.isEmpty { return n }
        if let n = initialListItem?.displayName, !n.isEmpty { return n }
        return "客户档案"
    }

    private var displayPhone: String {
        if let p = crm360?.primaryPhone, !p.isEmpty { return p }
        if let p = linkedChat?.phone, !p.isEmpty { return p }
        return initialListItem?.primaryPhone ?? ""
    }

    private var displayEmail: String {
        if let e = crm360?.primaryEmail, !e.isEmpty { return e }
        return initialListItem?.primaryEmail ?? ""
    }

    private var effectiveTier: String {
        if let t = crm360?.tier, !t.isEmpty { return t }
        if let t = linkedChat?.tier, !t.isEmpty { return t }
        if let t = initialListItem?.tier, !t.isEmpty { return t }
        return "D"
    }

    private var effectiveStatus: String {
        if let s = crm360?.customerStatus, !s.isEmpty { return s }
        if let s = linkedChat?.status, !s.isEmpty { return s }
        return initialListItem?.customerStatus ?? "organic"
    }

    private var v2Orders: [CRMOrderRecord] {
        crm360?.orders ?? []
    }

    private var v2Timeline: [CRMTimelineEntry] {
        crm360?.timeline ?? []
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                dossierHeader

                Picker("档案分栏", selection: $activeTab) {
                    Text("信息与跟进").tag(DossierTab.info)
                    Text("订单追踪 (\(v2Orders.count))").tag(DossierTab.orders)
                    Text("互动轨迹 (\(v2Timeline.count))").tag(DossierTab.timeline)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)

                Divider().opacity(0.45)

                switch activeTab {
                case .info:
                    infoAndFollowupBody
                case .orders:
                    ordersBodyWithPinnedForm
                case .timeline:
                    timelineBody
                }
            }
            .navigationTitle("客户 360° 档案")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if loading360 {
                        ProgressView().controlSize(.small)
                    } else {
                        Button {
                            Task { await loadV2Dossier(force: true) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.subheadline)
                        }
                        .accessibilityLabel("刷新档案")
                    }
                    if let chat = linkedChat {
                        Button {
                            appState.toggleStar(chatId: chat.chatId)
                        } label: {
                            Image(systemName: chat.star ? "heart.fill" : "heart")
                                .foregroundStyle(chat.star ? .pink : .secondary)
                        }
                    }
                }
            }
            .onAppear {
                if crm360 == nil, let hit = appState.cachedCustomer360(key: cacheLookupKey) {
                    crm360 = hit
                    seedExpandedOrders(from: hit)
                }
                if !hasEditedNotes {
                    let initialNotes = crm360?.notes ?? profile?.notes ?? initialListItem?.notes ?? ""
                    notesDraft = initialNotes
                }
            }
            .task(id: cacheLookupKey) {
                await loadV2Dossier(force: false)
            }
            .alert("修改客户备注名", isPresented: $editingName) {
                TextField("输入新备注名", text: $nameDraft)
                Button("保存") {
                    let newName = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !newName.isEmpty else { return }
                    if let chat = linkedChat {
                        let chatId = chat.chatId
                        let chatKey = chat.compositeKey
                        let targetSite = chat.site
                        appState.mockStore.updateChatProfile(chatId: chatKey, name: newName)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("修改客户备注名") {
                            try await appState.api.patchCustomer(chatId: chatId, name: newName, site: targetSite)
                        }
                    }
                    if !effectiveCrmId.isEmpty {
                        let cid = effectiveCrmId
                        Task {
                            if let res = try? await appState.api.updateCRMCustomerProfile(customerId: cid, name: newName),
                               let updated = res.customer {
                                applyFreshCrm360(updated)
                                await appState.refreshCRMCustomers(silent: true)
                            }
                        }
                    }
                    appState.showToast("已更新客户备注名")
                }
                Button("取消", role: .cancel) {}
            }
            .alert("团队共享真源状态（只读）", isPresented: $showGradeHint) {
                Button("知道了", role: .cancel) {}
            } message: {
                Text("客户等级（S/A/B/C/D）与客户状态由 V2 统一事件流自动更新，团队全员共享同一真源，仅主管/管理员可手动调整。")
            }
            .sheet(isPresented: $showAssignTags) {
                if let chat = linkedChat {
                    AssignCustomerTagsSheet(chatIds: [chat.compositeKey])
                }
            }
            .sheet(isPresented: $showAssignGroups) {
                if let chat = linkedChat {
                    AssignCustomerGroupsSheet(chatIds: [chat.compositeKey], isManageOnly: false)
                }
            }
            .sheet(isPresented: $showScheduleFollowup) {
                ScheduleFollowupSheet(initialChat: linkedChat)
            }
            .sheet(isPresented: $showCloseEngagement) {
                if let chat = linkedChat {
                    CloseEngagementSheet(chat: chat)
                }
            }
            .sheet(item: $completingTask) { t in
                if let chat = linkedChat {
                    CompleteFollowupLoopSheet(chat: chat, task: t)
                }
            }
            .fullScreenCover(item: $galleryPresentation) { pres in
                MediaGalleryViewer(
                    items: pres.items,
                    initialIndex: pres.initialIndex
                ) {
                    galleryPresentation = nil
                }
            }
            .sheet(item: $quickLookPresentation) { pres in
                NativeQuickLookPreview(fileURL: pres.url) { quickLookPresentation = nil }
                    .ignoresSafeArea()
            }
            .sheet(item: $posterRequest) { req in
                OrderPosterSheet(
                    request: req,
                    onAttachToWhatsApp: { data, filename, mimeType in
                        let targetChatId = req.preferredChatId.isEmpty ? (linkedChat?.chatId ?? "") : req.preferredChatId
                        guard !targetChatId.isEmpty else {
                            appState.showToast("未找到该客户的 WhatsApp 会话")
                            return
                        }
                        dismiss()
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(160))
                            appState.stageOrderPosterForWhatsApp(
                                chatId: targetChatId,
                                site: linkedChat?.site ?? "",
                                data: data,
                                filename: filename,
                                mimeType: mimeType,
                                navigate: true
                            )
                        }
                    },
                    onAttachToEmail: { data, filename, mimeType in
                        dismiss()
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(160))
                            let ok = appState.stageOrderPosterForEmail(
                                threadId: req.preferredEmailThreadId,
                                customerId: req.customerId,
                                email: req.email,
                                data: data,
                                filename: filename,
                                mimeType: mimeType
                            )
                            if !ok {
                                appState.showToast("未找到该客户的邮件会话，可先保存到相册")
                            }
                        }
                    }
                )
            }
        }
    }

    // MARK: - V2 Hydration Helpers

    private func loadV2Dossier(force: Bool) async {
        if loading360 && !force { return }
        loading360 = true
        error360 = nil
        defer { loading360 = false }

        do {
            let fetched: CRMCustomer360?
            if let chat = initialChat {
                fetched = try await appState.loadCRMCustomer360(chat: chat)
            } else if !effectiveCrmId.isEmpty {
                fetched = try await appState.loadCRMCustomer360(customerId: effectiveCrmId)
            } else {
                fetched = nil
            }
            if let fetched {
                applyFreshCrm360(fetched)
            }
        } catch {
            if crm360 == nil {
                error360 = error.localizedDescription
            }
        }
    }

    private func applyFreshCrm360(_ updated: CRMCustomer360) {
        crm360 = updated
        appState.storeCustomer360(updated, extraKeys: [cacheLookupKey])
        seedExpandedOrders(from: updated)
        if !hasEditedNotes && !updated.notes.isEmpty {
            notesDraft = updated.notes
        }
    }

    private func seedExpandedOrders(from c360: CRMCustomer360) {
        if expandedOrderIds.isEmpty, let first = c360.orders.first {
            expandedOrderIds.insert(first.id)
        }
    }

    // MARK: - Header

    private var dossierHeader: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 12) {
                if let chat = linkedChat {
                    ChatAvatarView(chat: chat, size: 52)
                } else {
                    Circle()
                        .fill(WADeskTheme.primaryBlue.opacity(0.15))
                        .frame(width: 52, height: 52)
                        .overlay {
                            Text(String(displayName.prefix(1)).uppercased())
                                .font(.title3.bold())
                                .foregroundStyle(WADeskTheme.primaryBlue)
                        }
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(displayName)
                            .font(.headline)
                            .lineLimit(1)
                        Button {
                            nameDraft = displayName
                            editingName = true
                        } label: {
                            Image(systemName: "pencil")
                                .font(.caption)
                                .foregroundStyle(WADeskTheme.primaryBlue)
                        }
                        if let initInfo = crm360?.initiation ?? initialListItem?.initiation, !initInfo.shortLabel.isEmpty {
                            Text(initInfo.shortLabel)
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(WADeskTheme.primaryBlue)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                        }
                    }

                    HStack(spacing: 6) {
                        if !displayPhone.isEmpty {
                            Button {
                                UIPasteboard.general.string = displayPhone
                                appState.showToast("已复制手机号")
                            } label: {
                                Label(displayPhone, systemImage: "phone.fill")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                        if let region = crm360?.regionHint, !region.isEmpty {
                            Text("· \(region)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        } else if let country = profile?.countryLabel, !country.isEmpty {
                            Text("· \(country)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }

                    if !displayEmail.isEmpty {
                        Button {
                            UIPasteboard.general.string = displayEmail
                            appState.showToast("已复制邮箱")
                        } label: {
                            Label(displayEmail, systemImage: "envelope.fill")
                                .font(.caption)
                                .foregroundStyle(WADeskTheme.primaryBlue)
                                .lineLimit(1)
                        }
                        .buttonStyle(.plain)
                    }

                    let metaParts: [String] = [
                        (crm360?.mediaBuyer.isEmpty == false ? "归属：\(crm360!.mediaBuyer)" : (initialListItem?.mediaBuyerLabel.isEmpty == false ? "归属：\(initialListItem!.mediaBuyerLabel)" : "")),
                        (crm360?.sourceChannel.isEmpty == false ? "渠道：\(crm360!.sourceChannel)" : (linkedChat?.source.isEmpty == false ? "来源：\(linkedChat!.source)" : "")),
                        (linkedChat != nil ? "语言：\(linkedChat?.effectiveTargetLanguage ?? "原文")" : ""),
                    ].filter { !$0.isEmpty }
                    if !metaParts.isEmpty {
                        Text(metaParts.joined(separator: " · "))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }

            if let banner = crm360?.collisionBanner, !banner.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(WADeskTheme.warningAmber)
                    Text(banner)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.primary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(WADeskTheme.warningAmber.opacity(0.14), in: RoundedRectangle(cornerRadius: 8))
            }

            // Read-Only Team SSOT Grade & Summary Strip
            Button {
                showGradeHint = true
            } label: {
                HStack(spacing: 6) {
                    CustomerRankBadgeView(tier: effectiveTier, size: .sm)

                    Text(statusLabel(effectiveStatus))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(statusColor(effectiveStatus))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(statusColor(effectiveStatus).opacity(0.14), in: Capsule())

                    if let summary = crm360?.orderSummary, summary.paidCount > 0 {
                        Text("成交 \(summary.paidCount) 单 · $\(summary.totalSpent)")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(WADeskTheme.waGreen)
                            .lineLimit(1)
                    } else if let listItem = initialListItem, listItem.paidCount > 0 {
                        Text("成交 \(listItem.paidCount) 单 · $\(listItem.totalSpent)")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(WADeskTheme.waGreen)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Label("V2 真源", systemImage: "lock.fill")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)

            // Quick Contact Strip (when opened from Directory or Todos)
            if initialChat == nil && (linkedChat != nil || !displayEmail.isEmpty) {
                HStack(spacing: 8) {
                    if let chat = linkedChat {
                        Button {
                            dismiss()
                            appState.openChatFromPush(chat.chatId, site: chat.site)
                        } label: {
                            Label("进入 WhatsApp 聊天", systemImage: "message.fill")
                                .font(.caption.weight(.semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.waGreen)
                        .controlSize(.small)
                    }
                    if !displayEmail.isEmpty {
                        Button {
                            dismiss()
                            _ = appState.openEmailForCRMCustomer(customerId: effectiveCrmId, email: displayEmail)
                        } label: {
                            Label("查看往来邮件", systemImage: "envelope.fill")
                                .font(.caption.weight(.semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
    }

    // MARK: - Tab 1: 信息与跟进

    private var infoAndFollowupBody: some View {
        List {
            if let error360, crm360 == nil {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "wifi.exclamationmark")
                            .foregroundStyle(WADeskTheme.warningAmber)
                        Text("V2 档案加载失败：\(error360)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("重试") { Task { await loadV2Dossier(force: true) } }
                            .font(.caption.weight(.semibold))
                    }
                }
            }

            // V2 Active Automated Todos for this customer
            if let activeTodos = crm360?.activeTodos, !activeTodos.isEmpty {
                Section("待处理系统跟进 (\(activeTodos.count))") {
                    ForEach(activeTodos) { todo in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(todo.displayBadge)
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(todoBadgeColor(todo), in: Capsule())
                                if !todo.detail.severityLabel.isEmpty {
                                    Text(todo.detail.severityLabel)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.dangerRed)
                                }
                                Spacer()
                                if !todo.createdAt.isEmpty {
                                    Text(String(todo.createdAt.prefix(10)))
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Text(todo.title)
                                .font(.subheadline.weight(.medium))
                            if !todo.detail.lastEventText.isEmpty {
                                Text(todo.detail.lastEventText)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            HStack(spacing: 8) {
                                let tn = !todo.detail.trackingNumber.isEmpty ? todo.detail.trackingNumber : todo.refTrackingNumber
                                if !tn.isEmpty {
                                    Button {
                                        UIPasteboard.general.string = tn
                                        appState.showToast("已复制单号 \(tn)")
                                    } label: {
                                        Label(tn, systemImage: "doc.on.doc")
                                            .font(.caption2.monospaced())
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                }
                                Spacer()
                                Button {
                                    Task { await resolveTodoInline(todo) }
                                } label: {
                                    if resolvingTodoId == todo.id {
                                        ProgressView().controlSize(.mini)
                                    } else {
                                        Label("标为已处理", systemImage: "checkmark.circle")
                                            .font(.caption.weight(.semibold))
                                    }
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.primaryBlue)
                                .controlSize(.mini)
                                .disabled(resolvingTodoId == todo.id)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }

            // V2 Storefront Behavioral Fingerprints
            if let fps = crm360?.fingerprints, !fps.isEmpty {
                Section("独立站行为指纹 (\(fps.count))") {
                    ForEach(fps) { fp in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Label(fp.storeDomain.isEmpty ? fp.storeId : fp.storeDomain, systemImage: "globe")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Spacer()
                                if !fp.dwellLabel.isEmpty {
                                    Label("停留 \(fp.dwellLabel)", systemImage: "timer")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                            if !fp.lastVisitedAt.isEmpty {
                                Text("最近访问：\(shortIsoDateTime(fp.lastVisitedAt))")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            if !fp.cartItems.isEmpty {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("加购商品 (\(fp.cartItems.count))")
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(WADeskTheme.warningAmber)
                                    ForEach(fp.cartItems.prefix(5)) { item in
                                        HStack {
                                            Text("• \(item.displayLabel)")
                                                .font(.caption)
                                                .lineLimit(1)
                                            Spacer()
                                            if !item.unitPrice.isEmpty {
                                                Text("$\(item.unitPrice)")
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                }
                            }
                            if !fp.viewedProducts.isEmpty {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("浏览过 (\(fp.viewedProducts.count))")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                    Text(fp.viewedProducts.prefix(6).map(\.displayLabel).joined(separator: " · "))
                                        .font(.caption2)
                                        .foregroundStyle(.primary)
                                        .lineLimit(3)
                                }
                            }
                            if !fp.purchasedProducts.isEmpty {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("已购商品 (\(fp.purchasedProducts.count))")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(WADeskTheme.waGreen)
                                    Text(fp.purchasedProducts.prefix(6).map(\.displayLabel).joined(separator: " · "))
                                        .font(.caption2)
                                        .foregroundStyle(.primary)
                                        .lineLimit(3)
                                }
                            }
                        }
                        .padding(.vertical, 3)
                    }
                }
            }

            // V2 CRM System & Custom Tags
            if let c360 = crm360, (!c360.tags.isEmpty || !c360.systemTags.isEmpty) {
                Section("V2 客户中心标签") {
                    let combined = Array(NSOrderedSet(array: c360.tags + c360.systemTags).compactMap { $0 as? String })
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(combined, id: \.self) { tag in
                                Text(tag)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }

            // Manual WA Engagement Loop Block (when linked to WhatsApp chat)
            if let chat = linkedChat {
                let h = profile?.health ?? EngagementHealth.evaluate(chat: chat, tasks: [], lastInboundAtMs: nil)
                Section("WhatsApp 手动跟进排期") {
                    if let next = h.nextTask {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Label(h.overdue ? "跟进已逾期" : "当前排期跟进", systemImage: h.overdue ? "exclamationmark.circle.fill" : "calendar.badge.clock")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(h.overdue ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue)
                                Spacer()
                                Text(DesktopDateHelper.shortDueLabel(next.due))
                                    .font(.caption.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(h.overdue ? WADeskTheme.dangerRed : .secondary)
                            }
                            Text(next.title).font(.subheadline)
                            HStack(spacing: 8) {
                                Button("完成并闭环") { completingTask = next }
                                    .buttonStyle(.borderedProminent)
                                    .tint(WADeskTheme.primaryBlue)
                                    .controlSize(.small)
                                Button("结束跟进") { showCloseEngagement = true }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 2)
                    } else if h.closed {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(h.recontact ? "复联待处理" : "已结束跟进")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(h.recontact ? WADeskTheme.dangerRed : .secondary)
                                Spacer()
                                Text("重开 \(chat.reactivatedCount) 次")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Text("结束原因：\(chat.closedReason.isEmpty ? "未记录" : chat.closedReason)")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            Button("重新跟进") { showScheduleFollowup = true }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.primaryBlue)
                                .controlSize(.small)
                        }
                    } else {
                        HStack {
                            Text("尚未设置手动提醒")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("安排跟进") { showScheduleFollowup = true }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.primaryBlue)
                                .controlSize(.small)
                        }
                    }
                }

                // WA Private Tags & Custom Groups
                Section("WhatsApp 会话标签与分组") {
                    Button {
                        showAssignTags = true
                    } label: {
                        HStack {
                            Text("会话标签")
                                .foregroundStyle(.primary)
                            Spacer()
                            if chat.tags.isEmpty {
                                Text("点击添加").font(.caption).foregroundStyle(.secondary)
                            } else {
                                HStack(spacing: 4) {
                                    ForEach(chat.tags.prefix(3), id: \.self) { tid in
                                        CustomerTagPillView(tagId: tid, compact: true)
                                    }
                                    if chat.tags.count > 3 {
                                        Text("+\(chat.tags.count - 3)")
                                            .font(.caption2.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        }
                    }

                    Button {
                        showAssignGroups = true
                    } label: {
                        HStack {
                            Text("会话分组")
                                .foregroundStyle(.primary)
                            Spacer()
                            let names = chat.groups.compactMap { appState.mockStore.chatGroupDef(for: $0)?.name }
                            Text(names.isEmpty ? "未分组" : names.joined(separator: "、"))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        }
                    }
                }
            }

            // Notes (dual-writes V2 CRM Hub + WA sub-site when linked)
            Section("客户沟通备忘") {
                TextEditor(text: $notesDraft)
                    .frame(minHeight: 82)
                    .onChange(of: notesDraft) { _, _ in
                        hasEditedNotes = true
                    }
                Button {
                    saveCustomerNotes()
                } label: {
                    Text("保存备注")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                }
            }

            // Media & Session Controls (only for WA-linked customers)
            if let chat = linkedChat {
                Section("影音内容、链接和文档 (\(mediaBundle.total))") {
                    Button {
                        withAnimation { mediaExpanded.toggle() }
                    } label: {
                        HStack {
                            Label("展开查看媒体与链接", systemImage: "photo.on.rectangle.angled")
                                .foregroundStyle(.primary)
                            Spacer()
                            Text("\(mediaBundle.total)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                            Image(systemName: mediaExpanded ? "chevron.down" : "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }

                    if mediaExpanded {
                        Picker("媒体分类", selection: $mediaSubTab) {
                            Text("影音 (\(mediaBundle.mediaMessages.count))").tag(MediaSubTab.media)
                            Text("链接 (\(mediaBundle.links.count))").tag(MediaSubTab.links)
                            Text("文档 (\(mediaBundle.docMessages.count))").tag(MediaSubTab.docs)
                        }
                        .pickerStyle(.segmented)

                        switch mediaSubTab {
                        case .media:
                            if mediaBundle.mediaMessages.isEmpty {
                                Text("暂无图片或视频").font(.caption).foregroundStyle(.secondary)
                            } else {
                                let items = Array(mediaBundle.mediaMessages.prefix(24))
                                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 3), spacing: 6) {
                                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, m in
                                        Button {
                                            let gItems = items.map { GalleryMediaItem.fromChatMessage($0, chatName: chat.name, activeAccount: chat.account) }
                                            galleryPresentation = MediaGalleryPresentation(items: gItems, initialIndex: idx)
                                        } label: {
                                            CustomerMediaGridTile(message: m)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.vertical, 4)
                            }
                        case .links:
                            if mediaBundle.links.isEmpty {
                                Text("暂无链接").font(.caption).foregroundStyle(.secondary)
                            } else {
                                ForEach(mediaBundle.links.prefix(12)) { l in
                                    if let url = URL(string: l.url) {
                                        Link(destination: url) {
                                            HStack(spacing: 6) {
                                                Image(systemName: "link")
                                                    .font(.caption)
                                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                                Text(l.url)
                                                    .font(.caption)
                                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                                    .lineLimit(2)
                                                Spacer()
                                                Image(systemName: "arrow.up.right.square")
                                                    .font(.caption2)
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                    } else {
                                        Text(l.url).font(.caption).foregroundStyle(WADeskTheme.primaryBlue).lineLimit(2)
                                    }
                                }
                            }
                        case .docs:
                            if mediaBundle.docMessages.isEmpty {
                                Text("暂无文档").font(.caption).foregroundStyle(.secondary)
                            } else {
                                ForEach(mediaBundle.docMessages.prefix(12)) { d in
                                    Button {
                                        Task { await openDocumentPreview(d) }
                                    } label: {
                                        HStack(spacing: 8) {
                                            Image(systemName: "doc.richtext.fill")
                                                .foregroundStyle(WADeskTheme.primaryBlue)
                                            Text(d.media?.filename.isEmpty == false ? d.media!.filename : "文档附件")
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(.primary)
                                                .lineLimit(1)
                                            Spacer()
                                            if loadingDocId == d.id {
                                                ProgressView().controlSize(.mini)
                                            } else {
                                                Text(WADeskTheme.formatRelativeTime(d.timestampMs))
                                                    .font(.caption2)
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }

                Section("会话操作") {
                    Toggle("免打扰通知", isOn: Binding(
                        get: { chat.muted },
                        set: { _ in appState.toggleMute(chatId: chat.compositeKey) }
                    ))
                    Toggle("特别关注", isOn: Binding(
                        get: { chat.star },
                        set: { _ in appState.toggleStar(chatId: chat.compositeKey) }
                    ))
                    Button {
                        appState.toggleArchived(chatId: chat.compositeKey)
                        appState.showToast(chat.archived ? "已归档聊天" : "已取消归档")
                    } label: {
                        Label(chat.archived ? "取消归档聊天" : "归档聊天", systemImage: "archivebox")
                    }
                    Button(role: .destructive) {
                        let chatId = chat.chatId
                        let chatKey = chat.compositeKey
                        let targetSite = chat.site
                        let nextBlocked = !chat.blocked
                        appState.mockStore.toggleBlocked(chatId: chatKey)
                        appState.syncFromMockStore()
                        appState.runOnlineSync("拉黑状态") {
                            try await appState.api.patchCustomer(chatId: chatId, blocked: nextBlocked, site: targetSite)
                        }
                    } label: {
                        Label(chat.blocked ? "取消拉黑联系人" : "拉黑联系人", systemImage: "hand.raised")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    // MARK: - Tab 2: V2 订单追踪 (100% /api/crm/* Single Source of Truth)

    private var ordersBodyWithPinnedForm: some View {
        let summary = crm360?.orderSummary ?? .empty
        return VStack(spacing: 0) {
            List {
                // V2 Order Summary KPI Strip
                Section {
                    HStack(spacing: 8) {
                        orderKpiCell(title: "已成交", value: "\(summary.paidCount) 单", color: WADeskTheme.waGreen)
                        orderKpiCell(title: "累计消费", value: "$\(summary.totalSpent)", color: WADeskTheme.primaryBlue)
                        orderKpiCell(
                            title: "在途/异常",
                            value: "\(summary.inTransitOrExceptionCount)",
                            color: summary.inTransitOrExceptionCount > 0 ? WADeskTheme.warningAmber : .secondary
                        )
                        orderKpiCell(
                            title: "待挽回弃单",
                            value: "\(summary.activeAbandonedCount)",
                            color: summary.activeAbandonedCount > 0 ? WADeskTheme.dangerRed : .secondary
                        )
                    }
                    .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))

                    if summary.paidCount > 0 || v2Orders.contains(where: \.supportsFulfillmentPoster) {
                        let latestPosterOrd = v2Orders.first(where: \.supportsFulfillmentPoster)
                        Button {
                            openOrderPoster(for: latestPosterOrd)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "doc.richtext.fill")
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Text(latestPosterOrd != nil ? "生成最新订单履约图（\(latestPosterOrd!.orderNumber)）" : "生成订单履约图")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                Section("V2 订单、弃单与物流记录 (\(v2Orders.count))") {
                    if loading360 && crm360 == nil {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在同步 V2 订单与物流记录…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 8)
                    } else if v2Orders.isEmpty {
                        Text("该客户在 V2 统一订单库中暂无订单或弃单记录。线下成交或老站历史单可直接通过下方表单补录。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.vertical, 4)
                    } else {
                        ForEach(v2Orders) { order in
                            v2OrderCard(order)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)

            // Bottom-Pinned V2 Manual Order Bar (POST /api/crm/customers/:id/manual-orders)
            if !effectiveCrmId.isEmpty {
                v2ManualOrderPinnedFooter
            }
        }
    }

    private func orderKpiCell(title: String, value: String, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(value)
                .font(.caption.weight(.bold).monospacedDigit())
                .foregroundStyle(color)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .padding(.vertical, 7)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
    }

    private func v2OrderCard(_ order: CRMOrderRecord) -> some View {
        let isOpen = expandedOrderIds.contains(order.id)
        let badgeColor = v2OrderStatusColor(order)
        return VStack(alignment: .leading, spacing: 8) {
            // Top Header Row
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    if isOpen { expandedOrderIds.remove(order.id) } else { expandedOrderIds.insert(order.id) }
                }
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                        .font(.caption2.bold())
                        .foregroundStyle(.secondary)
                        .padding(.top, 4)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 5) {
                            Text(order.orderNumber)
                                .font(.subheadline.weight(.bold).monospaced())
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if order.isReship {
                                Text("补发")
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(.purple)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Color.purple.opacity(0.14), in: Capsule())
                            } else if order.isManualOrder {
                                Text("补录")
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(WADeskTheme.primaryBlue.opacity(0.14), in: Capsule())
                            }
                        }
                        HStack(spacing: 5) {
                            if !order.storeDomain.isEmpty {
                                Text(order.storeDomain)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            if !order.placedAt.isEmpty {
                                Text("· \(String(order.placedAt.prefix(10)))")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    Spacer(minLength: 6)

                    VStack(alignment: .trailing, spacing: 4) {
                        HStack(spacing: 4) {
                            if order.amountEstimated {
                                Text("预估")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(WADeskTheme.warningAmber)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(WADeskTheme.warningAmber.opacity(0.14), in: Capsule())
                            }
                            Text(order.displayAmount)
                                .font(.subheadline.weight(.bold).monospacedDigit())
                                .foregroundStyle(order.isAbandoned ? WADeskTheme.warningAmber : .primary)
                        }
                        Text(order.statusBadgeLabel)
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(badgeColor)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(badgeColor.opacity(0.14), in: Capsule())
                    }
                }
            }
            .buttonStyle(.plain)

            // Always-visible Shipments strip (so tracking numbers & exception reasons are visible immediately!)
            if !order.shipments.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(order.shipments) { sh in
                        let shKey = "\(order.id)|\(sh.id)"
                        let shOpen = expandedShipmentIds.contains(shKey)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Image(systemName: sh.isException ? "exclamationmark.triangle.fill" : "shippingbox.fill")
                                    .font(.caption)
                                    .foregroundStyle(sh.isException ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue)
                                if !sh.carrier.isEmpty {
                                    Text(sh.carrier)
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(.secondary)
                                }
                                if !sh.trackingNumber.isEmpty {
                                    Button {
                                        UIPasteboard.general.string = sh.trackingNumber
                                        appState.showToast("已复制运单号 \(sh.trackingNumber)")
                                    } label: {
                                        HStack(spacing: 3) {
                                            Text(sh.trackingNumber)
                                                .font(.caption.weight(.semibold).monospaced())
                                                .foregroundStyle(WADeskTheme.primaryBlue)
                                            Image(systemName: "doc.on.doc")
                                                .font(.system(size: 10))
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                }
                                Spacer()
                                if !sh.events.isEmpty {
                                    Button(shOpen ? "收起轨迹" : "轨迹(\(sh.events.count))") {
                                        if shOpen { expandedShipmentIds.remove(shKey) } else { expandedShipmentIds.insert(shKey) }
                                    }
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                    .buttonStyle(.plain)
                                }
                            }
                            if !sh.lastEventText.isEmpty {
                                Text(sh.lastEventText)
                                    .font(.caption2)
                                    .foregroundStyle(sh.isException ? WADeskTheme.dangerRed : .secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if shOpen && !sh.events.isEmpty {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(sh.events.prefix(10)) { ev in
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(ev.description)
                                                .font(.caption2)
                                                .foregroundStyle(.primary)
                                            HStack(spacing: 4) {
                                                if !ev.location.isEmpty { Text(ev.location) }
                                                if !ev.time.isEmpty { Text(shortIsoDateTime(ev.time)) }
                                            }
                                            .font(.system(size: 10).monospacedDigit())
                                            .foregroundStyle(.secondary)
                                        }
                                        .padding(.leading, 8)
                                    }
                                }
                                .padding(.top, 2)
                            }
                        }
                        .padding(8)
                        .background(
                            (sh.isException ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue).opacity(0.07),
                            in: RoundedRectangle(cornerRadius: 8)
                        )
                    }

                    if (!order.isManualOrder && order.hasTracking) || order.supportsFulfillmentPoster {
                        HStack(spacing: 8) {
                            if order.supportsFulfillmentPoster {
                                Button {
                                    openOrderPoster(for: order)
                                } label: {
                                    Label("履约图", systemImage: "doc.richtext.fill")
                                        .font(.caption2.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.primaryBlue)
                                .controlSize(.mini)
                            }
                            if !order.isManualOrder && order.hasTracking {
                                Button {
                                    Task { await refreshTracking(for: order) }
                                } label: {
                                    if refreshingOrderId == order.id {
                                        ProgressView().controlSize(.mini)
                                    } else {
                                        Label("即时刷新物流轨迹", systemImage: "arrow.triangle.2.circlepath")
                                            .font(.caption2.weight(.semibold))
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                                .disabled(refreshingOrderId == order.id)
                            }
                            Spacer()
                        }
                    }
                }
            } else if order.supportsFulfillmentPoster {
                HStack(spacing: 8) {
                    Button {
                        openOrderPoster(for: order)
                    } label: {
                        Label("生成履约图", systemImage: "doc.richtext.fill")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .controlSize(.mini)
                    Spacer()
                }
            }

            // Abandoned Checkout Recovery Mail + Quick Copy/Prefill Checkout URL
            if order.isAbandoned {
                VStack(alignment: .leading, spacing: 5) {
                    if let mail = order.recoveryMail, !mail.displayLabel.isEmpty {
                        Label(mail.displayLabel, systemImage: "envelope.badge")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    if !order.checkoutUrl.isEmpty {
                        HStack(spacing: 8) {
                            Button {
                                UIPasteboard.general.string = order.checkoutUrl
                                appState.showToast("已复制结账链接")
                            } label: {
                                Label("复制结账链接", systemImage: "link")
                                    .font(.caption2.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)

                            if let chat = linkedChat {
                                Button {
                                    dismiss()
                                    appState.openChatWithPrefilledDraft(chat.chatId, text: order.checkoutUrl, site: chat.site)
                                } label: {
                                    Label("带链接去聊", systemImage: "paperplane.fill")
                                        .font(.caption2.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(WADeskTheme.waGreen)
                                .controlSize(.mini)
                            }
                        }
                    }
                }
            }

            // Collapsible Order Items + Pricing + Note
            if isOpen {
                if !order.items.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("商品明细 (\(order.items.count))")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.secondary)
                        ForEach(order.items) { item in
                            HStack(alignment: .top, spacing: 6) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 5) {
                                        Text(item.displayName)
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(.primary)
                                        if item.isGift {
                                            Text(item.giftLabel.isEmpty ? "赠品" : item.giftLabel)
                                                .font(.system(size: 9, weight: .bold))
                                                .foregroundStyle(WADeskTheme.waGreen)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(WADeskTheme.waGreen.opacity(0.14), in: Capsule())
                                        }
                                    }
                                    if !item.sku.isEmpty {
                                        Text("SKU: \(item.sku)\(item.spec.isEmpty ? "" : " · \(item.spec)")")
                                            .font(.system(size: 10).monospaced())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                Text("×\(item.qty)\(item.lineTotal.isEmpty ? (item.unitPrice.isEmpty ? "" : " · $\(item.unitPrice)") : " · $\(item.lineTotal)")\(item.priceEstimated ? " (估)" : "")")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(.top, 2)
                }

                if let pricing = order.pricing, (!pricing.subtotal.isEmpty || !pricing.shippingFee.isEmpty || !pricing.discount.isEmpty) {
                    let parts = [
                        pricing.subtotal.isEmpty ? "" : "小计 $\(pricing.subtotal)",
                        pricing.shippingFee.isEmpty ? "" : "运费 $\(pricing.shippingFee)",
                        pricing.protectionFee.isEmpty ? "" : "保障 $\(pricing.protectionFee)",
                        pricing.discount.isEmpty ? "" : "优惠 -$\(pricing.discount)",
                    ].filter { !$0.isEmpty }
                    if !parts.isEmpty {
                        Text(parts.joined(separator: " · "))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }

                if !order.paymentMethod.isEmpty {
                    Text("支付方式：\(order.paymentMethod)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                if !order.note.isEmpty {
                    Text("备注：\(order.note)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                if order.isManualOrder && appState.canEditCoreGrade {
                    HStack {
                        Spacer()
                        Button(role: .destructive) {
                            Task { await deleteManualOrder(order) }
                        } label: {
                            if deletingOrderId == order.id {
                                ProgressView().controlSize(.mini)
                            } else {
                                Label("删除补录订单", systemImage: "trash")
                                    .font(.caption2.weight(.semibold))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(deletingOrderId == order.id)
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }

    private var v2ManualOrderPinnedFooter: some View {
        VStack(spacing: 8) {
            Divider()
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    showManualOrderForm.toggle()
                }
            } label: {
                HStack {
                    Label("登记 WA 聊单 / 老站历史单", systemImage: "plus.circle.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(WADeskTheme.primaryBlue)
                    Spacer()
                    Image(systemName: showManualOrderForm ? "chevron.down" : "chevron.up")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)

            if showManualOrderForm {
                Picker("订单类型", selection: $manualOrderType) {
                    Text("WA 聊单").tag("chat_sale")
                    Text("老站历史单").tag("legacy_backfill")
                }
                .pickerStyle(.segmented)

                HStack(spacing: 8) {
                    TextField("成交金额 (USD，必填)", text: $manualOrderAmount)
                        .keyboardType(.decimalPad)
                        .font(.subheadline)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))

                    DatePicker("", selection: $manualOrderDate, displayedComponents: [.date])
                        .labelsHidden()
                }

                HStack(spacing: 8) {
                    TextField("商品摘要/规格（选填）", text: $manualOrderItemSummary)
                        .font(.caption)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))

                    TextField("自定义单号（选填）", text: $manualOrderNumber)
                        .font(.caption)
                        .textInputAutocapitalization(.characters)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                }

                Button {
                    Task { await submitV2ManualOrder() }
                } label: {
                    HStack {
                        if submittingManualOrder {
                            ProgressView().controlSize(.small).tint(.white)
                        }
                        Text(submittingManualOrder ? "提交中…" : "确认写入 V2 订单库")
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(WADeskTheme.primaryBlue)
                .disabled(submittingManualOrder || (Double(manualOrderAmount.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0) <= 0)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.bar)
    }

    // MARK: - Tab 3: V2 互动轨迹

    private var timelineBody: some View {
        let entries = v2Timeline
        let visible = Array(entries.prefix(timelineVisibleLimit))
        return List {
            if loading360 && crm360 == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("正在同步 V2 互动轨迹…").font(.caption).foregroundStyle(.secondary)
                }
            } else if entries.isEmpty {
                ContentUnavailableView("暂无 V2 互动轨迹", systemImage: "clock")
                    .listRowBackground(Color.clear)
            } else {
                ForEach(visible) { entry in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(timelineCategoryLabel(entry.category))
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(timelineCategoryColor(entry.category))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(timelineCategoryColor(entry.category).opacity(0.14), in: Capsule())
                            if !entry.actor.isEmpty {
                                Text(entry.actor)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Text(shortIsoDateTime(entry.occurredAt))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        Text(entry.title)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                        if !entry.detail.isEmpty {
                            Text(entry.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 2)
                }

                if entries.count > visible.count {
                    Button {
                        timelineVisibleLimit += 40
                    } label: {
                        Text("加载更多轨迹（剩余 \(entries.count - visible.count) 条）")
                            .font(.caption.weight(.semibold))
                            .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    // MARK: - Actions

    private func saveCustomerNotes() {
        let notes = notesDraft
        if let chat = linkedChat {
            let chatId = chat.chatId
            let chatKey = chat.compositeKey
            let targetSite = chat.site
            appState.mockStore.updateChatProfile(chatId: chatKey, notes: notes)
            appState.syncFromMockStore()
            appState.runOnlineSync("保存客户备注") {
                try await appState.api.patchCustomer(chatId: chatId, notes: notes, site: targetSite)
            }
        }
        if !effectiveCrmId.isEmpty {
            let cid = effectiveCrmId
            Task {
                if let res = try? await appState.api.updateCRMCustomerProfile(customerId: cid, notes: notes),
                   let updated = res.customer {
                    applyFreshCrm360(updated)
                }
            }
        }
        appState.showToast("已保存客户备注")
    }

    private func resolveTodoInline(_ todo: CRMTodoItem) async {
        guard resolvingTodoId == nil else { return }
        resolvingTodoId = todo.id
        defer { resolvingTodoId = nil }
        let ok = await appState.resolveCRMTodo(todo, status: "resolved", reason: "移动端档案页处理")
        if ok {
            await loadV2Dossier(force: true)
        }
    }

    private func openOrderPoster(for order: CRMOrderRecord?) {
        posterRequest = OrderPosterRequest(
            omsOrderId: order?.omsOrderId ?? "",
            orderNo: order?.orderNumber ?? "",
            customerId: effectiveCrmId,
            storeId: order?.storeId ?? "",
            phone: displayPhone,
            email: displayEmail,
            customerName: displayName,
            preferredChatId: linkedChat?.chatId ?? ""
        )
    }

    private func refreshTracking(for order: CRMOrderRecord) async {
        guard refreshingOrderId == nil else { return }
        refreshingOrderId = order.id
        defer { refreshingOrderId = nil }
        do {
            let res = try await appState.api.refreshCRMOrderTracking(omsOrderId: order.omsOrderId)
            if let updated = res.customer {
                applyFreshCrm360(updated)
            }
            if res.ok {
                appState.showToast("已刷新 \(res.refreshed.count) 个运单轨迹")
            } else {
                appState.showToast(res.message.isEmpty ? "暂无新物流更新" : res.message)
            }
        } catch {
            appState.showToast("刷新失败：\(error.localizedDescription)")
        }
    }

    private func submitV2ManualOrder() async {
        guard !effectiveCrmId.isEmpty, !submittingManualOrder else { return }
        let rawAmount = manualOrderAmount.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let amountVal = Double(rawAmount), amountVal > 0 else {
            appState.showToast("请输入大于 0 的有效金额")
            return
        }
        submittingManualOrder = true
        defer { submittingManualOrder = false }

        let df = DateFormatter()
        df.calendar = Calendar(identifier: .gregorian)
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd"
        let placedDate = df.string(from: manualOrderDate)

        do {
            let res = try await appState.api.createCRMManualOrder(
                customerId: effectiveCrmId,
                orderType: manualOrderType,
                amount: amountVal,
                placedDate: placedDate,
                orderNumber: manualOrderNumber.trimmingCharacters(in: .whitespacesAndNewlines),
                itemSummary: manualOrderItemSummary.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            if let updated = res.customer {
                applyFreshCrm360(updated)
            } else {
                await loadV2Dossier(force: true)
            }
            manualOrderAmount = ""
            manualOrderNumber = ""
            manualOrderItemSummary = ""
            showManualOrderForm = false
            appState.showToast("已登记 V2 订单 \(res.orderNumber)")
            Task { @MainActor in
                await appState.refreshCRMCustomers(silent: true)
            }
        } catch {
            appState.showToast("补录失败：\(error.localizedDescription)")
        }
    }

    private func deleteManualOrder(_ order: CRMOrderRecord) async {
        guard deletingOrderId == nil else { return }
        deletingOrderId = order.id
        defer { deletingOrderId = nil }
        do {
            let res = try await appState.api.deleteCRMManualOrder(omsOrderId: order.omsOrderId)
            if let updated = res.customer {
                applyFreshCrm360(updated)
            } else {
                await loadV2Dossier(force: true)
            }
            appState.showToast("已删除补录订单 \(order.orderNumber)")
            Task { @MainActor in
                await appState.refreshCRMCustomers(silent: true)
            }
        } catch {
            appState.showToast("删除失败：\(error.localizedDescription)")
        }
    }

    // MARK: - Formatting & Semantic Colors

    private func v2OrderStatusColor(_ order: CRMOrderRecord) -> Color {
        if order.isAbandoned { return WADeskTheme.warningAmber }
        if order.orderStatus == "refunded" || order.orderStatus == "cancelled" || order.hasLogisticsException {
            return WADeskTheme.dangerRed
        }
        switch order.fulfillmentStatus.lowercased() {
        case "delivered", "archived": return WADeskTheme.waGreen
        case "in_transit", "out_for_delivery", "label_created": return WADeskTheme.primaryBlue
        default: return WADeskTheme.warningAmber
        }
    }

    private func todoBadgeColor(_ todo: CRMTodoItem) -> Color {
        if todo.isLogistics { return WADeskTheme.dangerRed }
        if todo.isAbandoned { return WADeskTheme.warningAmber }
        if todo.isEmailReply { return WADeskTheme.primaryBlue }
        if todo.isDeliveredCare { return WADeskTheme.waGreen }
        return .secondary
    }

    private func timelineCategoryLabel(_ cat: String) -> String {
        switch cat.lowercased() {
        case "order": return "订单"
        case "logistics": return "物流"
        case "abandoned": return "弃单"
        case "email_inbound": return "收信"
        case "email_outbound": return "发信"
        case "tier": return "评级"
        case "fingerprint": return "访问"
        case "profile": return "档案"
        case "todo": return "待办"
        case "wa": return "WhatsApp"
        default: return "动态"
        }
    }

    private func timelineCategoryColor(_ cat: String) -> Color {
        switch cat.lowercased() {
        case "order": return WADeskTheme.waGreen
        case "logistics": return WADeskTheme.dangerRed
        case "abandoned": return WADeskTheme.warningAmber
        case "email_inbound", "email_outbound": return WADeskTheme.primaryBlue
        case "tier": return .purple
        default: return .secondary
        }
    }

    private func shortIsoDateTime(_ iso: String) -> String {
        let s = iso.trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.count >= 16 else { return s }
        let datePart = String(s.prefix(10))
        let timeStart = s.index(s.startIndex, offsetBy: 11)
        let timeEnd = s.index(timeStart, offsetBy: 5)
        return "\(datePart) \(s[timeStart..<timeEnd])"
    }

    private func statusLabel(_ st: String) -> String {
        switch st {
        case "converted": return "已成交"
        case "abandoned": return "弃单"
        case "organic": return "自然线索"
        default: return "未标记"
        }
    }

    private func statusColor(_ st: String) -> Color {
        switch st {
        case "converted": return WADeskTheme.waGreen
        case "abandoned": return WADeskTheme.warningAmber
        case "organic": return WADeskTheme.primaryBlue
        default: return .secondary
        }
    }

    private func openDocumentPreview(_ msg: ChatMessage) async {
        guard loadingDocId == nil else { return }
        loadingDocId = msg.id
        defer { loadingDocId = nil }
        let waId = msg.waId.isEmpty ? msg.id : msg.waId
        let mediaAcc = msg.effectiveMediaAccount
        let mediaChat = msg.effectiveMediaChatId
        let diskKey = "\(msg.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
        let name = msg.media?.filename.isEmpty == false ? msg.media!.filename : "document"
        let api = appState.api
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: diskKey,
                fallbackFileName: name,
                fallbackMime: msg.media?.mime ?? ""
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: msg.site)
            }
            let exported = await MediaDiskCache.shared.exportShareableCopy(of: cached, displayName: name)
            quickLookPresentation = MediaFilePresentation(url: exported)
        } catch {
            appState.showToast("文档加载失败")
        }
    }
}

private struct CustomerMediaGridTile: View {
    @Environment(AppState.self) private var appState
    let message: ChatMessage
    @State private var thumb: UIImage?

    private var isVideo: Bool {
        (message.media?.kind.lowercased() ?? message.type.lowercased()) == "video"
    }

    var body: some View {
        ZStack {
            if let thumb {
                Image(uiImage: thumb)
                    .resizable()
                    .scaledToFill()
                    .frame(height: 92)
                    .clipped()
            } else {
                Rectangle()
                    .fill(Color(.secondarySystemBackground))
                    .frame(height: 92)
                Image(systemName: isVideo ? "video.fill" : "photo.fill")
                    .font(.title3)
                    .foregroundStyle(.secondary)
            }

            if isVideo {
                Image(systemName: "play.circle.fill")
                    .font(.title3)
                    .foregroundStyle(.white)
                    .shadow(radius: 3)
            }
        }
        .frame(height: 92)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .task(id: message.id) {
            let waId = message.waId.isEmpty ? message.id : message.waId
            let mediaAcc = message.effectiveMediaAccount
            let mediaChat = message.effectiveMediaChatId
            guard !mediaAcc.isEmpty, !mediaChat.isEmpty, !waId.isEmpty else { return }
            let diskKey = "\(message.mediaDiskKeyPrefix)_\(mediaAcc)_\(mediaChat)_\(waId)"
            let memKey = isVideo ? "\(diskKey)_poster@720" : "\(diskKey)@720"
            if let hit = LocalMediaResolver.cachedImage(forKey: memKey) {
                thumb = hit
                return
            }
            if isVideo {
                if let existing = await MediaDiskCache.shared.existingFile(cacheKey: diskKey) {
                    let res = await MediaPreviewHelper.extractVideoPosterAndDuration(at: existing.fileURL, maxPixelSize: 320)
                    thumb = res.poster
                }
                return
            }
            let api = appState.api
            let cached = try? await MediaDiskCache.shared.fetchOrCache(
                cacheKey: diskKey,
                fallbackFileName: message.media?.filename ?? "",
                fallbackMime: message.media?.mime ?? ""
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId, site: message.site)
            }
            if let cached {
                let img = await Task.detached(priority: .utility) {
                    LocalMediaResolver.downsampleImage(at: cached.fileURL, maxPixelSize: 320)
                }.value
                if let img { thumb = img }
            }
        }
    }
}
