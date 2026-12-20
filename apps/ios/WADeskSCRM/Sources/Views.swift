import SwiftUI

enum WADeskTheme {
    // 1:1 DESIGN.md semantic palette (zero violet chrome)
    static let primaryBlue = Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255)   // #2563EB
    static let waGreen = Color(red: 5 / 255, green: 150 / 255, blue: 105 / 255)      // #059669
    static let warningAmber = Color(red: 217 / 255, green: 119 / 255, blue: 6 / 255) // #D97706
    static let dangerRed = Color(red: 220 / 255, green: 38 / 255, blue: 38 / 255)    // #DC2626

    static let chatCanvasLight = Color(red: 248 / 255, green: 250 / 255, blue: 252 / 255) // #F8FAFC
    static let chatCanvasDark = Color(red: 15 / 255, green: 20 / 255, blue: 25 / 255)
    static let outBubbleLight = Color(red: 236 / 255, green: 253 / 255, blue: 245 / 255)  // #ECFDF5
    static let outBubbleDark = Color(red: 12 / 255, green: 68 / 255, blue: 54 / 255)

    static func tierColor(_ tier: String) -> Color {
        switch tier.uppercased() {
        case "S": return warningAmber
        case "A": return primaryBlue
        case "B": return waGreen
        case "C": return Color(red: 100 / 255, green: 116 / 255, blue: 139 / 255)
        default: return .gray
        }
    }

    static func listColor(_ code: String) -> Color {
        switch code.lowercased() {
        case "crimson": return Color(red: 220 / 255, green: 38 / 255, blue: 38 / 255)
        case "rose": return Color(red: 225 / 255, green: 29 / 255, blue: 72 / 255)
        case "peach": return Color(red: 234 / 255, green: 88 / 255, blue: 12 / 255)
        case "jade": return waGreen
        case "blue": return primaryBlue
        case "purple": return Color(red: 147 / 255, green: 51 / 255, blue: 234 / 255)
        case "indigo": return Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255)
        case "brown": return Color(red: 146 / 255, green: 64 / 255, blue: 14 / 255)
        default: return primaryBlue
        }
    }

    static func formatRelativeTime(_ timestampMs: Int64) -> String {
        guard timestampMs > 0 else { return "" }
        let date = Date(timeIntervalSince1970: Double(timestampMs) / 1000.0)
        let cal = Calendar.current
        let fmt = DateFormatter()
        if cal.isDateInToday(date) {
            fmt.dateFormat = "HH:mm"
            return fmt.string(from: date)
        }
        if cal.isDateInYesterday(date) {
            return "昨天"
        }
        fmt.dateFormat = "MM/dd"
        return fmt.string(from: date)
    }

    static func formatDayDivider(_ timestampMs: Int64) -> String {
        guard timestampMs > 0 else { return "今天" }
        let date = Date(timeIntervalSince1970: Double(timestampMs) / 1000.0)
        let cal = Calendar.current
        if cal.isDateInToday(date) { return "今天" }
        if cal.isDateInYesterday(date) { return "昨天" }
        let fmt = DateFormatter()
        fmt.dateFormat = cal.isDate(date, equalTo: Date(), toGranularity: .year) ? "M月d日" : "yyyy年M月d日"
        return fmt.string(from: date)
    }

    static func formatBubbleTime(_ timestampMs: Int64) -> String {
        guard timestampMs > 0 else { return "" }
        let date = Date(timeIntervalSince1970: Double(timestampMs) / 1000.0)
        let fmt = DateFormatter()
        fmt.dateFormat = "HH:mm"
        return fmt.string(from: date)
    }
}

struct RootView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        ZStack(alignment: .top) {
            Group {
                if appState.session != nil {
                    MainTabView()
                } else {
                    LoginView()
                }
            }

            if let banner = appState.activeBanner {
                InAppPushBannerView(banner: banner) {
                    appState.openChatFromPush(banner.chatId)
                } onDismiss: {
                    withAnimation(.spring(duration: 0.25)) {
                        appState.activeBanner = nil
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .zIndex(60)
            }

            if let toast = appState.toastMessage {
                VStack {
                    Spacer()
                    Text(toast)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(Color.black.opacity(0.84), in: Capsule())
                        .shadow(color: .black.opacity(0.18), radius: 8, y: 3)
                        .padding(.bottom, 86)
                }
                .allowsHitTesting(false)
                .transition(.opacity.combined(with: .scale(scale: 0.96)))
                .zIndex(55)
            }
        }
        .animation(.spring(duration: 0.28), value: appState.activeBanner?.id)
        .animation(.easeInOut(duration: 0.2), value: appState.toastMessage)
    }
}

