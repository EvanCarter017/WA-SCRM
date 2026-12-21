import Foundation

public struct MobileVersionInfo: Codable, Sendable, Equatable {
    public let platform: String
    public let latestVersion: String
    public let minSupportedVersion: String
    public let buildNumber: Int
    public let releaseNotes: String
    public let installUrl: String
    public let forceUpdate: Bool
    public let updateAvailable: Bool
}

public struct MobileUser: Codable, Sendable, Equatable {
    public let id: Int
    public let username: String
    public let name: String
    public let role: String
    public let site: String?
}

public struct MobileLoginResponse: Codable, Sendable, Equatable {
    public let token: String
    public let tokenType: String
    public let expiresInSeconds: Int
    public let user: MobileUser
    public let site: String
    public let apnsConfigured: Bool
}

// MARK: - Desktop-aligned Tags, Groups, Orders, Activities

public struct ChatGroupDef: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public var name: String
    public var color: String // crimson | rose | peach | jade | blue | purple | indigo | brown

    enum CodingKeys: String, CodingKey { case id, name, color }

    public init(id: String, name: String, color: String = "blue") {
        self.id = id
        self.name = name
        self.color = color
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        color = try c.decodeIfPresent(String.self, forKey: .color) ?? "blue"
    }
}

public struct CustomerTagDef: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public var name: String
    public var color: String
    public var groupName: String
    public var shared: Bool

    enum CodingKeys: String, CodingKey { case id, name, color, groupName, shared }

    public init(id: String, name: String, color: String = "blue", groupName: String = "我的标签", shared: Bool = false) {
        self.id = id
        self.name = name
        self.color = color
        self.groupName = groupName
        self.shared = shared
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        color = try c.decodeIfPresent(String.self, forKey: .color) ?? "blue"
        groupName = try c.decodeIfPresent(String.self, forKey: .groupName) ?? "我的标签"
        shared = try c.decodeIfPresent(Bool.self, forKey: .shared) ?? false
    }
}

public enum OrderShippingStatus: String, Codable, Sendable, CaseIterable {
    case pending
    case shipped
    case delivered
    case problem

    public var label: String {
        switch self {
        case .pending: return "待发货"
        case .shipped: return "已发货"
        case .delivered: return "已签收"
        case .problem: return "异常（退回/丢件）"
        }
    }

    public var nextStatus: OrderShippingStatus? {
        switch self {
        case .pending: return .shipped
        case .shipped: return .delivered
        case .delivered, .problem: return nil
        }
    }
}

public struct OrderHistoryEntry: Codable, Sendable, Identifiable, Hashable {
    public var id: String { "\(shipping.rawValue)_\(at)" }
    public let shipping: OrderShippingStatus
    public let at: String

    enum CodingKeys: String, CodingKey { case shipping, at }

    public init(shipping: OrderShippingStatus, at: String) {
        self.shipping = shipping
        self.at = at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let raw = try c.decodeIfPresent(String.self, forKey: .shipping) ?? "pending"
        shipping = OrderShippingStatus(rawValue: raw) ?? .pending
        at = try c.decodeIfPresent(String.self, forKey: .at) ?? ""
    }
}

public struct CustomerOrder: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public var number: String
    public var placedAt: String
    public var shipping: OrderShippingStatus
    public var history: [OrderHistoryEntry]
    public var store: String
    public var amount: String
    public var currency: String
    public var isAbandoned: Bool

    enum CodingKeys: String, CodingKey {
        case id, number, placedAt, shipping, history, store, amount, currency, isAbandoned
    }

    public init(
        id: String,
        number: String,
        placedAt: String,
        shipping: OrderShippingStatus = .pending,
        history: [OrderHistoryEntry]? = nil,
        store: String = "",
        amount: String = "",
        currency: String = "USD",
        isAbandoned: Bool = false
    ) {
        self.id = id
        self.number = number
        self.placedAt = placedAt
        self.shipping = shipping
        self.history = history ?? [OrderHistoryEntry(shipping: .pending, at: placedAt)]
        self.store = store
        self.amount = amount
        self.currency = currency
        self.isAbandoned = isAbandoned
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
        number = try c.decodeIfPresent(String.self, forKey: .number) ?? ""
        placedAt = try c.decodeIfPresent(String.self, forKey: .placedAt) ?? ""
        let rawShip = try c.decodeIfPresent(String.self, forKey: .shipping) ?? "pending"
        shipping = OrderShippingStatus(rawValue: rawShip) ?? .pending
        history = try c.decodeIfPresent([OrderHistoryEntry].self, forKey: .history) ?? [OrderHistoryEntry(shipping: shipping, at: placedAt)]
        store = try c.decodeIfPresent(String.self, forKey: .store) ?? ""
        if let s = try? c.decodeIfPresent(String.self, forKey: .amount) {
            amount = s
        } else if let n = try? c.decodeIfPresent(Double.self, forKey: .amount) {
            amount = String(format: "%.2f", n)
        } else {
            amount = ""
        }
        currency = try c.decodeIfPresent(String.self, forKey: .currency) ?? "USD"
        isAbandoned = try c.decodeIfPresent(Bool.self, forKey: .isAbandoned) ?? false
    }

    public var reachedStepCount: Int {
        let path: [OrderShippingStatus] = [.pending, .shipped, .delivered]
        var maxIdx = 0
        for entry in history {
            if let idx = path.firstIndex(of: entry.shipping) {
                maxIdx = max(maxIdx, idx)
            }
        }
        return maxIdx + 1
    }
}

