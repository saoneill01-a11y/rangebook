// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import UIKit
import WebKit

/// A test screen for the Longshot Hawk video: plays the camera through the same player Range Book will use and
/// measures the delay from camera to screen by itself. Opened by launching the app with --hawk-test.
final class HawkTestViewController: UIViewController {
    private let hawk = HawkBridge()
    private var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.addScriptMessageHandler(hawk, contentWorld: .page, name: "rbHawk")
        if let f = Self.file("HawkPlayer", "js"), let js = try? String(contentsOf: f, encoding: .utf8) {
            config.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        #if DEBUG
        if #available(iOS 16.4, *) { webView.isInspectable = true }
        #endif
        hawk.webView = webView
        hawk.presenter = self
        view.addSubview(webView)

        var close = UIButton.Configuration.filled()
        close.title = "Close"
        close.cornerStyle = .capsule
        let b = UIButton(configuration: close, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        b.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(b)
        NSLayoutConstraint.activate([
            b.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
            b.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])

        if let f = Self.file("HawkTest", "html"), let html = try? String(contentsOf: f, encoding: .utf8) {
            webView.loadHTMLString(html, baseURL: URL(string: "https://hawk-test.rangebook.invalid/"))
        }
        HawkBridge.log("test screen opened")
    }

    /// A copy in Documents (put there from the Mac with devicectl) wins over the one built in, so the test can be
    /// changed without reinstalling the app (a new install needs internet to open, and the Hawk's Wi-Fi has none).
    private static func file(_ name: String, _ ext: String) -> URL? {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("\(name).\(ext)")
        if FileManager.default.fileExists(atPath: docs.path) { return docs }
        return Bundle.main.url(forResource: name, withExtension: ext)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        UIApplication.shared.isIdleTimerDisabled = true    // keep the screen on during the test
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        UIApplication.shared.isIdleTimerDisabled = false
        webView.evaluateJavaScript("window.RB_HAWK && document.getElementById('bStop').click()")
    }
}
