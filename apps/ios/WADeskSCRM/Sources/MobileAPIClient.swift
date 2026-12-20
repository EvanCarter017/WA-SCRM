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

public struct MobileSSEEvent: Sendable {
    public let event: String
    public let data: String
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

    public func checkVersion(currentVersion: String) async throws -> MobileVersionInfo {
        try await request(
            method: "GET",
            path: "/api/mobile/version",
            query: [
                URLQueryItem(name: "platform", value: "ios"),
                URLQueryItem(name: "current", value: currentVersion),
            ],
            authenticated: false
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

    // MARK: - Chats, Messages & SSE Stream

    public func fetchChats(tab: String = "all", query: String = "", limit: Int = 60) async throws -> ChatListResponse {
        var items = [
            URLQueryItem(name: "tab", value: tab),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        return try await request(method: "GET", path: "/api/mobile/chats", query: items, authenticated: true)
    }

    public func fetchMessages(chatId: String, limit: Int = 60, before: Int64? = nil) async throws -> ChatMessagesResponse {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if let before {
            items.append(URLQueryItem(name: "before", value: String(before)))
        }
        let encoded = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
        return try await request(method: "GET", path: "/api/mobile/chats/\(encoded)/messages", query: items, authenticated: true)
    }

    public func streamEvents(after seq: Int) -> AsyncThrowingStream<MobileSSEEvent, Error> {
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
                        timeout: 3600
                    )
                    let (bytes, response) = try await session.bytes(for: req)
                    guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
                        throw MobileAPIError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0, "实时连接失败")
                    }
                    var currentEvent = "message"
                    var dataLines: [String] = []
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix(":") { continue }
                        if line.isEmpty {
                            if !dataLines.isEmpty {
                                continuation.yield(MobileSSEEvent(event: currentEvent, data: dataLines.joined(separator: "\n")))
                                currentEvent = "message"
                                dataLines = []
                            }
                        } else if line.hasPrefix("event:") {
                            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            dataLines.append(line.dropFirst(5).trimmingCharacters(in: .whitespaces))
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

    // MARK: - WhatsApp Actions (reusing existing /api/wa/* endpoints)

    public func fetchWAStatus() async throws -> [WAAccountStatus] {
        struct RawStatus: Decodable {
            let accounts: [WAAccountStatus]?
        }
        let res: RawStatus = try await request(method: "GET", path: "/api/wa/status", authenticated: true)
        return res.accounts ?? []
    }

    public func sendMessage(account: String, to chatId: String, text: String, quotedMessageId: String? = nil) async throws {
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
                requestId: "ios_\(UUID().uuidString.lowercased())",
                quotedMessageId: quotedMessageId?.isEmpty == false ? quotedMessageId : nil
            ),
            authenticated: true
        )
    }