public struct ActivityLogEntry: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let customerId: String
    public let customerName: String
    public let category: String // followup | profile | order | inbound | archive
    public let text: String
    public let by: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey { case id, customerId, customerName, category, text, by, createdAt }

    public init(id: String, customerId: String, customerName: String, category: String, text: String, by: String, createdAt: String) {
        self.id = id
        self.customerId = customerId
        self.customerName = customerName
        self.category = category
        self.text = text
        self.by = by
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
        customerId = try c.decodeIfPresent(String.self, forKey: .customerId) ?? ""
        customerName = try c.decodeIfPresent(String.self, forKey: .customerName) ?? ""
        category = try c.decodeIfPresent(String.self, forKey: .category) ?? "profile"
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        by = try c.decodeIfPresent(String.self, forKey: .by) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }
}

public struct ArchivedChatRecord: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let chatId: String
    public let customerId: String
    public let customerName: String
    public let reason: String
    public let by: String
    public let archivedAt: String
    public let messageCount: Int
    public let messages: [ChatMessage]
}

// MARK: - Chat Summary & Messages

public struct ChatSummary: Codable, Sendable, Identifiable, Hashable {
    public var id: String { chatId }
    public let chatId: String
    public let customerId: String
    public let account: String
    public var name: String
    public let phone: String
    public let isGroup: Bool
    public var unread: Int
    public var pinned: Bool
    public var star: Bool
    public var muted: Bool
    public var archived: Bool
    public var blocked: Bool
    public var tags: [String]
    public var groups: [String]
    public var tier: String
    public var status: String
    public var engagement: String // "open" | "closed"
    public var closedReason: String
    public var closedAt: String
    public var reactivatedCount: Int
    public var recontactAckAt: Int64
    public var source: String
    public var campaign: String
    public var language: String // "" = 英语(默认), "none" = 不翻译(发原文), or specific language
    public var aiPersona: String
    public var createdAt: String
    public var lastMessageText: String
    public var lastMessageSide: String
    public var lastMessageStatus: String
    public var lastMessageAt: Int64
    public let avatarUrl: String

    enum CodingKeys: String, CodingKey {
        case chatId, customerId, account, name, phone, isGroup, unread, pinned, star, muted, archived, blocked
        case tags, groups, tier, status, engagement, closedReason, closedAt, reactivatedCount, recontactAckAt
        case source, campaign, language, aiPersona, createdAt
        case lastMessageText, lastMessageSide, lastMessageStatus, lastMessageAt, avatarUrl
    }

    public init(
        chatId: String,
        customerId: String,
        account: String,
        name: String,
        phone: String,
        isGroup: Bool,
        unread: Int,
        pinned: Bool,
        star: Bool = false,
        muted: Bool,
        archived: Bool,
        blocked: Bool = false,
        tags: [String],
        groups: [String] = [],
        tier: String,
        status: String,
        engagement: String = "open",
        closedReason: String = "",
        closedAt: String = "",
        reactivatedCount: Int = 0,
        recontactAckAt: Int64 = 0,
        source: String = "未知来源",
        campaign: String = "",
        language: String = "",
        aiPersona: String = "",
        createdAt: String = "",
        lastMessageText: String,
        lastMessageSide: String,
        lastMessageStatus: String = "",
        lastMessageAt: Int64,
        avatarUrl: String
    ) {
        self.chatId = chatId
        self.customerId = customerId
        self.account = account
        self.name = name
        self.phone = phone
        self.isGroup = isGroup
        self.unread = unread
        self.pinned = pinned
        self.star = star
        self.muted = muted
        self.archived = archived
        self.blocked = blocked
        self.tags = tags
        self.groups = groups
        self.tier = tier
        self.status = status
        self.engagement = engagement
        self.closedReason = closedReason
        self.closedAt = closedAt
        self.reactivatedCount = reactivatedCount
        self.recontactAckAt = recontactAckAt
        self.source = source
        self.campaign = campaign
        self.language = language
        self.aiPersona = aiPersona
        self.createdAt = createdAt
        self.lastMessageText = lastMessageText
        self.lastMessageSide = lastMessageSide
        self.lastMessageStatus = lastMessageStatus
        self.lastMessageAt = lastMessageAt
        self.avatarUrl = avatarUrl
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        chatId = try c.decode(String.self, forKey: .chatId)
        customerId = try c.decodeIfPresent(String.self, forKey: .customerId) ?? ""
        account = try c.decodeIfPresent(String.self, forKey: .account) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        phone = try c.decodeIfPresent(String.self, forKey: .phone) ?? ""
        isGroup = try c.decodeIfPresent(Bool.self, forKey: .isGroup) ?? false
        unread = try c.decodeIfPresent(Int.self, forKey: .unread) ?? 0
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        star = try c.decodeIfPresent(Bool.self, forKey: .star) ?? false
        muted = try c.decodeIfPresent(Bool.self, forKey: .muted) ?? false
        archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        blocked = try c.decodeIfPresent(Bool.self, forKey: .blocked) ?? false
        tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
        groups = try c.decodeIfPresent([String].self, forKey: .groups) ?? []
        tier = try c.decodeIfPresent(String.self, forKey: .tier) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
        engagement = try c.decodeIfPresent(String.self, forKey: .engagement) ?? "open"
        closedReason = try c.decodeIfPresent(String.self, forKey: .closedReason) ?? ""
        closedAt = try c.decodeIfPresent(String.self, forKey: .closedAt) ?? ""
        reactivatedCount = try c.decodeIfPresent(Int.self, forKey: .reactivatedCount) ?? 0
        recontactAckAt = try c.decodeIfPresent(Int64.self, forKey: .recontactAckAt) ?? 0
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? "未知来源"
        campaign = try c.decodeIfPresent(String.self, forKey: .campaign) ?? ""
        language = try c.decodeIfPresent(String.self, forKey: .language) ?? ""
        aiPersona = try c.decodeIfPresent(String.self, forKey: .aiPersona) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        lastMessageText = try c.decodeIfPresent(String.self, forKey: .lastMessageText) ?? ""
        lastMessageSide = try c.decodeIfPresent(String.self, forKey: .lastMessageSide) ?? ""
        lastMessageStatus = try c.decodeIfPresent(String.self, forKey: .lastMessageStatus) ?? ""
        lastMessageAt = try c.decodeIfPresent(Int64.self, forKey: .lastMessageAt) ?? 0
        avatarUrl = try c.decodeIfPresent(String.self, forKey: .avatarUrl) ?? ""
    }

