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

private struct FetchedChatsBundle: Sendable {
    let direct: ChatListResponse
    let archived: ChatListResponse
    let groups: ChatListResponse
}

private enum PullRefreshOutcome: Sendable {
    case success(FetchedChatsBundle)
    case unauthorized
    case failure(String)
    case cancelled
}

@MainActor
@Observable
final class AppState {
    let api: MobileAPIClient
    private let keychain: KeychainStore
    private let snapshotCache: WorkspaceSnapshotCache?
    let mockStore = MockWorkspaceStore()
    let liveActivityManager = LiveActivityManager()
    var todaySalesSummary: TodaySalesSummaryResponse?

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
    var dismissedOptionalUpdateBuild: Int = 0
    var isCheckingVersion: Bool = false
    var apnsToken: String?
    var pushRegistered: Bool = false
    var sseConnected: Bool = false
    var lastEventSeq: Int = 0
    var cursorsBySite: [String: Int] = [:]
    var siteStatuses: [MultiSiteHealthStatus] = []
    var storeRevision: Int = 0
    var foregroundResumeNonce: Int = 0
    var chatSyncSignalByChat: [String: Int] = [:]

    var boundSites: [String] {
        session?.effectiveSites ?? []
    }

    var isMultiSiteSession: Bool {
        boundSites.count > 1
    }

    // Desktop-aligned workspace state
    var selectedAccountFilter: String = "all"
    var directFilter: DirectChatFilter = .all
    var autoShowTranslations: Bool = true
    var muteGroupPush: Bool = false
    var sendGuardEnabled: Bool = true

    // AI Ghost Bubbles per chat (1:1 with fidelity-ai.js aiCandidates Map)
    var ghostBatchesByChat: [String: AIGhostBatch] = [:]

    // System Notifications Center (placed inside 工作台)
    var crmNotificationsPending: [CRMNotificationItem] = []
    var crmNotificationsAll: [CRMNotificationItem] = []
    var crmNotifPendingCount: Int = 0
    var crmNotifLoading: Bool = false
    var crmNotifError: String?

    // V2 Unified CRM Hub Truth Source (Customers Directory + Automated Todos + 360 Cache)
    var crmCustomers: [CRMCustomerListItem] = []
    var crmCustomersLoading: Bool = false
    var crmCustomersError: String?
    var crmTodosActive: [CRMTodoItem] = []
    var crmTodosResolved: [CRMTodoItem] = []
    var crmTodosLoading: Bool = false
    var crmTodosError: String?

    // Email Management Workbench (dedicated 邮件 Tab)
    var emailThreads: [EmailThreadSummary] = []
    var emailCounts: EmailCounts = .empty
    var emailChannels: [EmailChannelInfo] = []
    var emailGlobalPolicy: EmailGlobalPolicy = .default
    var emailFilter: String = "all" // all | awaiting | unread | sent | suppressed
    var emailStoreFilter: String = "all"
    var emailLoading: Bool = false
    var emailError: String?
    var pendingDeepLinkEmailThreadId: String?
    var pendingOpenNotificationsCenter: Bool = false

    // Navigation & overlays
    var selectedTab: Int = 0 // 0=会话, 1=群聊, 2=邮件, 3=跟进, 4=工作台
    var pendingDeepLinkChatId: String?
    var pendingComposerDraftByChat: [String: String] = [:]
    var pendingPosterPhotoByChat: [String: PendingPosterMedia] = [:]
    var pendingPosterEmailAttachmentByThread: [String: EmailOutboundAttachment] = [:]
    var followupFocusCustomerId: String?
    var activeBanner: InAppPushBanner?
    var toastMessage: String?
    var isBusy: Bool = false
    var isBootstrappingChats: Bool = false
    var hydratedFromDiskCache: Bool = false
    var errorMessage: String?

    /// True whenever the user cold-launched or tapped an APNs notification (chat, email, or system alert).
    var hasPendingPushDeepLink: Bool {
        pendingDeepLinkChatId != nil
            || pendingDeepLinkEmailThreadId != nil
            || pendingOpenNotificationsCenter
    }

    private var sseTask: Task<Void, Never>?
    private var sseRefreshTask: Task<Void, Never>?
    private var activeChatsRefreshTask: Task<Void, Never>?
    private var deferredWarmupTask: Task<Void, Never>?
    private var prewarmMessagesTask: Task<Void, Never>?
    private var lastVersionCheckAt: Date?
    private var didEnterBackground: Bool = false
    private var lastForegroundSyncAt: Date?
    private var configuredAccounts: [WAAccountStatus] = []
    private var liveStatusAccounts: [WAAccountStatus] = []
    private var cachedChatMetaById: [String: CachedChatMessages] = [:]
    private var cachedEmailDetailById: [String: CachedEmailThread] = [:]
    private var cachedCustomer360ByKey: [String: CachedCRMCustomer360] = [:]

