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
    let mockStore = MockWorkspaceStore()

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
    private var activeChatsRefreshTask: Task<Void, Never>?
    private var configuredAccounts: [WAAccountStatus] = []
    private var liveStatusAccounts: [WAAccountStatus] = []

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
        if let session {
            mockStore.resetAll()
            configuredAccounts = []
            liveStatusAccounts = []
            await api.configure(token: session.token, site: session.site)
            await hydrateAllOnlineData()
            await requestPushPermissionAndRegister()
            startLiveSSE()
        }
        versionInfo = try? await api.checkVersion(currentVersion: appVersion)
    }

    func login(username: String, password: String) async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            let res = try await api.login(username: username.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            let stored = StoredSession(token: res.token, site: res.site, username: res.user.username, displayName: res.user.name, role: res.user.role)
            try keychain.saveSession(stored)
            mockStore.resetAll()
            configuredAccounts = []
            liveStatusAccounts = []
            selectedAccountFilter = "all"
            directFilter = .all
            self.session = stored
            await hydrateAllOnlineData()
            await requestPushPermissionAndRegister()
            startLiveSSE()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Hydrates workspace metadata (tags, groups, accounts, shared personas, scripts, materials) first
    /// alongside live WA status, catalog snapshot, and complete direct/archived/group chats.
    private func hydrateAllOnlineData() async {
        guard session != nil else { return }
        async let wsTask: Void = syncOnlineWorkspace()
        async let waTask: Void = refreshWAStatus()
        async let catTask: Void = syncCatalog(force: false)
        async let chatsTask: Void = refreshAllChats()
        _ = await (wsTask, waTask, catTask, chatsTask)
        syncFromMockStore()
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
        VoicePlaybackController.shared.stop()
        await api.logout(deviceToken: apnsToken)
        keychain.clearSession()
        mockStore.resetAll()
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
        directUnreadCount = 0
        groupUnreadCount = 0
        pushRegistered = false
        activeBanner = nil
        selectedAccountFilter = "all"
        directFilter = .all
        activeChatsRefreshTask?.cancel()
        activeChatsRefreshTask = nil
        selectedTab = 0
        storeRevision &+= 1
    }

    private func fetchChatsBundle(search: String, timeout: TimeInterval) async throws -> FetchedChatsBundle {
        async let direct = api.fetchChats(tab: "all", query: search, limit: 500, timeout: timeout)
        async let archived = api.fetchChats(tab: "archived", query: search, limit: 200, timeout: timeout)
        async let groups = api.fetchChats(tab: "groups", query: search, limit: 200, timeout: timeout)
        let (dRes, aRes, gRes) = try await (direct, archived, groups)
        return FetchedChatsBundle(direct: dRes, archived: aRes, groups: gRes)
    }

    private func applyFetchedChatsBundle(_ bundle: FetchedChatsBundle, search: String) {
        if let chatAccs = bundle.direct.accounts, !chatAccs.isEmpty {
            configuredAccounts = chatAccs
            rebuildMergedAccounts(notify: false)
        }

        mockStore.hydrateOnlineChats(
            direct: bundle.direct.chats,
            archived: bundle.archived.chats,
            groups: bundle.groups.chats
        )
        directUnreadCount = bundle.direct.directUnreadCount
        groupUnreadCount = bundle.groups.groupUnreadCount
        lastEventSeq = max(bundle.direct.lastEventSeq, bundle.groups.lastEventSeq)
        errorMessage = nil
        syncFromMockStore(search: search)

        // Update app icon badge asynchronously off the pull-to-refresh critical path
        // so UIRefreshControl never stays suspended on SpringBoard XPC after List mutates.
        let totalUnread = bundle.direct.directUnreadCount + bundle.groups.groupUnreadCount
        Task {
            try? await UNUserNotificationCenter.current().setBadgeCount(totalUnread)
        }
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
    func pullToRefreshChats(minimumDuration: Duration = .milliseconds(450), timeout: TimeInterval = 12) async {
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
        if let list = try? await api.fetchWAStatus() {
            liveStatusAccounts = list
            rebuildMergedAccounts()
        }
    }

    private func rebuildMergedAccounts(notify: Bool = true) {
        var order: [String] = []
        var byId: [String: WAAccountStatus] = [:]

        for acc in configuredAccounts where !acc.account.isEmpty {
            if byId[acc.account] == nil { order.append(acc.account) }
            byId[acc.account] = acc
        }
        for live in liveStatusAccounts where !live.account.isEmpty {
            if let existing = byId[live.account] {
                let bestName = !existing.name.isEmpty && existing.name != existing.account
                    ? existing.name
                    : (!live.name.isEmpty ? live.name : existing.name)
                let rawPhone = !live.phone.isEmpty ? live.phone : existing.phone
                let normalizedPhone = (!rawPhone.isEmpty && !rawPhone.hasPrefix("+") && rawPhone.allSatisfy(\.isNumber))
                    ? "+\(rawPhone)"
                    : rawPhone
                byId[live.account] = WAAccountStatus(
                    account: live.account,
                    state: live.state,
                    phone: normalizedPhone,
                    name: bestName,
                    restricted: live.restricted
                )
            } else {
                order.append(live.account)
                let normalizedPhone = (!live.phone.isEmpty && !live.phone.hasPrefix("+") && live.phone.allSatisfy(\.isNumber))
                    ? "+\(live.phone)"
                    : live.phone
                byId[live.account] = WAAccountStatus(
                    account: live.account,
                    state: live.state,
                    phone: normalizedPhone,
                    name: live.name,
                    restricted: live.restricted
                )
            }
        }

        let merged = order.compactMap { byId[$0] }
        mockStore.hydrateOnlineAccounts(merged)
        waAccounts = merged
        if selectedAccountFilter != "all" && !merged.contains(where: { $0.account == selectedAccountFilter }) {
            selectedAccountFilter = "all"
        }
        if notify {
            storeRevision &+= 1
        }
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

        async let metaTask = try? api.fetchWorkspaceMeta()
        async let sharedTask = try? api.fetchSharedAssets()
        async let scriptsTask = try? api.fetchScriptsLibrary()
        async let matsTask = try? api.fetchMaterialsLibrary()

        let meta = await metaTask
        let shared = await sharedTask

        if let meta {
            if !meta.accounts.isEmpty {
                configuredAccounts = meta.accounts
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
        guard session != nil else { return nil }
        guard let data = try? await fetcher(), !data.isEmpty else { return nil }
        return LocalMediaResolver.cacheDownsampledData(data, forKey: cacheKey, maxPixelSize: maxPixelSize)
    }

    func startLiveSSE() {
        guard session != nil else { return }
        sseTask?.cancel()
        sseTask = Task {
            while !Task.isCancelled {
                do {
                    sseConnected = true
                    let stream = await api.streamEvents(after: lastEventSeq)
                    for try await event in stream {
                        if Task.isCancelled { break }
                        if event.event == "wa",
                           let data = event.data.data(using: .utf8),
                           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                           let seq = obj["seq"] as? Int {
                            lastEventSeq = max(lastEventSeq, seq)
                            await refreshAllChats()
                        }
                    }
                } catch {
                    sseConnected = false
                }
                if Task.isCancelled { break }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    func stopLiveSSE() {
        sseTask?.cancel()
        sseTask = nil
        sseConnected = false
    }

    // MARK: - Chat List Mutations (Optimistic + Live Server Sync)

    func toggleUnread(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextUnread = chat.unread == 0
        mockStore.toggleUnread(chatId: chatId)
        syncFromMockStore()
        Task {
            try? await api.markRead(account: chat.account, chatId: chat.chatId, unread: nextUnread)
            await refreshAllChats()
        }
    }

    func togglePin(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextPinned = !chat.pinned
        mockStore.togglePinned(chatId: chatId)
        syncFromMockStore()
        Task {
            try? await api.setPinned(account: chat.account, chatId: chat.chatId, pinned: nextPinned)
            await refreshAllChats()
        }
    }

    func toggleStar(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextStar = !chat.star
        mockStore.toggleStar(chatId: chatId)
        syncFromMockStore()
        Task {
            try? await api.patchCustomer(chatId: chat.chatId, star: nextStar)
            await refreshAllChats()
        }
    }

    func toggleMute(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextMuted = !chat.muted
        mockStore.toggleMuted(chatId: chatId)
        syncFromMockStore()
        Task {
            try? await api.setMuted(account: chat.account, chatId: chat.chatId, muted: nextMuted)
            await refreshAllChats()
        }
    }

    func toggleArchived(chatId: String) {
        guard let chat = chatById(chatId) else { return }
        let nextArchived = !chat.archived
        mockStore.toggleArchived(chatId: chatId)
        syncFromMockStore()
        Task {
            try? await api.setArchived(account: chat.account, chatId: chat.chatId, archived: nextArchived)
            await refreshAllChats()
        }
    }

    func markChatRead(chatId: String) {
        guard let chat = chatById(chatId), chat.unread > 0 else { return }
        mockStore.markRead(chatId: chatId)
        syncFromMockStore()
        Task {
            try? await api.markRead(account: chat.account, chatId: chat.chatId, unread: false)
            await refreshAllChats()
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
