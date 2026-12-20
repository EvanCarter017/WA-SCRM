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
        struct Payload: Encodable {
            let deviceToken: String?
        }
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

    public func registerPush(deviceToken: String, environment: String, deviceName: String, appVersion: String) async throws {
        struct Payload: Encodable {
            let deviceToken: String
            let platform: String
            let environment: String
            let bundleId: String
            let deviceName: String
            let appVersion: String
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
                appVersion: appVersion
            ),
            authenticated: true
        )
    }

    public func fetchChats(tab: String = "all", query: String = "", limit: Int = 50) async throws -> ChatListResponse {
        var items = [
            URLQueryItem(name: "tab", value: tab),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        return try await request(method: "GET", path: "/api/mobile/chats", query: items, authenticated: true)
    }

    public func fetchMessages(chatId: String, limit: Int = 50, before: Int64? = nil) async throws -> ChatMessagesResponse {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if let before {
            items.append(URLQueryItem(name: "before", value: String(before)))
        }
        let encoded = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
        return try await request(method: "GET", path: "/api/mobile/chats/\(encoded)/messages", query: items, authenticated: true)
    }

    public func sendMessage(account: String, to chatId: String, text: String) async throws {
        struct Payload: Encodable {
            let account: String
            let to: String
            let text: String
            let requestId: String
        }
        struct AnyResp: Decodable {}
        let _: AnyResp = try await request(
            method: "POST",
            path: "/api/wa/send",
            body: Payload(account: account, to: chatId, text: text, requestId: "ios_\(UUID().uuidString.lowercased())"),
            authenticated: true
        )
    }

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
        authenticated: Bool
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
        req.timeoutInterval = 25
        req.setValue("application/json", forHTTPHeaderField: "Accept")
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
