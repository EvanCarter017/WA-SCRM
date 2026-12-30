import Foundation

public struct MobileVersionInfo: Codable, Sendable, Equatable {
    public let platform: String
    public let latestVersion: String
    public let minSupportedVersion: String
    public let buildNumber: Int
    public let minSupportedBuild: Int
    public let releaseNotes: String
    public let installUrl: String
    public let forceUpdate: Bool
    public let forceUpdatePending: Bool
    public let updateAvailable: Bool
    public let inForceWindow: Bool
    public let forceWindowStart: String
    public let forceWindowEnd: String
    public let forceWindowLabel: String

    enum CodingKeys: String, CodingKey {
        case platform, latestVersion, minSupportedVersion, buildNumber, minSupportedBuild
        case releaseNotes, installUrl, forceUpdate, forceUpdatePending, updateAvailable
        case inForceWindow, forceWindowStart, forceWindowEnd, forceWindowLabel
    }

    public init(
        platform: String = "ios",
        latestVersion: String,
        minSupportedVersion: String,
        buildNumber: Int,
        minSupportedBuild: Int = 0,
        releaseNotes: String = "",
        installUrl: String = "",
        forceUpdate: Bool = false,
        forceUpdatePending: Bool = false,
        updateAvailable: Bool = false,
        inForceWindow: Bool = false,
        forceWindowStart: String = "11:00",
        forceWindowEnd: String = "13:00",
        forceWindowLabel: String = "11:00–13:00"
    ) {
        self.platform = platform
        self.latestVersion = latestVersion
        self.minSupportedVersion = minSupportedVersion
        self.buildNumber = buildNumber
        self.minSupportedBuild = minSupportedBuild
        self.releaseNotes = releaseNotes
        self.installUrl = installUrl
        self.forceUpdate = forceUpdate
        self.forceUpdatePending = forceUpdatePending
        self.updateAvailable = updateAvailable
        self.inForceWindow = inForceWindow
        self.forceWindowStart = forceWindowStart
        self.forceWindowEnd = forceWindowEnd
        self.forceWindowLabel = forceWindowLabel
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        platform = (try? c.decodeIfPresent(String.self, forKey: .platform)) ?? "ios"
        latestVersion = (try? c.decodeIfPresent(String.self, forKey: .latestVersion)) ?? "0.1.0"
        minSupportedVersion = (try? c.decodeIfPresent(String.self, forKey: .minSupportedVersion)) ?? "0.1.0"
        buildNumber = (try? c.decodeIfPresent(Int.self, forKey: .buildNumber)) ?? 1
        minSupportedBuild = (try? c.decodeIfPresent(Int.self, forKey: .minSupportedBuild)) ?? 0
        releaseNotes = (try? c.decodeIfPresent(String.self, forKey: .releaseNotes)) ?? ""
        installUrl = (try? c.decodeIfPresent(String.self, forKey: .installUrl)) ?? ""
        forceUpdate = (try? c.decodeIfPresent(Bool.self, forKey: .forceUpdate)) ?? false
        forceUpdatePending = (try? c.decodeIfPresent(Bool.self, forKey: .forceUpdatePending)) ?? false
        updateAvailable = (try? c.decodeIfPresent(Bool.self, forKey: .updateAvailable)) ?? false
        inForceWindow = (try? c.decodeIfPresent(Bool.self, forKey: .inForceWindow)) ?? false
        forceWindowStart = (try? c.decodeIfPresent(String.self, forKey: .forceWindowStart)) ?? ""
        forceWindowEnd = (try? c.decodeIfPresent(String.self, forKey: .forceWindowEnd)) ?? ""
        let explicitLabel = (try? c.decodeIfPresent(String.self, forKey: .forceWindowLabel)) ?? ""
        if !explicitLabel.isEmpty {
            forceWindowLabel = explicitLabel
        } else if !forceWindowStart.isEmpty && !forceWindowEnd.isEmpty {
            forceWindowLabel = "\(forceWindowStart)–\(forceWindowEnd)"
        } else {
            forceWindowLabel = ""
        }
    }

    /// Deep-link URL to open TestFlight directly to Quick SCRM (falls back cleanly to `itms-beta://`).
    public var effectiveInstallURL: URL? {
        let trimmed = installUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, let url = URL(string: trimmed) {
            return url
        }
        return URL(string: "itms-beta://")
    }
}

public struct MobileUser: Codable, Sendable, Equatable {
    public let id: Int
    public let username: String
    public let name: String
    public let role: String
    public let site: String?
    public let extraSites: [String]
    public let sites: [String]

    enum CodingKeys: String, CodingKey { case id, username, name, role, site, extraSites, sites }

    public init(id: Int, username: String, name: String, role: String, site: String?, extraSites: [String] = [], sites: [String]? = nil) {
        self.id = id
        self.username = username
        self.name = name
        self.role = role
        self.site = site
        self.extraSites = extraSites
        if let sites {
            self.sites = sites
        } else {
            var list: [String] = []
            if let site, !site.isEmpty { list.append(site) }
            for s in extraSites where !s.isEmpty && !list.contains(s) { list.append(s) }
            self.sites = list
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        username = try c.decode(String.self, forKey: .username)
        name = try c.decode(String.self, forKey: .name)
        role = try c.decode(String.self, forKey: .role)
        site = try c.decodeIfPresent(String.self, forKey: .site)
        extraSites = (try? c.decodeIfPresent([String].self, forKey: .extraSites)) ?? []
        let decodedSites = (try? c.decodeIfPresent([String].self, forKey: .sites)) ?? []
        if !decodedSites.isEmpty {
            sites = decodedSites
        } else {
            var list: [String] = []
            if let site, !site.isEmpty { list.append(site) }
            for s in extraSites where !s.isEmpty && !list.contains(s) { list.append(s) }
            sites = list
        }
    }
}

public struct MobileLoginResponse: Codable, Sendable, Equatable {
    public let token: String
    public let tokenType: String
    public let expiresInSeconds: Int
    public let user: MobileUser
    public let site: String
    public let sites: [String]
    public let extraSites: [String]
    public let apnsConfigured: Bool

