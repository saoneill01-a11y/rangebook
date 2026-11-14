// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import CoreLocation
import WebKit

/// The first time the page asks where the phone is, iOS asks the person whether Range Book may use their location.
/// In a web view the page's request carries on during that question and fails ("Couldn't find your location"),
/// so the weather button only worked on the second tap. Here the page's location requests wait for the answer first.
final class LocationGate: NSObject, WKScriptMessageHandlerWithReply, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var waiting: [(Any?, String?) -> Void] = []

    override init() {
        super.init()
        manager.delegate = self
    }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard manager.authorizationStatus == .notDetermined else { return reply(true, nil) }
        waiting.append(reply)
        if waiting.count == 1 { manager.requestWhenInUseAuthorization() }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard manager.authorizationStatus != .notDetermined else { return }
        let replies = waiting
        waiting = []
        replies.forEach { $0(true, nil) }
    }

    /// Runs in the page: getCurrentPosition / watchPosition wait for the app's answer, then go ahead as normal.
    static let script = """
    (function () {
      var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbLocation;
      var G = navigator.geolocation;
      if (!H || !G) return;
      var ready = null;
      function gate() { return ready || (ready = H.postMessage("ask").catch(function () {})); }
      var get = G.getCurrentPosition.bind(G), watch = G.watchPosition.bind(G), clear = G.clearWatch.bind(G);
      G.getCurrentPosition = function (ok, no, opts) { gate().then(function () { get(ok, no, opts); }); };
      var ids = {}, next = 1;
      G.watchPosition = function (ok, no, opts) {
        var mine = next++;
        gate().then(function () { if (ids[mine] !== null) ids[mine] = watch(ok, no, opts); });
        ids[mine] = undefined;
        return mine;
      };
      G.clearWatch = function (id) {
        if (ids[id] !== undefined && ids[id] !== null) clear(ids[id]);
        ids[id] = null;
      };
    })();
    """
}
