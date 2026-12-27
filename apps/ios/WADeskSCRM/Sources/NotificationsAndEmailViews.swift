import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Helpers for ISO Time & Quoted Email Splitting

private struct NotifDossierTarget: Identifiable {
    let id: String
}

private enum CRMTimeFormatter {
    static func shortLabel(_ iso: String) -> String {
        guard let d = DesktopDateHelper.parseDate(iso) else {
            return iso.count >= 16 ? String(iso.prefix(16)).replacingOccurrences(of: "T", with: " ") : iso
        }
        let ms = Int64(d.timeIntervalSince1970 * 1000)
        return WADeskTheme.formatRelativeTime(ms)
    }

    static func fullLabel(_ iso: String) -> String {
        guard let d = DesktopDateHelper.parseDate(iso) else { return iso }
        let df = DateFormatter()
        df.dateFormat = Calendar.current.isDate(d, equalTo: Date(), toGranularity: .year) ? "MM/dd HH:mm" : "yyyy/MM/dd HH:mm"
        return df.string(from: d)
    }
}

enum EmailQuoteSplitter {
    /// Splits an email body into main message text and collapsed quoted thread history.
    static func split(_ raw: String) -> (main: String, quoted: String) {
        let lines = raw.components(separatedBy: .newlines)
        let patterns = [
            #"^On .+ wrote:\s*$"#,
            #"^-{2,}\s*Original Message\s*-{2,}"#,
            #"^_{4,}\s*$"#,
            #"^From:\s+.+$"#,
            #"^发件人[:：]\s*.+$"#,
        ]
        let regexes = patterns.compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }

        for idx in lines.indices {
            let line = lines[idx].trimmingCharacters(in: .whitespaces)
            if idx > 0 {
                if line.hasPrefix(">") {
                    let main = lines[..<idx].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    let quoted = lines[idx...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !main.isEmpty && !quoted.isEmpty {
                        return (main, quoted)
                    }
                }
                let range = NSRange(line.startIndex..<line.endIndex, in: line)
                for rx in regexes where rx.firstMatch(in: line, options: [], range: range) != nil {
                    let main = lines[..<idx].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    let quoted = lines[idx...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !main.isEmpty && !quoted.isEmpty {
                        return (main, quoted)
                    }
                }
            }
        }
        return (raw.trimmingCharacters(in: .whitespacesAndNewlines), "")
    }
}

// MARK: - 1. System Notifications Center (Mounted in 工作台)

struct SystemNotificationsView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    enum ScopeTab: String, CaseIterable {
        case pending = "pending"
        case all = "all"
    }

    enum KindFilter: String, CaseIterable {
        case all = "all"
        case email = "email_inbound"
        case logistics = "logistics"
        case tier = "tier"
        case activity = "customer_activity"

        var label: String {
            switch self {
            case .all: return "全部"
            case .email: return "邮件来信"
            case .logistics: return "物流预警"
            case .tier: return "等级升级"
            case .activity: return "客户活跃"
            }
        }
    }

    @State private var scope: ScopeTab = .pending
    @State private var kindFilter: KindFilter = .all
    @State private var busyIds: Set<String> = []
    @State private var pendingApproveItem: CRMNotificationItem?
    @State private var showMarkAllReadConfirm = false
    @State private var isMarkingAll = false
    @State private var dossierTarget: NotifDossierTarget?

    private var sourceItems: [CRMNotificationItem] {
        scope == .pending ? appState.crmNotificationsPending : appState.crmNotificationsAll
    }

    private var visibleItems: [CRMNotificationItem] {
        sourceItems.filter { item in
            switch kindFilter {
            case .all: return true
            case .email: return item.kind == "email_inbound"
            case .logistics: return item.kind == "logistics_exception" || item.kind == "logistics_expired"
            case .tier: return item.kind == "tier_auto_upgraded" || item.kind == "tier_upgrade_suggestion"
            case .activity: return item.kind == "customer_activity"
            }
        }
    }

