import CryptoKit
import Foundation

// MARK: - Cold-Start Workspace Snapshot (Chats + Groups + Accounts + Tags + Emails + Notifications)

/// Compact cold-start workspace snapshot persisted per authenticated account inside `Library/Caches`.
/// Enables 0ms cold-launch hydration before the splash animation finishes, while live Stage-1/Stage-2
/// API calls refresh silently in the background.
public struct WorkspaceColdStartSnapshot: Codable, Sendable, Equatable {
    public static let currentSchemaVersion = 4

    public let schemaVersion: Int
    public let site: String
    public let sites: [String]
    public let username: String
    public let savedAtMs: Int64
    public let directChats: [ChatSummary]
    public let archivedDirectChats: [ChatSummary]
    public let groupChats: [ChatSummary]
    public let waAccounts: [WAAccountStatus]
    public let tags: [CustomerTagDef]
    public let chatGroups: [ChatGroupDef]
    public let directUnreadCount: Int
    public let groupUnreadCount: Int
    public let crmNotifPendingCount: Int
    public let emailCounts: EmailCounts
    public let lastEventSeq: Int
    public let cursorsBySite: [String: Int]
    public let emailThreads: [EmailThreadSummary]
    public let crmNotificationsPending: [CRMNotificationItem]
    public let crmCustomers: [CRMCustomerListItem]
    public let crmTodosActive: [CRMTodoItem]

    enum CodingKeys: String, CodingKey {
        case schemaVersion, site, sites, username, savedAtMs
        case directChats, archivedDirectChats, groupChats, waAccounts, tags, chatGroups
        case directUnreadCount, groupUnreadCount, crmNotifPendingCount, emailCounts, lastEventSeq, cursorsBySite
        case emailThreads, crmNotificationsPending, crmCustomers, crmTodosActive
    }

    public init(
        schemaVersion: Int = WorkspaceColdStartSnapshot.currentSchemaVersion,
        site: String,
        sites: [String] = [],
        username: String,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        directChats: [ChatSummary],
        archivedDirectChats: [ChatSummary],
        groupChats: [ChatSummary],
        waAccounts: [WAAccountStatus],
        tags: [CustomerTagDef],
        chatGroups: [ChatGroupDef],
        directUnreadCount: Int,
        groupUnreadCount: Int,
        crmNotifPendingCount: Int,
        emailCounts: EmailCounts,
        lastEventSeq: Int,
        cursorsBySite: [String: Int] = [:],
        emailThreads: [EmailThreadSummary] = [],
        crmNotificationsPending: [CRMNotificationItem] = [],
        crmCustomers: [CRMCustomerListItem] = [],
        crmTodosActive: [CRMTodoItem] = []
    ) {
        self.schemaVersion = schemaVersion
        self.site = site
        self.sites = sites.isEmpty ? (site.isEmpty ? [] : [site]) : sites
        self.username = username
        self.savedAtMs = savedAtMs
        self.directChats = directChats
        self.archivedDirectChats = archivedDirectChats
        self.groupChats = groupChats
        self.waAccounts = waAccounts
        self.tags = tags
        self.chatGroups = chatGroups
        self.directUnreadCount = directUnreadCount
        self.groupUnreadCount = groupUnreadCount
        self.crmNotifPendingCount = crmNotifPendingCount
        self.emailCounts = emailCounts
        self.lastEventSeq = lastEventSeq
        self.cursorsBySite = cursorsBySite
        self.emailThreads = emailThreads
        self.crmNotificationsPending = crmNotificationsPending
        self.crmCustomers = crmCustomers
        self.crmTodosActive = crmTodosActive
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = (try? c.decode(Int.self, forKey: .schemaVersion)) ?? 1
        site = try c.decode(String.self, forKey: .site)
        let decodedSites = (try? c.decodeIfPresent([String].self, forKey: .sites)) ?? []
        sites = decodedSites.isEmpty ? (site.isEmpty ? [] : [site]) : decodedSites
        username = try c.decode(String.self, forKey: .username)
        savedAtMs = (try? c.decodeIfPresent(Int64.self, forKey: .savedAtMs)) ?? 0
        directChats = (try? c.decodeIfPresent([ChatSummary].self, forKey: .directChats)) ?? []
        archivedDirectChats = (try? c.decodeIfPresent([ChatSummary].self, forKey: .archivedDirectChats)) ?? []
        groupChats = (try? c.decodeIfPresent([ChatSummary].self, forKey: .groupChats)) ?? []
        waAccounts = (try? c.decodeIfPresent([WAAccountStatus].self, forKey: .waAccounts)) ?? []
        tags = (try? c.decodeIfPresent([CustomerTagDef].self, forKey: .tags)) ?? []
        chatGroups = (try? c.decodeIfPresent([ChatGroupDef].self, forKey: .chatGroups)) ?? []
        directUnreadCount = (try? c.decodeIfPresent(Int.self, forKey: .directUnreadCount)) ?? 0
        groupUnreadCount = (try? c.decodeIfPresent(Int.self, forKey: .groupUnreadCount)) ?? 0
        crmNotifPendingCount = (try? c.decodeIfPresent(Int.self, forKey: .crmNotifPendingCount)) ?? 0
        emailCounts = (try? c.decodeIfPresent(EmailCounts.self, forKey: .emailCounts)) ?? .empty
        lastEventSeq = (try? c.decodeIfPresent(Int.self, forKey: .lastEventSeq)) ?? 0
        cursorsBySite = (try? c.decodeIfPresent([String: Int].self, forKey: .cursorsBySite)) ?? [:]
        emailThreads = (try? c.decodeIfPresent([EmailThreadSummary].self, forKey: .emailThreads)) ?? []
        crmNotificationsPending = (try? c.decodeIfPresent([CRMNotificationItem].self, forKey: .crmNotificationsPending)) ?? []
        crmCustomers = (try? c.decodeIfPresent([CRMCustomerListItem].self, forKey: .crmCustomers)) ?? []
        crmTodosActive = (try? c.decodeIfPresent([CRMTodoItem].self, forKey: .crmTodosActive)) ?? []
    }
}

