// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Foundation
import WebKit

/// Keeps a copy of Range Book itself on the phone so the app opens with no signal.
/// (A home-screen web app does this with its service worker; iPhone apps can't run one for any address the
/// person types in, so the app keeps the copy instead.) The person's data is already kept and queued by the page.
final class OfflineStore: NSObject, WKScriptMessageHandlerWithReply {
    /// The page and the files it loads by itself. Photos and anything under /api/ aren't kept here.
    static let files = ["/", "/targets.json", "/dots.json", "/scopes.json", "/suppressors.json",
                        "/bullets.json", "/changelog.json", "/shotwork.js"]

    private let server: URL
    private let dir: URL
    private var refreshing = false
    private var lastRefresh: Date?

    init(server: URL) {
        self.server = server
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let host = (server.host ?? "server") + (server.port.map { "_\($0)" } ?? "")
        dir = base.appendingPathComponent("Offline", isDirectory: true).appendingPathComponent(host, isDirectory: true)
        super.init()
    }

    private func file(_ path: String) -> URL {
        dir.appendingPathComponent(path == "/" ? "index.html" : String(path.dropFirst()))
    }

    var page: String? { try? String(contentsOf: file("/"), encoding: .utf8) }

    /// After Range Book has loaded online, refresh the saved copy (at most every 10 minutes).
    func refresh(cookies: WKHTTPCookieStore) {
        if refreshing { return }
        if let last = lastRefresh, Date().timeIntervalSince(last) < 600 { return }
        refreshing = true
        cookies.getAllCookies { [weak self] all in
            guard let self else { return }
            let host = self.server.host ?? ""
            let mine = all.filter { host == $0.domain || host.hasSuffix("." + $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: "."))) }
            let header = HTTPCookie.requestHeaderFields(with: mine)
            Task {
                try? FileManager.default.createDirectory(at: self.dir, withIntermediateDirectories: true)
                var ok = true
                for path in Self.files {
                    var req = URLRequest(url: path == "/" ? self.server : self.server.appendingPathComponent(String(path.dropFirst())))
                    req.timeoutInterval = 20
                    req.cachePolicy = .reloadIgnoringLocalCacheData
                    header.forEach { req.setValue($1, forHTTPHeaderField: $0) }
                    guard let (data, resp) = try? await URLSession.shared.data(for: req),
                          (resp as? HTTPURLResponse)?.statusCode == 200, !data.isEmpty else { ok = false; continue }
                    // the page must really be Range Book (not a sign-in page from a proxy in front of it)
                    if path == "/", String(decoding: data.prefix(4096), as: UTF8.self).range(of: "rb-version") == nil { ok = false; continue }
                    try? data.write(to: self.file(path), options: .atomic)
                }
                await MainActor.run {
                    self.refreshing = false
                    if ok { self.lastRefresh = Date() }
                }
            }
        }
    }

    /// The page asks for a saved file when fetching it from the server failed (see the fallback script).
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let path = message.body as? String, Self.files.contains(path), path != "/",
              let text = try? String(contentsOf: file(path), encoding: .utf8) else {
            return reply(nil, "Not saved for offline use")
        }
        reply(text, nil)
    }

    /// Runs in the page: when the server can't be reached, the files above come from the saved copy.
    static let fallbackScript = """
    (function () {
      var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbOffline;
      if (!H) return;
      var KEPT = \(files.filter { $0 != "/" }.description);
      function keptPath(u) {
        try { var x = new URL(u, location.href); } catch (e) { return null; }
        if (x.origin !== location.origin) return null;
        return KEPT.indexOf(x.pathname) >= 0 ? x.pathname : null;
      }
      var type = function (p) { return /\\.js$/.test(p) ? "text/javascript" : "application/json"; };
      var realFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        var url = typeof input === "string" ? input : (input && input.url) || String(input);
        var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
        return realFetch(input, init).catch(function (err) {
          var p = method === "GET" && keptPath(url);
          if (!p) throw err;
          return H.postMessage(p).then(function (text) {
            return new Response(text, { status: 200, headers: { "Content-Type": type(p) } });
          }, function () { throw err; });
        });
      };
      if (window.AudioWorklet && AudioWorklet.prototype.addModule) {
        var realAdd = AudioWorklet.prototype.addModule;
        AudioWorklet.prototype.addModule = function (url, opts) {
          var w = this;
          return realAdd.call(w, url, opts).catch(function (err) {
            var p = keptPath(url);
            if (!p) throw err;
            return H.postMessage(p).then(function (text) {
              var b = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
              return realAdd.call(w, b, opts);
            }, function () { throw err; });
          });
        };
      }
    })();
    """
}