    public var effectiveTargetLanguage: String? {
        let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "none" { return nil }
        return trimmed.isEmpty ? "英语" : trimmed
    }
}

public struct ChatListResponse: Codable, Sendable {
    public let site: String
    public let tab: String
    public let total: Int
    public let directUnreadCount: Int
    public let groupUnreadCount: Int
    public let docVersion: Int
    public let lastEventSeq: Int
    public let accounts: [WAAccountStatus]?
    public let chats: [ChatSummary]
}

public struct ChatMediaInfo: Codable, Sendable, Hashable {
    public let mime: String
    public let filename: String
    public let kind: String
}

public struct ChatHandoffInfo: Codable, Sendable, Hashable {
    public let fromAccountId: String
    public let fromAccountName: String
    public let fromAccountNumber: String
    public let toAccountId: String
    public let toAccountName: String
    public let toAccountNumber: String
    public let at: Int64

    enum CodingKeys: String, CodingKey {
        case fromAccountId, fromAccountName, fromAccountNumber
        case toAccountId, toAccountName, toAccountNumber, at
    }

    public init(
        fromAccountId: String = "",
        fromAccountName: String = "",
        fromAccountNumber: String = "",
        toAccountId: String = "",
        toAccountName: String = "",
        toAccountNumber: String = "",
        at: Int64 = 0
    ) {
        self.fromAccountId = fromAccountId
        self.fromAccountName = fromAccountName
        self.fromAccountNumber = fromAccountNumber
        self.toAccountId = toAccountId
        self.toAccountName = toAccountName
        self.toAccountNumber = toAccountNumber
        self.at = at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        fromAccountId = try c.decodeIfPresent(String.self, forKey: .fromAccountId) ?? ""
        fromAccountName = try c.decodeIfPresent(String.self, forKey: .fromAccountName) ?? ""
        fromAccountNumber = try c.decodeIfPresent(String.self, forKey: .fromAccountNumber) ?? ""
        toAccountId = try c.decodeIfPresent(String.self, forKey: .toAccountId) ?? ""
        toAccountName = try c.decodeIfPresent(String.self, forKey: .toAccountName) ?? ""
        toAccountNumber = try c.decodeIfPresent(String.self, forKey: .toAccountNumber) ?? ""
        at = try c.decodeIfPresent(Int64.self, forKey: .at) ?? 0
    }

    public var fromLabel: String {
        let parts = [fromAccountName, fromAccountNumber].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return parts.isEmpty ? "旧号" : parts.joined(separator: " ")
    }

    public var toLabel: String {
        let parts = [toAccountName, toAccountNumber].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return parts.isEmpty ? "新号" : parts.joined(separator: " ")
    }

    public var routeLabel: String {
        "\(fromLabel) → \(toLabel)"
    }
}