// MARK: - Per-Chat & Per-Email-Thread L2 Persistent Message Cache Models

public struct CachedChatMessages: Codable, Sendable, Equatable {
    public static let currentSchemaVersion = 1

    public let schemaVersion: Int
    public let site: String
    public let username: String
    public let chatId: String
    public let messages: [ChatMessage]
    public let hasMore: Bool
    public let nextCursor: Int64?
    public let syncedEventSeq: Int
    public let lastKnownMessageAt: Int64
    public let savedAtMs: Int64

    public init(
        schemaVersion: Int = CachedChatMessages.currentSchemaVersion,
        site: String,
        username: String,
        chatId: String,
        messages: [ChatMessage],
        hasMore: Bool,
        nextCursor: Int64?,
        syncedEventSeq: Int,
        lastKnownMessageAt: Int64,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.schemaVersion = schemaVersion
        self.site = site
        self.username = username
        self.chatId = chatId
        self.messages = messages
        self.hasMore = hasMore
        self.nextCursor = nextCursor
        self.syncedEventSeq = syncedEventSeq
        self.lastKnownMessageAt = lastKnownMessageAt
        self.savedAtMs = savedAtMs
    }
}

public struct CachedEmailThread: Codable, Sendable {
    public static let currentSchemaVersion = 1

    public let schemaVersion: Int
    public let site: String
    public let username: String
    public let threadId: String
    public let detail: EmailThreadDetailResponse
    public let savedAtMs: Int64

    public init(
        schemaVersion: Int = CachedEmailThread.currentSchemaVersion,
        site: String,
        username: String,
        threadId: String,
        detail: EmailThreadDetailResponse,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.schemaVersion = schemaVersion
        self.site = site
        self.username = username
        self.threadId = threadId
        self.detail = detail
        self.savedAtMs = savedAtMs
    }
}