struct InAppPushBannerView: View {
    let banner: InAppPushBanner
    let onTap: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(WADeskTheme.waGreen)
                        .frame(width: 38, height: 38)
                    Image(systemName: banner.isGroup ? "person.3.fill" : "message.fill")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.white)
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(banner.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer()
                        Text("刚刚")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Text(banner.body)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(.ultraThickMaterial, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(.primary.opacity(0.08), lineWidth: 0.5)
            )
            .shadow(color: .black.opacity(0.14), radius: 14, y: 6)
        }
        .buttonStyle(.plain)
        .gesture(
            DragGesture(minimumDistance: 12).onEnded { val in
                if val.translation.height < -15 { onDismiss() }
            }
        )
    }
}

struct LoginView: View {
    @Environment(AppState.self) private var appState
    @State private var username = ""
    @State private var password = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 22) {
                Spacer(minLength: 28)

                VStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .fill(
                                LinearGradient(
                                    colors: [WADeskTheme.waGreen, WADeskTheme.primaryBlue],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                )
                            )
                            .frame(width: 72, height: 72)
                            .shadow(color: WADeskTheme.primaryBlue.opacity(0.24), radius: 12, y: 6)
                        Image(systemName: "bubble.left.and.bubble.right.fill")
                            .font(.system(size: 32, weight: .semibold))
                            .foregroundStyle(.white)
                    }
                    Text("WA Desk SCRM")
                        .font(.title2.bold())
                    Text("全渠道客户跟进工作台 · 移动端")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }

                VStack(spacing: 12) {
                    TextField("员工用户名", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textContentType(.username)
                        .padding(14)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                    SecureField("登录密码", text: $password)
                        .textContentType(.password)
                        .padding(14)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .padding(.top, 8)

                if let err = appState.errorMessage, !err.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.circle.fill")
                        Text(err)
                    }
                    .font(.footnote)
                    .foregroundStyle(WADeskTheme.dangerRed)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                Button {
                    Task { await appState.login(username: username, password: password) }
                } label: {
                    Group {
                        if appState.isBusy {
                            ProgressView().tint(.white)
                        } else {
                            Text("登录线上工作台")
                                .font(.headline)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                }
                .buttonStyle(.borderedProminent)
                .tint(WADeskTheme.primaryBlue)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .disabled(appState.isBusy || username.trimmingCharacters(in: .whitespaces).isEmpty || password.isEmpty)

                HStack {
                    Rectangle().fill(Color(.separator)).frame(height: 0.5)
                    Text("沙盒验收模式")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Rectangle().fill(Color(.separator)).frame(height: 0.5)
                }
                .padding(.top, 4)

                Button {
                    appState.enterDemoMode()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "sparkles")
                        Text(appState.mockStore.isRealSnapshot ? "进入真实业务只读快照（\(appState.mockStore.snapshotSiteName)）" : "进入离线演示模式")
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                }
                .buttonStyle(.bordered)
                .tint(WADeskTheme.primaryBlue)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                Spacer()

                Text("v\(appState.appVersion) · 桌面同源逻辑 v1b")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .padding(.bottom, 8)
            }
            .padding(.horizontal, 24)
        }
    }
}

struct MainTabView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        @Bindable var state = appState
        TabView(selection: $state.selectedTab) {
            ChatListView(title: "会话", isGroupTab: false)
                .tabItem { Label("会话", systemImage: "message.fill") }
                .badge(appState.directUnreadCount)
                .tag(0)

            ChatListView(title: "群聊", isGroupTab: true)
                .tabItem { Label("群聊", systemImage: "person.3.fill") }
                .badge(appState.groupUnreadCount)
                .tag(1)

            FollowupsTabView()
                .tabItem { Label("跟进", systemImage: "checklist") }
                .badge(appState.followupBadgeCount)
                .tag(2)

            WorkspaceTabView()
                .tabItem { Label("工作台", systemImage: "square.grid.2x2.fill") }
                .tag(3)
        }
        .tint(WADeskTheme.primaryBlue)
    }
}