public struct ChatMessage: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let waId: String
    public let chatId: String
    public let account: String
    public let legacyAccount: String
    public let mediaAccount: String
    public let mediaChat: String
    public let handoff: ChatHandoffInfo?
    public let side: String
    public let type: String
    public var text: String
    public var translation: String
    public var translatedTo: String
    public let senderName: String
    public let senderPhone: String
    public let quotedId: String
    public let quotedText: String
    public var status: String
    public let hasMedia: Bool
    public let media: ChatMediaInfo?
    public let timestampMs: Int64
    public let at: String
    public var reactions: [String] = []
    public var edited: Bool = false
    public var starred: Bool = false

    enum CodingKeys: String, CodingKey {
        case id, waId, chatId, account, legacyAccount, mediaAccount, mediaChat, handoff
        case side, type, text, translation, translatedTo
        case senderName, senderPhone, quotedId, quotedText, status, hasMedia, media
        case timestampMs, at, reactions, edited, starred
    }

    public init(
        id: String, waId: String, chatId: String, account: String, side: String, type: String,
        text: String, translation: String, translatedTo: String, senderName: String, senderPhone: String,
        quotedId: String, quotedText: String, status: String, hasMedia: Bool, media: ChatMediaInfo?,
        timestampMs: Int64, at: String, reactions: [String] = [], edited: Bool = false, starred: Bool = false,
        legacyAccount: String = "", mediaAccount: String = "", mediaChat: String = "", handoff: ChatHandoffInfo? = nil
    ) {
        self.id = id
        self.waId = waId
        self.chatId = chatId
        self.account = account
        self.legacyAccount = legacyAccount
        self.mediaAccount = mediaAccount
        self.mediaChat = mediaChat
        self.handoff = handoff
        self.side = side
        self.type = type
        self.text = text
        self.translation = translation
        self.translatedTo = translatedTo
        self.senderName = senderName
        self.senderPhone = senderPhone
        self.quotedId = quotedId
        self.quotedText = quotedText
        self.status = status
        self.hasMedia = hasMedia
        self.media = media
        self.timestampMs = timestampMs
        self.at = at
        self.reactions = reactions
        self.edited = edited
        self.starred = starred
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        waId = try c.decodeIfPresent(String.self, forKey: .waId) ?? ""
        chatId = try c.decodeIfPresent(String.self, forKey: .chatId) ?? ""
        account = try c.decodeIfPresent(String.self, forKey: .account) ?? ""
        legacyAccount = try c.decodeIfPresent(String.self, forKey: .legacyAccount) ?? ""
        mediaAccount = try c.decodeIfPresent(String.self, forKey: .mediaAccount) ?? ""
        mediaChat = try c.decodeIfPresent(String.self, forKey: .mediaChat) ?? ""
        handoff = try c.decodeIfPresent(ChatHandoffInfo.self, forKey: .handoff)
        side = try c.decodeIfPresent(String.self, forKey: .side) ?? "in"
        type = try c.decodeIfPresent(String.self, forKey: .type) ?? "text"
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        translation = try c.decodeIfPresent(String.self, forKey: .translation) ?? ""
        translatedTo = try c.decodeIfPresent(String.self, forKey: .translatedTo) ?? ""
        senderName = try c.decodeIfPresent(String.self, forKey: .senderName) ?? ""
        senderPhone = try c.decodeIfPresent(String.self, forKey: .senderPhone) ?? ""
        quotedId = try c.decodeIfPresent(String.self, forKey: .quotedId) ?? ""
        quotedText = try c.decodeIfPresent(String.self, forKey: .quotedText) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
        hasMedia = try c.decodeIfPresent(Bool.self, forKey: .hasMedia) ?? false
        media = try c.decodeIfPresent(ChatMediaInfo.self, forKey: .media)
        timestampMs = try c.decodeIfPresent(Int64.self, forKey: .timestampMs) ?? 0
        at = try c.decodeIfPresent(String.self, forKey: .at) ?? ""
        reactions = try c.decodeIfPresent([String].self, forKey: .reactions) ?? []
        edited = try c.decodeIfPresent(Bool.self, forKey: .edited) ?? false
        starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
    }

    /// Account-handoff system divider inserted between old-account history and new-account messages.
    public var isHandoffDivider: Bool {
        type.lowercased() == "handoff" || side == "sys"
    }

    /// 1:1 Desktop `openwaIsLegacyMsg(c, m)`: true for pre-handoff history messages from a retired account (local-only ops!).
    public func isLegacy(in chat: ChatSummary) -> Bool {
        guard !isHandoffDivider, !legacyAccount.isEmpty else { return false }
        return chat.account.isEmpty || legacyAccount != chat.account
    }

    /// Resolves the owning WhatsApp account for fetching media (critical for pre-handoff photos/videos/voice notes).
    public var effectiveMediaAccount: String {
        if !mediaAccount.isEmpty { return mediaAccount }
        if !legacyAccount.isEmpty && legacyAccount != "legacy" { return legacyAccount }
        return account
    }

    public var effectiveMediaChatId: String {
        mediaChat.isEmpty ? chatId : mediaChat
    }
}

public struct ChatMessagesResponse: Codable, Sendable {
    public let chat: ChatSummary
    public let messages: [ChatMessage]
    public let hasMore: Bool
    public let nextCursor: Int64?
    public let lastEventSeq: Int
}

// MARK: - Follow-up Engagement Loop (1:1 with Desktop fidelity-lifecycle.js)

public struct FollowupTask: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let customerId: String
    public var title: String
    public var due: String // ISO-8601 or YYYY-MM-DD
    public var done: Bool
    public var priority: String // "normal" | "high"
    public var outcome: String
    public var completedAt: String

    enum CodingKeys: String, CodingKey {
        case id, customerId, title, due, done, priority, outcome, completedAt
    }

    public init(
        id: String,
        customerId: String,
        title: String,
        due: String,
        done: Bool,
        priority: String = "normal",
        outcome: String = "",
        completedAt: String = ""
    ) {
        self.id = id
        self.customerId = customerId
        self.title = title
        self.due = due
        self.done = done
        self.priority = priority
        self.outcome = outcome
        self.completedAt = completedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        customerId = try c.decodeIfPresent(String.self, forKey: .customerId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        due = try c.decodeIfPresent(String.self, forKey: .due) ?? ""
        done = try c.decodeIfPresent(Bool.self, forKey: .done) ?? false
        priority = try c.decodeIfPresent(String.self, forKey: .priority) ?? "normal"
        outcome = try c.decodeIfPresent(String.self, forKey: .outcome) ?? ""
        completedAt = try c.decodeIfPresent(String.self, forKey: .completedAt) ?? ""
    }
}

