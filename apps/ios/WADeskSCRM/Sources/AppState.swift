import Foundation
import Observation
import UIKit
import UserNotifications

@MainActor
@Observable
final class AppState {
    let api: MobileAPIClient
    private let keychain: KeychainStore
    let mockStore = MockWorkspaceStore()

    var isDemoMode: Bool = false
    var session: StoredSession?
    var directChats: [ChatSummary] = []
    var groupChats: [ChatSummary] = []
    var directUnreadCount: Int = 0
    var groupUnreadCount: Int = 0
    var versionInfo: MobileVersionInfo?
    var apnsToken: String?
    var pushRegistered: Bool = false
    var selectedTab: Int = 0
    var pendingDeepLinkChatId: String?
    var activeBanner: InAppPushBanner?
    var isBusy: Bool = false
    var errorMessage: String?

    init(api: MobileAPIClient = MobileAPIClient(), keychain: KeychainStore = KeychainStore()) {
        self.api = api
        self.keychain = keychain
        self.session = keychain.loadSession()

        NotificationCenter.default.addObserver(forName: .waDeskDidReceiveAPNsToken, object: nil, queue: .main) { [weak self] note in
            guard let token = note.userInfo?["token"] as? String else { return }
            Task { @MainActor [weak self] in
                await self?.handleReceivedAPNsToken(token)
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidOpenChatFromPush, object: nil, queue: .main) { [weak self] note in
            guard let chatId = note.userInfo?["chatId"] as? String else { return }
            Task { @MainActor [weak self] in
                self?.openChatFromPush(chatId)
            }
        }
    }

    var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
    }

    func bootstrap() async {
        if ProcessInfo.processInfo.arguments.contains("--demo-mode") {
            enterDemoMode()
            return
        }
        if let session {
            await api.configure(token: session.token, site: session.site)
            await refreshAllChats()
            await requestPushPermissionAndRegister()
        }
        versionInfo = try? await api.checkVersion(currentVersion: appVersion)
    }

    func enterDemoMode() {
        isDemoMode = true
        errorMessage = nil
        session = StoredSession(
            token: "demo_token",
            site: mockStore.snapshotSiteName,
            username: mockStore.snapshotSiteName,
            displayName: mockStore.snapshotDisplayName
        )
        versionInfo = MobileVersionInfo(
            platform: "ios",
            latestVersion: appVersion,
            minSupportedVersion: "0.1.0",
            buildNumber: 1,
            releaseNotes: mockStore.isRealSnapshot ? "真实业务只读快照（\(mockStore.snapshotSiteName)）" : "离线交互验收模式（Mock 真实业务场景）",
            installUrl: "",
            forceUpdate: false,
            updateAvailable: false
        )
        syncFromMockStore()
    }

    func login(username: String, password: String) async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            let res = try await api.login(username: username.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            let stored = StoredSession(token: res.token, site: res.site, username: res.user.username, displayName: res.user.name)
            try keychain.saveSession(stored)
            isDemoMode = false
            self.session = stored
            await refreshAllChats()
            await requestPushPermissionAndRegister()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func logout() async {
        if !isDemoMode {
            await api.logout(deviceToken: apnsToken)
            keychain.clearSession()
        }
        isDemoMode = false
        session = nil
        directChats = []
        groupChats = []
        directUnreadCount = 0
        groupUnreadCount = 0
        pushRegistered = false
        activeBanner = nil
        selectedTab = 0
    }

    func refreshAllChats(search: String = "") async {
        guard session != nil else { return }
        if isDemoMode {
            syncFromMockStore(search: search)
            return
        }
        do {
            async let direct = api.fetchChats(tab: "all", query: search)
            async let groups = api.fetchChats(tab: "groups", query: search)
            let (dRes, gRes) = try await (direct, groups)
            directChats = dRes.chats
            groupChats = gRes.chats
            directUnreadCount = dRes.directUnreadCount
            groupUnreadCount = gRes.groupUnreadCount
            try? await UNUserNotificationCenter.current().setBadgeCount(dRes.directUnreadCount + dRes.groupUnreadCount)
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func syncFromMockStore(search: String = "") {
        directChats = mockStore.listDirect(search: search)
        groupChats = mockStore.listGroups(search: search)
        directUnreadCount = mockStore.directUnreadTotal
        groupUnreadCount = mockStore.groupUnreadTotal
    }

    func togglePin(chatId: String) {
        if isDemoMode {
            mockStore.togglePinned(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    func toggleUnread(chatId: String) {
        if isDemoMode {
            mockStore.toggleUnread(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    func toggleMute(chatId: String) {
        if isDemoMode {
            mockStore.toggleMuted(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    func markChatRead(chatId: String) {
        if isDemoMode {
            mockStore.markRead(chatId: chatId)
            syncFromMockStore()
        }
    }

    func triggerDemoIncomingPush() {
        guard isDemoMode else { return }
        let banner = mockStore.simulateIncomingMessage()
        syncFromMockStore()
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        activeBanner = banner
        Task {
            try? await Task.sleep(for: .seconds(5))
            if activeBanner?.id == banner.id {
                activeBanner = nil
            }
        }
    }

    func openChatFromPush(_ chatId: String) {
        if groupChats.contains(where: { $0.chatId == chatId }) {
            selectedTab = 1
        } else {
            selectedTab = 0
        }
        pendingDeepLinkChatId = chatId
        activeBanner = nil
    }

    func chatById(_ chatId: String) -> ChatSummary? {
        directChats.first(where: { $0.chatId == chatId }) ?? groupChats.first(where: { $0.chatId == chatId })
    }

    func requestPushPermissionAndRegister() async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        if granted {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    private func handleReceivedAPNsToken(_ token: String) async {
        apnsToken = token
        guard session != nil, !isDemoMode else { return }
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        do {
            try await api.registerPush(
                deviceToken: token,
                environment: env,
                deviceName: UIDevice.current.name,
                appVersion: appVersion
            )
            pushRegistered = true
        } catch {
            pushRegistered = false
        }
    }
}
