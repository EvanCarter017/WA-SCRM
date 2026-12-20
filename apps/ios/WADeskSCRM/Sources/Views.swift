import SwiftUI

enum WADeskTheme {
    static let brandTeal = Color(red: 13 / 255, green: 148 / 255, blue: 136 / 255)
    static let chatCanvasLight = Color(red: 242 / 255, green: 245 / 255, blue: 244 / 255)
    static let chatCanvasDark = Color(red: 16 / 255, green: 21 / 255, blue: 23 / 255)
    static let outBubbleLight = Color(red: 217 / 255, green: 245 / 255, blue: 237 / 255)
    static let outBubbleDark = Color(red: 15 / 255, green: 76 / 255, blue: 69 / 255)

    static func tierColor(_ tier: String) -> Color {
        switch tier.uppercased() {
        case "S": return Color(red: 217 / 255, green: 119 / 255, blue: 6 / 255)
        case "A": return brandTeal
        case "B": return .blue
        case "C": return .secondary
        default: return .gray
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
                .zIndex(50)
            }
        }
        .animation(.spring(duration: 0.3), value: appState.activeBanner?.id)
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
                        .fill(WADeskTheme.brandTeal)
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
                                    colors: [Color(red: 16 / 255, green: 185 / 255, blue: 129 / 255), WADeskTheme.brandTeal, Color(red: 37 / 255, green: 99 / 255, blue: 235 / 255)],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                )
                            )
                            .frame(width: 72, height: 72)
                            .shadow(color: WADeskTheme.brandTeal.opacity(0.28), radius: 12, y: 6)
                        Image(systemName: "bubble.left.and.bubble.right.fill")
                            .font(.system(size: 32, weight: .semibold))
                            .foregroundStyle(.white)
                    }
                    Text("WA Desk SCRM")
                        .font(.title2.bold())
                    Text("外贸客服移动端工作台 · v1a")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }

                VStack(spacing: 12) {
                    TextField("员工用户名", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textContentType(.username)
                        .padding(14)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                    SecureField("登录密码", text: $password)
                        .textContentType(.password)
                        .padding(14)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .padding(.top, 8)

                if let err = appState.errorMessage, !err.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.circle.fill")
                        Text(err)
                    }
                    .font(.footnote)
                    .foregroundStyle(.red)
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
                .tint(WADeskTheme.brandTeal)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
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
                        Text(appState.mockStore.isRealSnapshot ? "进入真实业务只读快照（\(appState.mockStore.snapshotSiteName)）" : "进入离线演示模式（Mock 业务数据）")
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                }
                .buttonStyle(.bordered)
                .tint(WADeskTheme.brandTeal)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                Spacer()

                Text("v\(appState.appVersion) · SwiftUI 原生端 v1a")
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
            ChatListView(title: "消息", isGroupTab: false)
                .tabItem { Label("消息", systemImage: "message.fill") }
                .badge(appState.directUnreadCount)
                .tag(0)

            ChatListView(title: "群聊", isGroupTab: true)
                .tabItem { Label("群聊", systemImage: "person.3.fill") }
                .badge(appState.groupUnreadCount)
                .tag(1)

            FollowupsTabView()
                .tabItem { Label("跟进", systemImage: "checklist") }
                .badge(appState.pendingFollowupBadge)
                .tag(2)

            SettingsView()
                .tabItem { Label("我的", systemImage: "person.crop.circle.fill") }
                .tag(3)
        }
        .tint(WADeskTheme.brandTeal)
    }
}

struct SettingsView: View {
    @Environment(AppState.self) private var appState
    @State private var confirmLogout = false

    var body: some View {
        @Bindable var state = appState
        NavigationStack {
            List {
                if let session = appState.session {
                    Section {
                        HStack(spacing: 14) {
                            Circle()
                                .fill(WADeskTheme.brandTeal.opacity(0.16))
                                .frame(width: 54, height: 54)
                                .overlay {
                                    Text(String(session.displayName.prefix(1)).uppercased())
                                        .font(.title2.bold())
                                        .foregroundStyle(WADeskTheme.brandTeal)
                                }
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(session.displayName)
                                        .font(.headline)
                                    Text(appState.isDemoMode ? (appState.mockStore.isRealSnapshot ? "真实快照" : "演示模式") : "线上实时")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(appState.isDemoMode ? WADeskTheme.brandTeal : .green)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background((appState.isDemoMode ? WADeskTheme.brandTeal : Color.green).opacity(0.14), in: Capsule())
                                }
                                Text("账号：\(session.username) · 子站：\(session.site)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section("WhatsApp 号码连接状态") {
                    if appState.waAccounts.isEmpty {
                        Text("暂无已绑定号码")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(appState.waAccounts) { acc in
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(acc.state == "online" ? Color.green : (acc.state == "attention" ? Color.orange : Color.red))
                                    .frame(width: 9, height: 9)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(acc.name.isEmpty ? acc.account : acc.name)
                                        .font(.subheadline.weight(.medium))
                                    Text(acc.phone.isEmpty ? acc.account : acc.phone)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text(acc.state == "online" ? "在线" : (acc.state == "offline" ? "离线" : acc.state))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(acc.state == "online" ? .green : .orange)
                            }
                        }
                    }
                }

                Section("聊单 AI 与翻译偏好") {
                    Toggle("自动显示中文译文", isOn: $state.autoShowTranslations)
                    Toggle("发送前译文核对保护", isOn: $state.sendGuardEnabled)
                    Toggle("静音群聊系统推送", isOn: Binding(
                        get: { appState.muteGroupPush },
                        set: { val in Task { await appState.updateGroupPushMute(val) } }
                    ))
                }

                if appState.isDemoMode {
                    Section("交互验收快捷工具") {
                        Button {
                            appState.triggerDemoIncomingPush()
                        } label: {
                            Label("模拟收到一条新客户消息（含顶部横幅跳转）", systemImage: "bell.badge.fill")
                                .foregroundStyle(WADeskTheme.brandTeal)
                        }
                    }
                }

                Section("推送通道与版本") {
                    LabeledContent("APNs 杀进程推送") {
                        Text(appState.isDemoMode ? "沙盒验收中（协议已就绪）" : (appState.pushRegistered ? "已绑定设备" : "待真机授权"))
                            .foregroundStyle(appState.pushRegistered ? .green : .secondary)
                    }
                    LabeledContent("实时事件通道") {
                        Text(appState.isDemoMode ? "本地沙盒" : (appState.sseConnected ? "SSE 已连接" : "重连中…"))
                            .foregroundStyle(appState.sseConnected ? .green : .secondary)
                    }
                    LabeledContent("客户端版本", value: "v\(appState.appVersion) (v1a)")
                    if let ver = appState.versionInfo {
                        LabeledContent("服务器最新版本", value: "v\(ver.latestVersion)")
                    }
                }

                Section {
                    Button(appState.isDemoMode ? "退出演示模式（切换线上登录）" : "退出登录", role: .destructive) {
                        confirmLogout = true
                    }
                }
            }
            .navigationTitle("我的")
            .confirmationDialog(
                appState.isDemoMode ? "确定退出演示模式并回到登录页？" : "确定退出当前账号并解绑本机推送？",
                isPresented: $confirmLogout,
                titleVisibility: .visible
            ) {
                Button(appState.isDemoMode ? "回到登录页" : "退出登录", role: .destructive) {
                    Task { await appState.logout() }
                }
                Button("取消", role: .cancel) {}
            }
        }
    }
}
