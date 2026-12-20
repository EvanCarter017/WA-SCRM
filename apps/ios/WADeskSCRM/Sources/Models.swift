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
    public var muted: Bool
    public var archived: Bool
    public var tags: [String]
    public var tier: String
    public var status: String
    public var lastMessageText: String
    public var lastMessageSide: String
    public var lastMessageAt: Int64
    public let avatarUrl: String
}

public struct ChatListResponse: Codable, Sendable {
    public let site: String
    public let tab: String
    public let total: Int
    public let directUnreadCount: Int
    public let groupUnreadCount: Int
    public let docVersion: Int
    public let lastEventSeq: Int
    public let chats: [ChatSummary]
}

public struct ChatMediaInfo: Codable, Sendable, Hashable {
    public let mime: String
    public let filename: String
    public let kind: String
}

public struct ChatMessage: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let waId: String
    public let chatId: String
    public let account: String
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

    enum CodingKeys: String, CodingKey {
        case id, waId, chatId, account, side, type, text, translation, translatedTo
        case senderName, senderPhone, quotedId, quotedText, status, hasMedia, media
        case timestampMs, at, reactions, edited
    }

    public init(
        id: String, waId: String, chatId: String, account: String, side: String, type: String,
        text: String, translation: String, translatedTo: String, senderName: String, senderPhone: String,
        quotedId: String, quotedText: String, status: String, hasMedia: Bool, media: ChatMediaInfo?,
        timestampMs: Int64, at: String, reactions: [String] = [], edited: Bool = false
    ) {
        self.id = id
        self.waId = waId
        self.chatId = chatId
        self.account = account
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
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        waId = try c.decodeIfPresent(String.self, forKey: .waId) ?? ""
        chatId = try c.decodeIfPresent(String.self, forKey: .chatId) ?? ""
        account = try c.decodeIfPresent(String.self, forKey: .account) ?? ""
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
    }
}

public struct ChatMessagesResponse: Codable, Sendable {
    public let chat: ChatSummary
    public let messages: [ChatMessage]
    public let hasMore: Bool
    public let nextCursor: Int64?
    public let lastEventSeq: Int
}

public struct FollowupTask: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let customerId: String
    public var title: String
    public var due: String
    public var done: Bool
}

public struct CustomerDetailProfile: Sendable, Equatable {
    public var chat: ChatSummary
    public var notes: String
    public var engagement: String
    public var customerLanguage: String
    public var countryLabel: String
    public var tasks: [FollowupTask]
}

public struct FollowupOverviewItem: Identifiable, Sendable, Hashable {
    public var id: String { task.id }
    public let task: FollowupTask
    public let chat: ChatSummary
    public let isOverdue: Bool
    public let isToday: Bool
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
}

public struct AIRewriteOption: Identifiable, Sendable, Equatable {
    public let id: String
    public let strategy: String
    public let badge: String
    public let foreignText: String
    public let backTranslation: String
}

public struct OutboundTranslationPreview: Sendable, Equatable {
    public let sourceChinese: String
    public let targetLanguage: String
    public let foreignText: String
    public let backTranslation: String
    public let originLabel: String
}

public struct QuickScriptItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let category: String
    public let title: String
    public let foreignText: String
    public let chineseHint: String
    public var pinned: Bool = false
}

public struct QuoteCatalogItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let sku: String
    public let name: String
    public let unitPrice: Double
    public let currency: String
    public let moq: Int
    public let unit: String
}

public struct MaterialAssetItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let group: String
    public let title: String
    public let kind: String // "image" | "pdf" | "video"
    public let sizeLabel: String
    public let caption: String
}

public struct NumberCheckResult: Sendable, Equatable {
    public let phone: String
    public let registered: Bool
    public let chatId: String
    public let displayName: String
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
