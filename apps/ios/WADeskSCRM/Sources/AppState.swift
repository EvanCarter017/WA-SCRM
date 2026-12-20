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
    var followupItems: [FollowupOverviewItem] = []
    var waAccounts: [WAAccountStatus] = []
    var versionInfo: MobileVersionInfo?
    var apnsToken: String?
    var pushRegistered: Bool = false
    var sseConnected: Bool = false
    var lastEventSeq: Int = 0

    // User preferences
    var autoShowTranslations: Bool = true
    var muteGroupPush: Bool = false
    var sendGuardEnabled: Bool = true

    // Navigation & overlays
    var selectedTab: Int = 0
    var pendingDeepLinkChatId: String?
    var activeBanner: InAppPushBanner?
    var isBusy: Bool = false
    var errorMessage: String?

    private var sseTask: Task<Void, Never>?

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

    var pendingFollowupBadge: Int {
        followupItems.filter { !$0.task.done }.count
    }

    func bootstrap() async {
        if ProcessInfo.processInfo.arguments.contains("--demo-mode") || (session == nil && mockStore.isRealSnapshot) {
            enterDemoMode()
            return
        }
        if let session {
            await api.configure(token: session.token, site: session.site)
            await refreshAllChats()
            await refreshWAStatus()
            await requestPushPermissionAndRegister()
            startLiveSSE()
        }
        versionInfo = try? await api.checkVersion(currentVersion: appVersion)
    }

    func enterDemoMode() {
        stopLiveSSE()
        isDemoMode = true
        errorMessage = nil
        session = StoredSession(
            token: "demo_token",
            site: mockStore.snapshotSiteName,
            username: mockStore.snapshotSiteName,
            displayName: mockStore.snapshotDisplayName
        )
        waAccounts = mockStore.waAccounts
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
            await refreshWAStatus()
            await requestPushPermissionAndRegister()
            startLiveSSE()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func logout() async {
        stopLiveSSE()
        if !isDemoMode {
            await api.logout(deviceToken: apnsToken)
            keychain.clearSession()
        }
        isDemoMode = false
        session = nil
        directChats = []
        groupChats = []
        followupItems = []
        waAccounts = []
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
            lastEventSeq = max(dRes.lastEventSeq, gRes.lastEventSeq)
            try? await UNUserNotificationCenter.current().setBadgeCount(dRes.directUnreadCount + dRes.groupUnreadCount)
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func refreshWAStatus() async {
        if isDemoMode {
            waAccounts = mockStore.waAccounts
            return
        }
        if let list = try? await api.fetchWAStatus() {
            waAccounts = list
        }
    }

    func syncFromMockStore(search: String = "") {
        directChats = mockStore.listDirect(search: search)
        groupChats = mockStore.listGroups(search: search)
        directUnreadCount = mockStore.directUnreadTotal
        groupUnreadCount = mockStore.groupUnreadTotal
        followupItems = mockStore.followupOverviewItems()
    }

    func startLiveSSE() {
        guard !isDemoMode, session != nil else { return }
        stopLiveSSE()
        sseTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let cursor = self.lastEventSeq
                do {
                    self.sseConnected = true
                    let stream = await self.api.streamEvents(after: cursor)
                    for try await ev in stream {
                        if ev.event == "wa" {
                            await self.refreshAllChats()
                        }
                    }
                } catch {
                    self.sseConnected = false
                }
                try? await Task.sleep(for: .seconds(4))
            }
        }
    }

    func stopLiveSSE() {
        sseTask?.cancel()
        sseTask = nil
        sseConnected = false
    }

    func togglePin(chatId: String) {
        if isDemoMode {
            mockStore.togglePinned(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        if let chat = chatById(chatId) {
            Task {
                try? await api.setPinned(account: chat.account, chatId: chat.chatId, pinned: !chat.pinned)
                await refreshAllChats()
            }
        }
    }

    func toggleUnread(chatId: String) {
        if isDemoMode {
            mockStore.toggleUnread(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        if let chat = chatById(chatId) {
            Task {
                try? await api.markRead(account: chat.account, chatId: chat.chatId, unread: chat.unread == 0)
                await refreshAllChats()
            }
        }
    }

    func toggleMute(chatId: String) {
        if isDemoMode {
            mockStore.toggleMuted(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        if let chat = chatById(chatId) {
            Task {
                try? await api.setMuted(account: chat.account, chatId: chat.chatId, muted: !chat.muted)
                await refreshAllChats()
            }
        }
    }

    func markChatRead(chatId: String) {
        if isDemoMode {
            mockStore.markRead(chatId: chatId)
            syncFromMockStore()
            return
        }
        if let chat = chatById(chatId), chat.unread > 0 {
            Task {
                try? await api.markRead(account: chat.account, chatId: chat.chatId, unread: false)
                await refreshAllChats()
            }
        }
    }

    func toggleFollowupTask(customerId: String, taskId: String, chatId: String) {
        if isDemoMode {
            mockStore.toggleTask(customerId: customerId, taskId: taskId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        Task {
            try? await api.patchCustomer(chatId: chatId, name: nil, tier: nil, status: nil, tags: nil, notes: nil, toggleTaskId: taskId)
            await refreshAllChats()
        }
    }

    func addFollowupTask(customerId: String, chatId: String, title: String, due: String) {
        if isDemoMode {
            mockStore.addTask(customerId: customerId, title: title, due: due)
            syncFromMockStore()
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            return
        }
        Task {
            try? await api.patchCustomer(chatId: chatId, name: nil, tier: nil, status: nil, tags: nil, notes: nil, addTaskTitle: title, addTaskDue: due)
            await refreshAllChats()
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

    func updateGroupPushMute(_ muted: Bool) async {
        muteGroupPush = muted
        guard !isDemoMode, let token = apnsToken else { return }
        await handleReceivedAPNsToken(token)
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
                appVersion: appVersion,
                mutedGroups: muteGroupPush
            )
            pushRegistered = true
        } catch {
            pushRegistered = false
        }
    }
}