    enum CodingKeys: String, CodingKey {
        case token, tokenType, expiresInSeconds, user, site, sites, extraSites, apnsConfigured
    }

    public init(
        token: String,
        tokenType: String,
        expiresInSeconds: Int,
        user: MobileUser,
        site: String,
        sites: [String] = [],
        extraSites: [String] = [],
        apnsConfigured: Bool
    ) {
        self.token = token
        self.tokenType = tokenType
        self.expiresInSeconds = expiresInSeconds
        self.user = user
        self.site = site
        self.sites = sites.isEmpty ? user.sites : sites
        self.extraSites = extraSites.isEmpty ? user.extraSites : extraSites
        self.apnsConfigured = apnsConfigured
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        token = try c.decode(String.self, forKey: .token)
        tokenType = (try? c.decodeIfPresent(String.self, forKey: .tokenType)) ?? "Bearer"
        expiresInSeconds = (try? c.decodeIfPresent(Int.self, forKey: .expiresInSeconds)) ?? 2592000
        user = try c.decode(MobileUser.self, forKey: .user)
        let decodedSite = (try? c.decodeIfPresent(String.self, forKey: .site)) ?? user.site ?? "master"
        site = decodedSite
        let rawExtra = (try? c.decodeIfPresent([String].self, forKey: .extraSites)) ?? user.extraSites
        let rawSites = (try? c.decodeIfPresent([String].self, forKey: .sites)) ?? user.sites
        extraSites = rawExtra
        if !rawSites.isEmpty {
            sites = rawSites
        } else if !decodedSite.isEmpty && decodedSite != "master" {
            sites = [decodedSite] + rawExtra.filter { $0 != decodedSite }
        } else {
            sites = rawExtra
        }
        apnsConfigured = (try? c.decodeIfPresent(Bool.self, forKey: .apnsConfigured)) ?? false
    }

    public var effectiveSites: [String] {
        if !sites.isEmpty { return sites }
        if !user.sites.isEmpty { return user.sites }
        return (site.isEmpty || site == "master") ? [] : [site]
    }
}

public struct MobileAuthMeResponse: Codable, Sendable, Equatable {
    public let user: MobileUser
    public let site: String
    public let sites: [String]
    public let extraSites: [String]
    public let apnsConfigured: Bool

    enum CodingKeys: String, CodingKey { case user, site, sites, extraSites, apnsConfigured }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        user = try c.decode(MobileUser.self, forKey: .user)
        site = (try? c.decodeIfPresent(String.self, forKey: .site)) ?? user.site ?? "master"
        extraSites = (try? c.decodeIfPresent([String].self, forKey: .extraSites)) ?? user.extraSites
        let rawSites = (try? c.decodeIfPresent([String].self, forKey: .sites)) ?? user.sites
        sites = rawSites.isEmpty && !site.isEmpty && site != "master" ? [site] : rawSites
        apnsConfigured = (try? c.decodeIfPresent(Bool.self, forKey: .apnsConfigured)) ?? false
    }
}

public struct MultiSiteHealthStatus: Codable, Sendable, Equatable, Identifiable {
    public var id: String { site }
    public let site: String
    public let ok: Bool
    public let error: String?
    public let accountsCount: Int?
    public let chatsCount: Int?
    public let docVersion: Int?
    public let lastEventSeq: Int?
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
    public static func makeCompositeKey(site: String, chatId: String) -> String {
        let cleanSite = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return cleanSite.isEmpty ? chatId : "\(cleanSite)::\(chatId)"
    }

    public static func splitCompositeKey(_ key: String) -> (site: String, chatId: String) {
        if let range = key.range(of: "::") {
            return (String(key[..<range.lowerBound]), String(key[range.upperBound...]))
        }
        return ("", key)
    }

    public var compositeKey: String { Self.makeCompositeKey(site: site, chatId: chatId) }
    public var id: String { compositeKey }
    public var customerKey: String {
        let cid = customerId.isEmpty ? chatId : customerId
        return Self.makeCompositeKey(site: site, chatId: cid)
    }
    public var accountKey: String { WAAccountStatus.makeKey(site: site, account: account) }
    public var resolvedAvatarPath: String {
        guard !avatarUrl.isEmpty else { return "" }
        if !site.isEmpty && avatarUrl.hasPrefix("/api/wa/") {
            return "/site/\(site)\(avatarUrl)"
        }
        return avatarUrl
    }