public enum DesktopDateHelper {
    public static func parseDate(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso.date(from: trimmed) { return d }
        iso.formatOptions = [.withInternetDateTime]
        if let d = iso.date(from: trimmed) { return d }
        let fmts = ["yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm", "yyyy-MM-dd"]
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        for f in fmts {
            df.dateFormat = f
            if let d = df.date(from: trimmed) { return d }
        }
        return nil
    }

    public static func isoString(_ date: Date) -> String {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        return iso.string(from: date)
    }

    public static func localDayString(_ date: Date = Date()) -> String {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        return df.string(from: date)
    }

    public static func isBeforeToday(_ raw: String, now: Date = Date()) -> Bool {
        if raw.contains("逾期") || raw.contains("昨天") { return true }
        guard let d = parseDate(raw) else { return false }
        let cal = Calendar.current
        return d < cal.startOfDay(for: now)
    }

    public static func isToday(_ raw: String, now: Date = Date()) -> Bool {
        if raw.contains("今天") { return true }
        guard let d = parseDate(raw) else { return false }
        return Calendar.current.isDate(d, inSameDayAs: now)
    }

    public static func shortDueLabel(_ raw: String, now: Date = Date()) -> String {
        guard let d = parseDate(raw) else { return raw }
        let cal = Calendar.current
        let tf = DateFormatter()
        tf.dateFormat = "HH:mm"
        if cal.isDate(d, inSameDayAs: now) {
            return "今天 \(tf.string(from: d))"
        }
        if let tmr = cal.date(byAdding: .day, value: 1, to: now), cal.isDate(d, inSameDayAs: tmr) {
            return "明天 \(tf.string(from: d))"
        }
        if let yest = cal.date(byAdding: .day, value: -1, to: now), cal.isDate(d, inSameDayAs: yest) {
            return "昨天"
        }
        let df = DateFormatter()
        df.dateFormat = "MM/dd HH:mm"
        return df.string(from: d)
    }

    public static func nextMonday(from now: Date = Date()) -> Date {
        let cal = Calendar.current
        let weekday = cal.component(.weekday, from: now) // 1 = Sun, 2 = Mon
        let daysUntilMonday = weekday == 1 ? 1 : (9 - weekday)
        let target = cal.date(byAdding: .day, value: daysUntilMonday, to: now) ?? now.addingTimeInterval(7 * 86400)
        return cal.date(bySettingHour: 10, minute: 0, second: 0, of: target) ?? target
    }
}

public enum EngagementPrimaryKey: String, Sendable, Equatable, Hashable {
    case recontact // 复联待处理
    case overdue   // 跟进已逾期
    case reply     // 客户待回复
    case healthy   // 跟进正常
    case closed    // 已结束跟进

    public var label: String {
        switch self {
        case .recontact: return "复联待处理"
        case .overdue: return "跟进已逾期"
        case .reply: return "客户待回复"
        case .healthy: return "跟进正常"
        case .closed: return "已结束跟进"
        }
    }
}

public struct EngagementHealth: Sendable, Equatable, Hashable {
    public let primary: EngagementPrimaryKey?
    public let nextTask: FollowupTask?
    public let closed: Bool
    public let planned: Bool
    public let awaitingReply: Bool
    public let recontact: Bool
    public let overdue: Bool

    /// 1:1 port of desktop `lcHealth(c)` and `lcIsRecontact(c)` in `fidelity-lifecycle.js`.
    public static func evaluate(chat: ChatSummary, tasks: [FollowupTask], lastInboundAtMs: Int64?, now: Date = Date()) -> EngagementHealth {
        if chat.isGroup {
            return EngagementHealth(primary: nil, nextTask: nil, closed: false, planned: false, awaitingReply: false, recontact: false, overdue: false)
        }
        let closed = chat.engagement == "closed"
        let pending = tasks.filter { !$0.done }.sorted { a, b in
            (DesktopDateHelper.parseDate(a.due)?.timeIntervalSince1970 ?? .greatestFiniteMagnitude)
                < (DesktopDateHelper.parseDate(b.due)?.timeIntervalSince1970 ?? .greatestFiniteMagnitude)
        }
        let nextTask = pending.first
        let planned = !closed && nextTask != nil
        let awaitingReply = planned && chat.unread > 0

        var recontact = false
        if closed {
            if chat.unread > 0 {
                recontact = true
            } else if let closedDate = DesktopDateHelper.parseDate(chat.closedAt),
                      let lastIn = lastInboundAtMs {
                let closedMs = Int64(closedDate.timeIntervalSince1970 * 1000)
                if lastIn > closedMs && chat.recontactAckAt < lastIn {
                    recontact = true
                }
            }
        }

        let overdue = planned && (nextTask.map { DesktopDateHelper.isBeforeToday($0.due, now: now) } ?? false)

        let primary: EngagementPrimaryKey?
        if recontact {
            primary = .recontact
        } else if overdue {
            primary = .overdue
        } else if awaitingReply {
            primary = .reply
        } else if closed {
            primary = .closed
        } else if planned {
            primary = .healthy
        } else {
            primary = nil
        }

        return EngagementHealth(
            primary: primary,
            nextTask: nextTask,
            closed: closed,
            planned: planned,
            awaitingReply: awaitingReply,
            recontact: recontact,
            overdue: overdue
        )
    }
}

