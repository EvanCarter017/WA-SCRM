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

    // WhatsApp Business iOS authentic receipt tick colors
    static let waReadBlueLight = Color(red: 52 / 255, green: 183 / 255, blue: 241 / 255) // #34B7F1
    static let waReadBlueDark = Color(red: 83 / 255, green: 189 / 255, blue: 235 / 255)  // #53BDEB
    static let waTickGrayLight = Color(red: 134 / 255, green: 150 / 255, blue: 160 / 255) // #8696A0
    static let waTickGrayDark = Color(red: 154 / 255, green: 166 / 255, blue: 178 / 255)  // #9AA6B2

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

// MARK: - WhatsApp Business iOS Authentic Receipt Ticks (clock / ✓ / ✓✓ gray / ✓✓ blue / failed)

public enum WhatsAppReceiptState: Equatable, Sendable {
    case pending
    case sent
    case delivered
    case read
    case failed
    case hidden

    public init(rawStatus: String) {
        switch rawStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "pending", "sending", "queued", "clock":
            self = .pending
        case "delivered":
            self = .delivered
        case "read", "played":
            self = .read
        case "failed", "error":
            self = .failed
        case "revoked":
            self = .hidden
        default:
            self = .sent
        }
    }

    public var accessibilityLabel: String {
        switch self {
        case .pending: return "发送中"
        case .sent: return "已发送"
        case .delivered: return "已送达"
        case .read: return "已读"
        case .failed: return "发送失败"
        case .hidden: return ""
        }
    }
}

/// Crisp WhatsApp single check tick (`✓`)
public struct WhatsAppSingleTickShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        p.move(to: CGPoint(x: rect.minX + w * 0.14, y: rect.minY + h * 0.54))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.39, y: rect.minY + h * 0.82))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.88, y: rect.minY + h * 0.20))
        return p
    }
}

/// Authentic WhatsApp overlapping double check ticks (`✓✓` — parallel up-strokes with crisp tucked gap)
public struct WhatsAppDoubleTickShape: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        // First (left) checkmark
        p.move(to: CGPoint(x: rect.minX + w * 0.06, y: rect.minY + h * 0.55))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.28, y: rect.minY + h * 0.82))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.64, y: rect.minY + h * 0.18))
        // Second (right) tucked checkmark (parallel up-stroke, clean gap)
        p.move(to: CGPoint(x: rect.minX + w * 0.45, y: rect.minY + h * 0.71))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.55, y: rect.minY + h * 0.82))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.92, y: rect.minY + h * 0.18))
        return p
    }
}

struct WhatsAppReceiptTickView: View {
    let status: String
    var compact: Bool = false

    @Environment(\.colorScheme) private var colorScheme

    private var state: WhatsAppReceiptState { WhatsAppReceiptState(rawStatus: status) }

    private var tickGray: Color {
        colorScheme == .dark ? WADeskTheme.waTickGrayDark : WADeskTheme.waTickGrayLight
    }

    private var readBlue: Color {
        colorScheme == .dark ? WADeskTheme.waReadBlueDark : WADeskTheme.waReadBlueLight
    }

    var body: some View {
        let lineW: CGFloat = compact ? 1.35 : 1.45
        let style = StrokeStyle(lineWidth: lineW, lineCap: .round, lineJoin: .round)

        Group {
            switch state {
            case .pending:
                Image(systemName: "clock")
                    .font(.system(size: compact ? 10.5 : 10, weight: .medium))
                    .foregroundStyle(tickGray)
            case .sent:
                WhatsAppSingleTickShape()
                    .stroke(tickGray, style: style)
                    .frame(width: compact ? 11.5 : 12, height: compact ? 9.5 : 10)
            case .delivered:
                WhatsAppDoubleTickShape()
                    .stroke(tickGray, style: style)
                    .frame(width: compact ? 15 : 16, height: compact ? 9.5 : 10)
            case .read:
                WhatsAppDoubleTickShape()
                    .stroke(readBlue, style: style)
                    .frame(width: compact ? 15 : 16, height: compact ? 9.5 : 10)
            case .failed:
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: compact ? 11.5 : 11))
                    .foregroundStyle(WADeskTheme.dangerRed)
            case .hidden:
                EmptyView()
            }
        }
        .accessibilityLabel(state.accessibilityLabel)
    }
}

