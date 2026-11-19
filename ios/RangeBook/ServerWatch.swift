// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Network
import UIKit
import WebKit

/// Is the person's Range Book server actually answering?
/// "Wi-Fi connected" isn't enough: on a camera's own Wi-Fi (a Longshot Hawk) or a range with Wi-Fi but no internet,
/// the iPad has Wi-Fi yet nothing reaches the server, and requests hang until they time out. So the app asks the server
/// itself, with a short time limit, and the page follows that answer: it stays in offline mode quietly and syncs as
/// soon as the server answers again. Requests to anything else (the camera at 10.0.5.1, for one) aren't touched.
final class ServerWatch: NSObject, WKScriptMessageHandlerWithReply {
    /// nil until the first check finishes
    private(set) var reachable: Bool?
    var onChange: ((Bool) -> Void)?
    weak var webView: WKWebView?

    private let server: URL
    private let monitor = NWPathMonitor()
    private var timer: Timer?
    private var checking = false
    private var again = false
    private var waiting: [(Bool) -> Void] = []
    private lazy var session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 3
        c.timeoutIntervalForResource = 4
        c.waitsForConnectivity = false
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        return URLSession(configuration: c)
    }()

    init(server: URL) {
        self.server = server
        super.init()
        monitor.pathUpdateHandler = { [weak self] _ in
            DispatchQueue.main.async { self?.check() }   // joined or left a network
        }
        monitor.start(queue: DispatchQueue(label: "rangebook.path"))
        NotificationCenter.default.addObserver(self, selector: #selector(foreground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        check()
    }

    deinit {
        monitor.cancel()
        timer?.invalidate()
    }

    @objc private func foreground() { check() }

    /// Asks the server now. `done` gets the answer (also used by pull to refresh).
    func check(_ done: ((Bool) -> Void)? = nil) {
        if let done { waiting.append(done) }
        if checking { again = true; return }
        checking = true
        var req = URLRequest(url: server.appendingPathComponent("api/public/config"))
        req.timeoutInterval = 3
        session.dataTask(with: req) { [weak self] data, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
                && String(decoding: (data ?? Data()).prefix(400), as: UTF8.self).contains("\"version\"")
            DispatchQueue.main.async { self?.answer(ok) }
        }.resume()
    }

    private func answer(_ ok: Bool) {
        checking = false
        let changed = reachable != ok
        reachable = ok
        if changed {
            send()
            onChange?(ok)
        }
        let w = waiting
        waiting = []
        w.forEach { $0(ok) }
        // look again soon while the server is out of reach, now and then while it answers
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: ok ? 60 : 20, repeats: false) { [weak self] _ in self?.check() }
        if again { again = false; check() }
    }

    /// Tells the page (after a reload too, the page asks with the message below).
    private func send() {
        guard let ok = reachable else { return }
        webView?.callAsyncJavaScript("window.__rbNet && window.__rbNet.set(ok)", arguments: ["ok": ok],
                                     in: nil, in: .page, completionHandler: nil)
    }

    /// The page asks for the current answer when it starts; it waits for the first check if there's none yet.
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        if let ok = reachable { reply(ok, nil) } else { check { reply($0, nil) } }
    }

    /// Runs in the page, before Range Book's own code.
    static let script = """
    (function () {
      var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbNet;
      if (!H) return;
      var ok = true, known = null;
      // navigator.onLine: false while the app can't reach the server
      var proto = Object.getPrototypeOf(navigator), d = Object.getOwnPropertyDescriptor(proto, "onLine");
      var real = function () { return d && d.get ? d.get.call(navigator) : true; };
      try { Object.defineProperty(navigator, "onLine", { configurable: true, get: function () { return ok && real(); } }); } catch (e) {}
      function set(v) {
        v = !!v;
        if (v === ok) return;
        ok = v;
        window.dispatchEvent(new Event(v ? "online" : "offline"));
      }
      window.__rbNet = { set: set, get: function () { return ok; } };
      known = H.postMessage("state").then(set, function () {});
      // requests to the server fail at once while it's out of reach, so nothing waits on a time limit
      var realFetch = window.fetch.bind(window);
      function toServer(input) {
        try {
          var u = new URL(typeof input === "string" ? input : (input && input.url) || String(input), location.href);
          return u.origin === location.origin;
        } catch (e) { return false; }
      }
      window.fetch = function (input, init) {
        if (!toServer(input)) return realFetch(input, init);
        return known.then(function () {
          if (!ok) throw new TypeError("Load failed (Range Book's server isn't reachable)");
          return realFetch(input, init);
        });
      };
    })();
    """
}