public enum DesktopBusinessCatalog {
    public static let customerLanguages: [(id: String, label: String)] = [
        ("", "英语（默认）"),
        ("西班牙语 (波多黎各)", "西班牙语 (波多黎各)"),
        ("西班牙语 (美国·拉美)", "西班牙语 (美国·拉美)"),
        ("西班牙语 (墨西哥)", "西班牙语 (墨西哥)"),
        ("葡萄牙语", "葡萄牙语"),
        ("法语", "法语"),
        ("德语", "德语"),
        ("意大利语", "意大利语"),
        ("阿拉伯语", "阿拉伯语"),
        ("日语", "日语"),
        ("韩语", "韩语"),
        ("none", "不翻译（发原文）"),
    ]

    public static let sources: [String] = [
        "未知来源", "独立站", "Facebook 广告", "Instagram 广告",
        "广告投流", "网站询盘", "老客转介绍", "社媒自然流", "展会或其他",
    ]

    public static let followupOutcomes: [String] = [
        "客户已积极回复推进",
        "已发送资料/方案待看",
        "客户暂未回复需顺延追访",
        "客户提出价格/时效异议",
        "客户确认意向",
        "已确认下单",
        "明确无需求/暂缓",
    ]

    public struct CloseReasonOption: Identifiable, Sendable {
        public var id: String { reason }
        public let reason: String
        public let suggestedStatus: String // "" | "converted" | "abandoned"
        public let statusLabel: String
        public let defaultSync: Bool
    }

    public static let closeReasons: [CloseReasonOption] = [
        CloseReasonOption(reason: "已成交下单", suggestedStatus: "converted", statusLabel: "已成交", defaultSync: true),
        CloseReasonOption(reason: "预算不符", suggestedStatus: "abandoned", statusLabel: "弃单", defaultSync: false),
        CloseReasonOption(reason: "暂无采购计划", suggestedStatus: "", statusLabel: "", defaultSync: false),
        CloseReasonOption(reason: "多次未回冷处理", suggestedStatus: "", statusLabel: "", defaultSync: false),
        CloseReasonOption(reason: "无效或同行号码", suggestedStatus: "abandoned", statusLabel: "弃单", defaultSync: false),
    ]

    public struct QuickCommandChip: Identifiable, Sendable {
        public var id: String { label }
        public let label: String
        public let prompt: String
    }

    public static let aiQuickCommands: [QuickCommandChip] = [
        QuickCommandChip(label: "跟进这个客户", prompt: "结合历史聊天记录和客户状态，自然跟进这个客户并引导回复"),
        QuickCommandChip(label: "首次简短破冰", prompt: "客户尚未回复或刚联系，按冷启动防封原则发一条简短自然的首次破冰消息"),
        QuickCommandChip(label: "推进下单/凑单", prompt: "自然推进客户确认下单，顺带温和引导选款或凑单"),
        QuickCommandChip(label: "打消信任顾虑", prompt: "针对客户关心的纯度、品质、安全或真伪顾虑，专业真诚地打消疑虑"),
        QuickCommandChip(label: "物流/售后安抚", prompt: "先真诚安抚情绪，清晰告知当前物流或售后处理思路，给客户安全感"),
    ]

    public static let listColors: [(id: String, label: String)] = [
        ("crimson", "红色"), ("rose", "玫红"), ("peach", "橙色"), ("jade", "翠绿"),
        ("blue", "靛蓝"), ("purple", "紫色"), ("indigo", "浅紫"), ("brown", "棕色"),
    ]
}

// MARK: - Send Guard Rules (1:1 with fidelity-ai.js)

public enum SendGuardRules {
    /// Text that needs no translation in any language: numbers, emoji, URLs, emails, or ok/okay/no.
    public static func isNeutral(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        let stripped = trimmed
            .replacingOccurrences(of: #"https?://\S+|\S+@\S+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let hasLetter = stripped.unicodeScalars.contains { CharacterSet.letters.contains($0) }
        if !hasLetter { return true }
        let lower = trimmed.lowercased()
        if lower.range(of: #"^(ok|okay|no)[.!?]*$"#, options: .regularExpression) != nil {
            return true
        }
        return false
    }

    public static func containsChinese(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            (0x4E00 ... 0x9FFF).contains(scalar.value) || (0x3400 ... 0x4DBF).contains(scalar.value)
        }
    }

    /// True if draft should be intercepted by sendGuard before sending.
    public static func requiresTranslationBeforeSend(
        text: String,
        sendGuardEnabled: Bool,
        targetLanguage: String?,
        existingPreviewSource: String?
    ) -> Bool {
        guard sendGuardEnabled, let lang = targetLanguage, !lang.isEmpty else { return false }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || isNeutral(trimmed) { return false }
        if let source = existingPreviewSource, source == trimmed { return false }
        // In offline/sandbox mode, treat Chinese text (or non-English when target is non-English) as needing translation.
        if containsChinese(trimmed) { return true }
        if !lang.contains("英") {
            // If user wrote English for a Spanish/Portuguese customer, guard intercepts too.
            return true
        }
        return false
    }
}