struct RootView: View {
    @Environment(AppState.self) private var appState
    @State private var showSplash = true
    @State private var contentSettled = false

    var body: some View {
        ZStack(alignment: .top) {
            Group {
                if appState.session != nil {
                    MainTabView()
                } else {
                    LoginView()
                }
            }
            .scaleEffect(showSplash && !contentSettled ? 0.972 : 1.0)
            .animation(.easeOut(duration: 0.28), value: contentSettled)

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

            if !showSplash && appState.activeBanner == nil && appState.shouldShowOptionalUpdateBanner,
               let vInfo = appState.versionInfo {
                OptionalUpdateBannerView(
                    info: vInfo,
                    currentBuild: appState.appBuildNumber,
                    onUpdate: { appState.openAppUpdateDestination() },
                    onDismiss: {
                        withAnimation(.easeOut(duration: 0.2)) {
                            appState.dismissOptionalUpdateBanner()
                        }
                    }
                )
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .zIndex(58)
            }

            if showSplash {
                SplashLaunchView(
                    onBeginDismiss: {
                        contentSettled = true
                    },
                    onFinish: {
                        showSplash = false
                    }
                )
                .transition(.opacity)
                .zIndex(100)
            }

            if appState.shouldShowForceUpdateOverlay, let vInfo = appState.versionInfo {
                ForceUpdateOverlayView(
                    info: vInfo,
                    currentVersion: appState.appVersion,
                    currentBuild: appState.appBuildNumber,
                    isChecking: appState.isCheckingVersion,
                    onUpdateNow: { appState.openAppUpdateDestination() },
                    onRecheck: { Task { await appState.refreshVersionStatus(force: true) } }
                )
                .transition(.opacity)
                .zIndex(200)
            }
        }
        .onAppear {
            if SplashLaunchPolicy.shouldSkipImmediately(hasPendingPushDeepLink: appState.hasPendingPushDeepLink) {
                contentSettled = true
                showSplash = false
            }
        }
        .onChange(of: appState.hasPendingPushDeepLink) { _, hasDeepLink in
            if showSplash && SplashLaunchPolicy.shouldSkipImmediately(hasPendingPushDeepLink: hasDeepLink) {
                contentSettled = true
                withAnimation(.easeOut(duration: 0.14)) {
                    showSplash = false
                }
            }
        }
        .animation(.spring(duration: 0.28), value: appState.activeBanner?.id)
        .animation(.easeInOut(duration: 0.2), value: appState.toastMessage)
        .animation(.easeInOut(duration: 0.22), value: appState.shouldShowForceUpdateOverlay)
    }
}

struct OptionalUpdateBannerView: View {
    let info: MobileVersionInfo
    let currentBuild: Int
    let onUpdate: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(WADeskTheme.primaryBlue.opacity(0.14))
                    .frame(width: 34, height: 34)
                Image(systemName: "arrow.down.circle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(WADeskTheme.primaryBlue)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("发现新版本 v\(info.latestVersion) (Build \(info.buildNumber))")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.primary)
                let windowHint = info.forceWindowLabel.isEmpty ? "11:00–13:00" : info.forceWindowLabel
                Text(info.forceUpdatePending
                     ? "当前为 Build \(currentBuild) · 夜间闲时自动更新，或 \(windowHint) 强制更新"
                     : "当前为 Build \(currentBuild) · 点击立即前往 TestFlight 更新")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 4)
            Button("更新", action: onUpdate)
                .font(.caption.weight(.bold))
                .foregroundStyle(.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(WADeskTheme.primaryBlue, in: Capsule())
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.secondary)
                    .padding(6)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("稍后提醒")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(.ultraThickMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(.primary.opacity(0.08), lineWidth: 0.5)
        )
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
    }
}

struct ForceUpdateOverlayView: View {
    let info: MobileVersionInfo
    let currentVersion: String
    let currentBuild: Int
    let isChecking: Bool
    let onUpdateNow: () -> Void
    let onRecheck: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            (colorScheme == .dark ? Color(red: 9 / 255, green: 13 / 255, blue: 20 / 255) : Color(red: 248 / 255, green: 250 / 255, blue: 252 / 255))
                .ignoresSafeArea()