    init(
        api: MobileAPIClient = MobileAPIClient(),
        keychain: KeychainStore = KeychainStore(),
        snapshotCache: WorkspaceSnapshotCache? = .shared,
        initialSession: StoredSession? = nil
    ) {
        self.api = api
        self.keychain = keychain
        self.snapshotCache = snapshotCache
        self.session = initialSession ?? keychain.loadSession()
        if let session {
            restoreColdStartSnapshot(for: session)
        }

        NotificationCenter.default.addObserver(forName: .waDeskDidReceiveAPNsToken, object: nil, queue: .main) { [weak self] note in
            guard let token = note.userInfo?["token"] as? String else { return }
            Task { @MainActor [weak self] in
                await self?.handleReceivedAPNsToken(token)
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidOpenChatFromPush, object: nil, queue: .main) { [weak self] note in
            guard let chatId = note.userInfo?["chatId"] as? String else { return }
            let site = note.userInfo?["site"] as? String ?? ""
            Task { @MainActor [weak self] in
                _ = PushDeepLinkInbox.shared.consume()
                self?.openChatFromPush(chatId, site: site)
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidOpenEmailFromPush, object: nil, queue: .main) { [weak self] note in
            guard let threadId = note.userInfo?["threadId"] as? String else { return }
            Task { @MainActor [weak self] in
                _ = PushDeepLinkInbox.shared.consume()
                self?.openEmailThreadFromNotification(threadId)
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidOpenNotificationsFromPush, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                _ = PushDeepLinkInbox.shared.consume()
                self?.openSystemNotificationsFromPush()
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidReceiveForegroundCrmPush, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.refreshNotifications(status: "pending", silent: true)
                await self?.refreshEmailThreads(silent: true)
                await self?.refreshCRMTodos(status: "active", silent: true)
                await self?.refreshTodaySalesLiveActivity(forceStart: false)
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidReceiveForegroundChatPush, object: nil, queue: .main) { [weak self] note in
            let chatId = note.userInfo?["chatId"] as? String ?? ""
            let site = note.userInfo?["site"] as? String ?? ""
            Task { @MainActor [weak self] in
                await self?.handleForegroundChatPush(chatId: chatId, site: site)
            }
        }
        NotificationCenter.default.addObserver(forName: .waDeskDidReceiveAppUpdatePush, object: nil, queue: .main) { [weak self] note in
            let installUrl = note.userInfo?["installUrl"] as? String ?? ""
            let openInstaller = note.userInfo?["openInstaller"] as? Bool ?? false
            Task { @MainActor [weak self] in
                if openInstaller { _ = PushDeepLinkInbox.shared.consume() }
                await self?.handleAppUpdatePush(installUrl: installUrl, openInstaller: openInstaller)
            }
        }

        // Drain any cold-launch push tap buffered by AppDelegate before AppState registered observers.
        if let coldLink = PushDeepLinkInbox.shared.consume() {
            applyBufferedDeepLink(coldLink)
        }
    }

    func applyBufferedDeepLink(_ link: PushDeepLink) {
        switch link {
        case let .chat(site, chatId):
            openChatFromPush(chatId, site: site)
        case let .emailThread(threadId):
            openEmailThreadFromNotification(threadId)
        case .systemNotifications:
            openSystemNotificationsFromPush()
        case let .appUpdate(installUrl):
            Task { @MainActor [weak self] in
                await self?.handleAppUpdatePush(installUrl: installUrl, openInstaller: true)
            }
        }
    }

    var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
    }

    var appBuildNumber: Int {
        if let raw = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
           let parsed = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
           parsed > 0 {
            return parsed
        }
        return 1
    }

    var shouldShowForceUpdateOverlay: Bool {
        versionInfo?.forceUpdate == true
    }

    var shouldShowOptionalUpdateBanner: Bool {
        guard let v = versionInfo else { return false }
        return v.updateAvailable && !v.forceUpdate && dismissedOptionalUpdateBuild < v.buildNumber
    }

    func dismissOptionalUpdateBanner() {
        guard let v = versionInfo else { return }
        dismissedOptionalUpdateBuild = max(dismissedOptionalUpdateBuild, v.buildNumber)
    }

    func openAppUpdateDestination(overrideURL: String = "") {
        let trimmed = overrideURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetURL = (!trimmed.isEmpty ? URL(string: trimmed) : nil)
            ?? versionInfo?.effectiveInstallURL
            ?? URL(string: "itms-beta://")
        guard let url = targetURL else { return }
        Task { @MainActor in
            let ok = await UIApplication.shared.open(url)
            if !ok, let fallback = URL(string: "itms-beta://"), url != fallback {
                _ = await UIApplication.shared.open(fallback)
            }
        }
    }

    func handleAppUpdatePush(installUrl: String = "", openInstaller: Bool = false) async {
        await refreshVersionStatus(force: true)
        if openInstaller && (versionInfo?.updateAvailable == true || versionInfo?.forceUpdate == true) {
            openAppUpdateDestination(overrideURL: installUrl)
        }
    }

    func refreshVersionStatus(force: Bool = false) async {
        let now = Date()
        if !force, versionInfo?.forceUpdate != true, let last = lastVersionCheckAt, now.timeIntervalSince(last) < 20 {
            return
        }
        lastVersionCheckAt = now
        isCheckingVersion = true
        defer { isCheckingVersion = false }
        if let latest = try? await api.checkVersion(currentVersion: appVersion, currentBuild: appBuildNumber) {
            versionInfo = latest
        }
    }

    var canEditCoreGrade: Bool {
        session?.canEditCoreGrade ?? false
    }

    /// 1:1 Desktop follow-up menu badge: V2 active CRM todos + manual overdue + dueToday + recontact
    var followupBadgeCount: Int {
        let overdue = followupItems.filter { !$0.task.done && $0.isOverdue }.count
        let today = followupItems.filter { !$0.task.done && $0.isToday }.count
        let recontact = closedFollowups.filter { $0.health.recontact }.count
        return crmTodosActive.count + overdue + today + recontact
    }

    /// Unified iOS Home Screen App Icon badge: unread WA chats (direct + group) + unread emails + pending CRM system notifications.
    var appIconBadgeCount: Int {
        max(0, directUnreadCount + groupUnreadCount + emailCounts.unread + crmNotifPendingCount)
    }

    func recomputeLocalUnreadCounts() {
        directUnreadCount = mockStore.allDirectUnfiltered()
            .filter { !$0.archived }
            .reduce(0) { $0 + max(0, $1.unread) }
        groupUnreadCount = mockStore.listGroups()
            .filter { !$0.archived }
            .reduce(0) { $0 + max(0, $1.unread) }
    }

    func syncAppIconBadge() {
        let target = session == nil ? 0 : appIconBadgeCount
        Task {
            try? await UNUserNotificationCenter.current().setBadgeCount(target)
        }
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
        if let session {
            await api.configure(token: session.token, site: session.site)
            mockStore.hydrateOnlineIdentity(site: session.site, displayName: session.displayName)

            // Pre-warm cached avatars from SSD into RAM immediately during the 1.75s splash animation
            if !directChats.isEmpty {
                let topChats = Array(directChats.prefix(16))
                Task { @MainActor [weak self] in
                    await self?.prewarmAvatarImages(chats: topChats)
                }
            }

            // Check app version / force-update AND refresh authorized multi-site membership concurrently
            Task { @MainActor [weak self] in
                await self?.refreshVersionStatus(force: true)
            }
            let sitesChanged = await syncAuthorizedSitesFromServer()

            // Two-stage preload during splash:
            // Stage 1 (critical path): gets 100% of initial HTTP/2 bandwidth so direct chats + groups + WA status
            // land WELL BEFORE the splash finishes!
            await hydrateStageOneCriticalChats()
            startLiveSSE()

            // Stage 2 (non-blocking background warmup): archived chats, full CRM metadata, scripts/materials,
            // storefront catalog, notifications, and emails.
            deferredWarmupTask?.cancel()
            deferredWarmupTask = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.hydrateStageTwoDeferredWorkspace()
                await self.requestPushPermissionAndRegister()
                self.liveActivityManager.startObservingTokens(api: self.api)
                await self.refreshTodaySalesLiveActivity(forceStart: false)
                if sitesChanged {
                    self.persistColdStartSnapshot()
                }
            }
            return
        }
        await refreshVersionStatus(force: true)
    }

    /// Refreshes the user's server-assigned sub-site list from `/api/mobile/auth/me` so supervisor multi-site
    /// binding updates take effect immediately without forcing the agent to log out.
    @discardableResult
    func syncAuthorizedSitesFromServer() async -> Bool {
        guard var cur = session else { return false }
        guard let me = try? await api.fetchMe() else { return false }
        let serverSites = me.sites.isEmpty ? (cur.site.isEmpty ? [] : [cur.site]) : me.sites
        guard serverSites != cur.effectiveSites else { return false }
        cur.sites = serverSites
        session = cur
        try? keychain.saveSession(cur)
        return true
    }

    func login(username: String, password: String) async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            let res = try await api.login(username: username.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            let stored = StoredSession(
                token: res.token,
                site: res.site,
                sites: res.effectiveSites,
                username: res.user.username,
                displayName: res.user.name,
                role: res.user.role
            )
            try keychain.saveSession(stored)
            deferredWarmupTask?.cancel()
            prewarmMessagesTask?.cancel()
            prewarmMessagesTask = nil
            cachedChatMetaById.removeAll()
            cachedEmailDetailById.removeAll()
            cachedCustomer360ByKey.removeAll()
            cursorsBySite.removeAll()
            siteStatuses = []
            crmCustomers = []
            crmTodosActive = []
            crmTodosResolved = []
            snapshotCache?.clearAll()
            mockStore.resetAll()
            hydratedFromDiskCache = false
            configuredAccounts = []
            liveStatusAccounts = []
            selectedAccountFilter = "all"
            directFilter = .all
            self.session = stored
            mockStore.hydrateOnlineIdentity(site: stored.site, displayName: stored.displayName)
            await hydrateStageOneCriticalChats()
            startLiveSSE()
            deferredWarmupTask = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.hydrateStageTwoDeferredWorkspace()
                await self.requestPushPermissionAndRegister()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func fetchChatsForCurrentScope(tab: String, query: String = "", limit: Int, timeout: TimeInterval) async throws -> ChatListResponse {
        if isMultiSiteSession {
            return try await api.fetchMultiChats(tab: tab, query: query, limit: max(limit, 800), timeout: timeout)
        }
        return try await api.fetchChats(tab: tab, query: query, limit: limit, timeout: timeout)
    }

    private func fetchWAStatusForCurrentScope() async throws -> [WAAccountStatus] {
        if isMultiSiteSession {
            return try await api.fetchMultiWAStatus()
        }
        return try await api.fetchWAStatus()
    }

    private func fetchWorkspaceMetaForCurrentScope() async throws -> MobileAPIClient.MobileWorkspaceMeta {
        if isMultiSiteSession {
            return try await api.fetchMultiWorkspaceMeta()
        }
        return try await api.fetchWorkspaceMeta()
    }

    private func fetchChatsResult(tab: String, limit: Int, timeout: TimeInterval) async -> Result<ChatListResponse, Error> {
        do {
            return .success(try await fetchChatsForCurrentScope(tab: tab, query: "", limit: limit, timeout: timeout))
        } catch {
            return .failure(error)
        }
    }

    private func absorbMultiSiteMeta(from res: ChatListResponse) {
        if let cursors = res.cursorsBySite, !cursors.isEmpty {
            for (sid, seq) in cursors {
                cursorsBySite[sid] = max(cursorsBySite[sid] ?? 0, seq)
            }
        } else if !res.site.isEmpty && res.site != "master" {
            cursorsBySite[res.site] = max(cursorsBySite[res.site] ?? 0, res.lastEventSeq)
        }
        if let statuses = res.siteStatuses, !statuses.isEmpty {
            siteStatuses = statuses
        }
    }

    /// Stage 1 critical preload: prioritizes `tab=all` (which embeds accounts + tags), `tab=groups`, and WA status
    /// so the inbox is completely live by the time the 1.75s splash animation dissolves.
    private func hydrateStageOneCriticalChats() async {
        guard session != nil else { return }
        isBootstrappingChats = true
        defer { isBootstrappingChats = false }

        async let directReq = fetchChatsResult(tab: "all", limit: 500, timeout: 15)
        async let groupsReq = fetchChatsResult(tab: "groups", limit: 200, timeout: 15)
        async let waStatusReq: [WAAccountStatus]? = try? await fetchWAStatusForCurrentScope()

        // Apply direct chats immediately as soon as the primary request completes — never wait for groups/archived/catalog!
        switch await directReq {
        case let .success(dRes):
            absorbMultiSiteMeta(from: dRes)
            let fallbackSite = isMultiSiteSession ? "" : (dRes.site.isEmpty ? (session?.site ?? "") : dRes.site)
            if let chatAccs = dRes.accounts, !chatAccs.isEmpty {
                configuredAccounts = fallbackSite.isEmpty ? chatAccs : chatAccs.map { $0.withSite(fallbackSite) }
                rebuildMergedAccounts(notify: false)
            }
            if let chatTags = dRes.tags, !chatTags.isEmpty {
                mockStore.mergeOnlineTags(chatTags)
            }
            let stampedDirect = fallbackSite.isEmpty ? dRes.chats : dRes.chats.map { $0.withSite(fallbackSite) }
            mockStore.hydrateOnlineDirectChatsPreservingArchived(stampedDirect)
            directUnreadCount = dRes.directUnreadCount
            lastEventSeq = max(lastEventSeq, dRes.lastEventSeq)
            errorMessage = nil
            syncFromMockStore()
            persistColdStartSnapshot()

            let topChatsForAvatars = Array(stampedDirect.prefix(16))
            let topChatsToWarm = Array(stampedDirect.prefix(8))
            Task { @MainActor [weak self] in
                await self?.prewarmAvatarImages(chats: topChatsForAvatars)
            }
            prewarmMessagesTask?.cancel()
            prewarmMessagesTask = Task { @MainActor [weak self] in
                await self?.prewarmTopChatMessages(chats: topChatsToWarm)
            }
        case let .failure(error):
            if case let MobileAPIError.httpStatus(code, _) = error, code == 401 {
                await logout()
                return
            }
            if !Self.isCancellationError(error) && directChats.isEmpty {
                errorMessage = error.localizedDescription
            }
        }

        var needsCommit = false
        if case let .success(gRes) = await groupsReq {
            absorbMultiSiteMeta(from: gRes)
            let fallbackSite = isMultiSiteSession ? "" : (gRes.site.isEmpty ? (session?.site ?? "") : gRes.site)
            let stampedGroups = fallbackSite.isEmpty ? gRes.chats : gRes.chats.map { $0.withSite(fallbackSite) }
            mockStore.hydrateOnlineGroupChats(stampedGroups)
            groupUnreadCount = gRes.groupUnreadCount
            lastEventSeq = max(lastEventSeq, gRes.lastEventSeq)
            needsCommit = true
        }
        if let liveList = await waStatusReq {
            liveStatusAccounts = liveList
            rebuildMergedAccounts(notify: false)
            needsCommit = true
        }
        if needsCommit {
            syncFromMockStore()
            persistColdStartSnapshot()
        }

        syncAppIconBadge()
    }

    /// Stage 2 background warmup: archived chats, CRM workspace metadata, scripts/materials, catalog, notifications, emails, V2 todos & customers.
    private func hydrateStageTwoDeferredWorkspace() async {
        guard session != nil else { return }
        async let archivedTask: ChatListResponse? = try? await fetchChatsForCurrentScope(tab: "archived", query: "", limit: 200, timeout: 20)
        async let wsTask: Void = syncOnlineWorkspace()
        async let catTask: Void = syncCatalog(force: false)
        async let notifTask: Void = refreshNotifications(status: "pending", silent: true)
        async let emailTask: Void = refreshEmailThreads(silent: true)
        async let todosTask: Void = refreshCRMTodos(status: "active", silent: true)
        async let custsTask: Void = refreshCRMCustomers(silent: true)

        if let aRes = await archivedTask {
            let fallbackSite = isMultiSiteSession ? "" : (aRes.site.isEmpty ? (session?.site ?? "") : aRes.site)
            let stampedArchived = fallbackSite.isEmpty ? aRes.chats : aRes.chats.map { $0.withSite(fallbackSite) }
            mockStore.hydrateOnlineArchivedChats(stampedArchived)
            syncFromMockStore()
        }
        _ = await (wsTask, catTask, notifTask, emailTask, todosTask, custsTask)
        syncFromMockStore()
        persistColdStartSnapshot()
        syncAppIconBadge()
    }

    private func restoreColdStartSnapshot(for session: StoredSession) {
        guard let snap = snapshotCache?.load(site: session.site, username: session.username) else { return }
        mockStore.hydrateOnlineIdentity(site: session.site, displayName: session.displayName)
        if !snap.waAccounts.isEmpty {
            configuredAccounts = snap.waAccounts
            mockStore.hydrateOnlineAccounts(snap.waAccounts)
        }
        if !snap.tags.isEmpty {
            mockStore.mergeOnlineTags(snap.tags)
        }
        if !snap.chatGroups.isEmpty {
            mockStore.chatGroups = snap.chatGroups
        }
        mockStore.hydrateOnlineChats(
            direct: snap.directChats,
            archived: snap.archivedDirectChats,
            groups: snap.groupChats
        )
        directUnreadCount = snap.directUnreadCount
        groupUnreadCount = snap.groupUnreadCount
        crmNotifPendingCount = snap.crmNotifPendingCount
        emailCounts = snap.emailCounts
        if !snap.emailThreads.isEmpty {
            emailThreads = snap.emailThreads
        }
        if !snap.crmNotificationsPending.isEmpty {
            crmNotificationsPending = snap.crmNotificationsPending
        }
        if !snap.crmCustomers.isEmpty {
            crmCustomers = snap.crmCustomers
        }
        if !snap.crmTodosActive.isEmpty {
            crmTodosActive = snap.crmTodosActive
        }
        lastEventSeq = snap.lastEventSeq
        cursorsBySite = snap.cursorsBySite
        hydratedFromDiskCache = true
        syncFromMockStore()
    }

    func persistColdStartSnapshot() {
        guard let session, let snapshotCache else { return }
        guard !directChats.isEmpty || !groupChats.isEmpty || !archivedDirectChats.isEmpty || !emailThreads.isEmpty || !crmCustomers.isEmpty else { return }
        let snap = WorkspaceColdStartSnapshot(
            site: session.site,
            sites: session.effectiveSites,
            username: session.username,
            directChats: Array(directChats.prefix(250)),
            archivedDirectChats: Array(archivedDirectChats.prefix(100)),
            groupChats: Array(groupChats.prefix(120)),
            waAccounts: waAccounts,
            tags: mockStore.tagDefs,
            chatGroups: mockStore.chatGroups,
            directUnreadCount: directUnreadCount,
            groupUnreadCount: groupUnreadCount,
            crmNotifPendingCount: crmNotifPendingCount,
            emailCounts: emailCounts,
            lastEventSeq: lastEventSeq,
            cursorsBySite: cursorsBySite,
            emailThreads: Array(emailThreads.prefix(80)),
            crmNotificationsPending: Array(crmNotificationsPending.prefix(50)),
            crmCustomers: Array(crmCustomers.prefix(500)),
            crmTodosActive: Array(crmTodosActive.prefix(120))
        )
        snapshotCache.saveAsync(snap)
    }

    // MARK: - L1 RAM + L2 SSD Per-Chat & Email Message Cache Management (Multi-Site Isolated)

    private func resolveCacheSiteAndChatId(for key: String, explicitSite: String? = nil) -> (cacheKey: String, site: String, rawChatId: String) {
        if let chat = chatById(key) {
            let s = !chat.site.isEmpty ? chat.site : (explicitSite?.isEmpty == false ? explicitSite! : (session?.site ?? ""))
            return (chat.compositeKey, s, chat.chatId)
        }
        let parts = ChatSummary.splitCompositeKey(key)
        let s = !parts.site.isEmpty ? parts.site : (explicitSite?.isEmpty == false ? explicitSite! : (session?.site ?? ""))
        let cKey = ChatSummary.makeCompositeKey(site: s, chatId: parts.chatId)
        return (cKey, s, parts.chatId)
    }

    /// Synchronously retrieves cached messages from L1 RAM or L2 SSD (~1-3ms) so opening any chat displays immediately at 0ms.
    func cachedMessagesState(for chatId: String, site: String? = nil) -> CachedChatMessages? {
        let info = resolveCacheSiteAndChatId(for: chatId, explicitSite: site)
        if let hit = cachedChatMetaById[info.cacheKey] ?? cachedChatMetaById[chatId], !hit.messages.isEmpty {
            return hit
        }
        if let session,
           let disk = snapshotCache?.loadChatMessages(site: info.site, username: session.username, chatId: info.rawChatId),
           !disk.messages.isEmpty {
            let stamped = disk.messages.map { info.site.isEmpty ? $0 : $0.withSite(info.site) }
            let normalized = CachedChatMessages(
                site: info.site,
                username: session.username,
                chatId: info.rawChatId,
                messages: stamped,
                hasMore: disk.hasMore,
                nextCursor: disk.nextCursor,
                syncedEventSeq: disk.syncedEventSeq,
                lastKnownMessageAt: disk.lastKnownMessageAt,
                savedAtMs: disk.savedAtMs
            )
            cachedChatMetaById[info.cacheKey] = normalized
            mockStore.hydrateOnlineMessages(chatId: info.cacheKey, messages: stamped)
            return normalized
        }
        let ramMsgs = mockStore.messages(for: info.cacheKey)
        if !ramMsgs.isEmpty, let session {
            let maxTs = ramMsgs.map(\.timestampMs).max() ?? 0
            return CachedChatMessages(
                site: info.site,
                username: session.username,
                chatId: info.rawChatId,
                messages: ramMsgs,
                hasMore: false,
                nextCursor: nil,
                syncedEventSeq: 0,
                lastKnownMessageAt: maxTs,
                savedAtMs: 0
            )
        }
        return nil
    }

    /// Saves messages into L1 RAM (`mockStore` + metadata map) and L2 SSD LRU cache asynchronously.
    func storeChatMessages(
        chatId: String,
        site: String? = nil,
        messages: [ChatMessage],
        hasMore: Bool,
        nextCursor: Int64?,
        syncedEventSeq: Int? = nil,
        lastKnownMessageAt: Int64? = nil
    ) {
        let info = resolveCacheSiteAndChatId(for: chatId, explicitSite: site)
        let stamped = info.site.isEmpty ? messages : messages.map { $0.withSite(info.site) }
        mockStore.hydrateOnlineMessages(chatId: info.cacheKey, messages: stamped)
        guard let session else { return }
        let msgMaxTs = stamped.filter { !$0.isHandoffDivider && $0.side != "sys" }.map(\.timestampMs).max() ?? 0
        let effectiveLastAt = max(lastKnownMessageAt ?? 0, msgMaxTs)
        let siteSeq = cursorsBySite[info.site] ?? lastEventSeq
        let entry = CachedChatMessages(
            site: info.site,
            username: session.username,
            chatId: info.rawChatId,
            messages: stamped,
            hasMore: hasMore,
            nextCursor: nextCursor,
            syncedEventSeq: max(syncedEventSeq ?? siteSeq, 0),
            lastKnownMessageAt: effectiveLastAt
        )
        cachedChatMetaById[info.cacheKey] = entry
        snapshotCache?.saveChatMessagesAsync(entry)
    }

    /// Returns true if entering `chat` should hit the server in background; false skips redundant fetches completely!
    func shouldRevalidateChat(_ chat: ChatSummary, cached: CachedChatMessages?) -> Bool {
        let currentSeq = cursorsBySite[chat.site] ?? lastEventSeq
        return WorkspaceSnapshotCache.shouldRevalidateChat(
            cached: cached,
            summaryLastMessageAt: chat.lastMessageAt,
            summaryUnread: chat.unread,
            currentEventSeq: currentSeq
        )
    }

    /// Synchronously retrieves a cached email thread detail from L1 RAM or L2 SSD.
    func cachedEmailDetail(for threadId: String) -> CachedEmailThread? {
        if let hit = cachedEmailDetailById[threadId] {
            return hit
        }
        guard let session,
              let disk = snapshotCache?.loadEmailThread(site: session.site, username: session.username, threadId: threadId) else {
            return nil
        }
        cachedEmailDetailById[threadId] = disk
        return disk
    }

    /// Persists an email thread detail into L1 RAM and L2 SSD LRU cache.
    func storeEmailDetail(_ detail: EmailThreadDetailResponse) {
        guard let session else { return }
        let entry = CachedEmailThread(
            site: session.site,
            username: session.username,
            threadId: detail.thread.id,
            detail: detail
        )
        cachedEmailDetailById[detail.thread.id] = entry
        snapshotCache?.saveEmailThreadAsync(entry)
    }

    /// Silently pre-warms messages for the top active chats after Stage-1 bootstrap (skipping chats already fresh on SSD,
    /// capped at 2 concurrent fetches so user taps always win).
    private func prewarmTopChatMessages(chats: [ChatSummary]) async {
        guard session != nil, !chats.isEmpty else { return }
        let staleTargets = chats.filter { chat in
            let cached = cachedMessagesState(for: chat.compositeKey, site: chat.site)
            return shouldRevalidateChat(chat, cached: cached)
        }
        guard !staleTargets.isEmpty else { return }

        var idx = 0
        while idx < staleTargets.count, !Task.isCancelled {
            let batch = Array(staleTargets[idx ..< min(idx + 2, staleTargets.count)])
            idx += 2
            await withTaskGroup(of: Void.self) { group in
                for chat in batch {
                    group.addTask { [weak self] in
                        guard let self, !Task.isCancelled else { return }
                        if let res = try? await self.api.fetchMessages(chatId: chat.chatId, limit: 60, site: chat.site) {
                            await MainActor.run {
                                let existing = self.cachedMessagesState(for: chat.compositeKey, site: chat.site)
                                let merged = WorkspaceSnapshotCache.mergeLatestMessages(
                                    cached: existing?.messages ?? [],
                                    freshLatest: res.messages
                                )
                                let mergedHasMore = (existing?.hasMore ?? false) || res.hasMore
                                let mergedCursor = existing?.messages.isEmpty == false
                                    ? (merged.first?.timestampMs ?? res.nextCursor)
                                    : res.nextCursor
                                self.storeChatMessages(
                                    chatId: chat.compositeKey,
                                    site: chat.site,
                                    messages: merged,
                                    hasMore: mergedHasMore,
                                    nextCursor: mergedCursor,
                                    syncedEventSeq: max(self.cursorsBySite[chat.site] ?? self.lastEventSeq, res.lastEventSeq),
                                    lastKnownMessageAt: max(chat.lastMessageAt, res.chat.lastMessageAt)
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    /// Computes live local cache footprint across workspace snapshots, chat/email message caches, and media/avatar SSD files.
    func computeLocalCacheUsage() async -> LocalCacheUsageSummary {
        let dataStats = snapshotCache?.storageStats() ?? (snapshotBytes: Int64(0), messageCacheBytes: Int64(0), cachedChatCount: 0, cachedEmailCount: 0)
        let mediaStats = await MediaDiskCache.shared.storageStats()
        return LocalCacheUsageSummary(
            snapshotBytes: dataStats.snapshotBytes,
            messageCacheBytes: dataStats.messageCacheBytes,
            cachedChatCount: dataStats.cachedChatCount,
            cachedEmailCount: dataStats.cachedEmailCount,
            mediaBytes: mediaStats.totalBytes,
            mediaFileCount: mediaStats.fileCount
        )
    }

    /// Clears all local disk & memory caches while preserving the current login session, then silently refreshes live state.
    func clearLocalCachesPreservingSession() async {
        prewarmMessagesTask?.cancel()
        prewarmMessagesTask = nil
        cachedChatMetaById.removeAll()
        cachedEmailDetailById.removeAll()
        cachedCustomer360ByKey.removeAll()
        snapshotCache?.clearAll()
        LocalMediaResolver.clearImageCache()
        await MediaDiskCache.shared.clearAll()
        hydratedFromDiskCache = false
        showToast("本地缓存已清空，正在后台同步最新数据")
        if session != nil {
            Task { @MainActor [weak self] in
                await self?.hydrateStageOneCriticalChats()
            }
        }
    }

    private func prewarmAvatarImages(chats: [ChatSummary]) async {
        var seen = Set<String>()
        var targets: [(path: String, site: String)] = []
        for c in chats {
            let resolved = c.resolvedAvatarPath
            guard !resolved.isEmpty, (resolved.hasPrefix("/api/") || resolved.hasPrefix("/site/")) else { continue }
            guard !seen.contains(resolved) else { continue }
            seen.insert(resolved)
            targets.append((path: resolved, site: c.site))
        }
        guard !targets.isEmpty else { return }
        await withTaskGroup(of: Void.self) { group in
            for item in targets {
                group.addTask { [weak self] in
                    guard let self else { return }
                    let key = "avatar_\(item.path)@160"
                    _ = await self.fetchRemoteImage(cacheKey: key, maxPixelSize: 160) {
                        try await self.api.fetchBinary(path: item.path, site: item.site)
                    }
                }
            }
        }
    }

    func syncCatalog(force: Bool = false) async {
        guard session != nil else { return }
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
                showToast("独立站暂未返回商品目录")
            }
        } catch {
            if force {
                showToast("同步失败：\(error.localizedDescription)")
            }
        }
    }

    func logout() async {
        stopLiveSSE()
        liveActivityManager.stopObserving()
        await liveActivityManager.endAll()
        todaySalesSummary = nil
        deferredWarmupTask?.cancel()
        deferredWarmupTask = nil
        prewarmMessagesTask?.cancel()
        prewarmMessagesTask = nil
        cachedChatMetaById.removeAll()
        cachedEmailDetailById.removeAll()
        cachedCustomer360ByKey.removeAll()
        cursorsBySite.removeAll()
        siteStatuses = []
        VoicePlaybackController.shared.stop()
        await api.logout(deviceToken: apnsToken)
        keychain.clearSession()
        snapshotCache?.clearAll()
        mockStore.resetAll()
        hydratedFromDiskCache = false
        isBootstrappingChats = false
        LocalMediaResolver.clearImageCache()
        await MediaDiskCache.shared.clearAll()
        configuredAccounts = []
        liveStatusAccounts = []
        session = nil
        directChats = []
        archivedDirectChats = []
        groupChats = []
        followupItems = []
        closedFollowups = []
        activityLogs = []
        waAccounts = []
        ghostBatchesByChat = [:]
        crmNotificationsPending = []
        crmNotificationsAll = []
        crmNotifPendingCount = 0
        crmNotifLoading = false
        crmNotifError = nil
        crmCustomers = []
        crmCustomersLoading = false
        crmCustomersError = nil
        crmTodosActive = []
        crmTodosResolved = []
        crmTodosLoading = false
        crmTodosError = nil
        emailThreads = []
        emailCounts = .empty
        emailChannels = []
        emailGlobalPolicy = .default
        emailFilter = "all"
        emailStoreFilter = "all"
        emailLoading = false
        emailError = nil
        pendingDeepLinkEmailThreadId = nil
        pendingOpenNotificationsCenter = false
        pendingPosterPhotoByChat = [:]
        pendingPosterEmailAttachmentByThread = [:]
        directUnreadCount = 0
        groupUnreadCount = 0
        pushRegistered = false
        activeBanner = nil
        selectedAccountFilter = "all"
        directFilter = .all
        activeChatsRefreshTask?.cancel()
        activeChatsRefreshTask = nil
        selectedTab = 0
        didEnterBackground = false
        lastForegroundSyncAt = nil
        chatSyncSignalByChat = [:]
        storeRevision &+= 1
        syncAppIconBadge()
    }

    private func fetchChatsBundle(search: String, timeout: TimeInterval) async throws -> FetchedChatsBundle {
        async let direct = fetchChatsForCurrentScope(tab: "all", query: search, limit: 500, timeout: timeout)
        async let archived = fetchChatsForCurrentScope(tab: "archived", query: search, limit: 200, timeout: timeout)
        async let groups = fetchChatsForCurrentScope(tab: "groups", query: search, limit: 200, timeout: timeout)
        let (dRes, aRes, gRes) = try await (direct, archived, groups)
        return FetchedChatsBundle(direct: dRes, archived: aRes, groups: gRes)
    }

    private func applyFetchedChatsBundle(_ bundle: FetchedChatsBundle, search: String) {
        absorbMultiSiteMeta(from: bundle.direct)
        absorbMultiSiteMeta(from: bundle.groups)
        let fallbackSite = isMultiSiteSession ? "" : (bundle.direct.site.isEmpty ? (session?.site ?? "") : bundle.direct.site)
        if let chatAccs = bundle.direct.accounts, !chatAccs.isEmpty {
            configuredAccounts = fallbackSite.isEmpty ? chatAccs : chatAccs.map { $0.withSite(fallbackSite) }
            rebuildMergedAccounts(notify: false)
        }
        if let chatTags = bundle.direct.tags, !chatTags.isEmpty {
            mockStore.mergeOnlineTags(chatTags)
        }

        let directList = fallbackSite.isEmpty ? bundle.direct.chats : bundle.direct.chats.map { $0.withSite(fallbackSite) }
        let archivedList = fallbackSite.isEmpty ? bundle.archived.chats : bundle.archived.chats.map { $0.withSite(fallbackSite) }
        let groupList = fallbackSite.isEmpty ? bundle.groups.chats : bundle.groups.chats.map { $0.withSite(fallbackSite) }
        mockStore.hydrateOnlineChats(
            direct: directList,
            archived: archivedList,
            groups: groupList
        )
        directUnreadCount = bundle.direct.directUnreadCount
        groupUnreadCount = bundle.groups.groupUnreadCount
        lastEventSeq = max(bundle.direct.lastEventSeq, bundle.groups.lastEventSeq)
        errorMessage = nil
        syncFromMockStore(search: search)
        if search.isEmpty {
            persistColdStartSnapshot()
        }

        // Update app icon badge asynchronously off the pull-to-refresh critical path
        // so UIRefreshControl never stays suspended on SpringBoard XPC after List mutates.
        syncAppIconBadge()
    }

    private static func isCancellationError(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let urlErr = error as? URLError, urlErr.code == .cancelled { return true }
        let nsErr = error as NSError
        return nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled
    }

    func refreshAllChats(search: String = "", timeout: TimeInterval = 25) async {
        guard session != nil else { return }

        if search.isEmpty, let existing = activeChatsRefreshTask {
            await existing.value
            return
        }

        let task = Task<Void, Never> { @MainActor in
            do {
                let bundle = try await fetchChatsBundle(search: search, timeout: timeout)
                applyFetchedChatsBundle(bundle, search: search)
            } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
                await logout()
            } catch {
                if !Self.isCancellationError(error) {
                    errorMessage = error.localizedDescription
                }
            }
        }

        if search.isEmpty {
            activeChatsRefreshTask = task
            defer {
                if activeChatsRefreshTask == task {
                    activeChatsRefreshTask = nil
                }
            }
            await task.value
        } else {
            await task.value
        }
    }

    /// Dedicated interactive pull-to-refresh handler for SwiftUI `List.refreshable`:
    /// 1. Detaches the network fetch from SwiftUI `.refreshable` task cancellation so view updates never abort `URLSession`.
    /// 2. Enforces a short cosmetic floor (default 450ms) BEFORE committing the single atomic state update,
    ///    preventing UIKit's `UIRefreshControl` from getting stuck halfway when fast (<200ms) responses end mid-bounce.
    /// 3. Bounds each request to 12s so flaky mobile networks can never freeze the spinner indefinitely.
    func pullToRefreshChats(
        minimumDuration: Duration = .milliseconds(450),
        timeout: TimeInterval = 12,
        refreshWorkspaceMeta: Bool = false
    ) async {
        guard session != nil else { return }
        let clock = ContinuousClock()
        let started = clock.now

        if let existing = activeChatsRefreshTask {
            await existing.value
            let elapsed = clock.now - started
            if elapsed < minimumDuration {
                try? await Task.sleep(for: minimumDuration - elapsed)
            }
            return
        }

        let fetchTask = Task<PullRefreshOutcome, Never> {
            do {
                let bundle = try await self.fetchChatsBundle(search: "", timeout: timeout)
                return .success(bundle)
            } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
                return .unauthorized
            } catch {
                if Self.isCancellationError(error) { return .cancelled }
                return .failure(error.localizedDescription)
            }
        }

        let commitTask = Task<Void, Never> { @MainActor in
            let outcome = await fetchTask.value
            let elapsed = clock.now - started
            if elapsed < minimumDuration {
                try? await Task.sleep(for: minimumDuration - elapsed)
            }
            switch outcome {
            case let .success(bundle):
                applyFetchedChatsBundle(bundle, search: "")
                if refreshWorkspaceMeta {
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        await self.syncOnlineWorkspace()
                        await self.refreshNotifications(status: "pending", silent: true)
                        await self.refreshCRMTodos(status: "active", silent: true)
                        await self.refreshCRMCustomers(silent: true)
                    }
                }
            case .unauthorized:
                await logout()
            case let .failure(msg):
                errorMessage = msg
                showToast("刷新失败：\(msg)")
            case .cancelled:
                break
            }
        }

        activeChatsRefreshTask = commitTask
        defer {
            if activeChatsRefreshTask == commitTask {
                activeChatsRefreshTask = nil
            }
        }
        await commitTask.value
    }

    func refreshWAStatus() async {
        guard session != nil else { return }
        if let list = try? await fetchWAStatusForCurrentScope() {
            liveStatusAccounts = list
            rebuildMergedAccounts()
        }
    }

    private func rebuildMergedAccounts(notify: Bool = true) {
        var order: [String] = []
        var byKey: [String: WAAccountStatus] = [:]
        let defaultSite = isMultiSiteSession ? "" : (session?.site ?? "")

        for rawAcc in configuredAccounts where !rawAcc.account.isEmpty {
            let acc = defaultSite.isEmpty ? rawAcc : rawAcc.withSite(defaultSite)
            let key = acc.accountKey
            if byKey[key] == nil { order.append(key) }
            byKey[key] = acc
        }
        for rawLive in liveStatusAccounts where !rawLive.account.isEmpty {
            let live = defaultSite.isEmpty ? rawLive : rawLive.withSite(defaultSite)
            let key = live.accountKey
            if let existing = byKey[key] {
                let bestName = !existing.name.isEmpty && existing.name != existing.account
                    ? existing.name
                    : (!live.name.isEmpty ? live.name : existing.name)
                let rawPhone = !live.phone.isEmpty ? live.phone : existing.phone
                let normalizedPhone = (!rawPhone.isEmpty && !rawPhone.hasPrefix("+") && rawPhone.allSatisfy(\.isNumber))
                    ? "+\(rawPhone)"
                    : rawPhone
                byKey[key] = WAAccountStatus(
                    site: !live.site.isEmpty ? live.site : existing.site,
                    account: live.account,
                    state: live.state,
                    phone: normalizedPhone,
                    name: bestName,
                    restricted: live.restricted
                )
            } else {
                order.append(key)
                let normalizedPhone = (!live.phone.isEmpty && !live.phone.hasPrefix("+") && live.phone.allSatisfy(\.isNumber))
                    ? "+\(rawPhoneNormalized(live.phone))"
                    : live.phone
                byKey[key] = WAAccountStatus(
                    site: live.site,
                    account: live.account,
                    state: live.state,
                    phone: normalizedPhone,
                    name: live.name,
                    restricted: live.restricted
                )
            }
        }

        let merged = order.compactMap { byKey[$0] }
        mockStore.hydrateOnlineAccounts(merged)
        waAccounts = merged
        if selectedAccountFilter != "all" {
            let validSite = selectedAccountFilter.hasPrefix("site:") && boundSites.contains(String(selectedAccountFilter.dropFirst(5)))
            let validAcc = merged.contains(where: { $0.accountKey == selectedAccountFilter || $0.account == selectedAccountFilter })
            if !validSite && !validAcc {
                selectedAccountFilter = "all"
            }
        }
        if notify {
            storeRevision &+= 1
        }
    }

    private func rawPhoneNormalized(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Returns non-shared tag definitions that should be lazily ensured on secondary sub-sites when assigning tags (A4 unified tag口径).
    func ensureTagDefs(for tagIds: [String]) -> [CustomerTagDef]? {
        guard isMultiSiteSession else { return nil }
        let wanted = Set(tagIds)
        let defs = mockStore.tagDefs.filter { !$0.shared && wanted.contains($0.id) }
        return defs.isEmpty ? nil : defs
    }

    /// Returns chat group definitions that should be lazily ensured on secondary sub-sites when assigning groups (A4 unified group口径).
    func ensureChatGroupDefs(for groupIds: [String]) -> [ChatGroupDef]? {
        guard isMultiSiteSession else { return nil }
        let wanted = Set(groupIds)
        let defs = mockStore.chatGroups.filter { wanted.contains($0.id) }
        return defs.isEmpty ? nil : defs
    }

    /// Re-projects the in-memory live online workspace cache (after server hydration or optimistic writes).
    func syncFromMockStore(search: String = "") {
        directChats = mockStore.listDirect(search: search, accountFilter: selectedAccountFilter)
        archivedDirectChats = mockStore.listArchived(search: search, accountFilter: selectedAccountFilter)
        groupChats = mockStore.listGroups(search: search, accountFilter: selectedAccountFilter)
        followupItems = mockStore.followupOverviewItems()
        closedFollowups = mockStore.closedFollowupCustomers()
        activityLogs = mockStore.allActivityLogs()
        waAccounts = mockStore.waAccounts
        storeRevision &+= 1
    }

    /// Hydrates full CRM workspace (accounts, tags, groups, follow-ups, orders, activities, AI personas, scripts, materials) from live APIs.
    func syncOnlineWorkspace() async {
        guard let session else { return }
        mockStore.hydrateOnlineIdentity(site: session.site, displayName: session.displayName)

        async let metaTask = try? fetchWorkspaceMetaForCurrentScope()
        async let sharedTask = try? api.fetchSharedAssets()
        async let scriptsTask = try? api.fetchScriptsLibrary()
        async let matsTask = try? api.fetchMaterialsLibrary()

        let meta = await metaTask
        let shared = await sharedTask

        if let meta {
            if !meta.siteStatuses.isEmpty {
                siteStatuses = meta.siteStatuses
            }
            if !meta.accounts.isEmpty {
                let fallbackSite = isMultiSiteSession ? "" : (meta.site.isEmpty ? session.site : meta.site)
                configuredAccounts = fallbackSite.isEmpty ? meta.accounts : meta.accounts.map { $0.withSite(fallbackSite) }
                rebuildMergedAccounts()
            }

            // Merge sub-site private tags with team-shared tags from /api/site/shared
            var mergedTags = meta.tags
            var seenTagIds = Set(mergedTags.map(\.id))
            if let shared {
                for grp in shared.tagGroups {
                    for t in grp.tags ?? [] where !seenTagIds.contains(t.id) {
                        seenTagIds.insert(t.id)
                        mergedTags.append(CustomerTagDef(
                            id: t.id,
                            name: t.name,
                            color: t.color ?? "blue",
                            groupName: grp.name,
                            shared: true
                        ))
                    }
                }
            }

            // Merge sub-site AI personas with team-shared AI personas from /api/site/shared
            var mergedPersonas = meta.personas
            var seenPersonaIds = Set(mergedPersonas.map(\.id))
            if let shared {
                for p in shared.personas where !seenPersonaIds.contains(p.id) {
                    seenPersonaIds.insert(p.id)
                    mergedPersonas.append(p)
                }
            }
            let effectiveDefaultPersona = !meta.defaultPersonaId.isEmpty
                ? meta.defaultPersonaId
                : (shared?.defaultPersona ?? mergedPersonas.first?.id ?? "")

            mockStore.hydrateOnlineCRM(
                tags: mergedTags,
                chatGroups: meta.chatGroups,
                tasksByCustomer: meta.tasksByCustomer,
                ordersByCustomer: meta.ordersByCustomer,
                activitiesByCustomer: meta.activitiesByCustomer,
                personas: mergedPersonas,
                defaultPersonaId: effectiveDefaultPersona,
                repNamesByAccount: meta.repNamesByAccount,
                notesByChat: meta.notesByChat,
                countryByChat: meta.countryByChat
            )
        } else if let shared {
            // Even if workspace meta momentarily failed, hydrate shared personas/tags cleanly
            mockStore.personas = shared.personas
            if !shared.defaultPersona.isEmpty {
                mockStore.subsiteDefaultPersonaId = shared.defaultPersona
            }
        }

        if let sRes = await scriptsTask {
            mockStore.hydrateOnlineLibraryZones(sRes.zones)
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
            mockStore.hydrateOnlineLibraryZones(mRes.zones)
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

        syncFromMockStore()
    }

    /// Dispatches a server write after optimistic local cache update; shows toast on failure.
    func runOnlineSync(_ label: String, refreshWorkspace: Bool = false, _ op: @escaping @MainActor () async throws -> Void) {
        guard session != nil else { return }
        Task {
            do {
                try await op()
                if refreshWorkspace {
                    await syncOnlineWorkspace()
                    await refreshAllChats()
                }
            } catch {
                showToast("\(label)同步失败：\(error.localizedDescription)")
            }
        }
    }

    func fetchRemoteImage(cacheKey: String, maxPixelSize: CGFloat, fetcher: @escaping @MainActor () async throws -> Data) async -> UIImage? {
        if let hit = LocalMediaResolver.cachedImage(forKey: cacheKey) {
            return hit
        }
        // Check persistent SSD cache first so cold-launched avatars render without crossing the network
        if let diskFile = await MediaDiskCache.shared.existingFile(cacheKey: cacheKey) {
            let url = diskFile.fileURL
            let decoded: UIImage? = await Task.detached(priority: .userInitiated) {
                guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
                return LocalMediaResolver.cacheDownsampledData(data, forKey: cacheKey, maxPixelSize: maxPixelSize)
            }.value
            if let decoded {
                return decoded
            }
        }
        guard session != nil else { return nil }
        guard let data = try? await fetcher(), !data.isEmpty else { return nil }
        _ = try? await MediaDiskCache.shared.storeLocalData(
            cacheKey: cacheKey,
            data: data,
            contentType: "image/jpeg",
            fileName: "thumb.jpg"
        )
        return await Task.detached(priority: .userInitiated) {
            LocalMediaResolver.cacheDownsampledData(data, forKey: cacheKey, maxPixelSize: maxPixelSize)
        }.value
    }

    func chatSyncSignal(for chatId: String) -> Int {
        chatSyncSignalByChat[chatId] ?? 0
    }

    func bumpChatSyncSignal(chatId: String) {
        let trimmed = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        chatSyncSignalByChat[trimmed, default: 0] &+= 1
    }

    /// Gracefully pauses the live SSE socket before iOS suspends the process so resuming foreground
    /// never stalls on a half-open dead socket.
    func handleAppDidEnterBackground() {
        didEnterBackground = true
        stopLiveSSE()
        persistColdStartSnapshot()
        syncAppIconBadge()
    }

    /// Runs whenever the app returns to `.active` (unlocking phone, switching back from another app,
    /// or tapping an APNs banner): immediately checks version, reconnects SSE, and syncs live chats/CRM.
    func handleAppDidBecomeActive() async {
        await refreshVersionStatus()
        guard session != nil else { return }

        let wasBackgrounded = didEnterBackground
        didEnterBackground = false

        // Skip duplicating initial cold-launch bootstrap when Stage-1 & SSE are already starting.
        if !wasBackgrounded && (isBootstrappingChats || sseTask != nil) {
            return
        }

        let now = Date()
        if !wasBackgrounded, let last = lastForegroundSyncAt, now.timeIntervalSince(last) < 1.5 {
            if sseTask == nil {
                startLiveSSE()
            }
            return
        }
        lastForegroundSyncAt = now

        // Silently pick up any supervisor multi-site binding changes before reconnecting SSE!
        _ = await syncAuthorizedSitesFromServer()

        // Restart clean SSE stream and nudge any open ChatDetailView to fetch fresh messages immediately.
        startLiveSSE()
        foregroundResumeNonce &+= 1

        async let chatsTask: Void = refreshAllChats(timeout: 15)
        async let notifsTask: Void = refreshNotifications(status: "pending", silent: true)
        async let emailsTask: Void = refreshEmailThreads(silent: true, timeout: 15)
        async let todosTask: Void = refreshCRMTodos(status: "active", silent: true)
        async let salesTask: Bool = refreshTodaySalesLiveActivity(forceStart: false)
        _ = await (chatsTask, notifsTask, emailsTask, todosTask, salesTask)
        syncAppIconBadge()
    }

    @discardableResult
    func refreshTodaySalesLiveActivity(forceStart: Bool = false) async -> Bool {
        guard let session else { return false }
        liveActivityManager.startObservingTokens(api: api)
        do {
            let summary = try await api.fetchTodaySalesSummary(tzOffsetMinutes: 480)
            todaySalesSummary = summary
            let siteLabel: String
            if session.role == "admin" || session.role == "supervisor" {
                siteLabel = "全站汇总"
            } else if session.isMultiSite {
                siteLabel = session.displayName.isEmpty ? session.site : session.displayName
            } else {
                siteLabel = session.site
            }
            return await liveActivityManager.sync(summary: summary, siteLabel: siteLabel, forceStart: forceStart)
        } catch {
            return false
        }
    }

    func dismissSalesLiveActivity() async {
        await liveActivityManager.endAll()
        showToast("已关闭锁屏成交实时卡片")
    }

    func handleDeepLinkURL(_ url: URL) {
        guard url.scheme?.lowercased() == "wadesk" else { return }
        let host = (url.host ?? "").lowercased()
        switch host {
        case "notifications", "sales":
            openSystemNotificationsFromPush()
        case "chat":
            let cid = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !cid.isEmpty {
                openChatFromPush(cid)
            }
        case "email":
            let tid = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !tid.isEmpty {
                openEmailThreadFromNotification(tid)
            }
        default:
            break
        }
    }

    func handleForegroundChatPush(chatId: String, site: String = "") async {
        guard session != nil else { return }
        if !chatId.isEmpty {
            let key = ChatSummary.makeCompositeKey(site: site, chatId: chatId)
            bumpChatSyncSignal(chatId: key)
            if key != chatId { bumpChatSyncSignal(chatId: chatId) }
        } else {
            foregroundResumeNonce &+= 1
        }
        if sseTask == nil {
            startLiveSSE()
        }
        await refreshAllChats(timeout: 15)
        syncAppIconBadge()
    }

    func startLiveSSE() {
        guard session != nil else { return }
        sseTask?.cancel()
        sseTask = Task {
            while !Task.isCancelled {
                do {
                    sseConnected = true
                    let stream = isMultiSiteSession
                        ? await api.streamMultiEvents(cursorsBySite: cursorsBySite)
                        : await api.streamEvents(after: lastEventSeq)
                    for try await event in stream {
                        if Task.isCancelled { break }
                        handleIncomingSSEEvent(event)
                    }
                } catch {
                    sseConnected = false
                }
                if Task.isCancelled { break }
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    /// Processes a single parsed SSE frame without blocking the byte stream reader, coalescing bursts
    /// of ack/sent events into a single fast chat refresh while signaling open chat details immediately.
    func handleIncomingSSEEvent(_ event: MobileSSEEvent) {
        guard let data = event.data.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }
        if event.event == "ready" {
            if let cursor = obj["cursor"] as? Int, cursor > lastEventSeq {
                lastEventSeq = cursor
            }
            if let cursors = obj["cursors"] as? [String: Int] {
                for (sid, cur) in cursors {
                    cursorsBySite[sid] = max(cursorsBySite[sid] ?? 0, cur)
                }
            }
            return
        }
        if event.event == "site_ready" {
            if let sid = obj["site"] as? String, !sid.isEmpty, let cur = obj["cursor"] as? Int {
                cursorsBySite[sid.lowercased()] = max(cursorsBySite[sid.lowercased()] ?? 0, cur)
            }
            return
        }
        guard event.event == "wa" else { return }
        let evSite = (obj["site"] as? String ?? session?.site ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let seq = obj["seq"] as? Int {
            if !evSite.isEmpty {
                cursorsBySite[evSite] = max(cursorsBySite[evSite] ?? 0, seq)
            }
            lastEventSeq = max(lastEventSeq, seq)
        }
        let chatId = (obj["chat"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !chatId.isEmpty {
            let key = ChatSummary.makeCompositeKey(site: evSite, chatId: chatId)
            bumpChatSyncSignal(chatId: key)
            if key != chatId { bumpChatSyncSignal(chatId: chatId) }
        } else {
            foregroundResumeNonce &+= 1
        }
        scheduleCoalescedSSERefresh()
    }

    private func scheduleCoalescedSSERefresh() {
        sseRefreshTask?.cancel()
        sseRefreshTask = Task { @MainActor [weak self] in
            // 120ms micro-coalesce absorbs rapid message.sent + multiple message.ack bursts cleanly
            try? await Task.sleep(for: .milliseconds(120))
            guard let self, !Task.isCancelled, self.session != nil else { return }
            await self.refreshAllChats(timeout: 15)
        }
    }

    func stopLiveSSE() {
        sseTask?.cancel()
        sseTask = nil
        sseRefreshTask?.cancel()
        sseRefreshTask = nil
        sseConnected = false
    }

    // MARK: - Chat List Mutations (Optimistic + Live Server Sync)

    func toggleUnread(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextUnread = chat.unread == 0
        let unreadNum = nextUnread ? 1 : 0
        mockStore.toggleUnread(chatId: chat.compositeKey)
        syncFromMockStore()
        recomputeLocalUnreadCounts()
        syncAppIconBadge()
        persistColdStartSnapshot()
        Task {
            var waSynced = false
            do {
                try await api.markRead(account: chat.account, chatId: chat.chatId, unread: nextUnread, site: chat.site)
                waSynced = true
            } catch {
                waSynced = false
            }
            var docSynced = false
            do {
                try await api.patchCustomer(chatId: chat.chatId, unread: unreadNum, site: chat.site)
                docSynced = true
            } catch {
                docSynced = false
            }
            if !waSynced && !docSynced {
                showToast(nextUnread ? "设为未读同步失败" : "标为已读同步失败")
            } else if !waSynced && docSynced {
                showToast(nextUnread ? "已标为未读（仅 SCRM 本地）" : "已标为已读（仅 SCRM 本地）")
            }
            await refreshAllChats()
            syncAppIconBadge()
        }
    }

    func togglePin(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextPinned = !chat.pinned
        mockStore.togglePinned(chatId: chat.compositeKey)
        syncFromMockStore()
        Task {
            try? await api.setPinned(account: chat.account, chatId: chat.chatId, pinned: nextPinned, site: chat.site)
            await refreshAllChats()
        }
    }

    func toggleStar(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextStar = !chat.star
        mockStore.toggleStar(chatId: chat.compositeKey)
        syncFromMockStore()
        Task {
            try? await api.patchCustomer(chatId: chat.chatId, star: nextStar, site: chat.site)
            await refreshAllChats()
        }
    }

    func toggleMute(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextMuted = !chat.muted
        mockStore.toggleMuted(chatId: chat.compositeKey)
        syncFromMockStore()
        Task {
            try? await api.setMuted(account: chat.account, chatId: chat.chatId, muted: nextMuted, site: chat.site)
            await refreshAllChats()
        }
    }

    func toggleArchived(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextArchived = !chat.archived
        mockStore.toggleArchived(chatId: chat.compositeKey)
        syncFromMockStore()
        Task {
            try? await api.setArchived(account: chat.account, chatId: chat.chatId, archived: nextArchived, site: chat.site)
            await refreshAllChats()
        }
    }

    func markChatRead(chatId: String) {
        guard let chat = chatById(chatId), chat.unread > 0 else { return }
        mockStore.markRead(chatId: chat.compositeKey)
        syncFromMockStore()
        recomputeLocalUnreadCounts()
        syncAppIconBadge()
        persistColdStartSnapshot()
        Task {
            _ = try? await api.markRead(account: chat.account, chatId: chat.chatId, unread: false, site: chat.site)
            _ = try? await api.patchCustomer(chatId: chat.chatId, unread: 0, site: chat.site)
            await refreshAllChats()
            syncAppIconBadge()
        }
    }

    // MARK: - V2 Unified CRM Hub Sync & L1/L2 360 Dossier Cache

    func refreshCRMCustomers(silent: Bool = false) async {
        guard session != nil else { return }
        if !silent {
            crmCustomersLoading = true
            crmCustomersError = nil
        }
        defer {
            if !silent { crmCustomersLoading = false }
        }
        do {
            let res = try await api.fetchCRMCustomers()
            crmCustomers = res.items
            crmCustomersError = nil
            persistColdStartSnapshot()
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            if !silent && !Self.isCancellationError(error) {
                crmCustomersError = error.localizedDescription
            }
        }
    }

    func refreshCRMTodos(status: String = "active", silent: Bool = false) async {
        guard session != nil else { return }
        if !silent {
            crmTodosLoading = true
            crmTodosError = nil
        }
        defer {
            if !silent { crmTodosLoading = false }
        }
        do {
            let res = try await api.fetchCRMTodos(status: status)
            if status == "resolved" {
                crmTodosResolved = res.items
            } else {
                crmTodosActive = res.items
                persistColdStartSnapshot()
            }
            crmTodosError = nil
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            if !silent && !Self.isCancellationError(error) {
                crmTodosError = error.localizedDescription
            }
        }
    }

    func resolveCRMTodo(_ todo: CRMTodoItem, status: String = "resolved", reason: String = "") async -> Bool {
        guard session != nil else { return false }
        do {
            let _ = try await api.resolveCRMTodo(id: todo.id, status: status, reason: reason)
            crmTodosActive.removeAll { $0.id == todo.id }
            persistColdStartSnapshot()
            showToast(status == "dismissed" ? "已忽略该条待办" : "已标为已处理")
            Task { @MainActor [weak self] in
                await self?.refreshCRMTodos(status: "active", silent: true)
                await self?.refreshCRMTodos(status: "resolved", silent: true)
            }
            return true
        } catch {
            showToast("处理失败：\(error.localizedDescription)")
            return false
        }
    }

    func customer360CacheKey(chat: ChatSummary) -> String {
        if !chat.chatId.isEmpty { return "chat:\(chat.chatId)" }
        if !chat.customerId.isEmpty { return "cid:\(chat.customerId)" }
        return "phone:\(chat.phone.filter(\.isNumber))"
    }

    func cachedCustomer360(key: String) -> CRMCustomer360? {
        guard !key.isEmpty else { return nil }
        if let hit = cachedCustomer360ByKey[key] {
            return hit.customer
        }
        guard let session,
              let disk = snapshotCache?.loadCustomer360(site: session.site, username: session.username, cacheKey: key) else {
            return nil
        }
        cachedCustomer360ByKey[key] = disk
        return disk.customer
    }

    func storeCustomer360(_ customer: CRMCustomer360, extraKeys: [String] = []) {
        guard let session else { return }
        var keys = Set(extraKeys.filter { !$0.isEmpty })
        if !customer.id.isEmpty { keys.insert("cid:\(customer.id)") }
        for key in keys {
            let entry = CachedCRMCustomer360(
                site: session.site,
                username: session.username,
                cacheKey: key,
                customer: customer
            )
            cachedCustomer360ByKey[key] = entry
            snapshotCache?.saveCustomer360Async(entry)
        }
    }

    func loadCRMCustomer360(chat: ChatSummary) async throws -> CRMCustomer360? {
        let key = customer360CacheKey(chat: chat)
        let fetched = try await api.lookupCRMCustomer(
            waChat: chat.chatId,
            phone: chat.phone,
            legacyId: chat.customerId
        )
        if let fetched {
            storeCustomer360(fetched, extraKeys: [key])
        }
        return fetched
    }

    func loadCRMCustomer360(customerId: String) async throws -> CRMCustomer360? {
        let fetched = try await api.fetchCRMCustomer360(customerId: customerId)
        if let fetched {
            storeCustomer360(fetched, extraKeys: ["cid:\(customerId)"])
        }
        return fetched
    }

    /// Resolves the canonical V2 CRM customerId for a WhatsApp chat from L1/L2 360 cache or hydrated V2 roster.
    func findCRMCustomerId(forChat chat: ChatSummary) -> String {
        let key = customer360CacheKey(chat: chat)
        if let cached = cachedCustomer360(key: key), !cached.id.isEmpty {
            return cached.id
        }
        if let byChat = crmCustomers.first(where: { !$0.waAvatarChat.isEmpty && $0.waAvatarChat == chat.chatId }) {
            return byChat.id
        }
        let digits = chat.phone.filter(\.isNumber)
        if digits.count >= 7,
           let byPhone = crmCustomers.first(where: { $0.primaryPhone.filter(\.isNumber) == digits }) {
            return byPhone.id
        }
        return ""
    }

    /// Finds matching local WhatsApp chat by customerId, chatId, or normalized phone digits (without switching tab).
    func findChatForCRMCustomer(customerId: String = "", waChat: String = "", phone: String = "") -> ChatSummary? {
        if !waChat.isEmpty, let byChat = chatById(waChat) {
            return byChat
        }
        if !customerId.isEmpty, let byCid = mockStore.chat(byCustomerId: customerId) {
            return byCid
        }
        let digits = phone.filter(\.isNumber)
        if digits.count >= 7 {
            if let hit = mockStore.allDirectUnfiltered().first(where: {
                $0.phone.filter(\.isNumber) == digits || $0.chatId.hasPrefix(digits)
            }) {
                return hit
            }
        }
        return nil
    }

    /// Opens an existing email thread matching customerId or email, or switches to Email tab.
    func openEmailForCRMCustomer(customerId: String = "", email: String = "", threadId: String = "") -> Bool {
        if !threadId.isEmpty {
            openEmailThreadFromNotification(threadId)
            return true
        }
        let lowerEmail = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let hit = emailThreads.first(where: {
            (!customerId.isEmpty && $0.customerId == customerId)
                || (!lowerEmail.isEmpty && $0.customerEmail.lowercased() == lowerEmail)
        }) {
            openEmailThreadFromNotification(hit.id)
            return true
        }
        if !lowerEmail.isEmpty {
            selectedTab = 2
            return true
        }
        return false
    }

    // MARK: - System Notifications & Email Workbench Sync

    func refreshNotifications(status: String = "pending", silent: Bool = false) async {
        guard session != nil else { return }
        if !silent {
            crmNotifLoading = true
            crmNotifError = nil
        }
        defer {
            if !silent { crmNotifLoading = false }
        }
        do {
            let res = try await api.fetchNotifications(status: status, limit: 80)
            crmNotifPendingCount = res.pendingCount
            if status == "all" {
                crmNotificationsAll = res.items
                crmNotificationsPending = res.items.filter(\.isPending)
            } else {
                crmNotificationsPending = res.items
            }
            crmNotifError = nil
            syncAppIconBadge()
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            if !silent && !Self.isCancellationError(error) {
                crmNotifError = error.localizedDescription
            }
        }
    }

    func actOnNotification(id: String, action: String) async {
        guard session != nil else { return }
        do {
            let res = try await api.actOnNotification(id: id, action: action)
            crmNotificationsPending.removeAll { $0.id == id }
            crmNotifPendingCount = max(0, crmNotifPendingCount - 1)
            syncAppIconBadge()
            if action == "approve", let up = res.upgraded, let to = up.toTier, !to.isEmpty {
                showToast("已审批升级至 \(to) 级")
            } else if action == "dismiss" {
                showToast("已忽略该通知")
            } else {
                showToast("已标为已读")
            }
            await refreshNotifications(status: "all", silent: true)
            if action == "approve" {
                await refreshAllChats()
            }
        } catch {
            showToast("操作失败：\(error.localizedDescription)")
        }
    }

    func refreshEmailThreads(
        filter: String? = nil,
        storeId: String? = nil,
        query: String = "",
        silent: Bool = false,
        timeout: TimeInterval = 20
    ) async {
        guard session != nil else { return }
        let targetFilter = filter ?? emailFilter
        let targetStore = storeId ?? emailStoreFilter
        if !silent {
            emailLoading = true
            emailError = nil
        }
        defer {
            if !silent { emailLoading = false }
        }
        do {
            let res = try await api.fetchEmailThreads(
                filter: targetFilter,
                storeId: targetStore == "all" ? "" : targetStore,
                query: query,
                limit: 80,
                offset: 0,
                timeout: timeout
            )
            emailThreads = res.items
            emailCounts = res.counts
            if !res.availableChannels.isEmpty {
                emailChannels = res.availableChannels
            }
            emailGlobalPolicy = res.globalPolicy
            emailError = nil
            syncAppIconBadge()
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            if !silent && !Self.isCancellationError(error) {
                emailError = error.localizedDescription
            }
        }
    }

    func pullToRefreshEmails(query: String = "", minimumDuration: Duration = .milliseconds(420)) async {
        guard session != nil else { return }
        let clock = ContinuousClock()
        let started = clock.now
        let targetFilter = emailFilter
        let targetStore = emailStoreFilter
        let fetchTask = Task<Result<EmailThreadsResponse, Error>, Never> {
            do {
                let res = try await self.api.fetchEmailThreads(
                    filter: targetFilter,
                    storeId: targetStore == "all" ? "" : targetStore,
                    query: query,
                    limit: 80,
                    offset: 0,
                    timeout: 12
                )
                return .success(res)
            } catch {
                return .failure(error)
            }
        }
        let result = await fetchTask.value
        let elapsed = clock.now - started
        if elapsed < minimumDuration {
            try? await Task.sleep(for: minimumDuration - elapsed)
        }
        switch result {
        case let .success(res):
            emailThreads = res.items
            emailCounts = res.counts
            if !res.availableChannels.isEmpty {
                emailChannels = res.availableChannels
            }
            emailGlobalPolicy = res.globalPolicy
            emailError = nil
            syncAppIconBadge()
        case let .failure(error):
            if case let MobileAPIError.httpStatus(code, _) = error, code == 401 {
                await logout()
            } else if !Self.isCancellationError(error) {
                emailError = error.localizedDescription
                showToast("邮件刷新失败：\(error.localizedDescription)")
            }
        }
    }

    func openEmailThreadFromNotification(_ threadId: String) {
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        pendingDeepLinkEmailThreadId = trimmed
        selectedTab = 2
    }

    func openSystemNotificationsFromPush() {
        pendingOpenNotificationsCenter = true
        selectedTab = 4
        Task {
            await refreshNotifications(status: "pending", silent: true)
        }
    }

    /// Finds matching local WhatsApp chat by customerId, chatId, or normalized phone digits and navigates to it.
    func openChatForCRMCustomer(customerId: String, phone: String, site: String = "") -> Bool {
        if !customerId.isEmpty, let byCid = mockStore.chat(byCustomerId: customerId, site: site) {
            openChatFromPush(byCid.chatId, site: byCid.site)
            return true
        }
        let digits = phone.filter(\.isNumber)
        if digits.count >= 7 {
            let pool = mockStore.allDirectUnfiltered()
            if !site.isEmpty,
               let exact = pool.first(where: { $0.site == site.lowercased() && ($0.phone.filter(\.isNumber) == digits || $0.chatId.hasPrefix(digits)) }) {
                openChatFromPush(exact.chatId, site: exact.site)
                return true
            }
            if let hit = pool.first(where: {
                $0.phone.filter(\.isNumber) == digits || $0.chatId.hasPrefix(digits)
            }) {
                openChatFromPush(hit.chatId, site: hit.site)
                return true
            }
        }
        return false
    }

    // MARK: - Follow-up Closed Loop Actions (1:1 Desktop)

    func jumpToFollowupCenter(customerId: String) {
        followupFocusCustomerId = customerId
        selectedTab = 3
    }

    func openDirectFilterFromDashboard(_ filter: DirectChatFilter) {
        directFilter = filter
        selectedTab = 0
    }

    func openChatFromPush(_ chatId: String, site: String = "") {
        let cleanSite = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let key = ChatSummary.makeCompositeKey(site: cleanSite, chatId: chatId)
        if chatId.hasSuffix("@g.us") || groupChats.contains(where: { $0.compositeKey == key || $0.chatId == chatId }) {
            selectedTab = 1
        } else {
            selectedTab = 0
        }
        pendingDeepLinkChatId = key
        activeBanner = nil
        bumpChatSyncSignal(chatId: key)
        if key != chatId { bumpChatSyncSignal(chatId: chatId) }
        if session != nil {
            Task { @MainActor [weak self] in
                await self?.refreshAllChats(timeout: 15)
            }
        }
    }

    func openChatWithPrefilledDraft(_ chatId: String, text: String, site: String = "") {
        let key = ChatSummary.makeCompositeKey(site: site, chatId: chatId)
        pendingComposerDraftByChat[key] = text
        openChatFromPush(chatId, site: site)
    }

    func stageOrderPosterForWhatsApp(chatId: String, site: String = "", data: Data, filename: String, mimeType: String = "image/jpeg", navigate: Bool = true) {
        let trimmed = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !data.isEmpty else { return }
        let key = ChatSummary.makeCompositeKey(site: site, chatId: trimmed)
        pendingPosterPhotoByChat[key] = PendingPosterMedia(
            data: data,
            filename: filename.isEmpty ? "VialCove_Order_Poster.jpg" : filename,
            mimeType: mimeType
        )
        if navigate {
            openChatFromPush(trimmed, site: site)
        }
    }

    @discardableResult
    func stageOrderPosterForEmail(
        threadId: String = "",
        customerId: String = "",
        email: String = "",
        data: Data,
        filename: String,
        mimeType: String = "image/jpeg"
    ) -> Bool {
        guard !data.isEmpty else { return false }
        let resolvedThreadId: String
        if !threadId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedThreadId = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            let lowerEmail = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let hit = emailThreads.first(where: {
                (!customerId.isEmpty && $0.customerId == customerId)
                    || (!lowerEmail.isEmpty && $0.customerEmail.lowercased() == lowerEmail)
            }) {
                resolvedThreadId = hit.id
            } else {
                return false
            }
        }
        let att = EmailOutboundAttachment(
            filename: filename.isEmpty ? "VialCove_Order_Poster.jpg" : filename,
            contentType: mimeType.isEmpty ? "image/jpeg" : mimeType,
            data: data
        )
        pendingPosterEmailAttachmentByThread[resolvedThreadId] = att
        openEmailThreadFromNotification(resolvedThreadId)
        return true
    }

    func chatById(_ key: String) -> ChatSummary? {
        directChats.first(where: { $0.compositeKey == key })
            ?? archivedDirectChats.first(where: { $0.compositeKey == key })
            ?? groupChats.first(where: { $0.compositeKey == key })
            ?? directChats.first(where: { $0.chatId == key })
            ?? archivedDirectChats.first(where: { $0.chatId == key })
            ?? groupChats.first(where: { $0.chatId == key })
            ?? mockStore.chat(by: key)
    }

    func requestPushPermissionAndRegister() async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        if granted {
            UIApplication.shared.registerForRemoteNotifications()
            syncAppIconBadge()
        }
    }

    func updateGroupPushMute(_ muted: Bool) async {
        muteGroupPush = muted
        guard let token = apnsToken else { return }
        await handleReceivedAPNsToken(token)
    }

    private func handleReceivedAPNsToken(_ token: String) async {
        apnsToken = token
        guard session != nil else { return }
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
