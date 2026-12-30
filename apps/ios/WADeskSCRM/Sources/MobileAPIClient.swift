import Foundation

public enum MobileAPIError: Error, LocalizedError, Sendable {
    case invalidURL
    case httpStatus(Int, String)
    case decodingFailed

    public var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "无效的服务器地址"
        case let .httpStatus(code, message):
            return message.isEmpty ? "请求失败 (\(code))" : message
        case .decodingFailed:
            return "数据解析失败"
        }
    }
}

private struct ErrorEnvelope: Decodable {
    let error: String?
    let message: String?
}

public struct MobileSSEEvent: Sendable, Equatable {
    public let event: String
    public let data: String

    public init(event: String, data: String) {
        self.event = event
        self.data = data
    }
}

/// Spec-compliant byte-level SSE frame parser.
/// Unlike Foundation's `AsyncLineSequence` (`bytes.lines`) which silently drops empty lines (`\n\n`)
/// and breaks SSE framing on iOS, this parser processes raw UTF-8 bytes and emits an event on every
/// blank-line boundary (`\n\n` or `\r\n\r\n`).
public struct SSEFrameParser: Sendable {
    private var lineBuffer: [UInt8] = []
    private var currentEvent: String = "message"
    private var dataLines: [String] = []

    public init() {}

    public mutating func feed(_ byte: UInt8) -> MobileSSEEvent? {
        if byte == 0x0A { // '\n'
            if lineBuffer.last == 0x0D { // strip trailing '\r' from CRLF
                lineBuffer.removeLast()
            }
            let event = processLineBytes(lineBuffer)
            lineBuffer.removeAll(keepingCapacity: true)
            return event
        }
        lineBuffer.append(byte)
        return nil
    }

    public mutating func feed(_ data: Data) -> [MobileSSEEvent] {
        var emitted: [MobileSSEEvent] = []
        for b in data {
            if let ev = feed(b) {
                emitted.append(ev)
            }
        }
        return emitted
    }

    private mutating func processLineBytes(_ bytes: [UInt8]) -> MobileSSEEvent? {
        if bytes.isEmpty {
            guard !dataLines.isEmpty else {
                currentEvent = "message"
                return nil
            }
            let ev = MobileSSEEvent(event: currentEvent, data: dataLines.joined(separator: "\n"))
            currentEvent = "message"
            dataLines.removeAll(keepingCapacity: true)
            return ev
        }
        let line = String(decoding: bytes, as: UTF8.self)
        if line.hasPrefix(":") {
            return nil
        }
        if line.hasPrefix("event:") {
            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
        } else if line.hasPrefix("data:") {
            var val = line.dropFirst(5)
            if val.first == " " {
                val = val.dropFirst()
            }
            dataLines.append(String(val))
        }
        return nil
    }
}

public struct AIRewriteResponse: Sendable, Equatable {
    public let analysis: String
    public let options: [AIGhostOption]
}