            VStack(spacing: 22) {
                Spacer()

                ZStack {
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [WADeskTheme.waGreen, WADeskTheme.primaryBlue],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 82, height: 82)
                        .shadow(color: WADeskTheme.primaryBlue.opacity(0.28), radius: 16, y: 8)
                    Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                        .font(.system(size: 38, weight: .semibold))
                        .foregroundStyle(.white)
                }

                VStack(spacing: 8) {
                    Text("请更新至最新版本")
                        .font(.title2.bold())
                    Text("WA Desk v\(info.latestVersion) (Build \(info.buildNumber))")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(WADeskTheme.primaryBlue)

                    HStack(spacing: 8) {
                        Text("当前 v\(currentVersion) · Build \(currentBuild)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                        Image(systemName: "arrow.right")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        Text("最新 Build \(info.buildNumber)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(WADeskTheme.waGreen)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Color(.secondarySystemBackground), in: Capsule())
                }

                VStack(alignment: .leading, spacing: 8) {
                    if !info.forceWindowLabel.isEmpty {
                        Label("每日维护强更时段：\(info.forceWindowLabel)（北京时间）", systemImage: "clock.badge.checkmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(WADeskTheme.warningAmber)
                    } else {
                        Label("新版本已在 TestFlight 就绪，请更新后继续使用", systemImage: "sparkles")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(WADeskTheme.primaryBlue)
                    }

                    if !info.releaseNotes.isEmpty {
                        Text(info.releaseNotes)
                            .font(.footnote)
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("本次构建包含稳定性、同步与体验优化。为保证业务数据与消息收发正常，请前往 TestFlight 完成升级后继续使用。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))

                VStack(spacing: 12) {
                    Button(action: onUpdateNow) {
                        HStack(spacing: 8) {
                            Image(systemName: "arrow.down.app.fill")
                            Text("立即前往 TestFlight 更新")
                                .font(.headline)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(WADeskTheme.primaryBlue)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                    Button(action: onRecheck) {
                        HStack(spacing: 6) {
                            if isChecking {
                                ProgressView().controlSize(.small)
                            }
                            Text(isChecking ? "正在检测版本…" : "已完成更新？重新检测")
                                .font(.subheadline.weight(.medium))
                        }
                    }
                    .foregroundStyle(.secondary)
                    .disabled(isChecking)
                }

                Spacer()

                Label("提示：在 TestFlight 内打开「自动更新」，即可在夜间闲时自动完成静默升级", systemImage: "moon.stars.fill")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, 12)
            }
            .padding(.horizontal, 26)
        }
        .interactiveDismissDisabled(true)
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

                Spacer()

                Text("v\(appState.appVersion) · WA Desk SCRM")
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

    private var emailBadgeCount: Int {
        appState.emailCounts.awaiting > 0 ? appState.emailCounts.awaiting : appState.emailCounts.unread
    }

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

            EmailsTabView()
                .tabItem { Label("邮件", systemImage: "envelope.fill") }
                .badge(emailBadgeCount)
                .tag(2)

            FollowupsTabView()
                .tabItem { Label("跟进", systemImage: "checklist") }
                .badge(appState.followupBadgeCount)
                .tag(3)

            WorkspaceTabView()
                .tabItem { Label("工作台", systemImage: "square.grid.2x2.fill") }
                .badge(appState.crmNotifPendingCount)
                .tag(4)
        }
        .tint(WADeskTheme.primaryBlue)
    }
}

// MARK: - Tab 4: 独立移动端工作台（信号概览 + 销售工具箱 + 客户中心工具宫格）

struct WorkspaceTabView: View {
    @Environment(AppState.self) private var appState
    @State private var showGroupManager = false
    @State private var showTagManager = false
    @State private var showNotificationsCenter = false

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
                                        Text("线上实时")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(WADeskTheme.waGreen)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(WADeskTheme.waGreen.opacity(0.12), in: Capsule())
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
                            signalCard(title: "V2 自动待办", count: appState.crmTodosActive.count, color: WADeskTheme.dangerRed) {
                                appState.selectedTab = 3
                            }
                            signalCard(title: "复联待处理", count: signals.recontact, color: WADeskTheme.primaryBlue) {
                                appState.selectedTab = 3
                            }
                        }
                    }

