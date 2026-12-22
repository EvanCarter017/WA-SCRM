import SwiftUI

struct CustomerCardSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let chat: ChatSummary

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

    // Editable fields
    @State private var notesDraft = ""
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

    // Order form (1:1 PRODUCT.md #10: pinned at bottom of Orders tab!)
    @State private var newOrderNumber = ""
    @State private var newOrderDate = Date()

    private var profile: CustomerDetailProfile? {
        let _ = appState.storeRevision
        return appState.mockStore.customerProfile(for: chat.chatId)
    }

    private var currentChat: ChatSummary {
        profile?.chat ?? chat
    }

    private var mediaBundle: ChatMediaBundle {
        let _ = appState.storeRevision
        return appState.mockStore.extractChatMediaBundle(chatId: chat.chatId)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Header Identity + Read-Only Team SSOT Grade Strip (DESIGN.md §4)
                dossierHeader

                Picker("档案分栏", selection: $activeTab) {
                    Text("信息与跟进").tag(DossierTab.info)
                    Text("订单追踪 (\(profile?.orders.count ?? 0))").tag(DossierTab.orders)
                    Text("互动轨迹 (\(profile?.activities.count ?? 0))").tag(DossierTab.timeline)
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
            .navigationTitle("客户档案")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        appState.toggleStar(chatId: currentChat.chatId)
                    } label: {
                        Image(systemName: currentChat.star ? "heart.fill" : "heart")
                            .foregroundStyle(currentChat.star ? .pink : .secondary)
                    }
                }
            }
            .onAppear {
                notesDraft = profile?.notes ?? ""
            }
            .alert("修改客户备注名", isPresented: $editingName) {
                TextField("输入新备注名", text: $nameDraft)
                Button("保存") {
                    let chatId = currentChat.chatId
                    let newName = nameDraft
                    appState.mockStore.updateChatProfile(chatId: chatId, name: newName)
                    appState.syncFromMockStore()
                    appState.runOnlineSync("修改客户备注名") {
                        try await appState.api.patchCustomer(chatId: chatId, name: newName)
                    }
                }
                Button("取消", role: .cancel) {}
            }
            .alert("团队共享真源状态（只读）", isPresented: $showGradeHint) {
                Button("知道了", role: .cancel) {}
            } message: {
                Text("客户等级（S/A/B/C/D）与客户状态随独立站与订单事件流自动更新，团队全员共享统一真源，仅主管/管理员可手动调整。")
            }
            .sheet(isPresented: $showAssignTags) {
                AssignCustomerTagsSheet(chatIds: [currentChat.chatId])
            }
            .sheet(isPresented: $showAssignGroups) {
                AssignCustomerGroupsSheet(chatIds: [currentChat.chatId], isManageOnly: false)
            }
            .sheet(isPresented: $showScheduleFollowup) {
                ScheduleFollowupSheet(initialChat: currentChat)
            }
            .sheet(isPresented: $showCloseEngagement) {
                CloseEngagementSheet(chat: currentChat)
            }
            .sheet(item: $completingTask) { t in
                CompleteFollowupLoopSheet(chat: currentChat, task: t)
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
        }
    }

    // MARK: - Header

    private var dossierHeader: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                ChatAvatarView(chat: currentChat, size: 52)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(currentChat.name)
                            .font(.headline)
                            .lineLimit(1)
                        Button {
                            nameDraft = currentChat.name
                            editingName = true
                        } label: {
                            Image(systemName: "pencil")
                                .font(.caption)
                                .foregroundStyle(WADeskTheme.primaryBlue)
                        }
                    }
                    Text("\(currentChat.phone.isEmpty ? "未留号码" : currentChat.phone) · \(profile?.countryLabel ?? "美国")")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    Text("沟通语言：\(currentChat.effectiveTargetLanguage ?? "不翻译（发原文）") · 来源：\(currentChat.source)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }

            // Read-Only Semantic Field (DESIGN.md §4 & fidelity-lifecycle.js:58-72)
            HStack(spacing: 8) {
                Button {
                    showGradeHint = true
                } label: {
                    HStack(spacing: 6) {
                        Text("等级")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        CustomerRankBadgeView(tier: currentChat.tier.isEmpty ? "D" : currentChat.tier, size: .sm)

                        Text("状态")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        Text(statusLabel(currentChat.status))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(statusColor(currentChat.status))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(statusColor(currentChat.status).opacity(0.14), in: Capsule())

                        Spacer(minLength: 4)

                        Label("团队自动识别", systemImage: "lock.fill")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
    }

    // MARK: - Tab 1: 信息与跟进

    private var infoAndFollowupBody: some View {
        let h = profile?.health ?? EngagementHealth.evaluate(chat: currentChat, tasks: [], lastInboundAtMs: nil)
        return List {
            // Engagement Loop Status Block
            Section("客户跟进闭环") {
                if let next = h.nextTask {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Label(h.overdue ? "跟进已逾期" : "当前待办跟进", systemImage: h.overdue ? "exclamationmark.circle.fill" : "calendar.badge.clock")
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
                            Text("重开 \(currentChat.reactivatedCount) 次")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Text("结束原因：\(currentChat.closedReason.isEmpty ? "未记录" : currentChat.closedReason)")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        Button("重新跟进") { showScheduleFollowup = true }
                            .buttonStyle(.borderedProminent)
                            .tint(WADeskTheme.primaryBlue)
                            .controlSize(.small)
                    }
                } else {
                    HStack {
                        Text("尚未安排跟进（系统不自动建待办）")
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

            // Tags & Custom Groups
            Section("客户标签与分组") {
                Button {
                    showAssignTags = true
                } label: {
                    HStack {
                        Text("客户标签")
                            .foregroundStyle(.primary)
                        Spacer()
                        if currentChat.tags.isEmpty {
                            Text("点击添加").font(.caption).foregroundStyle(.secondary)
                        } else {
                            HStack(spacing: 4) {
                                ForEach(currentChat.tags.prefix(3), id: \.self) { tid in
                                    CustomerTagPillView(tagId: tid, compact: true)
                                }
                                if currentChat.tags.count > 3 {
                                    Text("+\(currentChat.tags.count - 3)")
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
                        Text("客户分组")
                            .foregroundStyle(.primary)
                        Spacer()
                        let names = currentChat.groups.compactMap { appState.mockStore.chatGroupDef(for: $0)?.name }
                        Text(names.isEmpty ? "未分组" : names.joined(separator: "、"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                }
            }

            // Notes
            Section("客户沟通备忘") {
                TextEditor(text: $notesDraft)
                    .frame(minHeight: 86)
                Button {
                    let chatId = currentChat.chatId
                    let notes = notesDraft
                    appState.mockStore.updateChatProfile(chatId: chatId, notes: notes)
                    appState.syncFromMockStore()
                    appState.runOnlineSync("保存客户备注") {
                        try await appState.api.patchCustomer(chatId: chatId, notes: notes)
                    }
                    appState.showToast("已保存客户备注")
                } label: {
                    Text("保存备注")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                }
            }

            // 1:1 Desktop: 影音内容、链接和文档 (waExtractChatMedia)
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
                                        let gItems = items.map { GalleryMediaItem.fromChatMessage($0, chatName: currentChat.name, activeAccount: currentChat.account) }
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

            // Communication Controls
            Section("会话操作") {
                Toggle("免打扰通知", isOn: Binding(
                    get: { currentChat.muted },
                    set: { _ in appState.toggleMute(chatId: currentChat.chatId) }
                ))
                Toggle("特别关注", isOn: Binding(
                    get: { currentChat.star },
                    set: { _ in appState.toggleStar(chatId: currentChat.chatId) }
                ))
                Button {
                    appState.toggleArchived(chatId: currentChat.chatId)
                    appState.showToast(currentChat.archived ? "已归档聊天" : "已取消归档")
                } label: {
                    Label(currentChat.archived ? "取消归档聊天" : "归档聊天", systemImage: "archivebox")
                }
                Button(role: .destructive) {
                    let chatId = currentChat.chatId
                    let nextBlocked = !currentChat.blocked
                    appState.mockStore.toggleBlocked(chatId: chatId)
                    appState.syncFromMockStore()
                    appState.runOnlineSync("拉黑状态") {
                        try await appState.api.patchCustomer(chatId: chatId, blocked: nextBlocked)
                    }
                } label: {
                    Label(currentChat.blocked ? "取消拉黑联系人" : "拉黑联系人", systemImage: "hand.raised")
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    // MARK: - Tab 2: 订单追踪 (100% 1:1 PRODUCT.md #10 — pinned bottom form + collapsible 3-stage bar + undo!)

    private var ordersBodyWithPinnedForm: some View {
        let orders = profile?.orders ?? []
        return VStack(spacing: 0) {
            List {
                Section("首次联系与来源") {
                    HStack {
                        Text("首次联系时间").foregroundStyle(.secondary)
                        Spacer()
                        Text(currentChat.createdAt.isEmpty ? "—" : String(currentChat.createdAt.prefix(10)))
                            .font(.subheadline.monospacedDigit())
                    }
                    Picker("进线渠道", selection: Binding(
                        get: { currentChat.source },
                        set: { newSrc in
                            let chatId = currentChat.chatId
                            appState.mockStore.updateChatProfile(chatId: chatId, source: newSrc)
                            appState.syncFromMockStore()
                            appState.runOnlineSync("进线渠道") {
                                try await appState.api.patchCustomer(chatId: chatId, source: newSrc)
                            }
                        }
                    )) {
                        ForEach(DesktopBusinessCatalog.sources, id: \.self) { src in
                            Text(src).tag(src)
                        }
                    }
                }

                Section("订单与物流记录 (\(orders.count))") {
                    if orders.isEmpty {
                        Text("暂无订单。客户下单后，直接在底部登记订单号与下单时间。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(orders) { order in
                            let isOpen = expandedOrderIds.contains(order.id)
                            VStack(alignment: .leading, spacing: 8) {
                                // Single collapsible header row + 3-segment progress bar + fixed-position action icons
                                HStack(spacing: 8) {
                                    Button {
                                        if isOpen { expandedOrderIds.remove(order.id) } else { expandedOrderIds.insert(order.id) }
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                                                .font(.caption2.bold())
                                                .foregroundStyle(.secondary)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(order.number)
                                                    .font(.subheadline.weight(.bold).monospaced())
                                                    .foregroundStyle(.primary)
                                                Text("下单 \(String(order.placedAt.prefix(10)))\(order.amount.isEmpty ? "" : " · $\(order.amount)")")
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                    .buttonStyle(.plain)

                                    Spacer(minLength: 4)

                                    // 4 fixed-position desktop icon buttons (work even when collapsed!)
                                    HStack(spacing: 6) {
                                        if let next = order.shipping.nextStatus, !order.isAbandoned {
                                            Button {
                                                let chatId = currentChat.chatId
                                                let orderId = order.id
                                                appState.mockStore.updateOrderShipping(chatId: chatId, orderId: orderId, nextStatus: next)
                                                appState.syncFromMockStore()
                                                appState.runOnlineSync("更新订单状态", refreshWorkspace: true) {
                                                    try await appState.api.patchCustomer(chatId: chatId, orderOp: .init(action: "advance", orderId: orderId))
                                                }
                                                appState.showToast("订单 \(order.number) 已推进至「\(next.label)」")
                                            } label: {
                                                Image(systemName: next == .shipped ? "paperplane.fill" : "checkmark.circle.fill")
                                                    .font(.caption)
                                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                                    .frame(width: 26, height: 26)
                                                    .background(WADeskTheme.primaryBlue.opacity(0.12), in: Circle())
                                            }
                                            .buttonStyle(.plain)
                                            .accessibilityLabel("标记\(next.label)")

                                            Button {
                                                let chatId = currentChat.chatId
                                                let orderId = order.id
                                                appState.mockStore.updateOrderShipping(chatId: chatId, orderId: orderId, nextStatus: .problem)
                                                appState.syncFromMockStore()
                                                appState.runOnlineSync("标记订单异常", refreshWorkspace: true) {
                                                    try await appState.api.patchCustomer(chatId: chatId, orderOp: .init(action: "problem", orderId: orderId))
                                                }
                                                appState.showToast("订单 \(order.number) 已标记异常")
                                            } label: {
                                                Image(systemName: "exclamationmark.triangle.fill")
                                                    .font(.caption)
                                                    .foregroundStyle(WADeskTheme.dangerRed)
                                                    .frame(width: 26, height: 26)
                                                    .background(WADeskTheme.dangerRed.opacity(0.12), in: Circle())
                                            }
                                            .buttonStyle(.plain)
                                            .accessibilityLabel("标记异常")
                                        }

                                        Button {
                                            let chatId = currentChat.chatId
                                            let orderId = order.id
                                            appState.mockStore.undoOrderStep(chatId: chatId, orderId: orderId)
                                            appState.syncFromMockStore()
                                            appState.runOnlineSync("撤销订单状态", refreshWorkspace: true) {
                                                try await appState.api.patchCustomer(chatId: chatId, orderOp: .init(action: "undo", orderId: orderId))
                                            }
                                            appState.showToast("已撤销上一步状态")
                                        } label: {
                                            Image(systemName: "arrow.uturn.backward")
                                                .font(.caption)
                                                .foregroundStyle(order.history.count > 1 ? .primary : Color.gray.opacity(0.35))
                                                .frame(width: 26, height: 26)
                                                .background(Color(.secondarySystemBackground), in: Circle())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(order.history.count <= 1)
                                        .accessibilityLabel("撤销上一步")

                                        Button {
                                            let chatId = currentChat.chatId
                                            let orderId = order.id
                                            appState.mockStore.removeOrder(chatId: chatId, orderId: orderId)
                                            appState.syncFromMockStore()
                                            appState.runOnlineSync("删除订单", refreshWorkspace: true) {
                                                try await appState.api.patchCustomer(chatId: chatId, orderOp: .init(action: "delete", orderId: orderId))
                                            }
                                        } label: {
                                            Image(systemName: "trash")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .frame(width: 26, height: 26)
                                                .background(Color(.secondarySystemBackground), in: Circle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel("删除订单")
                                    }
                                }

                                // 3-Segment Logistics Progress Bar (PRODUCT.md #10: amber/blue/green/red)
                                HStack(spacing: 4) {
                                    let barColor = orderStatusColor(order.shipping)
                                    ForEach(0..<3, id: \.self) { seg in
                                        RoundedRectangle(cornerRadius: 2)
                                            .fill(seg < order.reachedStepCount ? barColor : Color(.tertiarySystemFill))
                                            .frame(height: 5)
                                    }
                                    Text(order.shipping.label)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(barColor)
                                        .padding(.leading, 4)
                                }

                                if isOpen {
                                    VStack(alignment: .leading, spacing: 5) {
                                        ForEach(order.history) { entry in
                                            HStack(spacing: 8) {
                                                Circle()
                                                    .fill(orderStatusColor(entry.shipping))
                                                    .frame(width: 7, height: 7)
                                                Text(entry.shipping.label)
                                                    .font(.caption.weight(.semibold))
                                                    .foregroundStyle(orderStatusColor(entry.shipping))
                                                Spacer()
                                                Text(DesktopDateHelper.shortDueLabel(entry.at))
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                    .padding(.top, 4)
                                    .padding(.leading, 10)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)

            // Bottom-Pinned Order Registration Form (1:1 PRODUCT.md #10: never scrolls with order list!)
            VStack(spacing: 8) {
                Divider()
                HStack {
                    Label("登记订单", systemImage: "shippingbox.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.primary)
                    Spacer()
                    DatePicker("", selection: $newOrderDate, displayedComponents: [.date, .hourAndMinute])
                        .labelsHidden()
                        .scaleEffect(0.88, anchor: .trailing)
                }
                HStack(spacing: 8) {
                    TextField("输入订单号（如 US-202612-105）", text: $newOrderNumber)
                        .font(.subheadline)
                        .textInputAutocapitalization(.characters)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))

                    Button("添加订单") {
                        let chatId = currentChat.chatId
                        let num = newOrderNumber.trimmingCharacters(in: .whitespacesAndNewlines)
                        let placedIso = DesktopDateHelper.isoString(newOrderDate)
                        appState.mockStore.addOrder(
                            chatId: chatId,
                            number: num,
                            placedAtIso: placedIso
                        )
                        newOrderNumber = ""
                        appState.syncFromMockStore()
                        appState.runOnlineSync("登记订单", refreshWorkspace: true) {
                            try await appState.api.patchCustomer(chatId: chatId, orderOp: .init(action: "add", number: num, placedAt: placedIso))
                        }
                        appState.showToast("已登记订单（待发货）")
                    }
                    .font(.subheadline.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .disabled(newOrderNumber.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.bar)
        }
    }

    // MARK: - Tab 3: 互动轨迹

    private var timelineBody: some View {
        let acts = profile?.activities ?? []
        return List {
            if acts.isEmpty {
                ContentUnavailableView("暂无互动轨迹", systemImage: "clock")
                    .listRowBackground(Color.clear)
            } else {
                ForEach(acts) { entry in
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(entry.by).font(.caption.weight(.semibold)).foregroundStyle(WADeskTheme.primaryBlue)
                            Spacer()
                            Text(DesktopDateHelper.shortDueLabel(entry.createdAt))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        Text(entry.text).font(.subheadline)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private func orderStatusColor(_ status: OrderShippingStatus) -> Color {
        switch status {
        case .pending: return WADeskTheme.warningAmber
        case .shipped: return WADeskTheme.primaryBlue
        case .delivered: return WADeskTheme.waGreen
        case .problem: return WADeskTheme.dangerRed
        }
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
        let diskKey = "wa_media_\(mediaAcc)_\(mediaChat)_\(waId)"
        let name = msg.media?.filename.isEmpty == false ? msg.media!.filename : "document"
        let api = appState.api
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: diskKey,
                fallbackFileName: name,
                fallbackMime: msg.media?.mime ?? ""
            ) {
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId)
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
            let diskKey = "wa_media_\(mediaAcc)_\(mediaChat)_\(waId)"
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
                try await api.fetchChatMediaWithMeta(account: mediaAcc, chatId: mediaChat, messageId: waId)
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
