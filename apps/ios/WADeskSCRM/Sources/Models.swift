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
    public let name: String
    public let phone: String
    public let isGroup: Bool
    public let unread: Int
    public let pinned: Bool
    public let muted: Bool
    public let archived: Bool
    public let tags: [String]
    public let tier: String
    public let status: String
    public let lastMessageText: String
    public let lastMessageSide: String
    public let lastMessageAt: Int64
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
    public let text: String
    public let translation: String
    public let translatedTo: String
    public let senderName: String
    public let senderPhone: String
    public let quotedId: String
    public let quotedText: String
    public let status: String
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