// MARK: - Tab 4: 独立移动端工作台（信号概览 + 销售工具箱 + 客户中心工具宫格）

struct WorkspaceTabView: View {
    @Environment(AppState.self) private var appState
    @State private var showGroupManager = false
    @State private var showTagManager = false

    private let columns = [
        GridItem(.flexible(), spacing: 12),
        GridItem(.flexible(), spacing: 12),
    ]

    private var signals: (awaitingReply: Int, overdue: Int, recontact: Int) {
        let _ = appState.storeRevision
        return appState.mockStore.dashboardSignals()
    }

    var body: some View {
        let _ = appState.storeRevision
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    // Compact Identity & Status Header
                    if let session = appState.session {
                        NavigationLink {
                            AccountsAndAISettingsView()
                        } label: {
                            HStack(spacing: 12) {
                                Circle()
                                    .fill(WADeskTheme.primaryBlue.opacity(0.14))
                                    .frame(width: 44, height: 44)
                                    .overlay {
                                        Text(String(session.displayName.prefix(1)).uppercased())
                                            .font(.headline.bold())
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                    }
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(session.displayName)
                                            .font(.headline)
                                            .foregroundStyle(.primary)
                                        Text(appState.isDemoMode ? (appState.mockStore.isRealSnapshot ? "真实快照" : "演示模式") : "线上实时")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(appState.isDemoMode ? WADeskTheme.primaryBlue : WADeskTheme.waGreen)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background((appState.isDemoMode ? WADeskTheme.primaryBlue : WADeskTheme.waGreen).opacity(0.12), in: Capsule())
                                    }
                                    Text("子站：\(session.site) · 在线号码 \(appState.waAccounts.filter { $0.state == "online" }.count)/\(appState.waAccounts.count) · 发送保护\(appState.sendGuardEnabled ? "开" : "关")")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .padding(14)
                            .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(Color(.separator).opacity(0.6), lineWidth: 0.5)
                            )
                        }
                        .buttonStyle(.plain)
                    }

                    // Section 1: 1:1 Desktop 3 Engagement Signals (PRODUCT.md #5)
                    VStack(alignment: .leading, spacing: 10) {
                        Text("跟进闭环信号")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 2)

