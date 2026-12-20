import Foundation
import Observation
import UIKit
import UserNotifications

public enum DirectChatFilter: Hashable, Sendable {
    case all
    case unread
    case star
    case reply
    case followup
    case archived
    case group(String)
    case tag(String)
}

@MainActor
@Observable
final class AppState {
    let api: MobileAPIClient
    private let keychain: KeychainStore
    let mockStore = MockWorkspaceStore()

    var isDemoMode: Bool = false
    var session: StoredSession?
    var directChats: [ChatSummary] = []
    var archivedDirectChats: [ChatSummary] = []
    var groupChats: [ChatSummary] = []
    var directUnreadCount: Int = 0
    var groupUnreadCount: Int = 0
    var followupItems: [FollowupOverviewItem] = []
    var closedFollowups: [(chat: ChatSummary, health: EngagementHealth)] = []
    var activityLogs: [ActivityLogEntry] = []
    var waAccounts: [WAAccountStatus] = []
    var versionInfo: MobileVersionInfo?
    var apnsToken: String?
    var pushRegistered: Bool = false
    var sseConnected: Bool = false
    var lastEventSeq: Int = 0
    var storeRevision: Int = 0

    // Desktop-aligned workspace state
    var selectedAccountFilter: String = "all"
    var directFilter: DirectChatFilter = .all
    var autoShowTranslations: Bool = true
    var muteGroupPush: Bool = false
    var sendGuardEnabled: Bool = true

    // AI Ghost Bubbles per chat (1:1 with fidelity-ai.js aiCandidates Map)
    var ghostBatchesByChat: [String: AIGhostBatch] = [:]

    // Navigation & overlays
    var selectedTab: Int = 0 // 0=会话, 1=群聊, 2=跟进, 3=工作台
    var pendingDeepLinkChatId: String?
    var pendingComposerDraftByChat: [String: String] = [:]
    var followupFocusCustomerId: String?
    var activeBanner: InAppPushBanner?
    var toastMessage: String?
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

    var canEditCoreGrade: Bool {
        session?.canEditCoreGrade ?? false
    }

    /// 1:1 Desktop follow-up menu badge: overdue + dueToday + recontact
    var followupBadgeCount: Int {
        let overdue = followupItems.filter { !$0.task.done && $0.isOverdue }.count
        let today = followupItems.filter { !$0.task.done && $0.isToday }.count
        let recontact = closedFollowups.filter { $0.health.recontact }.count
        return overdue + today + recontact
    }

