import Foundation
import Observation
import UIKit
import UserNotifications

@MainActor
@Observable
final class AppState {
    let api: MobileAPIClient
    private let keychain: KeychainStore

    var session: StoredSession?
    var directChats: [ChatSummary] = []
    var groupChats: [ChatSummary] = []
    var directUnreadCount: Int = 0
    var groupUnreadCount: Int = 0
    var versionInfo: MobileVersionInfo?
    var apnsToken: String?
    var pushRegistered: Bool = false
    var pendingDeepLinkChatId: String?
    var isBusy: Bool = false
    var errorMessage: String?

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
                self?.pendingDeepLinkChatId = chatId
            }
        }
    }

    var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
    }

    func bootstrap() async {
        if let session {
            await api.configure(token: session.token, site: session.site)
            await refreshAllChats()
            await requestPushPermissionAndRegister()
        }
        versionInfo = try? await api.checkVersion(currentVersion: appVersion)
    }

    func login(username: String, password: String) async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            let res = try await api.login(username: username.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            let stored = StoredSession(token: res.token, site: res.site, username: res.user.username, displayName: res.user.name)
            try keychain.saveSession(stored)
            self.session = stored
            await refreshAllChats()
            await requestPushPermissionAndRegister()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func logout() async {
        await api.logout(deviceToken: apnsToken)
        keychain.clearSession()
        session = nil
        directChats = []
        groupChats = []
        directUnreadCount = 0
        groupUnreadCount = 0
        pushRegistered = false
    }

    func refreshAllChats(search: String = "") async {
        guard session != nil else { return }
        do {
            async let direct = api.fetchChats(tab: "all", query: search)
            async let groups = api.fetchChats(tab: "groups", query: search)
            let (dRes, gRes) = try await (direct, groups)
            directChats = dRes.chats
            groupChats = gRes.chats
            directUnreadCount = dRes.directUnreadCount
            groupUnreadCount = dRes.groupUnreadCount
            try? await UNUserNotificationCenter.current().setBadgeCount(dRes.directUnreadCount + dRes.groupUnreadCount)
        } catch let MobileAPIError.httpStatus(code, _) where code == 401 {
            await logout()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func requestPushPermissionAndRegister() async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        if granted {
            UIApplication.shared.registerForRemoteNotifications()
        }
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
                appVersion: appVersion
            )
            pushRegistered = true
        } catch {
            pushRegistered = false
        }
    }
}