// MARK: - AI Assistant Ghost Bubbles (1:1 with fidelity-ai.js)

public struct AIPersonaItem: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public var name: String
    public var summary: String
    public var text: String

    enum CodingKeys: String, CodingKey { case id, name, summary, text, prompt }

    public init(id: String, name: String, summary: String = "", text: String = "") {
        self.id = id
        self.name = name
        self.summary = summary
        self.text = text
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        let textVal = try c.decodeIfPresent(String.self, forKey: .text)
        let promptVal = try c.decodeIfPresent(String.self, forKey: .prompt)
        text = textVal ?? promptVal ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(summary, forKey: .summary)
        try c.encode(text, forKey: .text)
    }
}

public struct AIGhostOption: Identifiable, Sendable, Equatable {
    public let id: String
    public let label: String
    public var text: String
    public let aiText: String
    public var preview: String
    public var zhStale: Bool = false
    public var editHow: String = ""
}

public struct AIGhostBatch: Identifiable, Sendable, Equatable {
    public let id: UUID
    public let chatId: String
    public var loading: Bool
    public var error: String
    public var personaId: String
    public var personaName: String
    public var targetLang: String
    public var instruction: String
    public var analysis: String
    public var options: [AIGhostOption]
    public var selectedIndex: Int
    public var editing: Bool
    public var editPending: Bool
    public var sending: Bool
    public var hasNewInbound: Bool
}

// MARK: - Detail Profiles & Tools

public struct CustomerDetailProfile: Sendable, Equatable {
    public var chat: ChatSummary
    public var notes: String
    public var countryLabel: String
    public var tasks: [FollowupTask]
    public var orders: [CustomerOrder]
    public var activities: [ActivityLogEntry]
    public var health: EngagementHealth
}

public struct FollowupOverviewItem: Identifiable, Sendable, Hashable {
    public var id: String { task.id }
    public let task: FollowupTask
    public let chat: ChatSummary
    public let isOverdue: Bool
    public let isToday: Bool
    public let health: EngagementHealth
}

public struct GroupMemberItem: Identifiable, Codable, Sendable, Hashable {
    public let id: String
    public let name: String
    public let phone: String
    public let role: String // "superadmin" | "admin" | "member"
}

public struct GroupInfoDetail: Codable, Sendable, Equatable {
    public let chatId: String
    public let subject: String
    public let description: String
    public let participantCount: Int
    public let members: [GroupMemberItem]
}

public struct WAAccountStatus: Identifiable, Codable, Sendable, Equatable {
    public var id: String { account }
    public let account: String
    public let state: String // "online" | "offline" | "scan" | "attention" | "failed"
    public let phone: String
    public let name: String
    public let restricted: Bool

    enum CodingKeys: String, CodingKey { case account, id, state, phone, number, name, restricted }

    public init(account: String, state: String, phone: String, name: String, restricted: Bool) {
        self.account = account
        self.state = state
        self.phone = phone
        self.name = name
        self.restricted = restricted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let accVal = try c.decodeIfPresent(String.self, forKey: .account)
        let idVal = try c.decodeIfPresent(String.self, forKey: .id)
        let acc = accVal ?? idVal ?? ""
        account = acc
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "offline"
        let phoneVal = try c.decodeIfPresent(String.self, forKey: .phone)
        let numberVal = try c.decodeIfPresent(String.self, forKey: .number)
        phone = phoneVal ?? numberVal ?? ""
        let rawName = (try c.decodeIfPresent(String.self, forKey: .name) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        name = rawName.isEmpty ? (phone.isEmpty ? acc : phone) : rawName
        restricted = try c.decodeIfPresent(Bool.self, forKey: .restricted) ?? false
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(account, forKey: .account)
        try c.encode(state, forKey: .state)
        try c.encode(phone, forKey: .phone)
        try c.encode(name, forKey: .name)
        try c.encode(restricted, forKey: .restricted)
    }

    public var displayLabel: String {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let digits = phone.filter(\.isNumber)
        let tail = digits.count >= 4 ? String(digits.suffix(4)) : ""
        if cleanName.isEmpty {
            return phone.isEmpty ? account : phone
        }
        if !tail.isEmpty && !cleanName.contains(tail) {
            return "\(cleanName) · \(tail)"
        }
        return cleanName
    }
}

public struct OutboundTranslationPreview: Sendable, Equatable {
    public let sourceText: String
    public let targetLanguage: String
    public let foreignText: String
    public let backTranslation: String
    public let originLabel: String
}

public struct LibraryZone: Identifiable, Codable, Sendable, Hashable {
    public let id: String // "public" or employee site slug
    public let name: String
    public let ownerName: String
    public let kind: String // "public" | "employee"
    public let isMine: Bool
    public let editable: Bool

    enum CodingKeys: String, CodingKey { case id, name, ownerName, kind, isMine, editable }

