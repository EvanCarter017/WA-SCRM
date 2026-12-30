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

/// Main-actor inbox that buffers cold-launch APNs deep links arriving before `AppState.init` registers observers.
@MainActor
public final class PushDeepLinkInbox {
    public static let shared = PushDeepLinkInbox()
    private var pending: PushDeepLink?

    public init() {}

    public func enqueue(_ link: PushDeepLink) {
        pending = link
    }

    public func consume() -> PushDeepLink? {
        let out = pending
        pending = nil
        return out
    }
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

    // IMPORTANT (Swift 6 + iOS 17–26): Always use the synchronous completion-handler delegate APIs instead of
    // `nonisolated ... async` overrides. In Swift 6, ObjC-bridged async delegate trampolines can invoke UIKit's
    // internal completion handler on the background cooperative pool, crashing with `Call must be made on main thread`.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let link = PushPayloadParser.parseDeepLink(from: notification.request.content.userInfo)
        let postForegroundEvent: @MainActor () -> Void = {
            if let link {
                switch link {
                case .emailThread, .systemNotifications:
                    NotificationCenter.default.post(name: .waDeskDidReceiveForegroundCrmPush, object: nil)
                case let .appUpdate(installUrl):
                    NotificationCenter.default.post(
                        name: .waDeskDidReceiveAppUpdatePush,
                        object: nil,
                        userInfo: ["installUrl": installUrl, "openInstaller": false]
                    )
                case let .chat(site, chatId):
                    NotificationCenter.default.post(
                        name: .waDeskDidReceiveForegroundChatPush,
                        object: nil,
                        userInfo: ["site": site, "chatId": chatId]
                    )
                }
            }
        }
        if Thread.isMainThread {
            MainActor.assumeIsolated { postForegroundEvent() }
            completionHandler([.banner, .sound, .badge])
        } else {
            nonisolated(unsafe) let cb = completionHandler
            DispatchQueue.main.async {
                MainActor.assumeIsolated { postForegroundEvent() }
                cb([.banner, .sound, .badge])
            }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let link = PushPayloadParser.parseDeepLink(from: response.notification.request.content.userInfo)
        let postTapEvent: @MainActor () -> Void = {
            if let link {
                PushDeepLinkInbox.shared.enqueue(link)
                switch link {
                case let .chat(site, chatId):
                    NotificationCenter.default.post(
                        name: .waDeskDidOpenChatFromPush,
                        object: nil,
                        userInfo: ["site": site, "chatId": chatId]
                    )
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
        if Thread.isMainThread {
            MainActor.assumeIsolated { postTapEvent() }
            completionHandler()
        } else {
            nonisolated(unsafe) let cb = completionHandler
            DispatchQueue.main.async {
                MainActor.assumeIsolated { postTapEvent() }
                cb()
            }
        }
    }
}
