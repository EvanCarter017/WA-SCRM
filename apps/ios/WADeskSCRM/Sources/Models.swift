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
