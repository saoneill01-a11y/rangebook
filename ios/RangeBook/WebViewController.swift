// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import UIKit
import WebKit

/// Range Book itself: the person's own server, shown full screen like the home-screen web app.
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    var onChangeServer: (() -> Void)?

    private let server: URL
    private var webView: WKWebView!
    private let errorView = UIStackView()
    private let errorText = UILabel()
    private var downloads: [WKDownload: URL] = [:]
    private let bluetooth = BLEBridge()

    init(server: URL) {
        self.server = server
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("not used") }

    private static let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1"

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true          // Live target camera plays inside the page
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "Mobile/15E148 Safari/604.1 RangeBookApp/\(Self.appVersion)"
        // Tell the page it is in the iPhone app: it then behaves as it does as a home-screen app
        // (PDFs go to the share sheet instead of opening with no way back).
        let marker = "window.RB_FORCE_IOS_PWA=true;window.RB_APP={platform:'ios',version:'\(Self.appVersion)'};"
        config.userContentController.addUserScript(
            WKUserScript(source: marker, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        // Bluetooth for the Athlon Rangecraft (and BLIPR): the page's Web Bluetooth calls go to CoreBluetooth.
        if let file = Bundle.main.url(forResource: "BluetoothShim", withExtension: "js"),
           let shim = try? String(contentsOf: file, encoding: .utf8) {
            config.userContentController.addScriptMessageHandler(bluetooth, contentWorld: .page, name: "rbBLE")
            config.userContentController.addUserScript(
                WKUserScript(source: shim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }

        webView = WKWebView(frame: view.bounds, configuration: config)
        bluetooth.webView = webView
        bluetooth.presenter = self
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never   // the page handles the notch itself
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        #if DEBUG
        if #available(iOS 16.4, *) { webView.isInspectable = true }
        #endif
        view.addSubview(webView)

        buildErrorView()
        webView.load(URLRequest(url: server))
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .default }

    // MARK: - Error screen (no signal, server down)

    private func buildErrorView() {
        errorText.numberOfLines = 0
        errorText.textAlignment = .center
        errorText.font = .preferredFont(forTextStyle: .body)
        errorText.adjustsFontForContentSizeCategory = true

        var retry = UIButton.Configuration.filled()
        retry.title = "Try again"
        retry.baseBackgroundColor = UIColor(red: 0x0e / 255, green: 0x5a / 255, blue: 0x61 / 255, alpha: 1)
        retry.buttonSize = .large
        let retryButton = UIButton(configuration: retry, primaryAction: UIAction { [weak self] _ in self?.retry() })

        var change = UIButton.Configuration.plain()
        change.title = "Change server"
        let changeButton = UIButton(configuration: change, primaryAction: UIAction { [weak self] _ in self?.onChangeServer?() })

        [errorText, retryButton, changeButton].forEach(errorView.addArrangedSubview)
        errorView.axis = .vertical
        errorView.spacing = 16
        errorView.isHidden = true
        errorView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(errorView)
        NSLayoutConstraint.activate([
            errorView.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
            errorView.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor, constant: 16),
            errorView.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor, constant: -16),
        ])
    }

    private func showError(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }   // frame load interrupted (download, etc.)
        errorText.text = "Can't reach your Range Book server at \(server.host ?? server.absoluteString).\n\n\(e.localizedDescription)"
        errorView.isHidden = false
        webView.isHidden = true
    }

    private func retry() {
        errorView.isHidden = true
        webView.isHidden = false
        if webView.url == nil { webView.load(URLRequest(url: server)) } else { webView.reload() }
    }

    // MARK: - Navigation

    private func isOwnServer(_ url: URL?) -> Bool {
        guard let url else { return false }
        if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return true }
        return url.host?.lowercased() == server.host?.lowercased()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
        if action.shouldPerformDownload { return (.download, preferences) }
        guard let url = action.request.url else { return (.allow, preferences) }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data" {
            await UIApplication.shared.open(url)          // mailto:, tel:, maps: …
            return (.cancel, preferences)
        }
        // Links to other websites open in Safari; Range Book stays in the app.
        if action.targetFrame?.isMainFrame != false && !isOwnServer(url) && action.navigationType == .linkActivated {
            await UIApplication.shared.open(url)
            return (.cancel, preferences)
        }
        return (.allow, preferences)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if !response.canShowMIMEType { return .download }
        if let http = response.response as? HTTPURLResponse,
           let cd = http.value(forHTTPHeaderField: "Content-Disposition"), cd.lowercased().hasPrefix("attachment") {
            return .download
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showError(error)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        bluetooth.reset()   // a new page: the old page's Bluetooth devices are gone
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        errorView.isHidden = true
        webView.isHidden = false
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    // MARK: - Pop-ups, camera/microphone, alerts

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // target=_blank and window.open: Range Book pages load here, other sites in Safari.
        if let url = action.request.url, url.absoluteString != "about:blank" {
            if isOwnServer(url) { webView.load(action.request) } else { UIApplication.shared.open(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                 initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        // iOS already asked once for camera / microphone; don't ask again for the person's own server.
        origin.host.lowercased() == server.host?.lowercased() ? .grant : .prompt
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in done.resume() })
            present(a, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await withCheckedContinuation { (done: CheckedContinuation<Bool, Never>) in
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in done.resume(returning: false) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in done.resume(returning: true) })
            present(a, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await withCheckedContinuation { (done: CheckedContinuation<String?, Never>) in
            let a = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            a.addTextField { $0.text = defaultText }
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in done.resume(returning: nil) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { [weak a] _ in
                done.resume(returning: a?.textFields?.first?.text ?? "")
            })
            present(a, animated: true)
        }
    }

    // MARK: - Downloads (backups, exports, spreadsheets) go to the share sheet

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String) async -> URL? {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("downloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let name = suggestedFilename.isEmpty ? "RangeBook-download" : suggestedFilename
        let dest = dir.appendingPathComponent(name)
        try? FileManager.default.removeItem(at: dest)
        downloads[download] = dest
        return dest
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: download) else { return }
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = view
        share.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        present(share, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: download)
        let a = UIAlertController(title: "Download failed", message: error.localizedDescription, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default))
        present(a, animated: true)
    }
}