    var body: some View {
        List {
            // Row 0: Scope segmented control + semantic kind chips (direct child of List for smooth pull-to-refresh)
            VStack(spacing: 8) {
                Picker("通知范围", selection: $scope) {
                    Text(appState.crmNotifPendingCount > 0 ? "未读 (\(appState.crmNotifPendingCount))" : "未读").tag(ScopeTab.pending)
                    Text("全部记录").tag(ScopeTab.all)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.top, 8)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(KindFilter.allCases, id: \.self) { f in
                            let active = kindFilter == f
                            let cnt = countForKind(f)
                            Button {
                                kindFilter = f
                            } label: {
                                HStack(spacing: 4) {
                                    Text(f.label)
                                        .font(.caption.weight(active ? .semibold : .medium))
                                    if cnt > 0 {
                                        Text("\(cnt)")
                                            .font(.caption2.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(active ? .white.opacity(0.92) : .secondary)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(active ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                                .foregroundStyle(active ? .white : .primary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 8)
                }

                if let err = appState.crmNotifError, !err.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(WADeskTheme.warningAmber)
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                        Spacer()
                        Button("重试") {
                            Task { await appState.refreshNotifications(status: scope.rawValue) }
                        }
                        .font(.caption.weight(.semibold))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(WADeskTheme.warningAmber.opacity(0.10))
                }
                Divider().opacity(0.45)
            }
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(Color(.systemBackground))

            if appState.crmNotifLoading && visibleItems.isEmpty {
                HStack {
                    Spacer()
                    ProgressView("加载系统通知…")
                        .padding(.vertical, 44)
                    Spacer()
                }
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            } else if visibleItems.isEmpty {
                ContentUnavailableView(
                    scope == .pending ? "暂无未读系统通知" : "暂无通知记录",
                    systemImage: scope == .pending ? "bell.badge.slash" : "bell",
                    description: Text(scope == .pending ? "物流异常、邮件来信、客户升级与活跃提醒会第一时间汇集在这里。" : "下拉可刷新最新系统事件。")
                )
                .frame(maxWidth: .infinity)
                .padding(.vertical, 48)
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            } else {
                ForEach(visibleItems) { item in
                    notificationCard(item)
                        .listRowInsets(EdgeInsets(top: 8, leading: 14, bottom: 8, trailing: 14))
                        .listRowSeparator(.visible)
                }
            }
        }
        .listStyle(.plain)
        .navigationTitle("系统通知")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await appState.refreshNotifications(status: scope.rawValue)
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if appState.crmNotifPendingCount > 0 {
                    Button {
                        showMarkAllReadConfirm = true
                    } label: {
                        if isMarkingAll {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("全部已读")
                                .font(.subheadline.weight(.medium))
                        }
                    }
                    .disabled(isMarkingAll)
                }
            }
        }
        .task(id: scope) {
            await appState.refreshNotifications(status: scope.rawValue)
        }
        .sheet(item: $dossierTarget) { target in
            CustomerCardSheet(crmCustomerId: target.id)
        }
        .alert("确认审批客户升级？", isPresented: Binding(
            get: { pendingApproveItem != nil },
            set: { if !$0 { pendingApproveItem = nil } }
        )) {
            Button("确认升级") {
                if let item = pendingApproveItem {
                    pendingApproveItem = nil
                    Task { await runAction(item, action: "approve") }
                }
            }
            Button("取消", role: .cancel) { pendingApproveItem = nil }
        } message: {
            if let item = pendingApproveItem {
                let fromT = item.payload.currentTier.isEmpty ? item.payload.fromTier : item.payload.currentTier
                let toT = item.payload.proposedTier.isEmpty ? item.payload.toTier : item.payload.proposedTier
                Text("将「\(item.customerName.isEmpty ? "该客户" : item.customerName)」等级从 \(fromT.isEmpty ? "当前等级" : fromT) 升级为 \(toT.isEmpty ? "目标等级" : toT)，并同步团队真源。")
            }
        }
        .alert("全部标为已读？", isPresented: $showMarkAllReadConfirm) {
            Button("全部已读") {
                Task { await markAllNonApprovalRead() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将当前列表中所有非审批类未读通知标为已读（等级升级审批项需单独确认）。")
        }
    }

    @ViewBuilder
    private func notificationCard(_ item: CRMNotificationItem) -> some View {
        let accent = kindAccentColor(item)
        let isBusy = busyIds.contains(item.id)
        let hasEmailThread = item.kind == "email_inbound" && !item.payload.threadId.isEmpty
        let hasMatchedChat = !item.customerId.isEmpty || item.resolvedPhoneDigits.count >= 7

        VStack(alignment: .leading, spacing: 8) {
            // Tier 1: Category pill + Customer Name + Timestamp
            HStack(spacing: 6) {
                HStack(spacing: 4) {
                    Image(systemName: kindIcon(item))
                        .font(.system(size: 10, weight: .bold))
                    Text(item.kindDisplayLabel)
                        .font(.caption2.weight(.bold))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(accent, in: Capsule())

                if !item.customerName.isEmpty {
                    Text(item.customerName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }

                if !item.isPending {
                    Text(statusBadgeText(item.status))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                }

                Spacer(minLength: 4)

                Text(CRMTimeFormatter.shortLabel(item.createdAt))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            // Tier 2: Title + Detail
            if !item.title.isEmpty {
                Text(item.title)
                    .font(.subheadline.weight(item.isPending ? .semibold : .medium))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !item.detail.isEmpty {
                Text(item.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Evidence metadata pills (tier transition, store domain, contact)
            HStack(spacing: 6) {
                let fromT = item.payload.fromTier.isEmpty ? item.payload.currentTier : item.payload.fromTier
                let toT = item.payload.toTier.isEmpty ? item.payload.proposedTier : item.payload.toTier
                if !fromT.isEmpty && !toT.isEmpty {
                    Text("\(fromT) → \(toT)")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(WADeskTheme.waGreen)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WADeskTheme.waGreen.opacity(0.12), in: Capsule())
                }
                if !item.payload.storeDomain.isEmpty {
                    Text(item.payload.storeDomain)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                }
                if !item.payload.severityLabel.isEmpty {
                    Text(item.payload.severityLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WADeskTheme.dangerRed)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WADeskTheme.dangerRed.opacity(0.12), in: Capsule())
                }
            }

            // Tier 3: Provenance jump + Resolution actions
            HStack(spacing: 8) {
                if hasEmailThread {
                    Button {
                        let tid = item.payload.threadId
                        if item.isPending {
                            Task { await runAction(item, action: "read") }
                        }
                        dismiss()
                        appState.openEmailThreadFromNotification(tid)
                    } label: {
                        Label("看邮件", systemImage: "envelope.open.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(WADeskTheme.primaryBlue)
                    .controlSize(.small)
                }

                if hasMatchedChat {
                    Button {
                        let opened = appState.openChatForCRMCustomer(customerId: item.customerId, phone: item.customerPhone)
                        if opened {
                            dismiss()
                        } else {
                            appState.showToast("当前子站会话列表中未找到该客户 WA 会话")
                        }
                    } label: {
                        Label("去聊天", systemImage: "message.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(WADeskTheme.waGreen)
                    .controlSize(.small)
                }

                if !item.customerId.isEmpty {
                    Button {
                        dossierTarget = NotifDossierTarget(id: item.customerId)
                    } label: {
                        Label("档案", systemImage: "person.text.rectangle")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                Spacer()

                if item.isPending {
                    if item.kind == "tier_upgrade_suggestion" {
                        Button("忽略") {
                            Task { await runAction(item, action: "dismiss") }
                        }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy)

                        Button("批准升级") {
                            pendingApproveItem = item
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.waGreen)
                        .controlSize(.small)
                        .disabled(isBusy)
                    } else {
                        Button {
                            Task { await runAction(item, action: "read") }
                        } label: {
                            if isBusy {
                                ProgressView().controlSize(.mini)
                            } else {
                                Text("知道了")
                                    .font(.caption.weight(.semibold))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy)
                    }
                }
            }
            .padding(.top, 2)
        }
        .padding(.vertical, 2)
    }

    private func countForKind(_ f: KindFilter) -> Int {
        sourceItems.filter { item in
            switch f {
            case .all: return true
            case .email: return item.kind == "email_inbound"
            case .logistics: return item.kind == "logistics_exception" || item.kind == "logistics_expired"
            case .tier: return item.kind == "tier_auto_upgraded" || item.kind == "tier_upgrade_suggestion"
            case .activity: return item.kind == "customer_activity"
            }
        }.count
    }

    private func kindIcon(_ item: CRMNotificationItem) -> String {
        switch item.kind {
        case "email_inbound": return "envelope.fill"
        case "logistics_exception", "logistics_expired": return "shippingbox.fill"
        case "tier_auto_upgraded", "tier_upgrade_suggestion": return "arrow.up.circle.fill"
        default: return "bell.fill"
        }
    }

    private func kindAccentColor(_ item: CRMNotificationItem) -> Color {
        switch item.kind {
        case "logistics_exception", "logistics_expired":
            return WADeskTheme.dangerRed
        case "email_inbound":
            return WADeskTheme.primaryBlue
        case "tier_upgrade_suggestion":
            return WADeskTheme.warningAmber
        case "tier_auto_upgraded":
            return WADeskTheme.waGreen
        case "customer_activity":
            return item.payload.isEscalation ? WADeskTheme.warningAmber : Color(red: 71 / 255, green: 85 / 255, blue: 105 / 255)
        default:
            return WADeskTheme.primaryBlue
        }
    }

    private func statusBadgeText(_ status: String) -> String {
        switch status {
        case "read": return "已读"
        case "approved": return "已批准"
        case "dismissed": return "已忽略"
        default: return status
        }
    }

    private func runAction(_ item: CRMNotificationItem, action: String) async {
        busyIds.insert(item.id)
        defer { busyIds.remove(item.id) }
        await appState.actOnNotification(id: item.id, action: action)
    }

    private func markAllNonApprovalRead() async {
        let targets = appState.crmNotificationsPending.filter { $0.kind != "tier_upgrade_suggestion" }
        guard !targets.isEmpty else { return }
        isMarkingAll = true
        defer { isMarkingAll = false }
        for item in targets {
            _ = try? await appState.api.actOnNotification(id: item.id, action: "read")
        }
        await appState.refreshNotifications(status: scope.rawValue)
        appState.showToast("已将 \(targets.count) 条通知标为已读")
    }
}

// MARK: - 2. Email Management Workbench (Tab 2: 邮件)

struct EmailsTabView: View {
    @Environment(AppState.self) private var appState

    @State private var searchText = ""
    @State private var searchTask: Task<Void, Never>?
    @State private var selectedThreadId: String?
    @State private var showComposeSheet = false
    @State private var showBlockedSheet = false
    @State private var spamTargetThread: EmailThreadSummary?
    @State private var spamBlockDomain = false
    @State private var deleteTargetThread: EmailThreadSummary?

    private let filters: [(id: String, title: String)] = [
        ("all", "全部"),
        ("awaiting", "待回复"),
        ("unread", "未读"),
        ("sent", "已发"),
        ("suppressed", "已退订"),
    ]

    private var selectedStoreLabel: String {
        if appState.emailStoreFilter == "all" { return "全部店铺" }
        if let ch = appState.emailChannels.first(where: { $0.storeId == appState.emailStoreFilter }) {
            return ch.storeDomain.isEmpty ? ch.storeId : ch.storeDomain
        }
        return appState.emailStoreFilter
    }

    var body: some View {
        NavigationStack {
            List {
                // Row 0: Inline Search + Filter Chips (keeps List as direct NavigationStack root for smooth pull-to-refresh)
                VStack(spacing: 0) {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        TextField("搜索客户名、邮箱、主题或内容摘要", text: $searchText)
                            .font(.subheadline)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.search)
                            .onSubmit {
                                Task { await appState.refreshEmailThreads(query: searchText) }
                            }
                        if !searchText.isEmpty {
                            Button {
                                searchText = ""
                                Task { await appState.refreshEmailThreads(query: "") }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.subheadline)
                                    .foregroundStyle(.tertiary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 8)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .padding(.horizontal, 14)
                    .padding(.top, 6)
                    .padding(.bottom, 6)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(filters, id: \.id) { f in
                                let active = appState.emailFilter == f.id
                                let count = filterCount(f.id)
                                let accent = f.id == "awaiting" ? WADeskTheme.warningAmber : (f.id == "suppressed" ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue)
                                Button {
                                    appState.emailFilter = f.id
                                    Task { await appState.refreshEmailThreads(filter: f.id, query: searchText) }
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(f.title)
                                            .font(.caption.weight(active ? .semibold : .medium))
                                        if count > 0 {
                                            Text("\(count)")
                                                .font(.caption2.weight(.semibold).monospacedDigit())
                                                .foregroundStyle(active ? .white.opacity(0.92) : accent)
                                        }
                                    }
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 6)
                                    .background(active ? accent : Color(.secondarySystemBackground), in: Capsule())
                                    .foregroundStyle(active ? .white : .primary)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                    }

                    if let err = appState.emailError, !err.isEmpty {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(WADeskTheme.warningAmber)
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                            Spacer()
                            Button("重试") {
                                Task { await appState.refreshEmailThreads(query: searchText) }
                            }
                            .font(.caption.weight(.semibold))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(WADeskTheme.warningAmber.opacity(0.10))
                    }

                    Divider().opacity(0.45)
                }
                .listRowInsets(EdgeInsets())
                .listRowSeparator(.hidden)
                .listRowBackground(Color(.systemBackground))

                if appState.emailLoading && appState.emailThreads.isEmpty {
                    HStack {
                        Spacer()
                        ProgressView("正在同步邮件会话…")
                            .padding(.vertical, 48)
                        Spacer()
                    }
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                } else if appState.emailThreads.isEmpty {
                    ContentUnavailableView(
                        searchText.isEmpty ? "当前筛选下暂无邮件" : "没有找到匹配邮件",
                        systemImage: "envelope.open",
                        description: Text(searchText.isEmpty ? "客户向独立站客服邮箱发送邮件后会自动归集到这里，也可点右上角 + 主动发信。" : "尝试更换关键词或切换筛选状态。")
                    )
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 48)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(appState.emailThreads) { thread in
                        Button {
                            selectedThreadId = thread.id
                        } label: {
                            EmailThreadRowView(thread: thread)
                        }
                        .buttonStyle(.plain)
                        .swipeActions(edge: .leading, allowsFullSwipe: false) {
                            Button {
                                Task { await toggleThreadRead(thread) }
                            } label: {
                                Label(thread.unreadCount > 0 ? "标为已读" : "标为未读", systemImage: thread.unreadCount > 0 ? "envelope.open" : "envelope.badge")
                            }
                            .tint(WADeskTheme.primaryBlue)

                            Button {
                                Task { await toggleThreadAwaiting(thread) }
                            } label: {
                                Label(thread.awaitingReply ? "无需回复" : "待回复", systemImage: thread.awaitingReply ? "checkmark.circle" : "clock.badge.exclamationmark")
                            }
                            .tint(WADeskTheme.warningAmber)
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button(role: .destructive) {
                                deleteTargetThread = thread
                            } label: {
                                Label("删除", systemImage: "trash")
                            }

                            Button {
                                spamBlockDomain = false
                                spamTargetThread = thread
                            } label: {
                                Label("钓鱼拉黑", systemImage: "shield.lefthalf.filled.slash")
                            }
                            .tint(.orange)
                        }
                    }
                }
            }
            .listStyle(.plain)
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await appState.pullToRefreshEmails(query: searchText)
            }
            .navigationTitle("邮件")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if appState.emailChannels.count > 1 {
                        Menu {
                            Button {
                                appState.emailStoreFilter = "all"
                                Task { await appState.refreshEmailThreads(storeId: "all", query: searchText) }
                            } label: {
                                Label("全部店铺", systemImage: appState.emailStoreFilter == "all" ? "checkmark" : "storefront")
                            }
                            ForEach(appState.emailChannels) { ch in
                                Button {
                                    appState.emailStoreFilter = ch.storeId
                                    Task { await appState.refreshEmailThreads(storeId: ch.storeId, query: searchText) }
                                } label: {
                                    Label(
                                        ch.storeDomain.isEmpty ? ch.storeId : ch.storeDomain,
                                        systemImage: appState.emailStoreFilter == ch.storeId ? "checkmark" : "globe"
                                    )
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "storefront")
                                    .font(.caption2)
                                Text(selectedStoreLabel)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.caption2)
                            }
                            .frame(maxWidth: 126)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color(.secondarySystemBackground), in: Capsule())
                        }
                    }
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        showBlockedSheet = true
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "shield.lefthalf.filled")
                                .font(.body)
                            if appState.emailCounts.blocked > 0 {
                                Circle()
                                    .fill(WADeskTheme.warningAmber)
                                    .frame(width: 7, height: 7)
                                    .offset(x: 2, y: -1)
                            }
                        }
                    }
                    .accessibilityLabel("垃圾与钓鱼拦截记录")

                    Button {
                        showComposeSheet = true
                    } label: {
                        Image(systemName: "square.and.pencil")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .accessibilityLabel("写新邮件")
                }
            }
            .navigationDestination(item: $selectedThreadId) { tid in
                EmailThreadDetailView(threadId: tid)
            }
            .sheet(isPresented: $showComposeSheet) {
                ComposeNewEmailSheet { sentThreadId in
                    showComposeSheet = false
                    Task { await appState.refreshEmailThreads(query: searchText, silent: true) }
                    if let tid = sentThreadId, !tid.isEmpty {
                        selectedThreadId = tid
                    }
                }
            }
            .sheet(isPresented: $showBlockedSheet) {
                EmailBlockedSheet()
            }
            .confirmationDialog(
                "确认标为钓鱼/垃圾邮件并拉黑？",
                isPresented: Binding(get: { spamTargetThread != nil }, set: { if !$0 { spamTargetThread = nil } }),
                titleVisibility: .visible
            ) {
                if let th = spamTargetThread {
                    Button("仅拉黑发件邮箱并删除会话", role: .destructive) {
                        spamTargetThread = nil
                        Task { await markSpam(th, blockDomain: false) }
                    }
                    Button("拉黑发件邮箱 + 整个发件域名", role: .destructive) {
                        spamTargetThread = nil
                        Task { await markSpam(th, blockDomain: true) }
                    }
                    Button("取消", role: .cancel) { spamTargetThread = nil }
                }
            } message: {
                if let th = spamTargetThread {
                    Text("将删除「\(th.subject)」并拦截后续来自 \(th.customerEmail) 的邮件（公共邮箱如 Gmail/Outlook 不会整域拉黑）。")
                }
            }
            .alert("确认删除此邮件会话？", isPresented: Binding(
                get: { deleteTargetThread != nil },
                set: { if !$0 { deleteTargetThread = nil } }
            )) {
                Button("永久删除", role: .destructive) {
                    if let th = deleteTargetThread {
                        deleteTargetThread = nil
                        Task { await deleteThread(th) }
                    }
                }
                Button("取消", role: .cancel) { deleteTargetThread = nil }
            } message: {
                if let th = deleteTargetThread {
                    Text("删除后「\(th.subject)」下的全部 \(th.messageCount) 封邮件与附件将不可恢复。")
                }
            }
            .onAppear {
                if appState.emailThreads.isEmpty {
                    Task { await appState.refreshEmailThreads(query: searchText) }
                }
                consumePendingDeepLink()
            }
            .onChange(of: appState.pendingDeepLinkEmailThreadId) { _, _ in
                consumePendingDeepLink()
            }
            .onChange(of: searchText) { _, newValue in
                searchTask?.cancel()
                searchTask = Task {
                    try? await Task.sleep(for: .milliseconds(320))
                    guard !Task.isCancelled else { return }
                    await appState.refreshEmailThreads(query: newValue, silent: false)
                }
            }
        }
    }

    private func consumePendingDeepLink() {
        if let target = appState.pendingDeepLinkEmailThreadId, !target.isEmpty {
            appState.pendingDeepLinkEmailThreadId = nil
            selectedThreadId = target
        }
    }

    private func filterCount(_ id: String) -> Int {
        switch id {
        case "all": return appState.emailCounts.all
        case "awaiting": return appState.emailCounts.awaiting
        case "unread": return appState.emailCounts.unread
        case "sent": return appState.emailCounts.sent
        case "suppressed": return appState.emailCounts.suppressed
        default: return 0
        }
    }

    private func toggleThreadRead(_ thread: EmailThreadSummary) async {
        let nextUnread = thread.unreadCount == 0
        do {
            try await appState.api.markEmailThreadRead(threadId: thread.id, unread: nextUnread)
            await appState.refreshEmailThreads(query: searchText, silent: true)
            appState.showToast(nextUnread ? "已标为未读" : "已标为已读")
        } catch {
            appState.showToast("更新失败：\(error.localizedDescription)")
        }
    }

    private func toggleThreadAwaiting(_ thread: EmailThreadSummary) async {
        let nextAwaiting = !thread.awaitingReply
        do {
            try await appState.api.markEmailThreadAwaiting(threadId: thread.id, awaiting: nextAwaiting)
            await appState.refreshEmailThreads(query: searchText, silent: true)
            appState.showToast(nextAwaiting ? "已标为待回复" : "已标为无需回复")
        } catch {
            appState.showToast("更新失败：\(error.localizedDescription)")
        }
    }

    private func markSpam(_ thread: EmailThreadSummary, blockDomain: Bool) async {
        do {
            try await appState.api.markEmailThreadAsSpam(threadId: thread.id, blockDomain: blockDomain, reason: "iOS 端人工标为钓鱼/垃圾邮件")
            await appState.refreshEmailThreads(query: searchText, silent: true)
            appState.showToast("已拉黑并清理该会话")
        } catch {
            appState.showToast("操作失败：\(error.localizedDescription)")
        }
    }

    private func deleteThread(_ thread: EmailThreadSummary) async {
        do {
            try await appState.api.deleteEmailThread(threadId: thread.id)
            await appState.refreshEmailThreads(query: searchText, silent: true)
            appState.showToast("已删除邮件会话")
        } catch {
            appState.showToast("删除失败：\(error.localizedDescription)")
        }
    }
}

private struct EmailThreadRowView: View {
    let thread: EmailThreadSummary

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            ZStack(alignment: .topTrailing) {
                Circle()
                    .fill(thread.awaitingReply ? WADeskTheme.warningAmber.opacity(0.16) : WADeskTheme.primaryBlue.opacity(0.14))
                    .frame(width: 44, height: 44)
                    .overlay {
                        Text(String(thread.displayTitle.prefix(1)).uppercased())
                            .font(.headline.weight(.semibold))
                            .foregroundStyle(thread.awaitingReply ? WADeskTheme.warningAmber : WADeskTheme.primaryBlue)
                    }
                if thread.unreadCount > 0 {
                    Circle()
                        .fill(WADeskTheme.primaryBlue)
                        .frame(width: 10, height: 10)
                        .overlay(Circle().stroke(Color(.systemBackground), lineWidth: 1.5))
                }
            }
            .padding(.top, 2)

            VStack(alignment: .leading, spacing: 4) {
                // Row 1: Customer Name + Rank + Time
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(thread.displayTitle)
                        .font(.body.weight(thread.unreadCount > 0 ? .bold : .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    if !thread.customerTier.isEmpty {
                        CustomerRankBadgeView(tier: thread.customerTier, size: .xs)
                    }

                    Spacer(minLength: 4)

                    Text(CRMTimeFormatter.shortLabel(thread.lastMessageAt))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(thread.unreadCount > 0 ? WADeskTheme.primaryBlue : .secondary)
                }

                // Row 2: Subject + compact badges
                HStack(spacing: 5) {
                    Text(thread.subject.isEmpty ? "(无主题)" : thread.subject)
                        .font(.subheadline.weight(thread.unreadCount > 0 ? .semibold : .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if thread.unreadCount > 0 {
                        Text("\(thread.unreadCount)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(WADeskTheme.primaryBlue, in: Capsule())
                    }
                }

                // Row 3: Snippet + status pills
                HStack(spacing: 6) {
                    Text(thread.lastDirection == "outbound" ? "↗" : "↙")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(thread.lastDirection == "outbound" ? WADeskTheme.waGreen : WADeskTheme.primaryBlue)

                    Text(thread.lastSnippet.isEmpty ? thread.customerEmail : thread.lastSnippet)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if thread.suppressed {
                        Text("已退订")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(WADeskTheme.dangerRed, in: Capsule())
                    } else if thread.awaitingReply {
                        Text("待回复")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(WADeskTheme.warningAmber)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(WADeskTheme.warningAmber.opacity(0.14), in: Capsule())
                    }

                    if !thread.storeDomain.isEmpty {
                        Text(thread.storeDomain)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(Color(.tertiarySystemFill), in: Capsule())
                    }
                }
            }
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }
}

// MARK: - 3. Email Thread Detail & Reply Workbench

struct EmailThreadDetailView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    let threadId: String

    @State private var thread: EmailThreadSummary?
    @State private var messages: [EmailMessageItem] = []
    @State private var channels: [EmailChannelInfo] = []
    @State private var selectedStoreId: String = ""
    @State private var globalPolicy: EmailGlobalPolicy = .default
    @State private var isLoading = true
    @State private var loadError: String?

    // Message UI state
    @State private var expandedQuoteIds: Set<String> = []
    @State private var translatingMessageIds: Set<String> = []
    @State private var loadingAttachmentId: String?

    // Media preview presentations (Identifiable -> zero first-open black screen!)
    @State private var galleryPresentation: MediaGalleryPresentation?
    @State private var quickLookPresentation: MediaFilePresentation?
    @State private var dossierTarget: NotifDossierTarget?
    @State private var posterRequest: OrderPosterRequest?

    // Reply composer state
    @State private var replyBody = ""
    @State private var isTranslatingDraft = false
    @State private var isSending = false
    @State private var stagedAttachments: [EmailOutboundAttachment] = []
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showDocImporter = false

    // Risk-tiered confirmation dialogs
    @State private var showSpamConfirm = false
    @State private var showDeleteConfirm = false
    @State private var showSuppressConfirm = false

    private var enabledChannels: [EmailChannelInfo] {
        channels.filter(\.enabled)
    }

    private var activeChannel: EmailChannelInfo? {
        enabledChannels.first(where: { $0.storeId == selectedStoreId }) ?? enabledChannels.first ?? channels.first
    }

    var body: some View {
        VStack(spacing: 0) {
            if isLoading && messages.isEmpty {
                Spacer()
                ProgressView("正在加载邮件详情…")
                Spacer()
            } else if let err = loadError, thread == nil {
                ContentUnavailableView {
                    Label("无法打开邮件会话", systemImage: "envelope.badge.shield.half.filled")
                } description: {
                    Text(err)
                } actions: {
                    Button("重新加载") {
                        Task { await loadDetail() }
                    }
                    .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let th = thread {
                // Header metadata banner
                threadHeaderStrip(th)
                Divider().opacity(0.45)

                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            ForEach(messages) { msg in
                                emailMessageCard(msg, thread: th)
                                    .id(msg.id)
                            }
                            Color.clear.frame(height: 6).id("email_bottom_anchor")
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 12)
                    }
                    .defaultScrollAnchor(.bottom)
                    .background(Color(.systemGroupedBackground))
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: "\(messages.count)|\(messages.last?.id ?? "")") { _, _ in
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("email_bottom_anchor", anchor: .bottom)
                        }
                    }
                }

                Divider().opacity(0.5)
                replyDock(for: th)
            }
        }
        .navigationTitle(thread?.displayTitle ?? "邮件详情")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let th = thread {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button {
                            Task { await toggleRead(th) }
                        } label: {
                            Label(th.unreadCount > 0 ? "标为已读" : "标为未读", systemImage: th.unreadCount > 0 ? "envelope.open" : "envelope.badge")
                        }

                        Button {
                            Task { await toggleAwaiting(th) }
                        } label: {
                            Label(th.awaitingReply ? "标为无需回复" : "标为待回复", systemImage: th.awaitingReply ? "checkmark.circle" : "clock")
                        }

                        Divider()

                        Button {
                            showSuppressConfirm = true
                        } label: {
                            Label(th.suppressed ? "解除退订发信硬锁" : "开启退订硬锁（禁止发信）", systemImage: th.suppressed ? "lock.open" : "hand.raised.slash")
                        }

                        Button(role: .destructive) {
                            showSpamConfirm = true
                        } label: {
                            Label("标为钓鱼邮件并拉黑", systemImage: "shield.lefthalf.filled.slash")
                        }

                        Button(role: .destructive) {
                            showDeleteConfirm = true
                        } label: {
                            Label("删除整串会话", systemImage: "trash")
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
        }
        .task(id: threadId) {
            await loadDetail()
            consumePendingPosterAttachmentIfNeeded()
        }
        .onChange(of: appState.pendingPosterEmailAttachmentByThread[threadId]?.id) { _, _ in
            consumePendingPosterAttachmentIfNeeded()
        }
        .fullScreenCover(item: $galleryPresentation) { pres in
            MediaGalleryViewer(items: pres.items, initialIndex: pres.initialIndex) {
                galleryPresentation = nil
            }
        }
        .sheet(item: $quickLookPresentation) { pres in
            NativeQuickLookPreview(fileURL: pres.url) {
                quickLookPresentation = nil
            }
            .ignoresSafeArea()
        }
        .fileImporter(
            isPresented: $showDocImporter,
            allowedContentTypes: [.pdf, .image, .plainText, .commaSeparatedText, .spreadsheet, .archive, .data],
            allowsMultipleSelection: true
        ) { result in
            if case let .success(urls) = result {
                Task { await attachDocumentURLs(urls) }
            }
        }
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            let picked = items
            selectedPhotoItems = []
            Task { await attachPhotoItems(picked) }
        }
        .confirmationDialog("标为钓鱼/垃圾邮件并拉黑？", isPresented: $showSpamConfirm, titleVisibility: .visible) {
            Button("仅拉黑发件邮箱并删除", role: .destructive) {
                Task { await markSpam(blockDomain: false) }
            }
            Button("拉黑发件邮箱 + 整个发件域名", role: .destructive) {
                Task { await markSpam(blockDomain: true) }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("拉黑后系统将自动拦截该发件人后续来信并清理当前会话。")
        }
        .alert("确认删除整串邮件会话？", isPresented: $showDeleteConfirm) {
            Button("永久删除", role: .destructive) {
                Task { await deleteCurrentThread() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("删除后所有邮件正文与附件将永久移除，无法撤销。")
        }
        .alert(thread?.suppressed == true ? "解除退订硬锁？" : "开启退订硬锁？", isPresented: $showSuppressConfirm) {
            Button(thread?.suppressed == true ? "确认解除" : "确认锁定", role: thread?.suppressed == true ? nil : .destructive) {
                Task { await toggleSuppression() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            if let th = thread {
                Text(th.suppressed
                     ? "解除后将重新允许向 \(th.customerEmail) 发送邮件。"
                     : "开启后系统将硬性拦截所有发往 \(th.customerEmail) 的外发邮件，防止误扰已退订客户。")
            }
        }
        .sheet(item: $dossierTarget) { target in
            CustomerCardSheet(crmCustomerId: target.id)
        }
        .sheet(item: $posterRequest) { req in
            OrderPosterSheet(
                request: req,
                onAttachToEmail: { data, filename, mimeType in
                    attachPosterToEmailDraft(data: data, filename: filename, mimeType: mimeType)
                }
            )
        }
    }

    @ViewBuilder
    private func threadHeaderStrip(_ th: EmailThreadSummary) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(th.subject.isEmpty ? "(无主题)" : th.subject)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(.primary)
                .lineLimit(2)

            HStack(spacing: 6) {
                Text(th.customerEmail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                if !th.storeDomain.isEmpty {
                    Text(th.storeDomain)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(WADeskTheme.primaryBlue)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(WADeskTheme.primaryBlue.opacity(0.10), in: Capsule())
                }

                Spacer()

                if !th.customerId.isEmpty {
                    Button {
                        dossierTarget = NotifDossierTarget(id: th.customerId)
                    } label: {
                        Label("360 档案", systemImage: "person.text.rectangle")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }

                if !th.waAvatarChat.isEmpty || !th.customerPhone.isEmpty {
                    Button {
                        if !appState.openChatForCRMCustomer(customerId: th.customerId, phone: th.customerPhone) {
                            appState.showToast("当前子站会话列表中未找到对应 WA 会话")
                        }
                    } label: {
                        Label("WA 会话", systemImage: "message.fill")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(WADeskTheme.waGreen)
                    .controlSize(.mini)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color(.systemBackground))
    }

    @ViewBuilder
    private func emailMessageCard(_ msg: EmailMessageItem, thread th: EmailThreadSummary) -> some View {
        let split = EmailQuoteSplitter.split(msg.displayPlainBody)
        let quoteExpanded = expandedQuoteIds.contains(msg.id)
        let isTranslating = translatingMessageIds.contains(msg.id)
        let accent = msg.isOutbound ? WADeskTheme.waGreen : WADeskTheme.primaryBlue

        VStack(alignment: .leading, spacing: 9) {
            // Sender & timestamp row
            HStack(alignment: .top, spacing: 8) {
                Circle()
                    .fill(accent.opacity(0.16))
                    .frame(width: 30, height: 30)
                    .overlay {
                        Image(systemName: msg.isOutbound ? "paperplane.fill" : "envelope.fill")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(accent)
                    }

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(msg.isOutbound ? (msg.senderUser.isEmpty ? "我方客服" : "客服 · \(msg.senderUser)") : (msg.fromName.isEmpty ? msg.fromEmail : msg.fromName))
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)

                        Text(msg.isOutbound ? "发出" : "来信")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(accent.opacity(0.12), in: Capsule())

                        if msg.status == "failed" {
                            Text("发送失败")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(WADeskTheme.dangerRed, in: Capsule())
                        }
                    }

                    Text("\(msg.fromEmail) → \(msg.toEmail)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                Text(CRMTimeFormatter.fullLabel(msg.occurredAt.isEmpty ? msg.createdAt : msg.occurredAt))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            // Main email body
            Text(split.main.isEmpty ? "(正文为空)" : split.main)
                .font(.subheadline)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)

            // Collapsible quoted history
            if !split.quoted.isEmpty {
                Button {
                    if quoteExpanded { expandedQuoteIds.remove(msg.id) } else { expandedQuoteIds.insert(msg.id) }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: quoteExpanded ? "chevron.up" : "ellipsis")
                            .font(.caption2.weight(.bold))
                        Text(quoteExpanded ? "收起引用历史" : "展开引用历史")
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color(.tertiarySystemFill), in: Capsule())
                }
                .buttonStyle(.plain)

                if quoteExpanded {
                    Text(split.quoted)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .textSelection(.enabled)
                }
            }

            // Error notice if send failed
            if !msg.errorText.isEmpty {
                Text("错误详情：\(msg.errorText)")
                    .font(.caption2)
                    .foregroundStyle(WADeskTheme.dangerRed)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(WADeskTheme.dangerRed.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            // Cached / live bilingual translation block
            if !msg.translatedText.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Label("译文（\(msg.translatedLang.isEmpty ? "中文" : msg.translatedLang)）", systemImage: "translate")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                        Spacer()
                        Button("重译") {
                            Task { await translateMessage(msg, force: true) }
                        }
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .disabled(isTranslating)
                    }
                    Text(msg.translatedText)
                        .font(.footnote)
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(10)
                .background(WADeskTheme.primaryBlue.opacity(0.07), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(WADeskTheme.primaryBlue)
                        .frame(width: 3)
                        .padding(.vertical, 6)
                }
            }

            // Attachments strip
            if !msg.attachments.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(msg.attachments) { att in
                        attachmentRow(att, message: msg, thread: th)
                    }
                }
                .padding(.top, 2)
            }

            // Action row (Translate / Copy)
            HStack(spacing: 12) {
                if msg.translatedText.isEmpty {
                    Button {
                        Task { await translateMessage(msg, force: false) }
                    } label: {
                        HStack(spacing: 4) {
                            if isTranslating {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "translate")
                                    .font(.caption2)
                            }
                            Text(isTranslating ? "翻译中…" : "译为中文")
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .buttonStyle(.plain)
                    .disabled(isTranslating)
                }

                Button {
                    UIPasteboard.general.string = split.main
                    appState.showToast("已复制邮件正文")
                } label: {
                    Label("复制正文", systemImage: "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)

                Spacer()
            }
            .padding(.top, 2)
        }
        .padding(13)
        .background(
            msg.isOutbound ? WADeskTheme.waGreen.opacity(0.06) : Color(.systemBackground),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(msg.isOutbound ? WADeskTheme.waGreen.opacity(0.25) : Color(.separator).opacity(0.45), lineWidth: 0.7)
        )
    }

    @ViewBuilder
    private func attachmentRow(_ att: EmailAttachmentItem, message msg: EmailMessageItem, thread th: EmailThreadSummary) -> some View {
        Button {
            Task { await openAttachment(att, in: msg, thread: th) }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: att.isImage ? "photo.fill" : "paperclip")
                    .font(.caption)
                    .foregroundStyle(att.blocked || !att.hasFile ? .secondary : WADeskTheme.primaryBlue)
                VStack(alignment: .leading, spacing: 1) {
                    Text(att.filename)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(att.blocked || !att.hasFile ? .secondary : .primary)
                        .lineLimit(1)
                    Text(att.blocked ? "高风险类型已拦截" : (!att.hasFile ? (att.skippedReason.isEmpty ? "未保存附件实体" : att.skippedReason) : att.formattedSize))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if loadingAttachmentId == att.id {
                    ProgressView().controlSize(.mini)
                } else if att.hasFile && !att.blocked {
                    Image(systemName: att.isImage ? "eye" : "arrow.down.doc")
                        .font(.caption)
                        .foregroundStyle(WADeskTheme.primaryBlue)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(att.blocked || !att.hasFile || loadingAttachmentId != nil)
    }

    @ViewBuilder
    private func replyDock(for th: EmailThreadSummary) -> some View {
        if th.suppressed {
            HStack(spacing: 10) {
                Image(systemName: "hand.raised.slash.fill")
                    .foregroundStyle(WADeskTheme.dangerRed)
                VStack(alignment: .leading, spacing: 2) {
                    Text("该客户邮箱已开启退订硬锁")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(WADeskTheme.dangerRed)
                    Text("系统已拦截所有外发邮件，如需恢复请先解除退订锁。")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("解除锁定") {
                    showSuppressConfirm = true
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(WADeskTheme.dangerRed.opacity(0.08))
        } else {
            VStack(spacing: 8) {
                // Channel + AI translate + Attachment bar
                HStack(spacing: 8) {
                    if !enabledChannels.isEmpty {
                        Menu {
                            ForEach(enabledChannels) { ch in
                                Button {
                                    selectedStoreId = ch.storeId
                                } label: {
                                    Label(ch.displayLabel, systemImage: selectedStoreId == ch.storeId ? "checkmark" : "envelope")
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "paperplane.circle.fill")
                                    .font(.caption2)
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Text(activeChannel?.defaultFromEmail.isEmpty == false ? activeChannel!.defaultFromEmail : (activeChannel?.storeDomain ?? "选择通道"))
                                    .font(.caption2.weight(.medium))
                                    .lineLimit(1)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 9))
                            }
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Color(.secondarySystemBackground), in: Capsule())
                        }
                    } else {
                        Text("未配置可用发信通道")
                            .font(.caption2)
                            .foregroundStyle(WADeskTheme.dangerRed)
                    }

                    Spacer()

                    if !th.customerId.isEmpty || !th.customerEmail.isEmpty {
                        Button {
                            posterRequest = OrderPosterRequest(
                                customerId: th.customerId,
                                storeId: th.storeId,
                                phone: th.customerPhone,
                                email: th.customerEmail,
                                customerName: th.displayTitle,
                                preferredChatId: th.waAvatarChat,
                                preferredEmailThreadId: th.id
                            )
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "doc.richtext")
                                    .font(.caption2)
                                Text("履约图")
                                    .font(.caption2.weight(.semibold))
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Color(.secondarySystemBackground), in: Capsule())
                            .foregroundStyle(.primary)
                        }
                        .buttonStyle(.plain)
                        .disabled(stagedAttachments.count >= globalPolicy.maxAttachments)
                    }

                    PhotosPicker(
                        selection: $selectedPhotoItems,
                        maxSelectionCount: max(1, globalPolicy.maxAttachments - stagedAttachments.count),
                        matching: .images
                    ) {
                        Image(systemName: "photo")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .disabled(stagedAttachments.count >= globalPolicy.maxAttachments)

                    Button {
                        showDocImporter = true
                    } label: {
                        Image(systemName: "paperclip")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .disabled(stagedAttachments.count >= globalPolicy.maxAttachments)

                    Button {
                        Task { await translateReplyDraftToEnglish() }
                    } label: {
                        HStack(spacing: 3) {
                            if isTranslatingDraft {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "sparkles")
                                    .font(.caption2)
                            }
                            Text("译为英文")
                                .font(.caption2.weight(.semibold))
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                        .foregroundStyle(WADeskTheme.primaryBlue)
                    }
                    .buttonStyle(.plain)
                    .disabled(isTranslatingDraft || replyBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                // Staged attachments preview pills
                if !stagedAttachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(stagedAttachments) { att in
                                HStack(spacing: 4) {
                                    Image(systemName: "paperclip")
                                        .font(.caption2)
                                    Text(att.filename)
                                        .font(.caption2)
                                        .lineLimit(1)
                                    Button {
                                        stagedAttachments.removeAll { $0.id == att.id }
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                        }
                    }
                }

                // Input + Send button
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("回复 \(th.displayTitle)…（支持中文草稿点「译为英文」预览后发送）", text: $replyBody, axis: .vertical)
                        .font(.subheadline)
                        .lineLimit(1 ... 5)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))

                    Button {
                        Task { await sendReply(to: th) }
                    } label: {
                        ZStack {
                            Circle()
                                .fill(canSendReply ? WADeskTheme.primaryBlue : Color(.tertiarySystemFill))
                                .frame(width: 36, height: 36)
                            if isSending {
                                ProgressView().controlSize(.small).tint(.white)
                            } else {
                                Image(systemName: "paperplane.fill")
                                    .font(.system(size: 14, weight: .bold))
                                    .foregroundStyle(canSendReply ? .white : .secondary)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSendReply || isSending)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(.bar)
        }
    }

    private var canSendReply: Bool {
        !replyBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && activeChannel != nil
    }

    private func loadDetail() async {
        // 1. Instant 0ms L1/L2 cache hydration so re-opening email threads never flashes a blank loader
        if let cached = appState.cachedEmailDetail(for: threadId) {
            let detail = cached.detail
            thread = detail.thread
            messages = detail.messages
            channels = detail.availableChannels.isEmpty ? appState.emailChannels : detail.availableChannels
            globalPolicy = detail.globalPolicy
            if selectedStoreId.isEmpty {
                selectedStoreId = detail.defaultStoreId.isEmpty ? (detail.thread.storeId.isEmpty ? (channels.first(where: \.enabled)?.storeId ?? "") : detail.thread.storeId) : detail.defaultStoreId
            }
            isLoading = false
        } else {
            isLoading = true
        }
        loadError = nil
        defer { isLoading = false }
        do {
            let detail = try await appState.api.fetchEmailThreadDetail(threadId: threadId, markRead: true)
            thread = detail.thread
            messages = detail.messages
            channels = detail.availableChannels.isEmpty ? appState.emailChannels : detail.availableChannels
            globalPolicy = detail.globalPolicy
            if selectedStoreId.isEmpty {
                selectedStoreId = detail.defaultStoreId.isEmpty ? (detail.thread.storeId.isEmpty ? (channels.first(where: \.enabled)?.storeId ?? "") : detail.thread.storeId) : detail.defaultStoreId
            }
            appState.storeEmailDetail(detail)
            await appState.refreshEmailThreads(silent: true)
        } catch {
            if messages.isEmpty {
                loadError = error.localizedDescription
            }
        }
    }

    private func translateMessage(_ msg: EmailMessageItem, force: Bool) async {
        guard !translatingMessageIds.contains(msg.id) else { return }
        translatingMessageIds.insert(msg.id)
        defer { translatingMessageIds.remove(msg.id) }
        do {
            let res = try await appState.api.translateEmailMessage(messageId: msg.id, to: "中文", force: force)
            if let idx = messages.firstIndex(where: { $0.id == msg.id }) {
                messages[idx].translatedText = res.translatedText
                messages[idx].translatedLang = res.translatedLang
            }
        } catch {
            appState.showToast("邮件翻译失败：\(error.localizedDescription)")
        }
    }

    private func translateReplyDraftToEnglish() async {
        let draft = replyBody.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !draft.isEmpty else { return }
        isTranslatingDraft = true
        defer { isTranslatingDraft = false }
        do {
            let translated = try await appState.api.translateText(draft, to: "英语")
            if !translated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                replyBody = translated.trimmingCharacters(in: .whitespacesAndNewlines)
                appState.showToast("已译为英文，核对后点发送")
            }
        } catch {
            appState.showToast("翻译草稿失败：\(error.localizedDescription)")
        }
    }

    private func openAttachment(_ att: EmailAttachmentItem, in msg: EmailMessageItem, thread th: EmailThreadSummary) async {
        guard att.hasFile, !att.blocked else { return }
        if att.isImage {
            let imageAtts = msg.attachments.filter { $0.isImage && $0.hasFile && !$0.blocked }
            let items = imageAtts.map { GalleryMediaItem.fromEmailAttachment($0, senderTitle: msg.fromName.isEmpty ? th.displayTitle : msg.fromName) }
            let idx = imageAtts.firstIndex(where: { $0.id == att.id }) ?? 0
            galleryPresentation = MediaGalleryPresentation(items: items, initialIndex: idx)
            return
        }
        guard loadingAttachmentId == nil else { return }
        loadingAttachmentId = att.id
        defer { loadingAttachmentId = nil }
        let api = appState.api
        do {
            let cached = try await MediaDiskCache.shared.fetchOrCache(
                cacheKey: "em_att_\(att.id)",
                fallbackFileName: att.filename,
                fallbackMime: att.contentType
            ) {
                try await api.fetchEmailAttachmentWithMeta(attachmentId: att.id, inline: false)
            }
            let exported = await MediaDiskCache.shared.exportShareableCopy(of: cached, displayName: att.filename)
            quickLookPresentation = MediaFilePresentation(url: exported)
        } catch {
            appState.showToast("附件下载失败：\(error.localizedDescription)")
        }
    }

    private func consumePendingPosterAttachmentIfNeeded() {
        guard let pending = appState.pendingPosterEmailAttachmentByThread.removeValue(forKey: threadId) else { return }
        if stagedAttachments.contains(where: { $0.filename == pending.filename }) {
            stagedAttachments.removeAll { $0.filename == pending.filename }
        }
        if stagedAttachments.count >= globalPolicy.maxAttachments {
            appState.showToast("待发邮件附件已达上限（最多 \(globalPolicy.maxAttachments) 个），请先移除旧附件")
            return
        }
        if pending.sizeBytes > globalPolicy.maxAttachmentBytes {
            appState.showToast("履约图超过单个邮件附件大小限制")
            return
        }
        stagedAttachments.append(pending)
        appState.showToast("已将履约图加入邮件待发附件")
    }

    private func attachPosterToEmailDraft(data: Data, filename: String, mimeType: String) {
        stagedAttachments.removeAll { $0.filename == filename }
        if stagedAttachments.count >= globalPolicy.maxAttachments {
            appState.showToast("待发邮件附件已达上限（最多 \(globalPolicy.maxAttachments) 个），请先移除旧附件")
            return
        }
        if data.count > globalPolicy.maxAttachmentBytes {
            appState.showToast("履约图超过单个邮件附件大小限制")
            return
        }
        stagedAttachments.append(EmailOutboundAttachment(
            filename: filename,
            contentType: mimeType.isEmpty ? "image/jpeg" : mimeType,
            contentBase64: data.base64EncodedString(),
            sizeBytes: data.count
        ))
        appState.showToast("已将履约图加入邮件待发附件")
    }

    private func attachPhotoItems(_ items: [PhotosPickerItem]) async {
        for item in items {
            if stagedAttachments.count >= globalPolicy.maxAttachments { break }
            if let data = try? await item.loadTransferable(type: Data.self),
               let uiImg = UIImage(data: data),
               let prepared = MediaTranscoder.prepareImage(uiImg, preferredName: "photo_\(stagedAttachments.count + 1).jpg") {
                if prepared.data.count <= globalPolicy.maxAttachmentBytes {
                    stagedAttachments.append(EmailOutboundAttachment(filename: prepared.fileName, contentType: prepared.mimeType, data: prepared.data))
                } else {
                    appState.showToast("图片超过单附件大小限制")
                }
            }
        }
    }

    private func attachDocumentURLs(_ urls: [URL]) async {
        for url in urls {
            if stagedAttachments.count >= globalPolicy.maxAttachments { break }
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url), !data.isEmpty else { continue }
            if data.count > globalPolicy.maxAttachmentBytes {
                appState.showToast("附件「\(url.lastPathComponent)」超过大小限制")
                continue
            }
            let mime = MediaDiskCache.mimeType(forExtension: url.pathExtension)
            stagedAttachments.append(EmailOutboundAttachment(filename: url.lastPathComponent, contentType: mime, data: data))
        }
    }

    private func sendReply(to th: EmailThreadSummary) async {
        let body = replyBody.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, let ch = activeChannel else { return }
        isSending = true
        defer { isSending = false }
        let replySubject = th.subject.lowercased().hasPrefix("re:") ? th.subject : "Re: \(th.subject)"
        let repEnglish = appState.mockStore.repNamesByAccount.values.first(where: { !$0.isEmpty })
        do {
            let res = try await appState.api.sendCustomerEmail(
                customerId: th.customerId,
                storeId: ch.storeId,
                toEmail: th.customerEmail,
                subject: replySubject,
                text: body,
                threadId: th.id,
                resolveByEmail: th.customerId.isEmpty,
                agentEnglishName: repEnglish,
                attachments: stagedAttachments
            )
            replyBody = ""
            stagedAttachments = []
            if let updatedThread = res.thread { thread = updatedThread }
            if let sentMsg = res.message { messages.append(sentMsg) }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            appState.showToast("邮件已发出")
            await appState.refreshEmailThreads(silent: true)
        } catch {
            appState.showToast("发送失败：\(error.localizedDescription)")
        }
    }

    private func toggleRead(_ th: EmailThreadSummary) async {
        let nextUnread = th.unreadCount == 0
        do {
            try await appState.api.markEmailThreadRead(threadId: th.id, unread: nextUnread)
            thread?.unreadCount = nextUnread ? 1 : 0
            await appState.refreshEmailThreads(silent: true)
            appState.showToast(nextUnread ? "已标为未读" : "已标为已读")
        } catch {
            appState.showToast("操作失败：\(error.localizedDescription)")
        }
    }

    private func toggleAwaiting(_ th: EmailThreadSummary) async {
        let nextAwaiting = !th.awaitingReply
        do {
            try await appState.api.markEmailThreadAwaiting(threadId: th.id, awaiting: nextAwaiting)
            thread?.awaitingReply = nextAwaiting
            await appState.refreshEmailThreads(silent: true)
            appState.showToast(nextAwaiting ? "已标为待回复" : "已标为无需回复")
        } catch {
            appState.showToast("操作失败：\(error.localizedDescription)")
        }
    }

    private func toggleSuppression() async {
        guard let th = thread else { return }
        let nextSuppressed = !th.suppressed
        do {
            try await appState.api.setEmailSuppression(
                email: th.customerEmail,
                customerId: th.customerId,
                threadId: th.id,
                storeId: th.storeId,
                suppressed: nextSuppressed,
                reason: nextSuppressed ? "iOS 端手动开启退订硬锁" : "iOS 端手动解除退订硬锁"
            )
            thread?.suppressed = nextSuppressed
            await appState.refreshEmailThreads(silent: true)
            appState.showToast(nextSuppressed ? "已开启退订硬锁" : "已解除退订硬锁")
        } catch {
            appState.showToast("操作失败：\(error.localizedDescription)")
        }
    }

    private func markSpam(blockDomain: Bool) async {
        guard let th = thread else { return }
        do {
            try await appState.api.markEmailThreadAsSpam(threadId: th.id, blockDomain: blockDomain, reason: "iOS 端人工标为钓鱼/垃圾邮件")
            await appState.refreshEmailThreads(silent: true)
            appState.showToast("已拉黑并清理该会话")
            dismiss()
        } catch {
            appState.showToast("操作失败：\(error.localizedDescription)")
        }
    }

    private func deleteCurrentThread() async {
        guard let th = thread else { return }
        do {
            try await appState.api.deleteEmailThread(threadId: th.id)
            await appState.refreshEmailThreads(silent: true)
            appState.showToast("已删除邮件会话")
            dismiss()
        } catch {
            appState.showToast("删除失败：\(error.localizedDescription)")
        }
    }
}

// MARK: - 4. Compose New Email Sheet

struct ComposeNewEmailSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    let onSent: (String?) -> Void

    @State private var selectedStoreId = ""
    @State private var toEmail = ""
    @State private var subject = ""
    @State private var bodyText = ""
    @State private var attachments: [EmailOutboundAttachment] = []
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showDocImporter = false
    @State private var isTranslating = false
    @State private var isSending = false
    @State private var sendError: String?

    private var enabledChannels: [EmailChannelInfo] {
        appState.emailChannels.filter(\.enabled)
    }

    private var isEmailFormatValid: Bool {
        let trimmed = toEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true } // Untouched/empty form NEVER shows error red!
        return trimmed.contains("@") && trimmed.contains(".") && !trimmed.contains(" ")
    }

    private var canSubmit: Bool {
        let email = toEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        return !selectedStoreId.isEmpty
            && !email.isEmpty && isEmailFormatValid
            && !subject.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isSending
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("发信通道") {
                    if enabledChannels.isEmpty {
                        Text("当前子站暂无已启用的独立站发信通道，请先在后台配置邮件服务。")
                            .font(.caption)
                            .foregroundStyle(WADeskTheme.dangerRed)
                    } else {
                        Picker("发件邮箱", selection: $selectedStoreId) {
                            ForEach(enabledChannels) { ch in
                                Text(ch.displayLabel).tag(ch.storeId)
                            }
                        }
                    }
                }

                Section("收件人与主题") {
                    VStack(alignment: .leading, spacing: 4) {
                        TextField("客户邮箱（如 client@example.com）", text: $toEmail)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        if !isEmailFormatValid {
                            Text("请输入有效的邮箱地址")
                                .font(.caption2)
                                .foregroundStyle(WADeskTheme.dangerRed)
                        }
                    }

                    TextField("邮件主题", text: $subject)
                }

                Section {
                    TextEditor(text: $bodyText)
                        .frame(minHeight: 150)

                    HStack {
                        PhotosPicker(
                            selection: $selectedPhotoItems,
                            maxSelectionCount: max(1, appState.emailGlobalPolicy.maxAttachments - attachments.count),
                            matching: .images
                        ) {
                            Label("附图片", systemImage: "photo")
                                .font(.caption.weight(.medium))
                        }
                        .disabled(attachments.count >= appState.emailGlobalPolicy.maxAttachments)

                        Spacer()

                        Button {
                            showDocImporter = true
                        } label: {
                            Label("附文件", systemImage: "paperclip")
                                .font(.caption.weight(.medium))
                        }
                        .disabled(attachments.count >= appState.emailGlobalPolicy.maxAttachments)

                        Spacer()

                        Button {
                            Task { await translateBodyToEnglish() }
                        } label: {
                            if isTranslating {
                                ProgressView().controlSize(.mini)
                            } else {
                                Label("AI 译为英文", systemImage: "sparkles")
                                    .font(.caption.weight(.semibold))
                            }
                        }
                        .disabled(isTranslating || bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } header: {
                    Text("邮件正文")
                } footer: {
                    Text("可先写中文草稿，点「AI 译为英文」预览确认后再发送。")
                }

                if !attachments.isEmpty {
                    Section("附件 (\(attachments.count)/\(appState.emailGlobalPolicy.maxAttachments))") {
                        ForEach(attachments) { att in
                            HStack {
                                Image(systemName: "paperclip")
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                Text(att.filename)
                                    .font(.caption)
                                    .lineLimit(1)
                                Spacer()
                                Text(ByteCountFormatter.string(fromByteCount: Int64(att.sizeBytes), countStyle: .file))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                Button(role: .destructive) {
                                    attachments.removeAll { $0.id == att.id }
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.caption)
                                }
                            }
                        }
                    }
                }

                if let sendError {
                    Section {
                        Text(sendError)
                            .font(.caption)
                            .foregroundStyle(WADeskTheme.dangerRed)
                    }
                }
            }
            .navigationTitle("写新邮件")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await submitSend() }
                    } label: {
                        if isSending {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("发送").fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSubmit)
                }
            }
            .onAppear {
                if selectedStoreId.isEmpty {
                    selectedStoreId = enabledChannels.first?.storeId ?? ""
                }
            }
            .fileImporter(
                isPresented: $showDocImporter,
                allowedContentTypes: [.pdf, .image, .plainText, .commaSeparatedText, .spreadsheet, .archive, .data],
                allowsMultipleSelection: true
            ) { result in
                if case let .success(urls) = result {
                    Task { await attachDocs(urls) }
                }
            }
            .onChange(of: selectedPhotoItems) { _, items in
                guard !items.isEmpty else { return }
                let picked = items
                selectedPhotoItems = []
                Task { await attachPhotos(picked) }
            }
        }
    }

    private func translateBodyToEnglish() async {
        let draft = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !draft.isEmpty else { return }
        isTranslating = true
        defer { isTranslating = false }
        do {
            let translated = try await appState.api.translateText(draft, to: "英语")
            if !translated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                bodyText = translated.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        } catch {
            sendError = "翻译失败：\(error.localizedDescription)"
        }
    }

    private func attachPhotos(_ items: [PhotosPickerItem]) async {
        for item in items {
            if attachments.count >= appState.emailGlobalPolicy.maxAttachments { break }
            if let data = try? await item.loadTransferable(type: Data.self),
               let img = UIImage(data: data),
               let prepared = MediaTranscoder.prepareImage(img, preferredName: "photo_\(attachments.count + 1).jpg"),
               prepared.data.count <= appState.emailGlobalPolicy.maxAttachmentBytes {
                attachments.append(EmailOutboundAttachment(filename: prepared.fileName, contentType: prepared.mimeType, data: prepared.data))
            }
        }
    }

    private func attachDocs(_ urls: [URL]) async {
        for url in urls {
            if attachments.count >= appState.emailGlobalPolicy.maxAttachments { break }
            let ok = url.startAccessingSecurityScopedResource()
            defer { if ok { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url), !data.isEmpty,
                  data.count <= appState.emailGlobalPolicy.maxAttachmentBytes else { continue }
            attachments.append(EmailOutboundAttachment(
                filename: url.lastPathComponent,
                contentType: MediaDiskCache.mimeType(forExtension: url.pathExtension),
                data: data
            ))
        }
    }

    private func submitSend() async {
        isSending = true
        sendError = nil
        defer { isSending = false }
        let repEnglish = appState.mockStore.repNamesByAccount.values.first(where: { !$0.isEmpty })
        do {
            let res = try await appState.api.sendCustomerEmail(
                customerId: "__resolve__",
                storeId: selectedStoreId,
                toEmail: toEmail.trimmingCharacters(in: .whitespacesAndNewlines),
                subject: subject.trimmingCharacters(in: .whitespacesAndNewlines),
                text: bodyText.trimmingCharacters(in: .whitespacesAndNewlines),
                threadId: nil,
                resolveByEmail: true,
                agentEnglishName: repEnglish,
                attachments: attachments
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            appState.showToast("新邮件已发送")
            onSent(res.thread?.id)
        } catch {
            sendError = error.localizedDescription
        }
    }
}

// MARK: - 5. Blocked Emails & Blocklist Audit Sheet

struct EmailBlockedSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    enum Tab: Int { case logs, blocklist }

    @State private var tab: Tab = .logs
    @State private var logs: [EmailBlockedLogItem] = []
    @State private var blocklist: [EmailBlocklistItem] = []
    @State private var isLoading = true
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("拦截视图", selection: $tab) {
                    Text("拦截记录 (\(logs.count))").tag(Tab.logs)
                    Text("黑名单 (\(blocklist.count))").tag(Tab.blocklist)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)

                if isLoading && logs.isEmpty && blocklist.isEmpty {
                    Spacer()
                    ProgressView("加载拦截记录…")
                    Spacer()
                } else if let errorText, logs.isEmpty && blocklist.isEmpty {
                    ContentUnavailableView("加载失败", systemImage: "exclamationmark.triangle", description: Text(errorText))
                } else if tab == .logs {
                    if logs.isEmpty {
                        ContentUnavailableView("暂无拦截记录", systemImage: "checkmark.shield", description: Text("系统自动拦截的钓鱼与垃圾邮件会记录在此。"))
                    } else {
                        List(logs) { log in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(log.fromEmail.isEmpty ? "未知发件人" : log.fromEmail)
                                        .font(.subheadline.weight(.semibold))
                                        .lineLimit(1)
                                    Spacer()
                                    Text(CRMTimeFormatter.shortLabel(log.occurredAt))
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                Text(log.subject)
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                                HStack(spacing: 6) {
                                    Text(log.reason.isEmpty ? log.category : log.reason)
                                        .font(.caption2)
                                        .foregroundStyle(WADeskTheme.warningAmber)
                                    if !log.storeDomain.isEmpty {
                                        Text("· \(log.storeDomain)")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        .listStyle(.plain)
                    }
                } else {
                    if blocklist.isEmpty {
                        ContentUnavailableView("黑名单为空", systemImage: "shield", description: Text("标记钓鱼邮件时拉黑的邮箱或域名会出现在这里。"))
                    } else {
                        List(blocklist) { item in
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(item.matchType == "domain" ? "域名" : "邮箱")
                                            .font(.caption2.weight(.bold))
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(WADeskTheme.dangerRed, in: Capsule())
                                        Text(item.matchValue)
                                            .font(.subheadline.weight(.semibold))
                                    }
                                    if !item.reason.isEmpty {
                                        Text(item.reason)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                            }
                            .swipeActions(edge: .trailing) {
                                Button("移出黑名单", role: .destructive) {
                                    Task { await removeEntry(item) }
                                }
                            }
                        }
                        .listStyle(.plain)
                    }
                }
            }
            .navigationTitle("邮件安全拦截")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
            .task { await reload() }
        }
    }

    private func reload() async {
        isLoading = true
        errorText = nil
        defer { isLoading = false }
        do {
            let res = try await appState.api.fetchBlockedEmails(limit: 80)
            logs = res.logs
            blocklist = res.blocklist
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func removeEntry(_ item: EmailBlocklistItem) async {
        do {
            try await appState.api.removeEmailBlocklistEntry(id: item.id)
            blocklist.removeAll { $0.id == item.id }
            appState.showToast("已将 \(item.matchValue) 移出黑名单")
        } catch {
            appState.showToast("移除失败：\(error.localizedDescription)")
        }
    }
}