                        HStack(spacing: 10) {
                            signalCard(title: "客户待回复", count: signals.awaitingReply, color: WADeskTheme.warningAmber) {
                                appState.openDirectFilterFromDashboard(.reply)
                            }
                            signalCard(title: "跟进已逾期", count: signals.overdue, color: WADeskTheme.dangerRed) {
                                appState.selectedTab = 2
                            }
                            signalCard(title: "复联待处理", count: signals.recontact, color: WADeskTheme.primaryBlue) {
                                appState.selectedTab = 2
                            }
                        }
                    }

                    // Section 2: 销售工具箱（手机端可直接管理，与 PC 同库同步）
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("销售工具")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text("与 PC 端实时同库同步")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 2)

                        LazyVGrid(columns: columns, spacing: 12) {
                            NavigationLink {
                                ScriptsManagerView()
                            } label: {
                                toolGridCard(
                                    icon: "text.bubble.fill",
                                    color: WADeskTheme.primaryBlue,
                                    title: "话术管理",
                                    subtitle: "公共区 + 个人目录",
                                    badge: "\(appState.mockStore.quickScripts.count) 条"
                                )
                            }
                            .buttonStyle(.plain)

                            NavigationLink {
                                MaterialsManagerView()
                            } label: {
                                toolGridCard(
                                    icon: "photo.stack.fill",
                                    color: WADeskTheme.waGreen,
                                    title: "素材管理",
                                    subtitle: "相册实拍与文件直传",
                                    badge: "\(appState.mockStore.materialAssets.count) 份"
                                )
                            }
                            .buttonStyle(.plain)

                            NavigationLink {
                                PriceListToolView()
                            } label: {
                                toolGridCard(
                                    icon: "dollarsign.square.fill",
                                    color: WADeskTheme.warningAmber,
                                    title: "价格表",
                                    subtitle: "SKU 查价与报价试算",
                                    badge: "\(appState.mockStore.quoteCatalog.count) 款"
                                )
                            }
                            .buttonStyle(.plain)

                            Button {
                                showTagManager = true
                            } label: {
                                toolGridCard(
                                    icon: "tag.fill",
                                    color: Color(red: 225 / 255, green: 29 / 255, blue: 72 / 255),
                                    title: "标签管理",
                                    subtitle: "团队标准与个人标签",
                                    badge: "\(appState.mockStore.tagDefs.count) 个"
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    // Section 3: 客户中心与系统工具
                    VStack(alignment: .leading, spacing: 10) {
                        Text("客户中心与配置")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 2)

                        LazyVGrid(columns: columns, spacing: 12) {
                            NavigationLink {
                                CustomersDirectoryView()
                            } label: {
                                toolGridCard(
                                    icon: "person.2.fill",
                                    color: WADeskTheme.primaryBlue,
                                    title: "客户列表",
                                    subtitle: "等级/状态/360°档案",
                                    badge: "\(appState.mockStore.allDirectUnfiltered().count) 位"
                                )
                            }
                            .buttonStyle(.plain)

                            Button {
                                showGroupManager = true
                            } label: {
                                toolGridCard(
                                    icon: "square.stack.3d.up.fill",
                                    color: Color(red: 234 / 255, green: 88 / 255, blue: 12 / 255),
                                    title: "客户分组",
                                    subtitle: "自定义颜色分组筛选",
                                    badge: "\(appState.mockStore.chatGroups.count) 组"
                                )
                            }
                            .buttonStyle(.plain)

                            NavigationLink {
                                ArchivedRecordsListView()
                            } label: {
                                toolGridCard(
                                    icon: "tray.full.fill",
                                    color: .secondary,
                                    title: "聊天记录",
                                    subtitle: "已移入复盘会话快照",
                                    badge: "\(appState.mockStore.archivedRecords.count) 条"
                                )
                            }
                            .buttonStyle(.plain)

                            NavigationLink {
                                AccountsAndAISettingsView()
                            } label: {
                                toolGridCard(
                                    icon: "cpu.fill",
                                    color: WADeskTheme.waGreen,
                                    title: "号码与 AI",
                                    subtitle: "英文名 / 人设 / 推送",
                                    badge: "\(appState.waAccounts.count) 号"
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    // Quick Sandbox Simulation Card (only in demo/snapshot mode)
                    if appState.isDemoMode {
                        Button {
                            appState.triggerDemoIncomingPush()
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "bell.badge.fill")
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("模拟客户新消息 / 复联回流推送")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    Text("测试 App 内顶部横幅弹出与点击直达客户对话")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "play.circle.fill")
                                    .font(.title3)
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                            }
                            .padding(14)
                            .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(WADeskTheme.primaryBlue.opacity(0.28), lineWidth: 0.8)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle("工作台")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        AccountsAndAISettingsView()
                    } label: {
                        Image(systemName: "gearshape")
                            .foregroundStyle(.primary)
                    }
                    .accessibilityLabel("号码与 AI 设置")
                }
            }
            .sheet(isPresented: $showTagManager) {
                TagFilterAndManageSheet(selectedTagId: nil) { tid in
                    showTagManager = false
                    if let tid {
                        appState.openDirectFilterFromDashboard(.tag(tid))
                    }
                }
            }
            .sheet(isPresented: $showGroupManager) {
                AssignCustomerGroupsSheet(chatIds: [], isManageOnly: true)
            }
        }
    }

    private func toolGridCard(icon: String, color: Color, title: String, subtitle: String, badge: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(color.opacity(0.14))
                        .frame(width: 38, height: 38)
                    Image(systemName: icon)
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(color)
                }
                Spacer()
                Text(badge)
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color(.secondarySystemBackground), in: Capsule())
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.primary)
                Text(subtitle)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color(.separator).opacity(0.55), lineWidth: 0.5)
        )
    }

    private func signalCard(title: String, count: Int, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(count)")
                    .font(.title2.bold().monospacedDigit())
                    .foregroundStyle(count > 0 ? color : .primary)
                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(count > 0 ? color.opacity(0.35) : Color(.separator).opacity(0.6), lineWidth: 0.8)
            )
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Customer Directory View (1:1 Desktop 客户列表)

