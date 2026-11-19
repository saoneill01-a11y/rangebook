// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let c = UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
        c.delegateClass = SceneDelegate.self
        return c
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        ServerStore.applySettingsReset()
        let window = UIWindow(windowScene: scene)
        window.rootViewController = RootViewController()
        window.makeKeyAndVisible()
        self.window = window
        // test builds: `devicectl device process launch … com.rangebook.app.dev --hawk-test` opens the Hawk delay test
        if ProcessInfo.processInfo.arguments.contains("--hawk-test") {
            DispatchQueue.main.async {
                let test = HawkTestViewController()
                test.modalPresentationStyle = .fullScreen
                window.rootViewController?.present(test, animated: false)
            }
        }
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        // "Change server" switch in the iPhone Settings app.
        if ServerStore.applySettingsReset() {
            (window?.rootViewController as? RootViewController)?.showSetup()
        }
    }
}