    public let site: String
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
        case site, chatId, customerId, account, name, phone, isGroup, unread, pinned, star, muted, archived, blocked
        case tags, groups, tier, status, engagement, closedReason, closedAt, reactivatedCount, recontactAckAt
        case source, campaign, language, aiPersona, createdAt
        case lastMessageText, lastMessageSide, lastMessageStatus, lastMessageAt, avatarUrl
    }

    public init(
        site: String = "",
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
        self.site = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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
        site = ((try? c.decodeIfPresent(String.self, forKey: .site)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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

    public func withSite(_ overrideSite: String) -> ChatSummary {
        let target = site.isEmpty ? overrideSite.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : site
        if target == site { return self }
        return ChatSummary(
            site: target, chatId: chatId, customerId: customerId, account: account, name: name, phone: phone,
            isGroup: isGroup, unread: unread, pinned: pinned, star: star, muted: muted, archived: archived,
            blocked: blocked, tags: tags, groups: groups, tier: tier, status: status, engagement: engagement,
            closedReason: closedReason, closedAt: closedAt, reactivatedCount: reactivatedCount,
            recontactAckAt: recontactAckAt, source: source, campaign: campaign, language: language,
            aiPersona: aiPersona, createdAt: createdAt, lastMessageText: lastMessageText,
            lastMessageSide: lastMessageSide, lastMessageStatus: lastMessageStatus,
            lastMessageAt: lastMessageAt, avatarUrl: avatarUrl
        )
    }

    public var effectiveTargetLanguage: String? {
        let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "none" { return nil }
        return trimmed.isEmpty ? "英语" : trimmed
    }
}

public struct ChatListResponse: Codable, Sendable {
    public let site: String
    public let sites: [String]?
    public let tab: String
    public let total: Int
    public let directUnreadCount: Int
    public let groupUnreadCount: Int
    public let docVersion: Int
    public let lastEventSeq: Int
    public let cursorsBySite: [String: Int]?
    public let accounts: [WAAccountStatus]?
    public let tags: [CustomerTagDef]?
    public let chats: [ChatSummary]
    public let siteStatuses: [MultiSiteHealthStatus]?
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
    public var site: String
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
        case id, waId, site, chatId, account, legacyAccount, mediaAccount, mediaChat, handoff
        case side, type, text, translation, translatedTo
        case senderName, senderPhone, quotedId, quotedText, status, hasMedia, media
        case timestampMs, at, reactions, edited, starred
    }

    public init(
        id: String, waId: String, chatId: String, account: String, side: String, type: String,
        text: String, translation: String, translatedTo: String, senderName: String, senderPhone: String,
        quotedId: String, quotedText: String, status: String, hasMedia: Bool, media: ChatMediaInfo?,
        timestampMs: Int64, at: String, reactions: [String] = [], edited: Bool = false, starred: Bool = false,
        legacyAccount: String = "", mediaAccount: String = "", mediaChat: String = "", handoff: ChatHandoffInfo? = nil,
        site: String = ""
    ) {
        self.id = id
        self.waId = waId
        self.site = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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
        site = ((try? c.decodeIfPresent(String.self, forKey: .site)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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

    public func withSite(_ overrideSite: String) -> ChatMessage {
        let target = site.isEmpty ? overrideSite.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : site
        if target == site { return self }
        var copy = self
        copy.site = target
        return copy
    }

    /// Disk & memory cache key prefix isolating cached WA media per owning sub-site.
    public var mediaDiskKeyPrefix: String {
        site.isEmpty ? "wa_media" : "wa_media_\(site)"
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
    public static func makeKey(site: String, account: String) -> String {
        let cleanSite = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return cleanSite.isEmpty ? account : "\(cleanSite)::\(account)"
    }

    public var accountKey: String { Self.makeKey(site: site, account: account) }
    public var id: String { accountKey }
    public let site: String
    public let account: String
    public let state: String // "online" | "offline" | "scan" | "attention" | "failed"
    public let phone: String
    public let name: String
    public let restricted: Bool

    enum CodingKeys: String, CodingKey { case site, account, id, state, phone, number, name, restricted }

    public init(site: String = "", account: String, state: String, phone: String, name: String, restricted: Bool) {
        self.site = site.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.account = account
        self.state = state
        self.phone = phone
        self.name = name
        self.restricted = restricted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        site = ((try? c.decodeIfPresent(String.self, forKey: .site)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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
        if !site.isEmpty { try c.encode(site, forKey: .site) }
        try c.encode(account, forKey: .account)
        try c.encode(state, forKey: .state)
        try c.encode(phone, forKey: .phone)
        try c.encode(name, forKey: .name)
        try c.encode(restricted, forKey: .restricted)
    }

    public func withSite(_ overrideSite: String) -> WAAccountStatus {
        let target = site.isEmpty ? overrideSite.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : site
        if target == site { return self }
        return WAAccountStatus(site: target, account: account, state: state, phone: phone, name: name, restricted: restricted)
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

    public func labelWithSite(showSite: Bool) -> String {
        guard showSite && !site.isEmpty else { return displayLabel }
        return "[\(site)] \(displayLabel)"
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
    public var sites: [String]
    public let username: String
    public let displayName: String
    public let role: String

    enum CodingKeys: String, CodingKey { case token, site, sites, username, displayName, role }

    public init(token: String, site: String, sites: [String]? = nil, username: String, displayName: String, role: String = "agent") {
        self.token = token
        self.site = site
        if let sites, !sites.isEmpty {
            self.sites = sites
        } else if !site.isEmpty && site != "master" {
            self.sites = [site]
        } else {
            self.sites = []
        }
        self.username = username
        self.displayName = displayName
        self.role = role
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        token = try c.decode(String.self, forKey: .token)
        site = try c.decode(String.self, forKey: .site)
        username = try c.decode(String.self, forKey: .username)
        displayName = try c.decode(String.self, forKey: .displayName)
        role = (try? c.decodeIfPresent(String.self, forKey: .role)) ?? "agent"
        let decodedSites = (try? c.decodeIfPresent([String].self, forKey: .sites)) ?? []
        if !decodedSites.isEmpty {
            sites = decodedSites
        } else if !site.isEmpty && site != "master" {
            sites = [site]
        } else {
            sites = []
        }
    }

    public var effectiveSites: [String] {
        if !sites.isEmpty { return sites }
        return (site.isEmpty || site == "master") ? [] : [site]
    }

    public var isMultiSite: Bool {
        effectiveSites.count > 1
    }

    public var canEditCoreGrade: Bool {
        role == "admin" || role == "supervisor"
    }
}

public enum PushDeepLink: Equatable, Sendable {
    case chat(site: String, chatId: String)
    case emailThread(String)
    case systemNotifications(notificationId: String)
    case appUpdate(installUrl: String)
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

    public static func extractSiteId(from userInfo: [AnyHashable: Any]) -> String {
        (userInfo["site"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public static func parseDeepLink(from userInfo: [AnyHashable: Any]) -> PushDeepLink? {
        if let chatId = extractChatId(from: userInfo) {
            return .chat(site: extractSiteId(from: userInfo), chatId: chatId)
        }
        let pushType = (userInfo["pushType"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if pushType == "app_update" {
            let installUrl = (userInfo["installUrl"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return .appUpdate(installUrl: installUrl)
        }
        let kind = (userInfo["kind"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let threadId = (userInfo["threadId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let notificationId = (userInfo["notificationId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        if (pushType == "email_inbound" || kind == "email_inbound"), !threadId.isEmpty {
            return .emailThread(threadId)
        }
        if pushType == "crm_notification" || !kind.isEmpty || !notificationId.isEmpty {
            return .systemNotifications(notificationId: notificationId)
        }
        return nil
    }
}

// MARK: - System Notifications Center (/api/crm/notifications)

public struct CRMNotificationPayload: Codable, Sendable, Hashable {
    public let fromTier: String
    public let toTier: String
    public let currentTier: String
    public let proposedTier: String
    public let reason: String
    public let storeDomain: String
    public let threadId: String
    public let eventKind: String
    public let severityLabel: String
    public let isEscalation: Bool
    public let occurredAt: String
    public let subject: String

    enum CodingKeys: String, CodingKey {
        case fromTier, toTier, currentTier, proposedTier, reason, storeDomain
        case threadId, eventKind, severityLabel, isEscalation, occurredAt, subject
    }

    public init(
        fromTier: String = "",
        toTier: String = "",
        currentTier: String = "",
        proposedTier: String = "",
        reason: String = "",
        storeDomain: String = "",
        threadId: String = "",
        eventKind: String = "",
        severityLabel: String = "",
        isEscalation: Bool = false,
        occurredAt: String = "",
        subject: String = ""
    ) {
        self.fromTier = fromTier
        self.toTier = toTier
        self.currentTier = currentTier
        self.proposedTier = proposedTier
        self.reason = reason
        self.storeDomain = storeDomain
        self.threadId = threadId
        self.eventKind = eventKind
        self.severityLabel = severityLabel
        self.isEscalation = isEscalation
        self.occurredAt = occurredAt
        self.subject = subject
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        fromTier = (try? c.decodeIfPresent(String.self, forKey: .fromTier)) ?? ""
        toTier = (try? c.decodeIfPresent(String.self, forKey: .toTier)) ?? ""
        currentTier = (try? c.decodeIfPresent(String.self, forKey: .currentTier)) ?? ""
        proposedTier = (try? c.decodeIfPresent(String.self, forKey: .proposedTier)) ?? ""
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        threadId = (try? c.decodeIfPresent(String.self, forKey: .threadId)) ?? ""
        eventKind = (try? c.decodeIfPresent(String.self, forKey: .eventKind)) ?? ""
        severityLabel = (try? c.decodeIfPresent(String.self, forKey: .severityLabel)) ?? ""
        isEscalation = (try? c.decodeIfPresent(Bool.self, forKey: .isEscalation)) ?? false
        occurredAt = (try? c.decodeIfPresent(String.self, forKey: .occurredAt)) ?? ""
        subject = (try? c.decodeIfPresent(String.self, forKey: .subject)) ?? ""
    }
}

public struct CRMNotificationItem: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let kind: String
    public let customerId: String
    public let customerName: String
    public let customerPhone: String
    public let customerEmail: String
    public let storeId: String
    public let targetOwner: String
    public let isBroadcast: Bool
    public let status: String // pending | read | approved | dismissed
    public let title: String
    public let detail: String
    public let payload: CRMNotificationPayload
    public let refKey: String
    public let resolvedBy: String
    public let resolvedAt: String
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, kind, customerId, customerName, customerPhone, customerEmail
        case storeId, targetOwner, isBroadcast, status, title, detail, payload
        case refKey, resolvedBy, resolvedAt, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "customer_activity"
        customerId = (try? c.decodeIfPresent(String.self, forKey: .customerId)) ?? ""
        customerName = (try? c.decodeIfPresent(String.self, forKey: .customerName)) ?? ""
        customerPhone = (try? c.decodeIfPresent(String.self, forKey: .customerPhone)) ?? ""
        customerEmail = (try? c.decodeIfPresent(String.self, forKey: .customerEmail)) ?? ""
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        targetOwner = (try? c.decodeIfPresent(String.self, forKey: .targetOwner)) ?? ""
        isBroadcast = (try? c.decodeIfPresent(Bool.self, forKey: .isBroadcast)) ?? false
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "pending"
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        detail = (try? c.decodeIfPresent(String.self, forKey: .detail)) ?? ""
        payload = (try? c.decodeIfPresent(CRMNotificationPayload.self, forKey: .payload)) ?? CRMNotificationPayload()
        refKey = (try? c.decodeIfPresent(String.self, forKey: .refKey)) ?? ""
        resolvedBy = (try? c.decodeIfPresent(String.self, forKey: .resolvedBy)) ?? ""
        resolvedAt = (try? c.decodeIfPresent(String.self, forKey: .resolvedAt)) ?? ""
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
        updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }

    public var isPending: Bool {
        status == "pending"
    }

    public var kindDisplayLabel: String {
        switch kind {
        case "email_inbound": return "邮件来信"
        case "tier_auto_upgraded": return "自动升级"
        case "tier_upgrade_suggestion": return "升级审批"
        case "logistics_exception": return "物流异常"
        case "logistics_expired": return "物流超时"
        case "customer_activity": return payload.isEscalation ? "高优活跃" : "客户活跃"
        default: return "系统通知"
        }
    }

    public var resolvedPhoneDigits: String {
        customerPhone.filter(\.isNumber)
    }
}

public struct CRMNotificationsResponse: Decodable, Sendable {
    public let ok: Bool
    public let pendingCount: Int
    public let items: [CRMNotificationItem]

    enum CodingKeys: String, CodingKey { case ok, pendingCount, items }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        pendingCount = (try? c.decodeIfPresent(Int.self, forKey: .pendingCount)) ?? 0
        items = (try? c.decodeIfPresent([CRMNotificationItem].self, forKey: .items)) ?? []
    }
}

public struct CRMNotificationActionResponse: Decodable, Sendable {
    public struct UpgradedTier: Decodable, Sendable {
        public let fromTier: String?
        public let toTier: String?
    }
    public let ok: Bool
    public let alreadyResolved: Bool?
    public let upgraded: UpgradedTier?

    enum CodingKeys: String, CodingKey { case ok, alreadyResolved, upgraded }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        alreadyResolved = try? c.decodeIfPresent(Bool.self, forKey: .alreadyResolved)
        upgraded = try? c.decodeIfPresent(UpgradedTier.self, forKey: .upgraded)
    }
}

// MARK: - Email Management Workbench (/api/crm/emails/*)

public struct EmailSuppressionInfo: Codable, Sendable, Hashable {
    public let email: String
    public let storeId: String
    public let reason: String
    public let source: String
    public let actor: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey { case email, storeId, reason, source, actor, createdAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        email = (try? c.decodeIfPresent(String.self, forKey: .email)) ?? ""
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
        source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        actor = (try? c.decodeIfPresent(String.self, forKey: .actor)) ?? ""
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct EmailThreadSummary: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let customerId: String
    public let customerName: String
    public let customerEmail: String
    public let customerPhone: String
    public let waAvatarChat: String
    public let customerTier: String
    public let storeId: String
    public let storeDomain: String
    public let subject: String
    public let lastSnippet: String
    public let lastDirection: String // inbound | outbound
    public let lastFromEmail: String
    public let lastToEmail: String
    public let lastMessageAt: String
    public let messageCount: Int
    public var unreadCount: Int
    public var awaitingReply: Bool
    public let status: String
    public var suppressed: Bool
    public let suppression: EmailSuppressionInfo?
    public let updatedAt: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, customerId, customerName, customerEmail, customerPhone, waAvatarChat, customerTier
        case storeId, storeDomain, subject, lastSnippet, lastDirection, lastFromEmail, lastToEmail
        case lastMessageAt, messageCount, unreadCount, awaitingReply, status, suppressed, suppression
        case updatedAt, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        customerId = (try? c.decodeIfPresent(String.self, forKey: .customerId)) ?? ""
        customerName = (try? c.decodeIfPresent(String.self, forKey: .customerName)) ?? ""
        customerEmail = (try? c.decodeIfPresent(String.self, forKey: .customerEmail)) ?? ""
        customerPhone = (try? c.decodeIfPresent(String.self, forKey: .customerPhone)) ?? ""
        waAvatarChat = (try? c.decodeIfPresent(String.self, forKey: .waAvatarChat)) ?? ""
        customerTier = (try? c.decodeIfPresent(String.self, forKey: .customerTier)) ?? "D"
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        subject = (try? c.decodeIfPresent(String.self, forKey: .subject)) ?? "(无主题)"
        lastSnippet = (try? c.decodeIfPresent(String.self, forKey: .lastSnippet)) ?? ""
        lastDirection = (try? c.decodeIfPresent(String.self, forKey: .lastDirection)) ?? "inbound"
        lastFromEmail = (try? c.decodeIfPresent(String.self, forKey: .lastFromEmail)) ?? ""
        lastToEmail = (try? c.decodeIfPresent(String.self, forKey: .lastToEmail)) ?? ""
        lastMessageAt = (try? c.decodeIfPresent(String.self, forKey: .lastMessageAt)) ?? ""
        messageCount = (try? c.decodeIfPresent(Int.self, forKey: .messageCount)) ?? 0
        unreadCount = (try? c.decodeIfPresent(Int.self, forKey: .unreadCount)) ?? 0
        awaitingReply = (try? c.decodeIfPresent(Bool.self, forKey: .awaitingReply)) ?? false
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "open"
        suppressed = (try? c.decodeIfPresent(Bool.self, forKey: .suppressed)) ?? false
        suppression = try? c.decodeIfPresent(EmailSuppressionInfo.self, forKey: .suppression)
        updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }

    public var displayTitle: String {
        let name = customerName.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? (customerEmail.isEmpty ? "未知客户" : customerEmail) : name
    }

    public var lastMessageMs: Int64 {
        guard let d = DesktopDateHelper.parseDate(lastMessageAt) else { return 0 }
        return Int64(d.timeIntervalSince1970 * 1000)
    }
}

public struct EmailCounts: Codable, Sendable, Equatable {
    public let all: Int
    public let awaiting: Int
    public let unread: Int
    public let unreadMessages: Int
    public let sent: Int
    public let suppressed: Int
    public let blocked: Int

    public static let empty = EmailCounts(all: 0, awaiting: 0, unread: 0, unreadMessages: 0, sent: 0, suppressed: 0, blocked: 0)

    enum CodingKeys: String, CodingKey {
        case all, awaiting, unread, unreadMessages, sent, suppressed, blocked
    }

    public init(all: Int, awaiting: Int, unread: Int, unreadMessages: Int, sent: Int, suppressed: Int, blocked: Int) {
        self.all = all
        self.awaiting = awaiting
        self.unread = unread
        self.unreadMessages = unreadMessages
        self.sent = sent
        self.suppressed = suppressed
        self.blocked = blocked
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        all = (try? c.decodeIfPresent(Int.self, forKey: .all)) ?? 0
        awaiting = (try? c.decodeIfPresent(Int.self, forKey: .awaiting)) ?? 0
        unread = (try? c.decodeIfPresent(Int.self, forKey: .unread)) ?? 0
        unreadMessages = (try? c.decodeIfPresent(Int.self, forKey: .unreadMessages)) ?? 0
        sent = (try? c.decodeIfPresent(Int.self, forKey: .sent)) ?? 0
        suppressed = (try? c.decodeIfPresent(Int.self, forKey: .suppressed)) ?? 0
        blocked = (try? c.decodeIfPresent(Int.self, forKey: .blocked)) ?? 0
    }
}

public struct EmailChannelInfo: Codable, Sendable, Identifiable, Hashable {
    public var id: String { storeId }
    public let storeId: String
    public let storeDomain: String
    public let emailDomain: String
    public let enabled: Bool
    public let configured: Bool
    public let fromPrefix: String
    public let defaultFromEmail: String
    public let fromName: String
    public let replyTo: String
    public let useAgentEnglishName: Bool
    public let effectiveUseEnglish: Bool
    public let mediaBuyerLabel: String
    public let inheritedFrom: String?

    enum CodingKeys: String, CodingKey {
        case storeId, storeDomain, emailDomain, enabled, configured, fromPrefix
        case defaultFromEmail, fromName, replyTo, useAgentEnglishName
        case effectiveUseEnglish, mediaBuyerLabel, inheritedFrom
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        emailDomain = (try? c.decodeIfPresent(String.self, forKey: .emailDomain)) ?? ""
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        configured = (try? c.decodeIfPresent(Bool.self, forKey: .configured)) ?? false
        fromPrefix = (try? c.decodeIfPresent(String.self, forKey: .fromPrefix)) ?? ""
        defaultFromEmail = (try? c.decodeIfPresent(String.self, forKey: .defaultFromEmail)) ?? ""
        fromName = (try? c.decodeIfPresent(String.self, forKey: .fromName)) ?? ""
        replyTo = (try? c.decodeIfPresent(String.self, forKey: .replyTo)) ?? ""
        useAgentEnglishName = (try? c.decodeIfPresent(Bool.self, forKey: .useAgentEnglishName)) ?? false
        effectiveUseEnglish = (try? c.decodeIfPresent(Bool.self, forKey: .effectiveUseEnglish)) ?? false
        mediaBuyerLabel = (try? c.decodeIfPresent(String.self, forKey: .mediaBuyerLabel)) ?? ""
        inheritedFrom = try? c.decodeIfPresent(String.self, forKey: .inheritedFrom)
    }

    public var displayLabel: String {
        let dom = storeDomain.isEmpty ? (emailDomain.isEmpty ? storeId : emailDomain) : storeDomain
        return defaultFromEmail.isEmpty ? dom : "\(dom) (\(defaultFromEmail))"
    }
}

public struct EmailGlobalPolicy: Codable, Sendable, Equatable {
    public let defaultPrefix: String
    public let useAgentEnglishName: Bool
    public let allowAgentPrefixOverride: Bool
    public let maxAttachmentBytes: Int
    public let maxAttachments: Int

    public static let `default` = EmailGlobalPolicy(
        defaultPrefix: "support",
        useAgentEnglishName: false,
        allowAgentPrefixOverride: true,
        maxAttachmentBytes: 10 * 1024 * 1024,
        maxAttachments: 5
    )

    enum CodingKeys: String, CodingKey {
        case defaultPrefix, useAgentEnglishName, allowAgentPrefixOverride, maxAttachmentBytes, maxAttachments
    }

    public init(defaultPrefix: String, useAgentEnglishName: Bool, allowAgentPrefixOverride: Bool, maxAttachmentBytes: Int, maxAttachments: Int) {
        self.defaultPrefix = defaultPrefix
        self.useAgentEnglishName = useAgentEnglishName
        self.allowAgentPrefixOverride = allowAgentPrefixOverride
        self.maxAttachmentBytes = maxAttachmentBytes
        self.maxAttachments = maxAttachments
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        defaultPrefix = (try? c.decodeIfPresent(String.self, forKey: .defaultPrefix)) ?? "support"
        useAgentEnglishName = (try? c.decodeIfPresent(Bool.self, forKey: .useAgentEnglishName)) ?? false
        allowAgentPrefixOverride = (try? c.decodeIfPresent(Bool.self, forKey: .allowAgentPrefixOverride)) ?? true
        maxAttachmentBytes = (try? c.decodeIfPresent(Int.self, forKey: .maxAttachmentBytes)) ?? (10 * 1024 * 1024)
        maxAttachments = (try? c.decodeIfPresent(Int.self, forKey: .maxAttachments)) ?? 5
    }
}

public struct EmailThreadsResponse: Decodable, Sendable {
    public let ok: Bool
    public let items: [EmailThreadSummary]
    public let total: Int
    public let counts: EmailCounts
    public let availableChannels: [EmailChannelInfo]
    public let globalPolicy: EmailGlobalPolicy

    enum CodingKeys: String, CodingKey {
        case ok, items, total, counts, availableChannels, globalPolicy
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        items = (try? c.decodeIfPresent([EmailThreadSummary].self, forKey: .items)) ?? []
        total = (try? c.decodeIfPresent(Int.self, forKey: .total)) ?? items.count
        counts = (try? c.decodeIfPresent(EmailCounts.self, forKey: .counts)) ?? .empty
        availableChannels = (try? c.decodeIfPresent([EmailChannelInfo].self, forKey: .availableChannels)) ?? []
        globalPolicy = (try? c.decodeIfPresent(EmailGlobalPolicy.self, forKey: .globalPolicy)) ?? .default
    }
}

public struct EmailAttachmentItem: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let messageId: String
    public let filename: String
    public let contentType: String
    public let sizeBytes: Int
    public let blocked: Bool
    public let skippedReason: String
    public let hasFile: Bool
    public let isImage: Bool
    public let url: String

    enum CodingKeys: String, CodingKey {
        case id, messageId, filename, contentType, sizeBytes, blocked, skippedReason, hasFile, isImage, url
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        messageId = (try? c.decodeIfPresent(String.self, forKey: .messageId)) ?? ""
        filename = (try? c.decodeIfPresent(String.self, forKey: .filename)) ?? "attachment"
        contentType = (try? c.decodeIfPresent(String.self, forKey: .contentType)) ?? "application/octet-stream"
        sizeBytes = (try? c.decodeIfPresent(Int.self, forKey: .sizeBytes)) ?? 0
        blocked = (try? c.decodeIfPresent(Bool.self, forKey: .blocked)) ?? false
        skippedReason = (try? c.decodeIfPresent(String.self, forKey: .skippedReason)) ?? ""
        hasFile = (try? c.decodeIfPresent(Bool.self, forKey: .hasFile)) ?? false
        isImage = (try? c.decodeIfPresent(Bool.self, forKey: .isImage)) ?? false
        url = (try? c.decodeIfPresent(String.self, forKey: .url)) ?? ""
    }

    public var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(max(0, sizeBytes)), countStyle: .file)
    }
}

public struct EmailMessageItem: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let threadId: String
    public let customerId: String
    public let storeId: String
    public let direction: String // inbound | outbound
    public let status: String
    public let fromEmail: String
    public let fromName: String
    public let toEmail: String
    public let replyTo: String
    public let subject: String
    public let textBody: String
    public let htmlBody: String
    public let snippet: String
    public var translatedText: String
    public var translatedLang: String
    public let errorText: String
    public let senderUser: String
    public let senderPrefix: String
    public let attachments: [EmailAttachmentItem]
    public let occurredAt: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, threadId, customerId, storeId, direction, status, fromEmail, fromName, toEmail, replyTo
        case subject, textBody, htmlBody, snippet, translatedText, translatedLang, errorText
        case senderUser, senderPrefix, attachments, occurredAt, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        threadId = (try? c.decodeIfPresent(String.self, forKey: .threadId)) ?? ""
        customerId = (try? c.decodeIfPresent(String.self, forKey: .customerId)) ?? ""
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        direction = (try? c.decodeIfPresent(String.self, forKey: .direction)) ?? "inbound"
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "received"
        fromEmail = (try? c.decodeIfPresent(String.self, forKey: .fromEmail)) ?? ""
        fromName = (try? c.decodeIfPresent(String.self, forKey: .fromName)) ?? ""
        toEmail = (try? c.decodeIfPresent(String.self, forKey: .toEmail)) ?? ""
        replyTo = (try? c.decodeIfPresent(String.self, forKey: .replyTo)) ?? ""
        subject = (try? c.decodeIfPresent(String.self, forKey: .subject)) ?? ""
        textBody = (try? c.decodeIfPresent(String.self, forKey: .textBody)) ?? ""
        htmlBody = (try? c.decodeIfPresent(String.self, forKey: .htmlBody)) ?? ""
        snippet = (try? c.decodeIfPresent(String.self, forKey: .snippet)) ?? ""
        translatedText = (try? c.decodeIfPresent(String.self, forKey: .translatedText)) ?? ""
        translatedLang = (try? c.decodeIfPresent(String.self, forKey: .translatedLang)) ?? ""
        errorText = (try? c.decodeIfPresent(String.self, forKey: .errorText)) ?? ""
        senderUser = (try? c.decodeIfPresent(String.self, forKey: .senderUser)) ?? ""
        senderPrefix = (try? c.decodeIfPresent(String.self, forKey: .senderPrefix)) ?? ""
        attachments = (try? c.decodeIfPresent([EmailAttachmentItem].self, forKey: .attachments)) ?? []
        occurredAt = (try? c.decodeIfPresent(String.self, forKey: .occurredAt)) ?? ""
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }

    public var isOutbound: Bool {
        direction == "outbound"
    }

    public var displayPlainBody: String {
        let trimmed = textBody.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if !htmlBody.isEmpty {
            let stripped = htmlBody
                .replacingOccurrences(of: #"(?is)<(script|style)[^>]*>.*?</\1>"#, with: " ", options: .regularExpression)
                .replacingOccurrences(of: #"(?i)<br\s*/?>"#, with: "\n", options: .regularExpression)
                .replacingOccurrences(of: #"(?i)</(p|div|li|tr|h[1-6])>"#, with: "\n", options: .regularExpression)
                .replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression)
            let decoded = CatalogTextHelper.decodeEntities(stripped)
                .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !decoded.isEmpty { return decoded }
        }
        return snippet
    }
}

public struct EmailThreadDetailResponse: Codable, Sendable {
    public let ok: Bool
    public let thread: EmailThreadSummary
    public let messages: [EmailMessageItem]
    public let suppressions: [EmailSuppressionInfo]
    public let availableChannels: [EmailChannelInfo]
    public let defaultStoreId: String
    public let globalPolicy: EmailGlobalPolicy

    enum CodingKeys: String, CodingKey {
        case ok, thread, messages, suppressions, availableChannels, defaultStoreId, globalPolicy
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        thread = try c.decode(EmailThreadSummary.self, forKey: .thread)
        messages = (try? c.decodeIfPresent([EmailMessageItem].self, forKey: .messages)) ?? []
        suppressions = (try? c.decodeIfPresent([EmailSuppressionInfo].self, forKey: .suppressions)) ?? []
        availableChannels = (try? c.decodeIfPresent([EmailChannelInfo].self, forKey: .availableChannels)) ?? []
        defaultStoreId = (try? c.decodeIfPresent(String.self, forKey: .defaultStoreId)) ?? ""
        globalPolicy = (try? c.decodeIfPresent(EmailGlobalPolicy.self, forKey: .globalPolicy)) ?? .default
    }
}

public struct EmailTranslateResponse: Decodable, Sendable {
    public let ok: Bool
    public let messageId: String
    public let translatedLang: String
    public let translatedText: String
    public let cached: Bool

    enum CodingKeys: String, CodingKey { case ok, messageId, translatedLang, translatedText, cached }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        messageId = (try? c.decodeIfPresent(String.self, forKey: .messageId)) ?? ""
        translatedLang = (try? c.decodeIfPresent(String.self, forKey: .translatedLang)) ?? "中文"
        translatedText = (try? c.decodeIfPresent(String.self, forKey: .translatedText)) ?? ""
        cached = (try? c.decodeIfPresent(Bool.self, forKey: .cached)) ?? false
    }
}

public struct EmailSendResponse: Decodable, Sendable {
    public let ok: Bool
    public let thread: EmailThreadSummary?
    public let message: EmailMessageItem?

    enum CodingKeys: String, CodingKey { case ok, thread, message }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        thread = try? c.decodeIfPresent(EmailThreadSummary.self, forKey: .thread)
        message = try? c.decodeIfPresent(EmailMessageItem.self, forKey: .message)
    }
}

public struct EmailOutboundAttachment: Encodable, Sendable, Identifiable {
    public let id = UUID()
    public let filename: String
    public let contentType: String
    public let contentBase64: String
    public let sizeBytes: Int

    enum CodingKeys: String, CodingKey { case filename, contentType, contentBase64 }

    public init(filename: String, contentType: String, data: Data) {
        self.filename = filename
        self.contentType = contentType
        self.contentBase64 = data.base64EncodedString()
        self.sizeBytes = data.count
    }
}

public struct EmailBlockedLogItem: Decodable, Sendable, Identifiable, Hashable {
    public let id: String
    public let storeId: String
    public let storeDomain: String
    public let fromEmail: String
    public let fromName: String
    public let toEmail: String
    public let subject: String
    public let snippet: String
    public let category: String
    public let reason: String
    public let ruleCode: String
    public let occurredAt: String

    enum CodingKeys: String, CodingKey {
        case id, storeId, storeDomain, fromEmail, fromName, toEmail, subject, snippet, category, reason, ruleCode, occurredAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        storeId = (try? c.decodeIfPresent(String.self, forKey: .storeId)) ?? ""
        storeDomain = (try? c.decodeIfPresent(String.self, forKey: .storeDomain)) ?? ""
        fromEmail = (try? c.decodeIfPresent(String.self, forKey: .fromEmail)) ?? ""
        fromName = (try? c.decodeIfPresent(String.self, forKey: .fromName)) ?? ""
        toEmail = (try? c.decodeIfPresent(String.self, forKey: .toEmail)) ?? ""
        subject = (try? c.decodeIfPresent(String.self, forKey: .subject)) ?? "(无主题)"
        snippet = (try? c.decodeIfPresent(String.self, forKey: .snippet)) ?? ""
        category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? "spam"
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
        ruleCode = (try? c.decodeIfPresent(String.self, forKey: .ruleCode)) ?? ""
        occurredAt = (try? c.decodeIfPresent(String.self, forKey: .occurredAt)) ?? ""
    }
}

public struct EmailBlocklistItem: Decodable, Sendable, Identifiable, Hashable {
    public let id: String
    public let matchType: String // email | domain
    public let matchValue: String
    public let category: String
    public let reason: String
    public let source: String
    public let actor: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, matchType, matchValue, category, reason, source, actor, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        matchType = (try? c.decodeIfPresent(String.self, forKey: .matchType)) ?? "email"
        matchValue = (try? c.decodeIfPresent(String.self, forKey: .matchValue)) ?? ""
        category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? "phishing"
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
        source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? "manual"
        actor = (try? c.decodeIfPresent(String.self, forKey: .actor)) ?? ""
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct EmailBlockedResponse: Decodable, Sendable {
    public let ok: Bool
    public let totalBlocked: Int
    public let logs: [EmailBlockedLogItem]
    public let blocklist: [EmailBlocklistItem]

    enum CodingKeys: String, CodingKey { case ok, totalBlocked, logs, blocklist }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        totalBlocked = (try? c.decodeIfPresent(Int.self, forKey: .totalBlocked)) ?? 0
        logs = (try? c.decodeIfPresent([EmailBlockedLogItem].self, forKey: .logs)) ?? []
        blocklist = (try? c.decodeIfPresent([EmailBlocklistItem].self, forKey: .blocklist)) ?? []
    }
}