    func showToast(_ message: String) {
        toastMessage = message
        Task {
            try? await Task.sleep(for: .seconds(2.4))
            if toastMessage == message {
                toastMessage = nil
            }
        }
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
            await syncOnlineWorkspace()
            await syncCatalog(force: false)
            await requestPushPermissionAndRegister()
            startLiveSSE()
        }
        versionInfo = try? await api.checkVersion(currentVersion: appVersion)
    }

    func enterDemoMode() {
        stopLiveSSE()
        isDemoMode = true
        UIApplication.shared.isIdleTimerDisabled = true
        errorMessage = nil
        session = StoredSession(
            token: "demo_token",
            site: mockStore.snapshotSiteName,
            username: mockStore.snapshotSiteName,
            displayName: mockStore.snapshotDisplayName,
            role: "agent"
        )
        waAccounts = mockStore.waAccounts
        versionInfo = MobileVersionInfo(
            platform: "ios",
            latestVersion: appVersion,
            minSupportedVersion: "0.1.0",
            buildNumber: 2,
            releaseNotes: mockStore.isRealSnapshot ? "真实业务只读快照（\(mockStore.snapshotSiteName)）" : "离线交互验收模式",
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
            let stored = StoredSession(token: res.token, site: res.site, username: res.user.username, displayName: res.user.name, role: res.user.role)
            try keychain.saveSession(stored)
            isDemoMode = false
            UIApplication.shared.isIdleTimerDisabled = false
            self.session = stored
            await refreshAllChats()
            await refreshWAStatus()
            await syncOnlineWorkspace()
            await syncCatalog(force: false)
            await requestPushPermissionAndRegister()
            startLiveSSE()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func syncCatalog(force: Bool = false) async {
        if isDemoMode {
            if let data = try? Data(contentsOf: LocalMediaResolver.seedSnapshotURL),
               let seed = try? JSONDecoder().decode(LocalSeedSnapshot.self, from: data),
               let cat = seed.catalogSnapshot, !cat.items.isEmpty {
                mockStore.catalogSnapshot = cat
                storeRevision &+= 1
            }
            if force {
                showToast("已刷新本地独立站报价快照：共 \(mockStore.catalogSnapshot.items.count) 个在售商品")
            }
            return
        }
        do {
            let snap = force
                ? try await api.syncCatalogSnapshot(force: true)
                : try await api.fetchCatalogSnapshot()
            if !snap.items.isEmpty {
                mockStore.catalogSnapshot = snap
                storeRevision &+= 1
                if force {
                    showToast("独立站报价快照已同步：共 \(snap.items.count) 个在售商品")
                }
            } else if force {
                showToast("独立站暂未返回商品目录，已保留本地缓存")
            }
        } catch {
            if force {
                showToast("同步失败，已保留本地缓存：\(error.localizedDescription)")
            }
        }
    }

    func logout() async {
        stopLiveSSE()
        if !isDemoMode {
            await api.logout(deviceToken: apnsToken)
            keychain.clearSession()
        }
        isDemoMode = false
        UIApplication.shared.isIdleTimerDisabled = false
        session = nil
        directChats = []
        archivedDirectChats = []
        groupChats = []
        followupItems = []
        closedFollowups = []
        activityLogs = []
        waAccounts = []
        ghostBatchesByChat = [:]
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
            mockStore.hydrateOnlineChats(direct: dRes.chats, groups: gRes.chats)
            directUnreadCount = dRes.directUnreadCount
            groupUnreadCount = gRes.groupUnreadCount
            lastEventSeq = max(dRes.lastEventSeq, gRes.lastEventSeq)
            followupItems = mockStore.followupOverviewItems()
            closedFollowups = mockStore.closedFollowupCustomers()
            activityLogs = mockStore.allActivityLogs()
            storeRevision &+= 1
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
        directChats = mockStore.listDirect(search: search, accountFilter: selectedAccountFilter)
        archivedDirectChats = mockStore.listArchived(search: search, accountFilter: selectedAccountFilter)
        groupChats = mockStore.listGroups(search: search, accountFilter: selectedAccountFilter)
        directUnreadCount = mockStore.directUnreadTotal
        groupUnreadCount = mockStore.groupUnreadTotal
        followupItems = mockStore.followupOverviewItems()
        closedFollowups = mockStore.closedFollowupCustomers()
        activityLogs = mockStore.allActivityLogs()
        waAccounts = mockStore.waAccounts
        storeRevision += 1
    }

    /// Hydrates full CRM workspace (tags, groups, follow-ups, orders, activities, AI personas, scripts, materials) in online mode.
    func syncOnlineWorkspace() async {
        guard !isDemoMode, session != nil else { return }
        if let s = session {
            mockStore.hydrateOnlineIdentity(site: s.site, displayName: s.displayName)
        }

        async let metaTask = try? api.fetchWorkspaceMeta()
        async let scriptsTask = try? api.fetchScriptsLibrary()
        async let matsTask = try? api.fetchMaterialsLibrary()

        if let meta = await metaTask {
            if !meta.tags.isEmpty { mockStore.tagDefs = meta.tags }
            if !meta.chatGroups.isEmpty { mockStore.chatGroups = meta.chatGroups }
            mockStore.hydrateOnlineCRM(
                tasksByCustomer: meta.tasksByCustomer,
                ordersByCustomer: meta.ordersByCustomer,
                activitiesByCustomer: meta.activitiesByCustomer
            )
            if !meta.personas.isEmpty { mockStore.personas = meta.personas }
            if !meta.defaultPersonaId.isEmpty { mockStore.subsiteDefaultPersonaId = meta.defaultPersonaId }
            mockStore.repNamesByAccount = meta.repNamesByAccount
        }

        if let sRes = await scriptsTask {
            mockStore.scriptGroups = sRes.groups
            let grpNameById = Dictionary(uniqueKeysWithValues: sRes.groups.map { ($0.id, $0.name) })
            mockStore.quickScripts = sRes.items.map { raw in
                QuickScriptItem(
                    id: raw.id,
                    zone: raw.zone,
                    groupId: raw.groupId,
                    category: grpNameById[raw.groupId] ?? (raw.zone == "public" ? "公共话术" : "个人话术"),
                    title: raw.title,
                    foreignText: raw.body,
                    chineseHint: raw.cnSummary ?? "",
                    shortcut: raw.shortcut ?? "",
                    pinned: raw.pinned ?? false,
                    useCount: raw.useCount ?? 0,
                    shared: raw.zone == "public",
                    createdByName: raw.createdByName ?? ""
                )
            }
        }

        if let mRes = await matsTask {
            mockStore.materialGroups = mRes.groups
            let grpNameById = Dictionary(uniqueKeysWithValues: mRes.groups.map { ($0.id, $0.name) })
            mockStore.materialAssets = mRes.items.map { raw in
                let sizeStr = ByteCountFormatter.string(fromByteCount: Int64(raw.fileSize ?? 0), countStyle: .file)
                return MaterialAssetItem(
                    id: raw.id,
                    zone: raw.zone,
                    groupId: raw.groupId,
                    group: grpNameById[raw.groupId] ?? (raw.zone == "public" ? "公共素材" : "我的素材"),
                    title: raw.title,
                    kind: raw.type,
                    fileName: raw.fileName ?? raw.title,
                    sizeLabel: sizeStr,
                    caption: raw.body ?? "",
                    localRelativePath: "",
                    createdByName: raw.createdByName ?? ""
                )
            }
        }

        followupItems = mockStore.followupOverviewItems()
        closedFollowups = mockStore.closedFollowupCustomers()
        activityLogs = mockStore.allActivityLogs()
        storeRevision &+= 1
    }

    /// Dispatches a server write in online mode after optimistic local state update; shows toast on failure.
    func runOnlineSync(_ label: String, refreshWorkspace: Bool = false, _ op: @escaping @MainActor () async throws -> Void) {
        guard !isDemoMode, session != nil else { return }
        Task {
            do {
                try await op()
                if refreshWorkspace {
                    await syncOnlineWorkspace()
                }
            } catch {
                showToast("\(label)同步失败：\(error.localizedDescription)")
                await refreshAllChats()
                if refreshWorkspace {
                    await syncOnlineWorkspace()
                }
            }
        }
    }

    func fetchRemoteImage(cacheKey: String, maxPixelSize: CGFloat, fetcher: @escaping @MainActor () async throws -> Data) async -> UIImage? {
        if let hit = LocalMediaResolver.cachedImage(forKey: cacheKey) {
            return hit
        }
        guard !isDemoMode, session != nil else { return nil }
        guard let data = try? await fetcher() else { return nil }
        return LocalMediaResolver.cacheDownsampledData(data, forKey: cacheKey, maxPixelSize: maxPixelSize)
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

    // MARK: - Chat Flags & Actions

    func toggleStar(chatId: String) {
        if isDemoMode {
            mockStore.toggleStar(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        if let chat = chatById(chatId) {
            Task {
                try? await api.patchCustomer(chatId: chat.chatId, star: !chat.star)
                await refreshAllChats()
            }
        }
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

    func toggleArchived(chatId: String) {
        if isDemoMode {
            mockStore.toggleArchived(chatId: chatId)
            syncFromMockStore()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            return
        }
        if let chat = chatById(chatId) {
            Task {
                try? await api.setArchived(account: chat.account, chatId: chat.chatId, archived: !chat.archived)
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

    // MARK: - Follow-up Closed Loop Actions (1:1 Desktop)

    func jumpToFollowupCenter(customerId: String) {
        followupFocusCustomerId = customerId
        selectedTab = 2
    }

    func openDirectFilterFromDashboard(_ filter: DirectChatFilter) {
        directFilter = filter
        selectedTab = 0
    }

    func triggerDemoIncomingPush() {
        guard isDemoMode else { return }
        let banner = mockStore.simulateIncomingMessage()
        // If AI ghost bubbles are open for that chat, mark stale just like desktop aiMarkCandidatesStale!
        if var batch = ghostBatchesByChat[banner.chatId] {
            batch.hasNewInbound = true
            ghostBatchesByChat[banner.chatId] = batch
        }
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

    func openChatWithPrefilledDraft(_ chatId: String, text: String) {
        pendingComposerDraftByChat[chatId] = text
        openChatFromPush(chatId)
    }

    func chatById(_ chatId: String) -> ChatSummary? {
        directChats.first(where: { $0.chatId == chatId })
            ?? archivedDirectChats.first(where: { $0.chatId == chatId })
            ?? groupChats.first(where: { $0.chatId == chatId })
            ?? mockStore.chat(by: chatId)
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
