import UIKit
import UserNotifications

extension Notification.Name {
    static let waDeskDidReceiveAPNsToken = Notification.Name("WADeskDidReceiveAPNsToken")
    static let waDeskDidOpenChatFromPush = Notification.Name("WADeskDidOpenChatFromPush")
    static let waDeskDidOpenEmailFromPush = Notification.Name("WADeskDidOpenEmailFromPush")
    static let waDeskDidOpenNotificationsFromPush = Notification.Name("WADeskDidOpenNotificationsFromPush")
    static let waDeskDidReceiveForegroundCrmPush = Notification.Name("WADeskDidReceiveForegroundCrmPush")
    static let waDeskDidReceiveForegroundChatPush = Notification.Name("WADeskDidReceiveForegroundChatPush")
    static let waDeskDidReceiveAppUpdatePush = Notification.Name("WADeskDidReceiveAppUpdatePush")
}

@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = PushPayloadParser.hexToken(from: deviceToken)
        NotificationCenter.default.post(name: .waDeskDidReceiveAPNsToken, object: nil, userInfo: ["token": hex])
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        #if DEBUG
        print("APNs registration skipped/failed: \(error.localizedDescription)")
        #endif
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let userInfo = notification.request.content.userInfo
        if let link = PushPayloadParser.parseDeepLink(from: userInfo) {
            switch link {
            case .emailThread, .systemNotifications:
                await MainActor.run {
                    NotificationCenter.default.post(name: .waDeskDidReceiveForegroundCrmPush, object: nil)
                }
            case let .appUpdate(installUrl):
                await MainActor.run {
                    NotificationCenter.default.post(
                        name: .waDeskDidReceiveAppUpdatePush,
                        object: nil,
                        userInfo: ["installUrl": installUrl, "openInstaller": false]
                    )
                }
            case let .chat(chatId):
                await MainActor.run {
                    NotificationCenter.default.post(
                        name: .waDeskDidReceiveForegroundChatPush,
                        object: nil,
                        userInfo: ["chatId": chatId]
                    )
                }
            }
        }
        return [.banner, .sound, .badge]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        guard let link = PushPayloadParser.parseDeepLink(from: userInfo) else { return }
        await MainActor.run {
            switch link {
            case let .chat(chatId):
                NotificationCenter.default.post(name: .waDeskDidOpenChatFromPush, object: nil, userInfo: ["chatId": chatId])
            case let .emailThread(threadId):
                NotificationCenter.default.post(name: .waDeskDidOpenEmailFromPush, object: nil, userInfo: ["threadId": threadId])
            case let .systemNotifications(notificationId):
                NotificationCenter.default.post(name: .waDeskDidOpenNotificationsFromPush, object: nil, userInfo: ["notificationId": notificationId])
            case let .appUpdate(installUrl):
                NotificationCenter.default.post(
                    name: .waDeskDidReceiveAppUpdatePush,
                    object: nil,
                    userInfo: ["installUrl": installUrl, "openInstaller": true]
                )
            }
        }
    }
}
