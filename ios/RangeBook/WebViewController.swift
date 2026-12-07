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
    private let location = LocationGate()
    private let hawk = HawkBridge()
    private let peer = PeerLink()
    private let serverSwitch = ServerSwitch()
    private lazy var offline = OfflineStore(server: server)
    private lazy var net = ServerWatch(server: server)
    private var openingSaved = false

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

        // Longshot Hawk camera (on its own Wi-Fi): offered to Live target as another camera.
        if let f = Bundle.main.url(forResource: "HawkPlayer", withExtension: "js"),
           let js = try? String(contentsOf: f, encoding: .utf8) {
            config.userContentController.addScriptMessageHandler(hawk, contentWorld: .page, name: "rbHawk")
            config.userContentController.addUserScript(
                WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }

        // Another iPhone or iPad close by (a phone on the scope as the iPad's camera): linked directly, no signal needed.
        if let f = Bundle.main.url(forResource: "PeerLink", withExtension: "js"),
           let js = try? String(contentsOf: f, encoding: .utf8) {
            config.userContentController.addScriptMessageHandler(peer, contentWorld: .page, name: "rbPeer")
            config.userContentController.addUserScript(
                WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }

        // Location (weather, ranges): the page waits for iOS's "allow location?" answer before looking.
        config.userContentController.addScriptMessageHandler(location, contentWorld: .page, name: "rbLocation")
        config.userContentController.addUserScript(
            WKUserScript(source: LocationGate.script, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        // Is the server really answering (not just "Wi-Fi on")? The page follows the app's answer.
        // Added before the offline fallback, so a request refused here still gets the saved file.
        config.userContentController.addScriptMessageHandler(net, contentWorld: .page, name: "rbNet")
        config.userContentController.addUserScript(
            WKUserScript(source: ServerWatch.script, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        // No signal: open the copy of Range Book saved on the phone, with its target and catalog files.
        config.userContentController.addScriptMessageHandler(offline, contentWorld: .page, name: "rbOffline")
        config.userContentController.addUserScript(
            WKUserScript(source: OfflineStore.fallbackScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        // "Use a different server" under the sign-in form (1.0.1)
        serverSwitch.onChange = { [weak self] in self?.onChangeServer?() }
        config.userContentController.add(serverSwitch, contentWorld: .page, name: "rbApp")
        config.userContentController.addUserScript(
            WKUserScript(source: ServerSwitch.script, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        webView = WKWebView(frame: view.bounds, configuration: config)
        bluetooth.webView = webView
        bluetooth.presenter = self
        net.webView = webView
        hawk.webView = webView
        hawk.presenter = self
        peer.webView = webView
        net.onChange = { [weak self] ok in self?.serverAnswered(ok) }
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

        // pull down at the top of the page to reload it, as in Safari
        let refresh = UIRefreshControl()
        refresh.addAction(UIAction { [weak self] _ in self?.pullToRefresh() }, for: .valueChanged)
        webView.scrollView.refreshControl = refresh

        buildErrorView()
        load()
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

    private func load() {
        #if DEBUG
        // test builds only: a Range Book page put in Documents/index-override.html from the Mac (devicectl) opens instead
        // of the server's, at the server's address, so a change can be tried on the iPad before it's released
        let o = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("index-override.html")
        // (an empty file turns it off again: devicectl can copy files to a device but can't delete them)
        if let html = try? String(contentsOf: o, encoding: .utf8), html.count > 1000 {
            webView.loadSimulatedRequest(URLRequest(url: server), responseHTML: html)
            return
        }
        #endif
        // a weak signal at the range: give up after 15 s and open the saved copy instead of waiting a minute
        webView.load(URLRequest(url: server, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 15))
    }

    private func showError(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }   // frame load interrupted (download, etc.)
        if e.domain == NSURLErrorDomain, openSaved() { return }
        errorText.text = "Can't reach your Range Book server at \(server.host ?? server.absoluteString).\n\n\(e.localizedDescription)"
        errorView.isHidden = false
        webView.isHidden = true
    }

    /// Opens the copy saved on this device, at the server's own address: the page's data and sign-in are the same,
    /// and anything it sends to the server goes through once the server answers again.
    @discardableResult
    private func openSaved() -> Bool {
        guard !openingSaved, let html = offline.page else { return false }
        openingSaved = true
        errorView.isHidden = true
        webView.isHidden = false
        webView.loadSimulatedRequest(URLRequest(url: server), responseHTML: html)
        return true
    }

    /// The app's check found the server answering, or not.
    private func serverAnswered(_ ok: Bool) {
        if ok {
            if webView.url != nil && webView.isHidden == false && webView.isLoading == false {
                offline.refresh(cookies: webView.configuration.websiteDataStore.httpCookieStore)
            }
            return
        }
        // Still waiting for the server (on a camera's Wi-Fi, say): stop waiting and open the saved copy now.
        if webView.isLoading && !openingSaved && offline.page != nil {
            webView.stopLoading()
            openSaved()
        }
    }

    private func pullToRefresh() {
        // ask the server first: if it isn't answering, keep the page as it is rather than wait on a reload
        net.check { [weak self] ok in
            guard let self else { return }
            if !ok && self.errorView.isHidden && self.webView.url != nil {
                self.endRefresh()
                self.toast("Your server isn't answering, so this is still the copy saved on this device. "
                           + "What you enter is kept and sent when the server answers again.")
                return
            }
            if self.errorView.isHidden == false { self.retry() }
            else if self.webView.url == nil { self.load() }
            else { self.webView.reload() }
            // stop the spinner when the page answers, or after a few seconds if it's slow
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in self?.endRefresh() }
        }
    }

    private func endRefresh() {
        webView.scrollView.refreshControl?.endRefreshing()
    }

    private func retry() {
        openingSaved = false
        errorView.isHidden = true
        webView.isHidden = false
        if webView.url == nil { load() } else { webView.reload() }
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
        endRefresh()
        showError(error)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        bluetooth.reset()   // a new page: the old page's Bluetooth devices are gone
        hawk.stopAll()
        peer.reset()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        endRefresh()
        errorView.isHidden = true
        webView.isHidden = false
        if openingSaved {
            openingSaved = false
            toast("Your server isn't answering, so this is the copy saved on this device. "
                  + "What you enter is kept and sent when the server answers again.")
        } else if net.reachable != false {
            offline.refresh(cookies: webView.configuration.websiteDataStore.httpCookieStore)
        }
    }

    private func toast(_ text: String) {
        let l = PaddedLabel()
        l.text = text
        l.numberOfLines = 0
        l.font = .preferredFont(forTextStyle: .footnote)
        l.adjustsFontForContentSizeCategory = true
        l.textColor = .white
        l.backgroundColor = UIColor(white: 0.1, alpha: 0.92)
        l.layer.cornerRadius = 12
        l.clipsToBounds = true
        l.alpha = 0
        l.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(l)
        NSLayoutConstraint.activate([
            l.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -16),
            l.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            l.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
        UIAccessibility.post(notification: .announcement, argument: text)
        UIView.animate(withDuration: 0.25) { l.alpha = 1 }
        UIView.animate(withDuration: 0.4, delay: 5, options: [.allowUserInteraction]) { l.alpha = 0 } completion: { _ in l.removeFromSuperview() }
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
        // a picture (a target photo) goes to the share sheet as an image, so it offers Save Image (to Photos) as well as Save to Files
        let ext = file.pathExtension.lowercased()
        let item: Any = ["jpg", "jpeg", "png", "webp", "heic"].contains(ext) ? (UIImage(contentsOfFile: file.path) ?? file) : file
        let share = UIActivityViewController(activityItems: [item], applicationActivities: nil)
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

private final class PaddedLabel: UILabel {
    private let pad = UIEdgeInsets(top: 10, left: 14, bottom: 10, right: 14)
    override func drawText(in rect: CGRect) { super.drawText(in: rect.inset(by: pad)) }
    override var intrinsicContentSize: CGSize {
        let s = super.intrinsicContentSize
        return CGSize(width: s.width + pad.left + pad.right, height: s.height + pad.top + pad.bottom)
    }
    override func textRect(forBounds bounds: CGRect, limitedToNumberOfLines n: Int) -> CGRect {
        let r = super.textRect(forBounds: bounds.inset(by: pad), limitedToNumberOfLines: n)
        return r.inset(by: UIEdgeInsets(top: -pad.top, left: -pad.left, bottom: -pad.bottom, right: -pad.right))
    }
}