    public init(id: String, name: String, ownerName: String = "", kind: String = "employee", isMine: Bool = false, editable: Bool = false) {
        self.id = id
        self.name = name
        self.ownerName = ownerName
        self.kind = kind
        self.isMine = isMine
        self.editable = editable
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        ownerName = try c.decodeIfPresent(String.self, forKey: .ownerName) ?? name
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? (id == "public" ? "public" : "employee")
        isMine = try c.decodeIfPresent(Bool.self, forKey: .isMine) ?? false
        editable = try c.decodeIfPresent(Bool.self, forKey: .editable) ?? false
    }
}

public struct LibraryGroupItem: Identifiable, Codable, Sendable, Hashable {
    public let id: String
    public var zone: String
    public var name: String
    public var note: String
    public var createdByName: String

    enum CodingKeys: String, CodingKey { case id, zone, name, note, createdByName }

    public init(id: String, zone: String, name: String, note: String = "", createdByName: String = "") {
        self.id = id
        self.zone = zone
        self.name = name
        self.note = note
        self.createdByName = createdByName
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        zone = try c.decodeIfPresent(String.self, forKey: .zone) ?? "public"
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        note = try c.decodeIfPresent(String.self, forKey: .note) ?? ""
        createdByName = try c.decodeIfPresent(String.self, forKey: .createdByName) ?? ""
    }
}

public struct QuickScriptItem: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public var zone: String
    public var groupId: String
    public var category: String
    public var title: String
    public var foreignText: String
    public var chineseHint: String
    public var shortcut: String
    public var pinned: Bool
    public var useCount: Int
    public var shared: Bool
    public var createdByName: String

    public init(
        id: String,
        zone: String = "public",
        groupId: String = "",
        category: String,
        title: String,
        foreignText: String,
        chineseHint: String = "",
        shortcut: String = "",
        pinned: Bool = false,
        useCount: Int = 0,
        shared: Bool = true,
        createdByName: String = "团队"
    ) {
        self.id = id
        self.zone = zone
        self.groupId = groupId
        self.category = category
        self.title = title
        self.foreignText = foreignText
        self.chineseHint = chineseHint
        self.shortcut = shortcut
        self.pinned = pinned
        self.useCount = useCount
        self.shared = shared
        self.createdByName = createdByName
    }
}

public struct QuoteCatalogItem: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let sku: String
    public let name: String
    public let category: String
    public let unitPrice: Double
    public let currency: String
    public let moq: Int
    public let unit: String
    public let inStock: Bool

    public init(
        id: String,
        sku: String,
        name: String,
        category: String = "核心产品",
        unitPrice: Double,
        currency: String = "$",
        moq: Int = 1,
        unit: String = "kit",
        inStock: Bool = true
    ) {
        self.id = id
        self.sku = sku
        self.name = name
        self.category = category
        self.unitPrice = unitPrice
        self.currency = currency
        self.moq = moq
        self.unit = unit
        self.inStock = inStock
    }
}

public struct MaterialAssetItem: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public var zone: String
    public var groupId: String
    public var group: String
    public var title: String
    public var kind: String // "image" | "pdf" | "document" | "video" | "audio"
    public var fileName: String
    public var sizeLabel: String
    public var caption: String
    public var localRelativePath: String
    public var createdByName: String

    public init(
        id: String,
        zone: String = "public",
        groupId: String = "",
        group: String,
        title: String,
        kind: String,
        fileName: String = "",
        sizeLabel: String,
        caption: String = "",
        localRelativePath: String = "",
        createdByName: String = "团队"
    ) {
        self.id = id
        self.zone = zone
        self.groupId = groupId
        self.group = group
        self.title = title
        self.kind = kind
        self.fileName = fileName.isEmpty ? title : fileName
        self.sizeLabel = sizeLabel
        self.caption = caption
        self.localRelativePath = localRelativePath
        self.createdByName = createdByName
    }
}

public struct NumberCheckResult: Sendable, Equatable {
    public let phone: String
    public let registered: Bool
    public let chatId: String
    public let displayName: String
    public let isBusiness: Bool
    public let avatarUrl: String

    public init(
        phone: String,
        registered: Bool,
        chatId: String,
        displayName: String,
        isBusiness: Bool = false,
        avatarUrl: String = ""
    ) {
        self.phone = phone
        self.registered = registered
        self.chatId = chatId
        self.displayName = displayName
        self.isBusiness = isBusiness
        self.avatarUrl = avatarUrl
    }
}

public struct InAppPushBanner: Identifiable, Sendable, Equatable {
    public let id = UUID()
    public let chatId: String
    public let isGroup: Bool
    public let title: String
    public let body: String
}

public struct StoredSession: Codable, Sendable, Equatable {
    public let token: String
    public let site: String
    public let username: String
    public let displayName: String
    public let role: String

    public init(token: String, site: String, username: String, displayName: String, role: String = "agent") {
        self.token = token
        self.site = site
        self.username = username
        self.displayName = displayName
        self.role = role
    }

    public var canEditCoreGrade: Bool {
        role == "admin" || role == "supervisor"
    }
}

public enum PushPayloadParser {
    public static func hexToken(from data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    public static func extractChatId(from userInfo: [AnyHashable: Any]) -> String? {
        if let raw = userInfo["chatId"] as? String, !raw.isEmpty {
            return raw
        }
        return nil
    }
}
