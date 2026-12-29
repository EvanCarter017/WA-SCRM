import SwiftUI

@main
struct WADeskSCRMApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var appState = AppState()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(appState)
                .task {
                    await appState.bootstrap()
                }
                .onOpenURL { url in
                    appState.handleDeepLinkURL(url)
                }
                .onChange(of: scenePhase) { _, phase in
                    appState.syncAppIconBadge()
                    if phase == .active {
                        Task {
                            await appState.handleAppDidBecomeActive()
                        }
                    } else if phase == .background {
                        appState.handleAppDidEnterBackground()
                    }
                }
        }
    }
}