public struct CachedCRMCustomer360: Codable, Sendable, Equatable {
    public static let currentSchemaVersion = 1

    public let schemaVersion: Int
    public let site: String
    public let username: String
    public let cacheKey: String
    public let customer: CRMCustomer360
    public let savedAtMs: Int64

    public init(
        schemaVersion: Int = CachedCRMCustomer360.currentSchemaVersion,
        site: String,
        username: String,
        cacheKey: String,
        customer: CRMCustomer360,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.schemaVersion = schemaVersion
        self.site = site
        self.username = username
        self.cacheKey = cacheKey
        self.customer = customer
        self.savedAtMs = savedAtMs
    }
}

public struct LocalCacheUsageSummary: Sendable, Equatable {
    public let snapshotBytes: Int64
    public let messageCacheBytes: Int64
    public let cachedChatCount: Int
    public let cachedEmailCount: Int
    public let mediaBytes: Int64
    public let mediaFileCount: Int

    public var dataBytes: Int64 { snapshotBytes + messageCacheBytes }
    public var totalBytes: Int64 { snapshotBytes + messageCacheBytes + mediaBytes }

    public static let empty = LocalCacheUsageSummary(
        snapshotBytes: 0,
        messageCacheBytes: 0,
        cachedChatCount: 0,
        cachedEmailCount: 0,
        mediaBytes: 0,
        mediaFileCount: 0
    )