public actor MobileAPIClient {
    public let baseURL: URL
    private let session: URLSession
    private var authToken: String?
    private var siteId: String?

    public init(baseURL: URL = MobileAPIClient.defaultBaseURL(), session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    public static func defaultBaseURL() -> URL {
        if let raw = Bundle.main.object(forInfoDictionaryKey: "WADeskAPIBaseURL") as? String,
           let url = URL(string: raw), !raw.isEmpty {
            return url
        }
        return URL(string: "https://scrm.lunhuiyan.com")!
    }

    public func configure(token: String?, site: String?) {
        self.authToken = token
        self.siteId = site
    }

    // MARK: - Auth & Version

    public func checkVersion(currentVersion: String, currentBuild: Int = 0) async throws -> MobileVersionInfo {
        var query = [
            URLQueryItem(name: "platform", value: "ios"),
            URLQueryItem(name: "current", value: currentVersion),
        ]
        if currentBuild > 0 {
            query.append(URLQueryItem(name: "build", value: String(currentBuild)))
        }
        return try await request(
            method: "GET",
            path: "/api/mobile/version",
            query: query,
            authenticated: false,
            timeout: 12
        )
    }

    public func login(username: String, password: String) async throws -> MobileLoginResponse {
        struct Payload: Encodable {
            let username: String
            let password: String
        }
        let response: MobileLoginResponse = try await request(
            method: "POST",
            path: "/api/mobile/auth/login",
            body: Payload(username: username, password: password),
            authenticated: false
        )
        self.authToken = response.token
        self.siteId = response.site
        return response
    }

    public func fetchMe() async throws -> MobileAuthMeResponse {
        try await request(method: "GET", path: "/api/mobile/auth/me", authenticated: true, timeout: 12)
    }

    public func logout(deviceToken: String?) async {
        struct Payload: Encodable { let deviceToken: String? }
        struct OkResp: Decodable { let ok: Bool }
        let _: OkResp? = try? await request(
            method: "POST",
            path: "/api/mobile/auth/logout",
            body: Payload(deviceToken: deviceToken),
            authenticated: true
        )
        self.authToken = nil
        self.siteId = nil
    }

    public func registerPush(deviceToken: String, environment: String, deviceName: String, appVersion: String, mutedGroups: Bool = false) async throws {
        struct Payload: Encodable {
            let deviceToken: String
            let platform: String
            let environment: String
            let bundleId: String
            let deviceName: String
            let appVersion: String
            let mutedGroups: Bool
        }
        struct OkResp: Decodable { let ok: Bool }
        let _: OkResp = try await request(
            method: "POST",
            path: "/api/mobile/push/register",
            body: Payload(
                deviceToken: deviceToken,
                platform: "ios",
                environment: environment,
                bundleId: Bundle.main.bundleIdentifier ?? "com.lunhuiyan.wadesk",
                deviceName: deviceName,
                appVersion: appVersion,
                mutedGroups: mutedGroups
            ),
            authenticated: true
        )
    }

    public func registerLiveActivityToken(
        token: String,
        tokenKind: String,
        activityId: String = "",
        environment: String
    ) async throws {
        struct Payload: Encodable {
            let token: String
            let tokenKind: String
            let activityId: String
            let environment: String
            let bundleId: String
        }
        struct OkResp: Decodable { let ok: Bool }
        let _: OkResp = try await request(
            method: "POST",
            path: "/api/mobile/push/live-activity",
            body: Payload(
                token: token,
                tokenKind: tokenKind,
                activityId: activityId,
                environment: environment,
                bundleId: Bundle.main.bundleIdentifier ?? "com.lunhuiyan.wadesk"
            ),
            authenticated: true
        )
    }

    public func unregisterLiveActivityToken(token: String = "", activityId: String = "") async {
        struct Payload: Encodable {
            let token: String
            let activityId: String
        }
        struct OkResp: Decodable { let ok: Bool }
        let _: OkResp? = try? await request(
            method: "DELETE",
            path: "/api/mobile/push/live-activity",
            body: Payload(token: token, activityId: activityId),
            authenticated: true
        )
    }

    public func fetchTodaySalesSummary(tzOffsetMinutes: Int = 480) async throws -> TodaySalesSummaryResponse {
        try await request(
            method: "GET",
            path: "/api/mobile/sales/today",
            query: [URLQueryItem(name: "tzOffsetMinutes", value: String(tzOffsetMinutes))],
            authenticated: true,
            timeout: 15
        )
    }

    // MARK: - Chats, Messages & SSE Stream (Single-Site & Multi-Site Master Aggregation)

    public func fetchChats(tab: String = "all", query: String = "", limit: Int = 500, site: String? = nil, timeout: TimeInterval = 25) async throws -> ChatListResponse {
        var items = [
            URLQueryItem(name: "tab", value: tab),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        return try await request(method: "GET", path: "/api/mobile/chats", query: items, authenticated: true, siteOverride: site, timeout: timeout)
    }

    public func fetchMultiChats(tab: String = "all", query: String = "", limit: Int = 800, siteFilter: String? = nil, timeout: TimeInterval = 25) async throws -> ChatListResponse {
        var items = [
            URLQueryItem(name: "tab", value: tab),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        if let sf = siteFilter, !sf.isEmpty {
            items.append(URLQueryItem(name: "site", value: sf))
        }
        return try await request(method: "GET", path: "/api/mobile/multi/chats", query: items, authenticated: true, timeout: timeout)
    }

    public func fetchMessages(chatId: String, limit: Int = 60, before: Int64? = nil, site: String? = nil) async throws -> ChatMessagesResponse {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if let before {
            items.append(URLQueryItem(name: "before", value: String(before)))
        }
        let encoded = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
        let raw: ChatMessagesResponse = try await request(
            method: "GET",
            path: "/api/mobile/chats/\(encoded)/messages",
            query: items,
            authenticated: true,
            siteOverride: site
        )
        let effectiveSite = (site?.isEmpty == false ? site! : (!raw.chat.site.isEmpty ? raw.chat.site : (self.siteId ?? "")))
        guard !effectiveSite.isEmpty else { return raw }
        return ChatMessagesResponse(
            chat: raw.chat.withSite(effectiveSite),
            messages: raw.messages.map { $0.withSite(effectiveSite) },
            hasMore: raw.hasMore,
            nextCursor: raw.nextCursor,
            lastEventSeq: raw.lastEventSeq
        )
    }

    public func streamEvents(after seq: Int, site: String? = nil) -> AsyncThrowingStream<MobileSSEEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let req = try buildURLRequest(
                        method: "GET",
                        path: "/api/mobile/stream",
                        query: [URLQueryItem(name: "after", value: String(seq))],
                        bodyData: nil,
                        authenticated: true,
                        accept: "text/event-stream",
                        siteOverride: site,
                        timeout: 55
                    )
                    let (bytes, response) = try await session.bytes(for: req)
                    guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
                        throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "实时连接失败")
                    }
                    var parser = SSEFrameParser()
                    for try await byte in bytes {
                        if Task.isCancelled { break }
                        if let ev = parser.feed(byte) {
                            continuation.yield(ev)
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    public func streamMultiEvents(cursorsBySite: [String: Int]) -> AsyncThrowingStream<MobileSSEEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var query: [URLQueryItem] = []
                    if !cursorsBySite.isEmpty {
                        let pairs = cursorsBySite
                            .sorted { $0.key < $1.key }
                            .map { "\($0.key):\($0.value)" }
                            .joined(separator: ",")
                        query.append(URLQueryItem(name: "cursors", value: pairs))
                    }
                    let req = try buildURLRequest(
                        method: "GET",
                        path: "/api/mobile/multi/stream",
                        query: query,
                        bodyData: nil,
                        authenticated: true,
                        accept: "text/event-stream",
                        timeout: 55
                    )
                    let (bytes, response) = try await session.bytes(for: req)
                    guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
                        throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "多子站实时连接失败")
                    }
                    var parser = SSEFrameParser()
                    for try await byte in bytes {
                        if Task.isCancelled { break }
                        if let ev = parser.feed(byte) {
                            continuation.yield(ev)
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: - WhatsApp Actions (reusing /api/wa/* endpoints, routed per owning sub-site)

    public func fetchWAStatus(site: String? = nil) async throws -> [WAAccountStatus] {
        struct RawStatus: Decodable { let accounts: [WAAccountStatus]? }
        let res: RawStatus = try await request(method: "GET", path: "/api/wa/status", authenticated: true, siteOverride: site)
        let effSite = (site?.isEmpty == false ? site! : (self.siteId ?? ""))
        return (res.accounts ?? []).map { effSite.isEmpty ? $0 : $0.withSite(effSite) }
    }

    public func fetchMultiWAStatus(timeout: TimeInterval = 18) async throws -> [WAAccountStatus] {
        struct RawMultiStatus: Decodable { let accounts: [WAAccountStatus]? }
        let res: RawMultiStatus = try await request(method: "GET", path: "/api/mobile/multi/wa-status", authenticated: true, timeout: timeout)
        return res.accounts ?? []
    }

    public func sendMessage(account: String, to chatId: String, text: String, quotedMessageId: String? = nil, requestId: String? = nil, site: String? = nil) async throws {
        struct Payload: Encodable {
            let account: String
            let to: String
            let text: String
            let requestId: String
            let quotedMessageId: String?
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/wa/send",
            body: Payload(
                account: account,
                to: chatId,
                text: text,
                requestId: requestId ?? "ios_\(UUID().uuidString.lowercased())",
                quotedMessageId: quotedMessageId?.isEmpty == false ? quotedMessageId : nil
            ),
            authenticated: true,
            siteOverride: site
        )
    }

    public func markRead(account: String, chatId: String, unread: Bool, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let unread: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/read", body: Payload(account: account, chat: chatId, unread: unread), authenticated: true, siteOverride: site)
    }

    public func setPinned(account: String, chatId: String, pinned: Bool, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let pinned: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/pin", body: Payload(account: account, chat: chatId, pinned: pinned), authenticated: true, siteOverride: site)
    }

    public func setMuted(account: String, chatId: String, muted: Bool, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let muted: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/mute", body: Payload(account: account, chat: chatId, muted: muted), authenticated: true, siteOverride: site)
    }

    public func setArchived(account: String, chatId: String, archived: Bool, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let archive: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/archive", body: Payload(account: account, chat: chatId, archive: archived), authenticated: true, siteOverride: site)
    }

    public func setMessageStarred(account: String, chatId: String, messageId: String, starred: Bool, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let star: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/message/star", body: Payload(account: account, chat: chatId, id: messageId, star: starred), authenticated: true, siteOverride: site)
    }

    public func sendReaction(account: String, chatId: String, messageId: String, emoji: String, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let emoji: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/react", body: Payload(account: account, chat: chatId, id: messageId, emoji: emoji), authenticated: true, siteOverride: site)
    }

    public func forwardMessage(account: String, fromChat: String, toChats: [String], messageId: String, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let fromChat: String; let toChats: [String]; let id: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/forward", body: Payload(account: account, fromChat: fromChat, toChats: toChats, id: messageId), authenticated: true, siteOverride: site)
    }

    public func editMessage(account: String, chatId: String, messageId: String, text: String, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let text: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/message/edit", body: Payload(account: account, chat: chatId, id: messageId, text: text), authenticated: true, siteOverride: site)
    }

    public func deleteMessage(account: String, chatId: String, messageId: String, everyone: Bool = true, site: String? = nil) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let everyone: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/message/delete", body: Payload(account: account, chat: chatId, id: messageId, everyone: everyone), authenticated: true, siteOverride: site)
    }

    public func transcribeVoice(account: String, chatId: String, messageId: String, site: String? = nil) async throws -> String {
        struct Payload: Encodable { let account: String; let chat: String; let id: String }
        struct Resp: Decodable { let text: String }
        let res: Resp = try await request(method: "POST", path: "/api/wa/transcribe", body: Payload(account: account, chat: chatId, id: messageId), authenticated: true, siteOverride: site)
        return res.text
    }

    public func checkNumber(account: String, number: String, site: String? = nil) async throws -> NumberCheckResult {
        struct Payload: Encodable { let account: String; let number: String }
        struct Resp: Decodable {
            let exists: Bool?
            let registered: Bool?
            let whatsappId: String?
            let chatId: String?
            let phone: String?
            let name: String?
            let isBusiness: Bool?
            let avatarUrl: String?
        }
        let digits = number.filter(\.isNumber)
        let e164 = digits.isEmpty ? number : digits
        let res: Resp = try await request(method: "POST", path: "/api/wa/check-number", body: Payload(account: account, number: e164), authenticated: true, siteOverride: site)
        let isReg = res.exists ?? res.registered ?? false
        let jid = (res.whatsappId?.isEmpty == false ? res.whatsappId! : nil)
            ?? (res.chatId?.isEmpty == false ? res.chatId! : nil)
            ?? "\(e164)@c.us"
        return NumberCheckResult(
            phone: res.phone?.isEmpty == false ? res.phone! : (number.hasPrefix("+") ? number : "+\(e164)"),
            registered: isReg,
            chatId: jid,
            displayName: (res.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            isBusiness: res.isBusiness ?? false,
            avatarUrl: res.avatarUrl ?? ""
        )
    }

    public func fetchGroupInfo(account: String, chatId: String, refresh: Bool = false, site: String? = nil) async throws -> GroupInfoDetail {
        struct RawParticipant: Decodable {
            let id: String?
            let phone: String?
            let name: String?
            let role: String?
            let isAdmin: Bool?
            let isSuperAdmin: Bool?
        }
        struct RawGroup: Decodable {
            let chatId: String?
            let subject: String?
            let description: String?
            let participantCount: Int?
            let participants: [RawParticipant]?
        }
        let res: RawGroup = try await request(
            method: "GET",
            path: "/api/wa/group",
            query: [
                URLQueryItem(name: "account", value: account),
                URLQueryItem(name: "chat", value: chatId),
                URLQueryItem(name: "refresh", value: refresh ? "1" : "0"),
            ],
            authenticated: true,
            siteOverride: site
        )
        let members = (res.participants ?? []).enumerated().map { idx, p in
            let role = p.role ?? (p.isSuperAdmin == true ? "superadmin" : (p.isAdmin == true ? "admin" : "member"))
            return GroupMemberItem(
                id: p.id ?? "m_\(idx)",
                name: (p.name?.isEmpty == false ? p.name! : (p.phone ?? "群成员")),
                phone: p.phone ?? "",
                role: role
            )
        }
        return GroupInfoDetail(
            chatId: res.chatId ?? chatId,
            subject: res.subject ?? "WhatsApp 群聊",
            description: res.description ?? "",
            participantCount: res.participantCount ?? members.count,
            members: members
        )
    }

    // MARK: - AI Relay (1:1 with fidelity-ai.js)

    public func translateText(_ text: String, to targetLanguage: String = "中文") async throws -> String {
        struct Payload: Encodable { let text: String; let to: String }
        struct Resp: Decodable { let text: String }
        let res: Resp = try await request(method: "POST", path: "/api/ai/translate", body: Payload(text: text, to: targetLanguage), authenticated: true)
        return res.text
    }

    public func translateOutboundReply(_ text: String, to targetLanguage: String, context: [[String: String]] = []) async throws -> String {
        struct Payload: Encodable {
            let text: String
            let to: String
            let context: [[String: String]]
        }
        struct Resp: Decodable { let text: String }
        let res: Resp = try await request(method: "POST", path: "/api/ai/reply", body: Payload(text: text, to: targetLanguage, context: context), authenticated: true)
        return res.text
    }

    public func generateAICandidates(
        text: String,
        instruction: String,
        targetLanguage: String,
        persona: String,
        context: [[String: String]],
        notes: String
    ) async throws -> AIRewriteResponse {
        struct Payload: Encodable {
            let count: Int
            let text: String
            let to: String
            let instruction: String
            let persona: String
            let previewLanguage: String
            let context: [[String: String]]
            let notes: String
        }
        struct RawOption: Decodable {
            let label: String?
            let text: String?
            let preview: String?
        }
        struct Resp: Decodable {
            let analysis: String?
            let options: [RawOption]?
            let text: String?
            let preview: String?
        }
        let res: Resp = try await request(
            method: "POST",
            path: "/api/ai/rewrite",
            body: Payload(
                count: 3,
                text: text,
                to: targetLanguage,
                instruction: instruction,
                persona: persona,
                previewLanguage: "中文",
                context: context,
                notes: notes
            ),
            authenticated: true
        )
        let list = (res.options ?? []).enumerated().compactMap { idx, item -> AIGhostOption? in
            let body = (item.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !body.isEmpty else { return nil }
            return AIGhostOption(
                id: "opt_\(idx)",
                label: (item.label?.isEmpty == false ? item.label! : "方案 \(idx + 1)"),
                text: body,
                aiText: body,
                preview: (item.preview ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            )
        }
        let fallback: [AIGhostOption] = list.isEmpty && !(res.text ?? "").isEmpty
            ? [AIGhostOption(id: "opt_0", label: "推荐方案", text: res.text!, aiText: res.text!, preview: res.preview ?? "")]
            : list
        return AIRewriteResponse(analysis: res.analysis ?? "", options: fallback)
    }

    // MARK: - Authenticated Binary Fetch (Avatars & Media)

    public func fetchBinary(path: String, site: String? = nil) async throws -> Data {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw MobileAPIError.invalidURL }
        let url: URL
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://"), let abs = URL(string: trimmed) {
            url = abs
        } else {
            guard let resolved = URL(string: trimmed, relativeTo: baseURL) else {
                throw MobileAPIError.invalidURL
            }
            url = resolved
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 20
        if let token = authToken {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let targetSite = (site?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) ? site : siteId
        if let targetSite, !targetSite.isEmpty {
            req.setValue(targetSite, forHTTPHeaderField: "X-SCRM-Site")
        }
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
            throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "媒体加载失败")
        }
        return data
    }

    // MARK: - Customer Card & Closed-Loop Follow-ups

    public func fetchCustomerCard(chatId: String, site: String? = nil) async throws -> (notes: String, engagement: String, tasks: [FollowupTask]) {
        struct CustBody: Decodable {
            let notes: String?
            let engagement: String?
        }
        struct Resp: Decodable {
            let customer: CustBody
            let tasks: [FollowupTask]
        }
        let encoded = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
        let res: Resp = try await request(method: "GET", path: "/api/mobile/customers/\(encoded)", authenticated: true, siteOverride: site)
        return (res.customer.notes ?? "", res.customer.engagement ?? "open", res.tasks)
    }

    public struct PatchOrderOp: Encodable, Sendable {
        public let action: String // add | advance | problem | undo | delete
        public let orderId: String?
        public let number: String?
        public let store: String?
        public let amount: String?
        public let currency: String?
        public let placedAt: String?

        public init(action: String, orderId: String? = nil, number: String? = nil, store: String? = nil, amount: String? = nil, currency: String? = nil, placedAt: String? = nil) {
            self.action = action
            self.orderId = orderId
            self.number = number
            self.store = store
            self.amount = amount
            self.currency = currency
            self.placedAt = placedAt
        }
    }

    public struct PatchCloseEngagement: Encodable, Sendable {
        public let reason: String
        public let syncStatus: String?
        public init(reason: String, syncStatus: String? = nil) {
            self.reason = reason
            self.syncStatus = syncStatus
        }
    }

    public struct PatchTaskInput: Encodable, Sendable {
        public let title: String
        public let due: String
        public let priority: String
        public init(title: String, due: String, priority: String = "normal") {
            self.title = title
            self.due = due
            self.priority = priority
        }
    }

    public func patchCustomer(
        chatId: String,
        name: String? = nil,
        tier: String? = nil,
        status: String? = nil,
        tags: [String]? = nil,
        groups: [String]? = nil,
        notes: String? = nil,
        star: Bool? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        blocked: Bool? = nil,
        unread: Int? = nil,
        language: String? = nil,
        country: String? = nil,
        source: String? = nil,
        campaign: String? = nil,
        aiPersona: String? = nil,
        addTaskTitle: String? = nil,
        addTaskDue: String? = nil,
        addTaskPriority: String? = nil,
        toggleTaskId: String? = nil,
        postponeTaskId: String? = nil,
        postponeDue: String? = nil,
        completeTaskId: String? = nil,
        outcome: String? = nil,
        nextTask: PatchTaskInput? = nil,
        closeEngagement: PatchCloseEngagement? = nil,
        reopenEngagement: Bool? = nil,
        ackRecontact: Bool? = nil,
        orderOp: PatchOrderOp? = nil,
        activityText: String? = nil,
        activityCategory: String? = nil,
        deleteMessageIds: [String]? = nil,
        ensureTags: [CustomerTagDef]? = nil,
        ensureChatGroups: [ChatGroupDef]? = nil,
        site: String? = nil
    ) async throws {
        struct Payload: Encodable {
            let name: String?
            let tier: String?
            let status: String?
            let tags: [String]?
            let groups: [String]?
            let notes: String?
            let star: Bool?
            let pinned: Bool?
            let archived: Bool?
            let blocked: Bool?
            let unread: Int?
            let language: String?
            let country: String?
            let source: String?
            let campaign: String?
            let aiPersona: String?
            let addTask: PatchTaskInput?
            let toggleTaskId: String?
            let postponeTaskId: String?
            let postponeDue: String?
            let completeTaskId: String?
            let outcome: String?
            let nextTask: PatchTaskInput?
            let closeEngagement: PatchCloseEngagement?
            let reopenEngagement: Bool?
            let ackRecontact: Bool?
            let orderOp: PatchOrderOp?
            let activityText: String?
            let activityCategory: String?
            let deleteMessageIds: [String]?
            let ensureTags: [CustomerTagDef]?
            let ensureChatGroups: [ChatGroupDef]?
        }
        struct AnyResp: Decodable {}
        let encoded = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
        let taskAdd: PatchTaskInput? = if let t = addTaskTitle, !t.isEmpty {
            PatchTaskInput(title: t, due: addTaskDue ?? "", priority: addTaskPriority ?? "normal")
        } else { nil }
        let _: AnyResp = try await request(
            method: "PATCH",
            path: "/api/mobile/customers/\(encoded)",
            body: Payload(
                name: name, tier: tier, status: status, tags: tags, groups: groups,
                notes: notes, star: star, pinned: pinned, archived: archived, blocked: blocked, unread: unread,
                language: language, country: country, source: source, campaign: campaign, aiPersona: aiPersona,
                addTask: taskAdd, toggleTaskId: toggleTaskId,
                postponeTaskId: postponeTaskId, postponeDue: postponeDue,
                completeTaskId: completeTaskId, outcome: outcome, nextTask: nextTask,
                closeEngagement: closeEngagement, reopenEngagement: reopenEngagement,
                ackRecontact: ackRecontact, orderOp: orderOp,
                activityText: activityText, activityCategory: activityCategory,
                deleteMessageIds: deleteMessageIds,
                ensureTags: ensureTags,
                ensureChatGroups: ensureChatGroups
            ),
            authenticated: true,
            siteOverride: site
        )
    }

    public func createCustomer(
        phone: String,
        name: String,
        account: String,
        source: String,
        language: String,
        country: String,
        notes: String,
        waChat: String? = nil,
        site: String? = nil
    ) async throws {
        struct Payload: Encodable {
            let phone: String
            let name: String
            let account: String
            let source: String
            let language: String
            let country: String
            let notes: String
            let waChat: String?
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/mobile/customers",
            body: Payload(
                phone: phone, name: name, account: account, source: source,
                language: language, country: country, notes: notes,
                waChat: waChat?.isEmpty == false ? waChat : nil
            ),
            authenticated: true,
            siteOverride: site
        )
    }

    public struct MobileWorkspaceMeta: Decodable, Sendable {
        public let site: String
        public let primarySite: String
        public let sites: [String]
        public let docVersion: Int
        public let accounts: [WAAccountStatus]
        public let tags: [CustomerTagDef]
        public let chatGroups: [ChatGroupDef]
        public let tasksByCustomer: [String: [FollowupTask]]
        public let ordersByCustomer: [String: [CustomerOrder]]
        public let activitiesByCustomer: [String: [ActivityLogEntry]]
        public let notesByChat: [String: String]
        public let countryByChat: [String: String]
        public let personas: [AIPersonaItem]
        public let defaultPersonaId: String
        public let repNamesByAccount: [String: String]
        public let siteStatuses: [MultiSiteHealthStatus]

        enum CodingKeys: String, CodingKey {
            case site, primarySite, sites, docVersion, accounts, tags, chatGroups
            case tasksByCustomer, ordersByCustomer, activitiesByCustomer
            case notesByChat, countryByChat, personas, defaultPersonaId, repNamesByAccount, siteStatuses
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            site = (try? c.decodeIfPresent(String.self, forKey: .site)) ?? ""
            primarySite = (try? c.decodeIfPresent(String.self, forKey: .primarySite)) ?? site
            sites = (try? c.decodeIfPresent([String].self, forKey: .sites)) ?? (site.isEmpty ? [] : [site])
            docVersion = (try? c.decodeIfPresent(Int.self, forKey: .docVersion)) ?? 0
            accounts = (try? c.decodeIfPresent([WAAccountStatus].self, forKey: .accounts)) ?? []
            tags = (try? c.decodeIfPresent([CustomerTagDef].self, forKey: .tags)) ?? []
            chatGroups = (try? c.decodeIfPresent([ChatGroupDef].self, forKey: .chatGroups)) ?? []
            tasksByCustomer = (try? c.decodeIfPresent([String: [FollowupTask]].self, forKey: .tasksByCustomer)) ?? [:]
            ordersByCustomer = (try? c.decodeIfPresent([String: [CustomerOrder]].self, forKey: .ordersByCustomer)) ?? [:]
            activitiesByCustomer = (try? c.decodeIfPresent([String: [ActivityLogEntry]].self, forKey: .activitiesByCustomer)) ?? [:]
            notesByChat = (try? c.decodeIfPresent([String: String].self, forKey: .notesByChat)) ?? [:]
            countryByChat = (try? c.decodeIfPresent([String: String].self, forKey: .countryByChat)) ?? [:]
            personas = (try? c.decodeIfPresent([AIPersonaItem].self, forKey: .personas)) ?? []
            defaultPersonaId = (try? c.decodeIfPresent(String.self, forKey: .defaultPersonaId)) ?? ""
            repNamesByAccount = (try? c.decodeIfPresent([String: String].self, forKey: .repNamesByAccount)) ?? [:]
            siteStatuses = (try? c.decodeIfPresent([MultiSiteHealthStatus].self, forKey: .siteStatuses)) ?? []
        }
    }

    public struct SharedTagGroupRaw: Decodable, Sendable {
        public struct TagItem: Decodable, Sendable {
            public let id: String
            public let name: String
            public let color: String?
        }
        public let id: String
        public let name: String
        public let tags: [TagItem]?
    }

    public struct SharedWorkspacePayload: Decodable, Sendable {
        public let version: Int
        public let personas: [AIPersonaItem]
        public let defaultPersona: String
        public let tagGroups: [SharedTagGroupRaw]

        enum CodingKeys: String, CodingKey { case version, personas, defaultPersona, tagGroups }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            version = (try? c.decodeIfPresent(Int.self, forKey: .version)) ?? 0
            personas = (try? c.decodeIfPresent([AIPersonaItem].self, forKey: .personas)) ?? []
            defaultPersona = (try? c.decodeIfPresent(String.self, forKey: .defaultPersona)) ?? ""
            tagGroups = (try? c.decodeIfPresent([SharedTagGroupRaw].self, forKey: .tagGroups)) ?? []
        }
    }

    public func fetchWorkspaceMeta(site: String? = nil) async throws -> MobileWorkspaceMeta {
        try await request(method: "GET", path: "/api/mobile/workspace", authenticated: true, siteOverride: site)
    }

    public func fetchMultiWorkspaceMeta(timeout: TimeInterval = 25) async throws -> MobileWorkspaceMeta {
        try await request(method: "GET", path: "/api/mobile/multi/workspace", authenticated: true, timeout: timeout)
    }

    public func fetchSharedAssets() async throws -> SharedWorkspacePayload {
        try await request(method: "GET", path: "/api/site/shared", authenticated: true)
    }

    public func updateWorkspaceMeta(
        createTagId: String? = nil,
        createTagName: String? = nil,
        createTagColor: String? = nil,
        deleteTagId: String? = nil,
        createChatGroupId: String? = nil,
        createChatGroupName: String? = nil,
        createChatGroupColor: String? = nil,
        deleteChatGroupId: String? = nil,
        repAccount: String? = nil,
        repName: String? = nil,
        defaultPersonaId: String? = nil,
        site: String? = nil,
        multiSiteSync: Bool = false
    ) async throws {
        struct TagCreate: Encodable { let id: String?; let name: String; let color: String }
        struct GroupCreate: Encodable { let id: String?; let name: String; let color: String }
        struct RepSet: Encodable { let account: String; let repName: String }
        struct Payload: Encodable {
            let site: String?
            let createTag: TagCreate?
            let deleteTagId: String?
            let createChatGroup: GroupCreate?
            let deleteChatGroupId: String?
            let setRepName: RepSet?
            let defaultPersonaId: String?
        }
        struct AnyResp: Decodable {}
        let tagObj = createTagName.map { TagCreate(id: createTagId, name: $0, color: createTagColor ?? "blue") }
        let grpObj = createChatGroupName.map { GroupCreate(id: createChatGroupId, name: $0, color: createChatGroupColor ?? "blue") }
        let repObj = repAccount.map { RepSet(account: $0, repName: repName ?? "") }
        let route = multiSiteSync ? "/api/mobile/multi/workspace/meta" : "/api/mobile/workspace/meta"
        let _: AnyResp = try await request(
            method: "POST",
            path: route,
            body: Payload(
                site: site?.isEmpty == false ? site : nil,
                createTag: tagObj,
                deleteTagId: deleteTagId,
                createChatGroup: grpObj,
                deleteChatGroupId: deleteChatGroupId,
                setRepName: repObj,
                defaultPersonaId: defaultPersonaId
            ),
            authenticated: true,
            siteOverride: multiSiteSync ? nil : site
        )
    }

    public func sendFile(
        account: String,
        to chatId: String,
        fileName: String,
        mimeType: String,
        bytes: Data,
        caption: String,
        requestId: String = "mobf_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))",
        site: String? = nil
    ) async throws {
        struct Meta: Encodable {
            let account: String
            let to: String
            let requestId: String
            let name: String
            let type: String
            let caption: String
        }
        var body = try JSONEncoder().encode(Meta(account: account, to: chatId, requestId: requestId, name: fileName, type: mimeType, caption: caption))
        body.append(0x0A)
        body.append(bytes)
        var req = try buildURLRequest(method: "POST", path: "/api/wa/send-file", bodyData: body, authenticated: true, siteOverride: site, timeout: 90)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw MobileAPIError.httpStatus(0, "网络异常") }
        guard (200 ..< 300).contains(http.statusCode) else {
            let env = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
            throw MobileAPIError.httpStatus(http.statusCode, env?.message ?? env?.error ?? "")
        }
    }

    public func sendMaterial(
        account: String,
        to chatId: String,
        materialId: String,
        caption: String,
        requestId: String = "mobm_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))",
        site: String? = nil
    ) async throws {
        struct Payload: Encodable {
            let account: String
            let to: String
            let requestId: String
            let materialId: String
            let caption: String
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/wa/send-material",
            body: Payload(account: account, to: chatId, requestId: requestId, materialId: materialId, caption: caption),
            authenticated: true,
            siteOverride: site
        )
    }

    public struct DownloadedMediaPayload: Sendable {
        public let data: Data
        public let contentType: String
        public let suggestedFilename: String
    }

    public func fetchChatMedia(account: String, chatId: String, messageId: String, site: String? = nil) async throws -> Data {
        try await fetchChatMediaWithMeta(account: account, chatId: chatId, messageId: messageId, site: site).data
    }

    public func fetchChatMediaWithMeta(account: String, chatId: String, messageId: String, site: String? = nil) async throws -> DownloadedMediaPayload {
        let req = try buildURLRequest(
            method: "GET",
            path: "/api/wa/media",
            query: [
                URLQueryItem(name: "account", value: account),
                URLQueryItem(name: "chat", value: chatId),
                URLQueryItem(name: "id", value: messageId),
            ],
            authenticated: true,
            accept: "*/*",
            siteOverride: site,
            timeout: 60
        )
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
            throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "媒体拉取失败")
        }
        let ct = http.value(forHTTPHeaderField: "Content-Type") ?? ""
        let disp = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return DownloadedMediaPayload(
            data: data,
            contentType: ct.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? "",
            suggestedFilename: Self.parseContentDispositionFilename(disp)
        )
    }

    public func fetchMaterialFile(materialId: String, thumb: Bool = true) async throws -> Data {
        try await fetchMaterialFileWithMeta(materialId: materialId, thumb: thumb).data
    }

    public func fetchMaterialFileWithMeta(materialId: String, thumb: Bool = true) async throws -> DownloadedMediaPayload {
        var q = [URLQueryItem(name: "id", value: materialId)]
        if thumb { q.append(URLQueryItem(name: "thumb", value: "1")) }
        let req = try buildURLRequest(method: "GET", path: "/api/site/materials/file", query: q, authenticated: true, accept: "*/*", timeout: 60)
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
            throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "素材文件拉取失败")
        }
        let ct = http.value(forHTTPHeaderField: "Content-Type") ?? ""
        let disp = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return DownloadedMediaPayload(
            data: data,
            contentType: ct.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? "",
            suggestedFilename: Self.parseContentDispositionFilename(disp)
        )
    }

    private static func parseContentDispositionFilename(_ header: String) -> String {
        guard !header.isEmpty else { return "" }
        if let range = header.range(of: "filename*=", options: .caseInsensitive) {
            let tail = String(header[range.upperBound...]).split(separator: ";").first.map(String.init) ?? ""
            let cleaned = tail.trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
            if let utfRange = cleaned.range(of: "''") {
                let encoded = String(cleaned[utfRange.upperBound...])
                if let decoded = encoded.removingPercentEncoding, !decoded.isEmpty {
                    return decoded
                }
            }
        }
        if let range = header.range(of: "filename=", options: .caseInsensitive) {
            let tail = String(header[range.upperBound...]).split(separator: ";").first.map(String.init) ?? ""
            let cleaned = tail.trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
            if !cleaned.isEmpty { return cleaned }
        }
        return ""
    }

    // MARK: - Scripts & Materials Library API (/api/site/scripts/* & /api/site/materials/*)

    public struct RemoteScriptsPayload: Decodable, Sendable {
        public struct RawItem: Decodable, Sendable {
            public let id: String
            public let zone: String
            public let groupId: String
            public let title: String
            public let body: String
            public let cnSummary: String?
            public let shortcut: String?
            public let pinned: Bool?
            public let useCount: Int?
            public let createdByName: String?

            enum CodingKeys: String, CodingKey {
                case id, zone, groupId, title, body, cnSummary, shortcut, pinned, useCount, createdByName
            }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                id = try c.decode(String.self, forKey: .id)
                zone = try c.decodeIfPresent(String.self, forKey: .zone) ?? "public"
                groupId = try c.decodeIfPresent(String.self, forKey: .groupId) ?? ""
                title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
                body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
                cnSummary = try c.decodeIfPresent(String.self, forKey: .cnSummary)
                shortcut = try c.decodeIfPresent(String.self, forKey: .shortcut)
                pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned)
                useCount = try c.decodeIfPresent(Int.self, forKey: .useCount)
                createdByName = try c.decodeIfPresent(String.self, forKey: .createdByName)
            }
        }
        public let version: Int
        public let myZone: String
        public let zones: [LibraryZone]
        public let groups: [LibraryGroupItem]
        public let items: [RawItem]

        enum CodingKeys: String, CodingKey { case version, myZone, zones, groups, items }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 0
            myZone = try c.decodeIfPresent(String.self, forKey: .myZone) ?? "public"
            zones = try c.decodeIfPresent([LibraryZone].self, forKey: .zones) ?? []
            groups = try c.decodeIfPresent([LibraryGroupItem].self, forKey: .groups) ?? []
            items = try c.decodeIfPresent([RawItem].self, forKey: .items) ?? []
        }
    }

    public struct RemoteMaterialsPayload: Decodable, Sendable {
        public struct RawItem: Decodable, Sendable {
            public let id: String
            public let zone: String
            public let groupId: String
            public let type: String
            public let title: String
            public let body: String?
            public let fileName: String?
            public let fileSize: Int?
            public let createdByName: String?

            enum CodingKeys: String, CodingKey {
                case id, zone, groupId, type, title, body, fileName, fileSize, createdByName
            }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                id = try c.decode(String.self, forKey: .id)
                zone = try c.decodeIfPresent(String.self, forKey: .zone) ?? "public"
                groupId = try c.decodeIfPresent(String.self, forKey: .groupId) ?? ""
                type = try c.decodeIfPresent(String.self, forKey: .type) ?? "image"
                title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
                body = try c.decodeIfPresent(String.self, forKey: .body)
                fileName = try c.decodeIfPresent(String.self, forKey: .fileName)
                fileSize = try c.decodeIfPresent(Int.self, forKey: .fileSize)
                createdByName = try c.decodeIfPresent(String.self, forKey: .createdByName)
            }
        }
        public let version: Int
        public let myZone: String
        public let zones: [LibraryZone]
        public let groups: [LibraryGroupItem]
        public let items: [RawItem]

        enum CodingKeys: String, CodingKey { case version, myZone, zones, groups, items }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 0
            myZone = try c.decodeIfPresent(String.self, forKey: .myZone) ?? "public"
            zones = try c.decodeIfPresent([LibraryZone].self, forKey: .zones) ?? []
            groups = try c.decodeIfPresent([LibraryGroupItem].self, forKey: .groups) ?? []
            items = try c.decodeIfPresent([RawItem].self, forKey: .items) ?? []
        }
    }

    public func fetchScriptsLibrary() async throws -> RemoteScriptsPayload {
        try await request(method: "GET", path: "/api/site/scripts", authenticated: true)
    }

    public func saveScriptItem(
        id: String? = nil,
        zone: String,
        groupId: String,
        title: String,
        body: String,
        cnSummary: String,
        shortcut: String,
        pinned: Bool
    ) async throws {
        struct Payload: Encodable {
            let id: String?
            let zone: String
            let groupId: String
            let title: String
            let body: String
            let cnSummary: String
            let shortcut: String
            let pinned: Bool
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/site/scripts/item",
            body: Payload(id: id, zone: zone, groupId: groupId, title: title, body: body, cnSummary: cnSummary, shortcut: shortcut, pinned: pinned),
            authenticated: true
        )
    }

    public func toggleScriptPin(id: String, pinned: Bool) async throws {
        struct Payload: Encodable { let id: String; let pinned: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/site/scripts/pin", body: Payload(id: id, pinned: pinned), authenticated: true)
    }

    public func recordScriptUse(id: String) async throws {
        struct Payload: Encodable { let id: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/site/scripts/use", body: Payload(id: id), authenticated: true)
    }

    public func deleteScriptItems(ids: [String]) async throws {
        struct Payload: Encodable { let ids: [String] }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "DELETE", path: "/api/site/scripts/item", body: Payload(ids: ids), authenticated: true)
    }

    public func createScriptGroup(zone: String, name: String, note: String = "") async throws {
        struct Payload: Encodable { let zone: String; let name: String; let note: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/site/scripts/groups", body: Payload(zone: zone, name: name, note: note), authenticated: true)
    }

    public func deleteScriptGroup(id: String) async throws {
        struct Payload: Encodable { let id: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "DELETE", path: "/api/site/scripts/groups", body: Payload(id: id), authenticated: true)
    }

    public func fetchMaterialsLibrary() async throws -> RemoteMaterialsPayload {
        try await request(method: "GET", path: "/api/site/materials", authenticated: true)
    }

    public func createMaterialGroup(zone: String, name: String, note: String = "") async throws {
        struct Payload: Encodable { let zone: String; let name: String; let note: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/site/materials/groups", body: Payload(zone: zone, name: name, note: note), authenticated: true)
    }

    public func deleteMaterialGroup(id: String) async throws {
        struct Payload: Encodable { let id: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "DELETE", path: "/api/site/materials/groups", body: Payload(id: id), authenticated: true)
    }

    public func deleteMaterialItems(ids: [String]) async throws {
        struct Payload: Encodable { let ids: [String] }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "DELETE", path: "/api/site/materials/item", body: Payload(ids: ids), authenticated: true)
    }

    public func uploadMaterialItem(
        zone: String,
        groupId: String,
        title: String,
        caption: String,
        fileName: String,
        mimeType: String,
        bytes: Data
    ) async throws {
        struct Meta: Encodable {
            let zone: String
            let groupId: String
            let title: String
            let body: String
            let fileName: String
            let fileMime: String
        }
        var payload = try JSONEncoder().encode(Meta(zone: zone, groupId: groupId, title: title, body: caption, fileName: fileName, fileMime: mimeType))
        payload.append(0x0A)
        payload.append(bytes)
        var req = try buildURLRequest(method: "POST", path: "/api/site/materials/item", bodyData: payload, authenticated: true, timeout: 45)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw MobileAPIError.httpStatus(0, "网络异常") }
        guard (200 ..< 300).contains(http.statusCode) else {
            let env = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
            throw MobileAPIError.httpStatus(http.statusCode, env?.message ?? env?.error ?? "")
        }
    }

    public func updateMaterialItemMeta(id: String, zone: String, groupId: String, title: String, caption: String) async throws {
        struct Payload: Encodable {
            let id: String
            let zone: String
            let groupId: String
            let title: String
            let body: String
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/site/materials/item",
            body: Payload(id: id, zone: zone, groupId: groupId, title: title, body: caption),
            authenticated: true
        )
    }

    // MARK: - Storefront / HQ Read-Only Catalog Snapshot (1:1 fidelity-pricelist.js)

    public func fetchCatalogSnapshot(storeId: String = "") async throws -> CatalogSnapshot {
        var query: [URLQueryItem] = []
        if !storeId.isEmpty {
            query.append(URLQueryItem(name: "storeId", value: storeId))
        }
        return try await request(
            method: "GET",
            path: "/api/crm/catalog/snapshot",
            query: query,
            authenticated: true
        )
    }

    public func syncCatalogSnapshot(force: Bool = true, storeId: String = "") async throws -> CatalogSnapshot {
        struct Payload: Encodable {
            let force: Bool
            let storeId: String
        }
        return try await request(
            method: "POST",
            path: "/api/crm/catalog/sync",
            body: Payload(force: force, storeId: storeId),
            authenticated: true
        )
    }

    // MARK: - System Notifications Center (/api/crm/notifications)

    public func fetchNotifications(status: String = "pending", limit: Int = 60, timeout: TimeInterval = 20) async throws -> CRMNotificationsResponse {
        try await request(
            method: "GET",
            path: "/api/crm/notifications",
            query: [
                URLQueryItem(name: "status", value: status),
                URLQueryItem(name: "limit", value: String(limit)),
            ],
            authenticated: true,
            timeout: timeout
        )
    }

    public func actOnNotification(id: String, action: String) async throws -> CRMNotificationActionResponse {
        struct Payload: Encodable { let action: String }
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await request(
            method: "POST",
            path: "/api/crm/notifications/\(encoded)/action",
            body: Payload(action: action),
            authenticated: true
        )
    }

    // MARK: - Email Management Workbench (/api/crm/emails/*)

    public func fetchEmailThreads(
        filter: String = "all",
        storeId: String = "",
        query: String = "",
        limit: Int = 60,
        offset: Int = 0,
        timeout: TimeInterval = 20
    ) async throws -> EmailThreadsResponse {
        var items = [
            URLQueryItem(name: "filter", value: filter),
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        if !storeId.isEmpty && storeId != "all" {
            items.append(URLQueryItem(name: "storeId", value: storeId))
        }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty {
            items.append(URLQueryItem(name: "q", value: q))
        }
        return try await request(
            method: "GET",
            path: "/api/crm/emails/threads",
            query: items,
            authenticated: true,
            timeout: timeout
        )
    }

    public func fetchEmailThreadDetail(threadId: String, markRead: Bool = true) async throws -> EmailThreadDetailResponse {
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        return try await request(
            method: "GET",
            path: "/api/crm/emails/threads/\(encoded)",
            query: [URLQueryItem(name: "markRead", value: markRead ? "1" : "0")],
            authenticated: true
        )
    }

    public func sendCustomerEmail(
        customerId: String,
        storeId: String,
        toEmail: String,
        subject: String,
        text: String,
        threadId: String? = nil,
        resolveByEmail: Bool = false,
        agentEnglishName: String? = nil,
        senderPrefix: String? = nil,
        attachments: [EmailOutboundAttachment] = []
    ) async throws -> EmailSendResponse {
        struct Payload: Encodable {
            let storeId: String
            let toEmail: String
            let subject: String
            let text: String
            let threadId: String?
            let resolveByEmail: Bool?
            let agentEnglishName: String?
            let senderPrefix: String?
            let attachments: [EmailOutboundAttachment]?
        }
        let targetCustomer = customerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "__resolve__" : customerId
        let encoded = targetCustomer.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? targetCustomer
        let payload = Payload(
            storeId: storeId,
            toEmail: toEmail,
            subject: subject,
            text: text,
            threadId: threadId?.isEmpty == false ? threadId : nil,
            resolveByEmail: resolveByEmail ? true : nil,
            agentEnglishName: agentEnglishName?.isEmpty == false ? agentEnglishName : nil,
            senderPrefix: senderPrefix?.isEmpty == false ? senderPrefix : nil,
            attachments: attachments.isEmpty ? nil : attachments
        )
        let bodyData = try JSONEncoder().encode(payload)
        let req = try buildURLRequest(
            method: "POST",
            path: "/api/crm/customers/\(encoded)/emails/send",
            bodyData: bodyData,
            authenticated: true,
            timeout: 60
        )
        return try await execute(req)
    }

    public func translateEmailMessage(messageId: String, to targetLang: String = "中文", force: Bool = false) async throws -> EmailTranslateResponse {
        struct Payload: Encodable { let to: String; let force: Bool }
        let encoded = messageId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? messageId
        return try await request(
            method: "POST",
            path: "/api/crm/emails/messages/\(encoded)/translate",
            body: Payload(to: targetLang, force: force),
            authenticated: true
        )
    }

    public func markEmailThreadRead(threadId: String, unread: Bool) async throws {
        struct Payload: Encodable { let unread: Bool }
        struct AnyResp: Decodable {}
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/crm/emails/threads/\(encoded)/read",
            body: Payload(unread: unread),
            authenticated: true
        )
    }

    public func markEmailThreadAwaiting(threadId: String, awaiting: Bool) async throws {
        struct Payload: Encodable { let awaiting: Bool }
        struct AnyResp: Decodable {}
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/crm/emails/threads/\(encoded)/awaiting",
            body: Payload(awaiting: awaiting),
            authenticated: true
        )
    }

    public func markEmailThreadAsSpam(threadId: String, blockDomain: Bool, reason: String) async throws {
        struct Payload: Encodable { let blockDomain: Bool; let reason: String }
        struct AnyResp: Decodable {}
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/crm/emails/threads/\(encoded)/mark-spam",
            body: Payload(blockDomain: blockDomain, reason: reason),
            authenticated: true
        )
    }

    public func deleteEmailThread(threadId: String) async throws {
        struct AnyResp: Decodable {}
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        let _: AnyResp = try await request(
            method: "DELETE",
            path: "/api/crm/emails/threads/\(encoded)",
            authenticated: true
        )
    }

    public func setEmailSuppression(
        email: String,
        customerId: String,
        threadId: String,
        storeId: String,
        suppressed: Bool,
        reason: String
    ) async throws {
        struct Payload: Encodable {
            let email: String
            let customerId: String
            let threadId: String
            let storeId: String
            let suppressed: Bool
            let reason: String
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/crm/emails/suppression",
            body: Payload(
                email: email,
                customerId: customerId,
                threadId: threadId,
                storeId: storeId,
                suppressed: suppressed,
                reason: reason
            ),
            authenticated: true
        )
    }

    public func fetchBlockedEmails(limit: Int = 80) async throws -> EmailBlockedResponse {
        try await request(
            method: "GET",
            path: "/api/crm/emails/blocked",
            query: [URLQueryItem(name: "limit", value: String(limit))],
            authenticated: true
        )
    }

    public func removeEmailBlocklistEntry(id: String) async throws {
        struct AnyResp: Decodable {}
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: AnyResp = try await request(
            method: "DELETE",
            path: "/api/crm/emails/blocklist/\(encoded)",
            authenticated: true
        )
    }

    public func fetchEmailAttachmentWithMeta(attachmentId: String, inline: Bool = false) async throws -> DownloadedMediaPayload {
        let encoded = attachmentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? attachmentId
        let req = try buildURLRequest(
            method: "GET",
            path: "/api/crm/emails/attachments/\(encoded)",
            query: inline ? [URLQueryItem(name: "inline", value: "1")] : [],
            authenticated: true,
            accept: "*/*",
            timeout: 60
        )
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
            throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "附件下载失败")
        }
        let ct = http.value(forHTTPHeaderField: "Content-Type") ?? ""
        let disp = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return DownloadedMediaPayload(
            data: data,
            contentType: ct.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? "",
            suggestedFilename: Self.parseContentDispositionFilename(disp)
        )
    }

    // MARK: - V2 Unified CRM Hub APIs (/api/crm/* — Single Source of Truth)

    public func fetchCRMCustomers(
        filter: String = "all",
        tier: String = "all",
        customerStatus: String = "all",
        query: String = "",
        timeout: TimeInterval = 20
    ) async throws -> CRMCustomerListResponse {
        var q: [URLQueryItem] = []
        if !filter.isEmpty && filter != "all" { q.append(URLQueryItem(name: "filter", value: filter)) }
        if !tier.isEmpty && tier != "all" { q.append(URLQueryItem(name: "tier", value: tier)) }
        if !customerStatus.isEmpty && customerStatus != "all" { q.append(URLQueryItem(name: "customerStatus", value: customerStatus)) }
        if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            q.append(URLQueryItem(name: "q", value: query.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        return try await request(
            method: "GET",
            path: "/api/crm/customers",
            query: q,
            authenticated: true,
            timeout: timeout
        )
    }

    public func lookupCRMCustomer(
        customerId: String = "",
        waChat: String = "",
        phone: String = "",
        email: String = "",
        legacyId: String = "",
        timeout: TimeInterval = 18
    ) async throws -> CRMCustomer360? {
        var q: [URLQueryItem] = []
        if !customerId.isEmpty { q.append(URLQueryItem(name: "customerId", value: customerId)) }
        if !waChat.isEmpty { q.append(URLQueryItem(name: "waChat", value: waChat)) }
        if !phone.isEmpty { q.append(URLQueryItem(name: "phone", value: phone)) }
        if !email.isEmpty { q.append(URLQueryItem(name: "email", value: email)) }
        if !legacyId.isEmpty { q.append(URLQueryItem(name: "legacyId", value: legacyId)) }
        let res: CRMCustomer360Response = try await request(
            method: "GET",
            path: "/api/crm/customers/lookup",
            query: q,
            authenticated: true,
            timeout: timeout
        )
        return res.customer
    }

    public func fetchCRMCustomer360(customerId: String, timeout: TimeInterval = 18) async throws -> CRMCustomer360? {
        let encoded = customerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? customerId
        let res: CRMCustomer360Response = try await request(
            method: "GET",
            path: "/api/crm/customers/\(encoded)",
            authenticated: true,
            timeout: timeout
        )
        return res.customer
    }

    public func createCRMManualOrder(
        customerId: String,
        orderType: String,
        amount: Double,
        placedDate: String,
        currency: String = "USD",
        fulfillmentStatus: String? = nil,
        orderNumber: String = "",
        storeDomain: String = "",
        paymentMethod: String = "",
        itemSummary: String = "",
        note: String = ""
    ) async throws -> CRMManualOrderResponse {
        struct Payload: Encodable {
            let orderType: String
            let amount: Double
            let currency: String
            let placedDate: String
            let fulfillmentStatus: String?
            let orderNumber: String?
            let storeDomain: String?
            let paymentMethod: String?
            let itemSummary: String?
            let note: String?
        }
        let encoded = customerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? customerId
        return try await request(
            method: "POST",
            path: "/api/crm/customers/\(encoded)/manual-orders",
            body: Payload(
                orderType: orderType,
                amount: amount,
                currency: currency,
                placedDate: placedDate,
                fulfillmentStatus: fulfillmentStatus,
                orderNumber: orderNumber.isEmpty ? nil : orderNumber,
                storeDomain: storeDomain.isEmpty ? nil : storeDomain,
                paymentMethod: paymentMethod.isEmpty ? nil : paymentMethod,
                itemSummary: itemSummary.isEmpty ? nil : itemSummary,
                note: note.isEmpty ? nil : note
            ),
            authenticated: true
        )
    }

    public func deleteCRMManualOrder(omsOrderId: String) async throws -> CRMCustomer360Response {
        let encoded = omsOrderId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? omsOrderId
        return try await request(
            method: "DELETE",
            path: "/api/crm/manual-orders/\(encoded)",
            authenticated: true
        )
    }

    public func refreshCRMOrderTracking(omsOrderId: String) async throws -> CRMRefreshTrackingResponse {
        let encoded = omsOrderId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? omsOrderId
        struct EmptyBody: Encodable {}
        return try await request(
            method: "POST",
            path: "/api/crm/orders/\(encoded)/refresh-tracking",
            body: EmptyBody(),
            authenticated: true
        )
    }

    public func fetchOrderPoster(
        omsOrderId: String = "",
        orderNo: String = "",
        customerId: String = "",
        storeId: String = "",
        phone: String = "",
        email: String = "",
        lang: String = "auto",
        maskPrivacy: Bool = false,
        fresh: Bool = false,
        showPartners: Bool = true
    ) async throws -> OrderPosterMeta {
        var q: [URLQueryItem] = []
        if !omsOrderId.isEmpty { q.append(URLQueryItem(name: "omsOrderId", value: omsOrderId)) }
        if !orderNo.isEmpty { q.append(URLQueryItem(name: "orderNo", value: orderNo)) }
        if !customerId.isEmpty { q.append(URLQueryItem(name: "customerId", value: customerId)) }
        if !storeId.isEmpty { q.append(URLQueryItem(name: "storeId", value: storeId)) }
        if omsOrderId.isEmpty && customerId.isEmpty {
            if !phone.isEmpty { q.append(URLQueryItem(name: "phone", value: phone)) }
            if !email.isEmpty { q.append(URLQueryItem(name: "email", value: email)) }
        }
        q.append(URLQueryItem(name: "lang", value: lang.isEmpty ? "auto" : lang))
        q.append(URLQueryItem(name: "maskPrivacy", value: maskPrivacy ? "1" : "0"))
        if fresh { q.append(URLQueryItem(name: "fresh", value: "1")) }
        q.append(URLQueryItem(name: "showPartners", value: showPartners ? "1" : "0"))
        return try await request(
            method: "GET",
            path: "/api/crm/orders/poster",
            query: q,
            authenticated: true,
            timeout: 30
        )
    }

    public func fetchOrderPosterImage(posterToken: String, download: Bool = false) async throws -> DownloadedMediaPayload {
        var q = [URLQueryItem(name: "token", value: posterToken)]
        if download { q.append(URLQueryItem(name: "download", value: "1")) }
        let req = try buildURLRequest(
            method: "GET",
            path: "/api/crm/orders/poster/image",
            query: q,
            authenticated: true,
            accept: "image/*,*/*",
            timeout: 25
        )
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw MobileAPIError.httpStatus(0, "履约图片读取失败")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            if let env = try? JSONDecoder().decode(ErrorEnvelope.self, from: data) {
                let msg = env.error ?? env.message ?? "履约图片读取失败"
                throw MobileAPIError.httpStatus(http.statusCode, msg)
            }
            throw MobileAPIError.httpStatus(http.statusCode, "履约图片读取失败 (\(http.statusCode))")
        }
        let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "image/jpeg"
        let disp = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return DownloadedMediaPayload(
            data: data,
            contentType: ct.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? "image/jpeg",
            suggestedFilename: Self.parseContentDispositionFilename(disp)
        )
    }

    public func fetchCRMTodos(status: String = "active", timeout: TimeInterval = 18) async throws -> CRMTodosResponse {
        try await request(
            method: "GET",
            path: "/api/crm/todos",
            query: [URLQueryItem(name: "status", value: status)],
            authenticated: true,
            timeout: timeout
        )
    }

    public func resolveCRMTodo(id: String, status: String = "resolved", reason: String = "") async throws -> CRMResolveTodoResponse {
        struct Payload: Encodable {
            let status: String
            let reason: String
        }
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await request(
            method: "POST",
            path: "/api/crm/todos/\(encoded)/resolve",
            body: Payload(status: status, reason: reason),
            authenticated: true
        )
    }

    public func updateCRMCustomerProfile(
        customerId: String,
        name: String? = nil,
        notes: String? = nil,
        birthday: String? = nil
    ) async throws -> CRMCustomer360Response {
        struct Payload: Encodable {
            let name: String?
            let notes: String?
            let birthday: String?
        }
        let encoded = customerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? customerId
        return try await request(
            method: "PATCH",
            path: "/api/crm/customers/\(encoded)",
            body: Payload(name: name, notes: notes, birthday: birthday),
            authenticated: true
        )
    }

    // MARK: - Internal HTTP Core

    private func buildURLRequest(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        bodyData: Data? = nil,
        authenticated: Bool = true,
        accept: String = "application/json",
        siteOverride: String? = nil,
        timeout: TimeInterval = 25
    ) throws -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.path = path
        if !query.isEmpty {
            components?.queryItems = query
        }
        guard let url = components?.url else {
            throw MobileAPIError.invalidURL
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue(accept, forHTTPHeaderField: "Accept")
        if authenticated, let token = authToken {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let targetSite = (siteOverride?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) ? siteOverride : siteId
        if let targetSite, !targetSite.isEmpty {
            req.setValue(targetSite, forHTTPHeaderField: "X-SCRM-Site")
        }
        if let bodyData {
            req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyData
        }
        return req
    }

    private func request<T: Decodable>(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        authenticated: Bool = true,
        siteOverride: String? = nil,
        timeout: TimeInterval = 25
    ) async throws -> T {
        let req = try buildURLRequest(method: method, path: path, query: query, bodyData: nil, authenticated: authenticated, siteOverride: siteOverride, timeout: timeout)
        return try await execute(req)
    }

    private func request<B: Encodable, T: Decodable>(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        body: B,
        authenticated: Bool = true,
        siteOverride: String? = nil
    ) async throws -> T {
        let encoded = try JSONEncoder().encode(body)
        let req = try buildURLRequest(method: method, path: path, query: query, bodyData: encoded, authenticated: authenticated, siteOverride: siteOverride)
        return try await execute(req)
    }

    private func execute<T: Decodable>(_ req: URLRequest) async throws -> T {
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw MobileAPIError.httpStatus(0, "网络异常")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            let env = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
            let msg = env?.message ?? env?.error ?? ""
            throw MobileAPIError.httpStatus(http.statusCode, msg)
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw MobileAPIError.decodingFailed
        }
    }
}
