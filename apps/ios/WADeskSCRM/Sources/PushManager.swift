import UIKit
import UserNotifications

extension Notification.Name {
    static let waDeskDidReceiveAPNsToken = Notification.Name("WADeskDidReceiveAPNsToken")
    static let waDeskDidOpenChatFromPush = Notification.Name("WADeskDidOpenChatFromPush")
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
        [.banner, .sound, .badge]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        if let chatId = PushPayloadParser.extractChatId(from: userInfo) {
            await MainActor.run {
                NotificationCenter.default.post(name: .waDeskDidOpenChatFromPush, object: nil, userInfo: ["chatId": chatId])
            }
        }
    }
}