    public static func formatBytes(_ bytes: Int64) -> String {
        guard bytes > 0 else { return "0 KB" }
        return ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

// MARK: - Unified Local Cache Manager (L2 SSD Snapshots + Per-Chat/Email Message LRU + SWR Policy)

public final class WorkspaceSnapshotCache: Sendable {
    public static let shared = WorkspaceSnapshotCache()
    private static let maxAgeMs: Int64 = 7 * 24 * 60 * 60 * 1000
    private static let maxChatFiles = 200
    private static let maxEmailFiles = 100
    private static let maxCustomer360Files = 150
    public static let defaultChatRevalidateIntervalMs: Int64 = 60 * 1000

    private let directory: URL
    private let messagesDirectory: URL
    private let emailsDirectory: URL
    private let customers360Directory: URL
    private let writeQueue = DispatchQueue(label: "com.lunhuiyan.wadesk.snapshot-cache", qos: .utility)

    public init(directory: URL? = nil) {
        if let directory {
            self.directory = directory
        } else {
            let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.directory = base.appendingPathComponent("WADeskWorkspaceSnapshots", isDirectory: true)
        }
        self.messagesDirectory = self.directory.appendingPathComponent("chats", isDirectory: true)
        self.emailsDirectory = self.directory.appendingPathComponent("emails", isDirectory: true)
        self.customers360Directory = self.directory.appendingPathComponent("customers360", isDirectory: true)
    }

    // MARK: - Pure Stale-While-Revalidate & Lazy Pagination Merge Helpers (Testable)

    /// Decides whether entering a chat should hit the network in background or can reuse local cache with 0 network calls.
    public static func shouldRevalidateChat(
        cached: CachedChatMessages?,
        summaryLastMessageAt: Int64,
        summaryUnread: Int,
        currentEventSeq: Int,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        maxStaleMs: Int64 = defaultChatRevalidateIntervalMs
    ) -> Bool {
        guard let cached, !cached.messages.isEmpty else { return true }
        if summaryUnread > 0 { return true }
        if summaryLastMessageAt > 0 && summaryLastMessageAt > cached.lastKnownMessageAt { return true }
        if currentEventSeq > 0 && currentEventSeq > cached.syncedEventSeq { return true }
        if cached.savedAtMs <= 0 || nowMs < cached.savedAtMs || (nowMs - cached.savedAtMs) > maxStaleMs {
            return true
        }
        return false
    }

    /// Merges a fresh latest page from `/api/mobile/chats/:id/messages` with locally cached older paginated history:
    /// - Keeps older history strictly earlier than the fresh window's start so lazy-loaded pages aren't wiped.
    /// - Replaces/updates all messages in the fresh tail window (preserving updated ✓✓ ticks, edits, translations, revocations).
    public static func mergeLatestMessages(
        cached: [ChatMessage],
        freshLatest: [ChatMessage],
        maxCount: Int = 360
    ) -> [ChatMessage] {
        guard !freshLatest.isEmpty else { return cached }
        guard !cached.isEmpty else { return Array(freshLatest.suffix(maxCount)) }

        let freshIds = Set(freshLatest.map(\.id))
        let freshWaIds = Set(freshLatest.map(\.waId).filter { !$0.isEmpty })
        let minFreshTs = freshLatest.compactMap { $0.timestampMs > 0 ? $0.timestampMs : nil }.min() ?? 0

        let preservedOlder = cached.filter { msg in
            if freshIds.contains(msg.id) { return false }
            if !msg.waId.isEmpty && freshWaIds.contains(msg.waId) { return false }
            return minFreshTs > 0 && msg.timestampMs > 0 && msg.timestampMs < minFreshTs
        }

        let merged = preservedOlder + freshLatest
        return merged.count > maxCount ? Array(merged.suffix(maxCount)) : merged
    }

    /// Prepends an older paginated page (`?before=cursor`) cleanly ahead of currently loaded messages.
    public static func mergeOlderMessages(
        existing: [ChatMessage],
        olderPage: [ChatMessage],
        maxCount: Int = 480
    ) -> [ChatMessage] {
        guard !olderPage.isEmpty else { return existing }
        guard !existing.isEmpty else { return olderPage }

        let existingIds = Set(existing.map(\.id))
        let existingWaIds = Set(existing.map(\.waId).filter { !$0.isEmpty })
        let uniqueOlder = olderPage.filter { msg in
            if existingIds.contains(msg.id) { return false }
            if !msg.waId.isEmpty && existingWaIds.contains(msg.waId) { return false }
            return true
        }
        let merged = uniqueOlder + existing
        return merged.count > maxCount ? Array(merged.suffix(maxCount)) : merged
    }

    // MARK: - Workspace Cold-Start Snapshot

    /// Fast synchronous load intended for `AppState.init()` before Frame 1 renders (<15ms).
    public func load(site: String, username: String, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> WorkspaceColdStartSnapshot? {
        let url = snapshotFileURL(site: site, username: username)
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        guard let snap = try? JSONDecoder().decode(WorkspaceColdStartSnapshot.self, from: data) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        guard (1 ... WorkspaceColdStartSnapshot.currentSchemaVersion).contains(snap.schemaVersion),
              snap.site.lowercased() == site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              snap.username.lowercased() == username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return nil
        }
        if snap.savedAtMs > 0 && nowMs > snap.savedAtMs && (nowMs - snap.savedAtMs) > Self.maxAgeMs {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return snap
    }

    public func saveAsync(_ snapshot: WorkspaceColdStartSnapshot) {
        let url = snapshotFileURL(site: snapshot.site, username: snapshot.username)
        let dir = directory
        writeQueue.async {
            Self.writeEncodable(snapshot, to: url, directory: dir)
        }
    }

    public func saveSync(_ snapshot: WorkspaceColdStartSnapshot) {
        let url = snapshotFileURL(site: snapshot.site, username: snapshot.username)
        Self.writeEncodable(snapshot, to: url, directory: directory)
    }

    // MARK: - Per-Chat Message Cache (L2 SSD, LRU-bounded)

    public func loadChatMessages(
        site: String,
        username: String,
        chatId: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> CachedChatMessages? {
        let url = chatFileURL(site: site, username: username, chatId: chatId)
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        guard let entry = try? JSONDecoder().decode(CachedChatMessages.self, from: data) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        guard entry.schemaVersion == CachedChatMessages.currentSchemaVersion,
              entry.site.lowercased() == site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              entry.username.lowercased() == username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              entry.chatId == chatId else {
            return nil
        }
        if entry.savedAtMs > 0 && nowMs > entry.savedAtMs && (nowMs - entry.savedAtMs) > Self.maxAgeMs {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return entry
    }

    public func saveChatMessagesAsync(_ entry: CachedChatMessages) {
        let url = chatFileURL(site: entry.site, username: entry.username, chatId: entry.chatId)
        let dir = messagesDirectory
        let trimmed = entry.messages.count > 240
            ? CachedChatMessages(
                site: entry.site,
                username: entry.username,
                chatId: entry.chatId,
                messages: Array(entry.messages.suffix(240)),
                hasMore: true,
                nextCursor: entry.messages.suffix(240).first?.timestampMs ?? entry.nextCursor,
                syncedEventSeq: entry.syncedEventSeq,
                lastKnownMessageAt: entry.lastKnownMessageAt,
                savedAtMs: entry.savedAtMs
            )
            : entry
        writeQueue.async {
            Self.writeEncodable(trimmed, to: url, directory: dir)
            Self.pruneDirectoryIfNeeded(dir, maxFiles: Self.maxChatFiles)
        }
    }

    public func saveChatMessagesSync(_ entry: CachedChatMessages) {
        let url = chatFileURL(site: entry.site, username: entry.username, chatId: entry.chatId)
        Self.writeEncodable(entry, to: url, directory: messagesDirectory)
        Self.pruneDirectoryIfNeeded(messagesDirectory, maxFiles: Self.maxChatFiles)
    }

    // MARK: - Per-Email-Thread Cache (L2 SSD, LRU-bounded)

    public func loadEmailThread(
        site: String,
        username: String,
        threadId: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> CachedEmailThread? {
        let url = emailFileURL(site: site, username: username, threadId: threadId)
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        guard let entry = try? JSONDecoder().decode(CachedEmailThread.self, from: data) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        guard entry.schemaVersion == CachedEmailThread.currentSchemaVersion,
              entry.site.lowercased() == site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              entry.username.lowercased() == username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              entry.threadId == threadId else {
            return nil
        }
        if entry.savedAtMs > 0 && nowMs > entry.savedAtMs && (nowMs - entry.savedAtMs) > Self.maxAgeMs {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return entry
    }

    public func saveEmailThreadAsync(_ entry: CachedEmailThread) {
        let url = emailFileURL(site: entry.site, username: entry.username, threadId: entry.threadId)
        let dir = emailsDirectory
        writeQueue.async {
            Self.writeEncodable(entry, to: url, directory: dir)
            Self.pruneDirectoryIfNeeded(dir, maxFiles: Self.maxEmailFiles)
        }
    }

    public func saveEmailThreadSync(_ entry: CachedEmailThread) {
        let url = emailFileURL(site: entry.site, username: entry.username, threadId: entry.threadId)
        Self.writeEncodable(entry, to: url, directory: emailsDirectory)
        Self.pruneDirectoryIfNeeded(emailsDirectory, maxFiles: Self.maxEmailFiles)
    }

    // MARK: - Per-Customer V2 360 Dossier Cache (L2 SSD, LRU-bounded)

    public func loadCustomer360(
        site: String,
        username: String,
        cacheKey: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> CachedCRMCustomer360? {
        let url = customer360FileURL(site: site, username: username, cacheKey: cacheKey)
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        guard let entry = try? JSONDecoder().decode(CachedCRMCustomer360.self, from: data) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        guard entry.schemaVersion == CachedCRMCustomer360.currentSchemaVersion,
              entry.site.lowercased() == site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              entry.username.lowercased() == username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              entry.cacheKey == cacheKey else {
            return nil
        }
        if entry.savedAtMs > 0 && nowMs > entry.savedAtMs && (nowMs - entry.savedAtMs) > Self.maxAgeMs {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return entry
    }

    public func saveCustomer360Async(_ entry: CachedCRMCustomer360) {
        let url = customer360FileURL(site: entry.site, username: entry.username, cacheKey: entry.cacheKey)
        let dir = customers360Directory
        writeQueue.async {
            Self.writeEncodable(entry, to: url, directory: dir)
            Self.pruneDirectoryIfNeeded(dir, maxFiles: Self.maxCustomer360Files)
        }
    }

    public func saveCustomer360Sync(_ entry: CachedCRMCustomer360) {
        let url = customer360FileURL(site: entry.site, username: entry.username, cacheKey: entry.cacheKey)
        Self.writeEncodable(entry, to: url, directory: customers360Directory)
        Self.pruneDirectoryIfNeeded(customers360Directory, maxFiles: Self.maxCustomer360Files)
    }

    // MARK: - Stats & Cache Clearing

    public func storageStats() -> (snapshotBytes: Int64, messageCacheBytes: Int64, cachedChatCount: Int, cachedEmailCount: Int) {
        writeQueue.sync {
            let snapStats = Self.directorySize(directory, includeSubdirectories: false)
            let chatStats = Self.directorySize(messagesDirectory, includeSubdirectories: false)
            let emailStats = Self.directorySize(emailsDirectory, includeSubdirectories: false)
            let c360Stats = Self.directorySize(customers360Directory, includeSubdirectories: false)
            return (
                snapshotBytes: snapStats.bytes,
                messageCacheBytes: chatStats.bytes + emailStats.bytes + c360Stats.bytes,
                cachedChatCount: chatStats.count,
                cachedEmailCount: emailStats.count
            )
        }
    }

    /// Removes all cached workspace snapshots, chat messages, email threads, and V2 360 dossiers immediately.
    public func clearAll() {
        let dirs = [directory, messagesDirectory, emailsDirectory, customers360Directory]
        writeQueue.sync {
            for dir in dirs {
                if let items = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
                    for item in items {
                        var isDir: ObjCBool = false
                        if FileManager.default.fileExists(atPath: item.path, isDirectory: &isDir), !isDir.boolValue {
                            try? FileManager.default.removeItem(at: item)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Private Path & IO Helpers

    private func snapshotFileURL(site: String, username: String) -> URL {
        let key = "\(site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())"
        return directory.appendingPathComponent("snapshot_\(Self.sha256Prefix(key)).json")
    }

    private func chatFileURL(site: String, username: String, chatId: String) -> URL {
        let key = "\(site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(chatId)"
        return messagesDirectory.appendingPathComponent("chat_\(Self.sha256Prefix(key)).json")
    }

    private func emailFileURL(site: String, username: String, threadId: String) -> URL {
        let key = "\(site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(threadId)"
        return emailsDirectory.appendingPathComponent("email_\(Self.sha256Prefix(key)).json")
    }

    private func customer360FileURL(site: String, username: String, cacheKey: String) -> URL {
        let key = "\(site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())|\(cacheKey)"
        return customers360Directory.appendingPathComponent("c360_\(Self.sha256Prefix(key)).json")
    }

    private static func sha256Prefix(_ raw: String) -> String {
        let digest = SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined()
        return String(digest.prefix(24))
    }

    private static func writeEncodable<T: Encodable>(_ value: T, to url: URL, directory: URL) {
        let fm = FileManager.default
        if !fm.fileExists(atPath: directory.path) {
            try? fm.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? data.write(to: url, options: .atomic)
    }

    private static func directorySize(_ dir: URL, includeSubdirectories: Bool) -> (count: Int, bytes: Int64) {
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else {
            return (0, 0)
        }
        var count = 0
        var total: Int64 = 0
        for u in urls {
            let vals = try? u.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            if !includeSubdirectories, vals?.isRegularFile != true { continue }
            count += 1
            total += Int64(vals?.fileSize ?? 0)
        }
        return (count, total)
    }

    private static func pruneDirectoryIfNeeded(_ dir: URL, maxFiles: Int) {
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let files = urls.filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
        guard files.count > maxFiles else { return }
        let sorted = files.sorted { a, b in
            let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return da < db
        }
        let excess = sorted.count - maxFiles
        for u in sorted.prefix(excess) {
            try? FileManager.default.removeItem(at: u)
        }
    }
}