                    // Section 1.5: System Notifications Center Banner (Logistics / Emails / Tier Upgrades / Activity)
                    NavigationLink {
                        SystemNotificationsView()
                    } label: {
                        HStack(spacing: 12) {
                            ZStack(alignment: .topTrailing) {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .fill((appState.crmNotifPendingCount > 0 ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue).opacity(0.14))
                                    .frame(width: 42, height: 42)
                                    .overlay {
                                        Image(systemName: appState.crmNotifPendingCount > 0 ? "bell.badge.fill" : "bell.fill")
                                            .font(.system(size: 18, weight: .semibold))
                                            .foregroundStyle(appState.crmNotifPendingCount > 0 ? WADeskTheme.dangerRed : WADeskTheme.primaryBlue)
                                    }
                            }
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text("系统通知")
                                        .font(.subheadline.weight(.bold))
                                        .foregroundStyle(.primary)
                                    if appState.crmNotifPendingCount > 0 {
                                        Text("\(appState.crmNotifPendingCount) 条未读")
                                            .font(.caption2.weight(.bold).monospacedDigit())
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(WADeskTheme.dangerRed, in: Capsule())
                                    }
                                }
                                Text(appState.crmNotificationsPending.first?.title ?? "物流异常、邮件来信、客户等级升级与活跃提醒")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(13)
                        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(
                                    appState.crmNotifPendingCount > 0 ? WADeskTheme.dangerRed.opacity(0.35) : Color(.separator).opacity(0.6),
                                    lineWidth: appState.crmNotifPendingCount > 0 ? 1 : 0.5
                                )
                        )
                    }
                    .buttonStyle(.plain)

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
                                    badge: "\(appState.mockStore.catalogSnapshot.items.count) 款"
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
                                let totalRoster = appState.crmCustomers.isEmpty
                                    ? appState.mockStore.allDirectUnfiltered().count
                                    : appState.crmCustomers.count
                                toolGridCard(
                                    icon: "person.2.fill",
                                    color: WADeskTheme.primaryBlue,
                                    title: "客户列表",
                                    subtitle: "全渠道客户 / 360° 档案",
                                    badge: "\(totalRoster) 位"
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
            .navigationDestination(isPresented: $showNotificationsCenter) {
                SystemNotificationsView()
            }
            .onAppear {
                if appState.pendingOpenNotificationsCenter {
                    appState.pendingOpenNotificationsCenter = false
                    showNotificationsCenter = true
                }
            }
            .onChange(of: appState.pendingOpenNotificationsCenter) { _, pending in
                if pending {
                    appState.pendingOpenNotificationsCenter = false
                    showNotificationsCenter = true
                }
            }
            .task {
                await appState.refreshNotifications(status: "pending", silent: true)
                if appState.crmCustomers.isEmpty {
                    await appState.refreshCRMCustomers(silent: true)
                }
                if appState.crmTodosActive.isEmpty {
                    await appState.refreshCRMTodos(status: "active", silent: true)
                }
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

// MARK: - Customer Directory View (1:1 V2 CRM Hub /api/crm/customers — Full Roster incl. Email-Only Leads)

struct CustomersDirectoryView: View {
    @Environment(AppState.self) private var appState
    @State private var search = ""
    @State private var tierFilter = "ALL"
    @State private var statusFilter = "ALL" // ALL | converted | abandoned | exception | email_only | todos
    @State private var selectedCustomer: CRMCustomerListItem?
    @FocusState private var searchFocused: Bool

    private var filtered: [CRMCustomerListItem] {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let qDigits = q.filter(\.isNumber)
        return appState.crmCustomers.filter { c in
            let tierVal = c.tier.isEmpty ? "D" : c.tier.uppercased()
            let tierOk = tierFilter == "ALL" || tierVal == tierFilter
            let statusOk: Bool
            switch statusFilter {
            case "converted": statusOk = c.paidCount > 0 || c.customerStatus == "converted"
            case "abandoned": statusOk = c.activeAbandonedCount > 0 || c.customerStatus == "abandoned"
            case "exception": statusOk = c.hasLogisticsException
            case "email_only": statusOk = c.isEmailOnly || !c.hasWhatsApp
            case "todos": statusOk = c.activeTodoCount > 0
            default: statusOk = true
            }
            if !tierOk || !statusOk { return false }
            guard !q.isEmpty else { return true }
            if c.displayName.lowercased().contains(q) { return true }
            if c.primaryPhone.lowercased().contains(q) { return true }
            if qDigits.count >= 4 && c.primaryPhone.filter(\.isNumber).contains(qDigits) { return true }
            if c.primaryEmail.lowercased().contains(q) { return true }
            if c.latestOrderNumber.lowercased().contains(q) { return true }
            if c.notes.lowercased().contains(q) { return true }
            if c.mediaBuyerLabel.lowercased().contains(q) { return true }
            if c.tags.contains(where: { $0.lowercased().contains(q) }) { return true }
            if c.storeDomains.contains(where: { $0.lowercased().contains(q) }) { return true }
            return false
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Always-visible instant search bar
            HStack(spacing: 8) {
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    TextField("搜索客户姓名、手机号、邮箱、订单号或标签", text: $search)
                        .font(.subheadline)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .focused($searchFocused)
                    if !search.isEmpty {
                        Button {
                            search = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 11, style: .continuous))

                if searchFocused {
                    Button("取消") {
                        search = ""
                        searchFocused = false
                    }
                    .font(.subheadline)
                    .foregroundStyle(WADeskTheme.primaryBlue)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 8)
            .padding(.bottom, 4)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach(["ALL", "S", "A", "B", "C", "D"], id: \.self) { t in
                        Button {
                            tierFilter = t
                        } label: {
                            HStack(spacing: 4) {
                                if t != "ALL" {
                                    CustomerRankBadgeView(tier: t, size: .xs)
                                }
                                Text(t == "ALL" ? "全部等级" : "级")
                                    .font(.caption.weight(tierFilter == t ? .semibold : .medium))
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(tierFilter == t ? WADeskTheme.primaryBlue : Color(.secondarySystemBackground), in: Capsule())
                            .foregroundStyle(tierFilter == t ? .white : .primary)
                        }
                        .buttonStyle(.plain)
                    }
                    Divider().frame(height: 18)
                    ForEach([
                        ("ALL", "全部客户"),
                        ("converted", "已成交"),
                        ("abandoned", "弃单"),
                        ("exception", "物流异常"),
                        ("email_only", "纯邮件线索"),
                        ("todos", "有待办"),
                    ], id: \.0) { code, label in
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

            if appState.crmCustomersLoading && appState.crmCustomers.isEmpty {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("正在同步 V2 全渠道客户列表…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filtered.isEmpty {
                ContentUnavailableView {
                    Label(search.isEmpty ? "当前筛选下暂无客户" : "未找到匹配客户", systemImage: "person.crop.circle.badge.questionmark")
                } description: {
                    Text(search.isEmpty ? "调整等级或状态筛选后再试，或下拉刷新全量客户库。" : "支持按姓名、手机号（含尾号）、邮箱、订单号、标签或站点搜索。")
                } actions: {
                    if !search.isEmpty || tierFilter != "ALL" || statusFilter != "ALL" {
                        Button("清空搜索与筛选") {
                            search = ""
                            tierFilter = "ALL"
                            statusFilter = "ALL"
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.primaryBlue)
                    } else {
                        Button("重新加载") {
                            Task { await appState.refreshCRMCustomers(silent: false) }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(WADeskTheme.primaryBlue)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(filtered) { customer in
                    directoryCustomerRow(customer)
                }
                .listStyle(.plain)
                .scrollDismissesKeyboard(.interactively)
                .refreshable {
                    await appState.refreshCRMCustomers(silent: false)
                }
            }
        }
        .navigationTitle("客户列表 (\(filtered.count)/\(appState.crmCustomers.count))")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await appState.refreshCRMCustomers(silent: false) }
                } label: {
                    if appState.crmCustomersLoading {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline)
                    }
                }
            }
        }
        .task {
            if appState.crmCustomers.isEmpty {
                await appState.refreshCRMCustomers(silent: false)
            } else {
                await appState.refreshCRMCustomers(silent: true)
            }
        }
        .sheet(item: $selectedCustomer) { item in
            CustomerCardSheet(crmCustomerId: item.id, initialListItem: item)
        }
    }

    private func directoryCustomerRow(_ customer: CRMCustomerListItem) -> some View {
        let linkedChat = appState.findChatForCRMCustomer(
            customerId: customer.id,
            waChat: customer.waAvatarChat,
            phone: customer.primaryPhone
        )
        return HStack(spacing: 10) {
            Button {
                selectedCustomer = customer
            } label: {
                HStack(alignment: .top, spacing: 10) {
                    if let chat = linkedChat {
                        ChatAvatarView(chat: chat, size: 42)
                    } else {
                        Circle()
                            .fill((customer.isEmailOnly ? WADeskTheme.primaryBlue : WADeskTheme.waGreen).opacity(0.14))
                            .frame(width: 42, height: 42)
                            .overlay {
                                Text(String(customer.displayName.prefix(1)).uppercased())
                                    .font(.subheadline.bold())
                                    .foregroundStyle(customer.isEmailOnly ? WADeskTheme.primaryBlue : WADeskTheme.waGreen)
                            }
                    }

                    VStack(alignment: .leading, spacing: 3) {
                        // Line 1: Name + Tier + Channel/Todo pills
                        HStack(spacing: 5) {
                            Text(customer.displayName)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            CustomerRankBadgeView(tier: customer.tier.isEmpty ? "D" : customer.tier, size: .xs)
                            if customer.isEmailOnly || !customer.hasWhatsApp {
                                Text("纯邮件")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(WADeskTheme.primaryBlue)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(WADeskTheme.primaryBlue.opacity(0.12), in: Capsule())
                            }
                            if customer.activeTodoCount > 0 {
                                Text("待办 \(customer.activeTodoCount)")
                                    .font(.system(size: 9, weight: .bold).monospacedDigit())
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(WADeskTheme.dangerRed, in: Capsule())
                            }
                        }

                        // Line 2: Orders / Spend / Latest order number / Exception badge
                        if customer.paidCount > 0 || !customer.latestOrderNumber.isEmpty || !customer.badges.isEmpty {
                            HStack(spacing: 5) {
                                if customer.paidCount > 0 {
                                    Text("成交 \(customer.paidCount) 单 · $\(customer.totalSpent)")
                                        .font(.caption2.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(WADeskTheme.waGreen)
                                }
                                if !customer.latestOrderNumber.isEmpty {
                                    Text(customer.latestOrderNumber)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                ForEach(customer.badges.prefix(2), id: \.self) { b in
                                    Text(b.text)
                                        .font(.system(size: 9, weight: .bold))
                                        .foregroundStyle(b.kind == "exception" ? WADeskTheme.dangerRed : WADeskTheme.warningAmber)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background((b.kind == "exception" ? WADeskTheme.dangerRed : WADeskTheme.warningAmber).opacity(0.14), in: Capsule())
                                }
                            }
                        }

                        // Line 3: Contact + Media Buyer + Initiation
                        let subParts = [
                            customer.primaryPhone,
                            customer.primaryEmail,
                            customer.mediaBuyerLabel,
                            customer.initiation?.shortLabel ?? "",
                        ].filter { !$0.isEmpty }
                        if !subParts.isEmpty {
                            Text(subParts.joined(separator: " · "))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }

                        // Line 4: Tags (up to 3)
                        if !customer.tags.isEmpty {
                            HStack(spacing: 4) {
                                ForEach(customer.tags.prefix(3), id: \.self) { tag in
                                    Text(tag)
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(WADeskTheme.primaryBlue)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(WADeskTheme.primaryBlue.opacity(0.1), in: Capsule())
                                }
                                if customer.tags.count > 3 {
                                    Text("+\(customer.tags.count - 3)")
                                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
            .buttonStyle(.plain)

            Spacer(minLength: 4)

            if let chat = linkedChat {
                Button {
                    appState.openChatFromPush(chat.chatId, site: chat.site)
                } label: {
                    Image(systemName: "message.fill")
                        .font(.subheadline)
                        .foregroundStyle(WADeskTheme.waGreen)
                        .padding(8)
                        .background(WADeskTheme.waGreen.opacity(0.12), in: Circle())
                }
                .buttonStyle(.plain)
            } else if !customer.primaryEmail.isEmpty {
                Button {
                    _ = appState.openEmailForCRMCustomer(customerId: customer.id, email: customer.primaryEmail)
                } label: {
                    Image(systemName: "envelope.fill")
                        .font(.subheadline)
                        .foregroundStyle(WADeskTheme.primaryBlue)
                        .padding(8)
                        .background(WADeskTheme.primaryBlue.opacity(0.12), in: Circle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, 2)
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