struct CustomersDirectoryView: View {
    @Environment(AppState.self) private var appState
    @State private var search = ""
    @State private var tierFilter = "ALL"
    @State private var statusFilter = "ALL"
    @State private var selectedProfileChat: ChatSummary?

    private var filtered: [ChatSummary] {
        let _ = appState.storeRevision
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appState.mockStore.allDirectUnfiltered().filter { c in
            let tierOk = tierFilter == "ALL" || (c.tier.isEmpty ? "D" : c.tier) == tierFilter
            let statusOk = statusFilter == "ALL" || c.status == statusFilter
            let qOk = q.isEmpty || c.name.lowercased().contains(q) || c.phone.lowercased().contains(q) || c.source.lowercased().contains(q)
            return tierOk && statusOk && qOk
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach(["ALL", "S", "A", "B", "C", "D"], id: \.self) { t in
                        Button {
                            tierFilter = t
                        } label: {
                            Text(t == "ALL" ? "全部等级" : "\(t) 级")
                                .font(.caption.weight(tierFilter == t ? .semibold : .medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(tierFilter == t ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                                .foregroundStyle(tierFilter == t ? .white : .primary)
                        }
                        .buttonStyle(.plain)
                    }
                    Divider().frame(height: 18)
                    ForEach([("ALL", "全部状态"), ("converted", "已成交"), ("abandoned", "弃单"), ("organic", "自然线索")], id: \.0) { code, label in
                        Button {
                            statusFilter = code
                        } label: {
                            Text(label)
                                .font(.caption.weight(statusFilter == code ? .semibold : .medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(statusFilter == code ? WADeskTheme.waGreen : Color(.secondarySystemBackground), in: Capsule())
                                .foregroundStyle(statusFilter == code ? .white : .primary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
            }
            Divider().opacity(0.45)

            List(filtered) { customer in
                let h = appState.mockStore.health(for: customer)
                HStack(spacing: 10) {
                    Button {
                        selectedProfileChat = customer
                    } label: {
                        HStack(spacing: 10) {
                            ChatAvatarView(chat: customer, size: 42)
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 5) {
                                    Text(customer.name).font(.subheadline.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
                                    let t = customer.tier.isEmpty ? "D" : customer.tier
                                    Text(t)
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(WADeskTheme.tierColor(t))
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(WADeskTheme.tierColor(t).opacity(0.14), in: RoundedRectangle(cornerRadius: 4))
                                    if let p = h.primary {
                                        Text(p.label)
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(WADeskTheme.primaryBlue)
                                    }
                                }
                                Text("\(customer.phone) · \(customer.source)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Button {
                        appState.openChatFromPush(customer.chatId)
                    } label: {
                        Image(systemName: "message.fill")
                            .font(.subheadline)
                            .foregroundStyle(WADeskTheme.waGreen)
                            .padding(8)
                            .background(WADeskTheme.waGreen.opacity(0.12), in: Circle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .listStyle(.plain)
        }
        .navigationTitle("客户列表 (\(filtered.count))")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "搜索客户姓名、手机号或来源")
        .sheet(item: $selectedProfileChat) { chat in
            CustomerCardSheet(chat: chat)
        }
    }
}

struct ArchivedRecordsListView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        let records = appState.mockStore.archivedRecords
        Group {
            if records.isEmpty {
                ContentUnavailableView(
                    "暂无已移入的聊天记录",
                    systemImage: "tray",
                    description: Text("在私聊右上角菜单点「移入聊天记录」并填写原因，即可将当时的会话快照保存至此用于复盘。")
                )
            } else {
                List(records) { rec in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(rec.customerName).font(.subheadline.weight(.semibold))
                            Spacer()
                            Text("\(rec.messageCount) 条消息")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        Text("移入原因：\(rec.reason)")
                            .font(.caption)
                            .foregroundStyle(.primary)
                        Text("操作人：\(rec.by) · \(DesktopDateHelper.shortDueLabel(rec.archivedAt))")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 3)
                }
            }
        }
        .navigationTitle("聊天记录快照")
        .navigationBarTitleDisplayMode(.inline)
    }
}
