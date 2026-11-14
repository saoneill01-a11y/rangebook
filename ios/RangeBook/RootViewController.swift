// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import UIKit

/// Shows the server-address screen until a server is set, then Range Book itself.
final class RootViewController: UIViewController {
    private var child: UIViewController?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(named: "LaunchBackground")
        if let url = ServerStore.url { showWeb(url) } else { showSetup() }
    }

    func showSetup() {
        let setup = SetupViewController(prefill: ServerStore.url?.absoluteString)
        setup.onConnected = { [weak self] url in
            ServerStore.url = url
            self?.showWeb(url)
        }
        swap(to: setup)
    }

    func showWeb(_ url: URL) {
        let web = WebViewController(server: url)
        web.onChangeServer = { [weak self] in self?.showSetup() }
        swap(to: web)
    }

    private func swap(to vc: UIViewController) {
        if let old = child {
            old.willMove(toParent: nil)
            old.view.removeFromSuperview()
            old.removeFromParent()
        }
        addChild(vc)
        vc.view.frame = view.bounds
        vc.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(vc.view)
        vc.didMove(toParent: self)
        child = vc
        setNeedsStatusBarAppearanceUpdate()
    }

    override var childForStatusBarStyle: UIViewController? { child }
}