    public func markRead(account: String, chatId: String, unread: Bool) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let unread: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/read", body: Payload(account: account, chat: chatId, unread: unread), authenticated: true)
    }

    public func setPinned(account: String, chatId: String, pinned: Bool) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let pinned: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/pin", body: Payload(account: account, chat: chatId, pinned: pinned), authenticated: true)
    }

    public func setMuted(account: String, chatId: String, muted: Bool) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let muted: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/mute", body: Payload(account: account, chat: chatId, muted: muted), authenticated: true)
    }

    public func sendReaction(account: String, chatId: String, messageId: String, emoji: String) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let emoji: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/react", body: Payload(account: account, chat: chatId, id: messageId, emoji: emoji), authenticated: true)
    }

    public func forwardMessage(account: String, fromChat: String, toChats: [String], messageId: String) async throws {
        struct Payload: Encodable { let account: String; let fromChat: String; let toChats: [String]; let id: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/forward", body: Payload(account: account, fromChat: fromChat, toChats: toChats, id: messageId), authenticated: true)
    }

    public func editMessage(account: String, chatId: String, messageId: String, text: String) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let text: String }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/message/edit", body: Payload(account: account, chat: chatId, id: messageId, text: text), authenticated: true)
    }

    public func deleteMessage(account: String, chatId: String, messageId: String) async throws {
        struct Payload: Encodable { let account: String; let chat: String; let id: String; let everyone: Bool }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(method: "POST", path: "/api/wa/message/delete", body: Payload(account: account, chat: chatId, id: messageId, everyone: true), authenticated: true)
    }

    public func transcribeVoice(account: String, chatId: String, messageId: String) async throws -> String {
        struct Payload: Encodable { let account: String; let chat: String; let id: String }
        struct Resp: Decodable { let text: String }
        let res: Resp = try await request(method: "POST", path: "/api/wa/transcribe", body: Payload(account: account, chat: chatId, id: messageId), authenticated: true)
        return res.text
    }

    public func checkNumber(account: String, number: String) async throws -> NumberCheckResult {
        struct Payload: Encodable { let account: String; let number: String }
        struct Resp: Decodable { let registered: Bool?; let chatId: String?; let phone: String?; let name: String? }
        let res: Resp = try await request(method: "POST", path: "/api/wa/check-number", body: Payload(account: account, number: number), authenticated: true)
        return NumberCheckResult(
            phone: res.phone ?? number,
            registered: res.registered ?? false,
            chatId: res.chatId ?? "\(number.filter(\.isNumber))@c.us",
            displayName: res.name ?? number
        )
    }

    public func fetchGroupInfo(account: String, chatId: String, refresh: Bool = false) async throws -> GroupInfoDetail {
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
            authenticated: true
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

    // MARK: - AI Relay (reusing /api/ai/*)

    public func translateText(_ text: String, to targetLanguage: String) async throws -> String {
        struct Payload: Encodable { let text: String; let to: String }
        struct Resp: Decodable { let translation: String?; let text: String? }
        let res: Resp = try await request(method: "POST", path: "/api/ai/translate", body: Payload(text: text, to: targetLanguage), authenticated: true)
        return res.translation ?? res.text ?? ""
    }

    public func translateOutboundReply(chinese: String, targetLanguage: String) async throws -> OutboundTranslationPreview {
        struct Payload: Encodable { let text: String; let targetLanguage: String }
        struct Resp: Decodable { let reply: String?; let translation: String?; let preview: String? }
        let res: Resp = try await request(method: "POST", path: "/api/ai/reply", body: Payload(text: chinese, targetLanguage: targetLanguage), authenticated: true)
        let foreign = res.reply ?? res.translation ?? chinese
        return OutboundTranslationPreview(
            sourceChinese: chinese,
            targetLanguage: targetLanguage,
            foreignText: foreign,
            backTranslation: res.preview ?? chinese,
            originLabel: "AI 译文预览（\(targetLanguage)）"
        )
    }

    public func rewriteOptions(draft: String, targetLanguage: String, instruction: String = "") async throws -> [AIRewriteOption] {
        struct Payload: Encodable { let text: String; let targetLanguage: String; let instruction: String; let count: Int }
        struct RawOpt: Decodable { let strategy: String?; let label: String?; let message: String?; let preview: String? }
        struct Resp: Decodable { let options: [RawOpt]?; let message: String?; let preview: String? }
        let res: Resp = try await request(
            method: "POST",
            path: "/api/ai/rewrite",
            body: Payload(text: draft, targetLanguage: targetLanguage, instruction: instruction, count: 3),
            authenticated: true
        )
        if let opts = res.options, !opts.isEmpty {
            return opts.enumerated().map { idx, o in
                AIRewriteOption(
                    id: "rw_live_\(idx)",
                    strategy: o.strategy ?? o.label ?? "方案 \(idx + 1)",
                    badge: idx == 0 ? "推荐" : "策略 \(idx + 1)",
                    foreignText: o.message ?? "",
                    backTranslation: o.preview ?? ""
                )
            }
        }
        if let single = res.message, !single.isEmpty {
            return [AIRewriteOption(id: "rw_live_0", strategy: "AI 改写建议", badge: "推荐", foreignText: single, backTranslation: res.preview ?? "")]
        }
        return []
    }

    // MARK: - Authenticated Binary Fetch (Avatars / Media)

    public func fetchBinary(relativePath: String) async -> Data? {
        guard !relativePath.isEmpty else { return nil }
        guard let url = URL(string: relativePath, relativeTo: baseURL)?.absoluteURL else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 20
        if let authToken, !authToken.isEmpty {
            req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if let siteId, !siteId.isEmpty {
            req.setValue(siteId, forHTTPHeaderField: "X-SCRM-Site")
        }
        guard let (data, resp) = try? await session.data(for: req),
              let http = resp as? HTTPURLResponse,
              http.statusCode == 200 else {
            return nil
        }
        return data
    }

    // MARK: - Customer Dossier

    public func patchCustomer(chatId: String, name: String?, tier: String?, status: String?, tags: [String]?, notes: String?, addTaskTitle: String? = nil, addTaskDue: String? = nil, toggleTaskId: String? = nil) async throws {
        struct AddTask: Encodable { let title: String; let due: String }
        struct Payload: Encodable {
            let name: String?
            let tier: String?
            let status: String?
            let tags: [String]?
            let notes: String?
            let addTask: AddTask?
            let toggleTaskId: String?
        }
        struct AnyResp: Decodable {}
        let encoded = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
        let _: AnyResp = try await request(
            method: "PATCH",
            path: "/api/mobile/customers/\(encoded)",
            body: Payload(
                name: name,
                tier: tier,
                status: status,
                tags: tags,
                notes: notes,
                addTask: addTaskTitle.map { AddTask(title: $0, due: addTaskDue ?? "") },
                toggleTaskId: toggleTaskId
            ),
            authenticated: true
        )
    }

    // MARK: - Low-Level HTTP

    private func request<T: Decodable>(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        authenticated: Bool
    ) async throws -> T {
        let req = try buildURLRequest(method: method, path: path, query: query, bodyData: nil, authenticated: authenticated)
        return try await perform(req)
    }

    private func request<T: Decodable, B: Encodable>(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        body: B,
        authenticated: Bool
    ) async throws -> T {
        let data = try JSONEncoder().encode(body)
        let req = try buildURLRequest(method: method, path: path, query: query, bodyData: data, authenticated: authenticated)
        return try await perform(req)
    }

    private func buildURLRequest(
        method: String,
        path: String,
        query: [URLQueryItem],
        bodyData: Data?,
        authenticated: Bool,
        accept: String = "application/json",
        timeout: TimeInterval = 25
    ) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw MobileAPIError.invalidURL
        }
        components.path = path
        if !query.isEmpty {
            components.queryItems = query
        }
        guard let url = components.url else {
            throw MobileAPIError.invalidURL
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue(accept, forHTTPHeaderField: "Accept")
        if let bodyData {
            req.httpBody = bodyData
            req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }
        if authenticated {
            if let authToken, !authToken.isEmpty {
                req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
            }
            if let siteId, !siteId.isEmpty {
                req.setValue(siteId, forHTTPHeaderField: "X-SCRM-Site")
            }
        }
        return req
    }

    private func perform<T: Decodable>(_ req: URLRequest) async throws -> T {
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw MobileAPIError.httpStatus(0, "网络响应异常")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            let env = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
            throw MobileAPIError.httpStatus(http.statusCode, env?.message ?? env?.error ?? "")
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw MobileAPIError.decodingFailed
        }
    }
}
