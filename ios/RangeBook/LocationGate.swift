// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import CoreLocation
import WebKit

/// The page's location requests (weather, saved ranges) answered by the app with Core Location.
/// In a web view, WebKit adds its own "this site wants your location" prompt on top of iOS's, and that prompt
/// didn't always appear (the range trip's weather button failed until the profile had asked). Answering here
/// means the only question is iOS's own "allow Range Book to use your location?", asked once.
final class LocationGate: NSObject, WKScriptMessageHandlerWithReply, CLLocationManagerDelegate {
    typealias Reply = (Any?, String?) -> Void
    private let manager = CLLocationManager()
    private var waitingForAnswer: [() -> Void] = []
    /// One page request waiting for a location; answered once, by the fix, an error or its time limit.
    private final class Ask {
        var reply: Reply?
        init(_ r: @escaping Reply) { reply = r }
        func answer(_ v: Any?, _ e: String?) { reply?(v, e); reply = nil }
    }
    private var waitingForFix: [Ask] = []

    override init() {
        super.init()
        manager.delegate = self
    }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping Reply) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { return reply(nil, "2") }
        let high = body["high"] as? Bool ?? false
        let maxAge = (body["maxAge"] as? Double ?? 0) / 1000
        let timeout = (body["timeout"] as? Double).map { $0 / 1000 }
        // as in a browser, the time limit starts once the person has answered the permission question
        whenAnswered { [weak self] in self?.locate(high: high, maxAge: maxAge, timeout: timeout, reply) }
    }

    private func whenAnswered(_ then: @escaping () -> Void) {
        guard manager.authorizationStatus == .notDetermined else { return then() }
        waitingForAnswer.append(then)
        if waitingForAnswer.count == 1 { manager.requestWhenInUseAuthorization() }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard manager.authorizationStatus != .notDetermined else { return }
        let waiting = waitingForAnswer
        waitingForAnswer = []
        waiting.forEach { $0() }
    }

    /// Errors go back as the Geolocation error code: "1" not allowed, "2" couldn't find it.
    private func locate(high: Bool, maxAge: TimeInterval, timeout: TimeInterval?, _ reply: @escaping Reply) {
        switch manager.authorizationStatus {
        case .denied, .restricted: return reply(nil, "1")
        default: break
        }
        if let last = manager.location, maxAge > 0, -last.timestamp.timeIntervalSinceNow <= maxAge {
            return reply(Self.position(last), nil)
        }
        if high { manager.desiredAccuracy = kCLLocationAccuracyBest }
        else if waitingForFix.isEmpty { manager.desiredAccuracy = kCLLocationAccuracyHundredMeters }
        let ask = Ask(reply)
        waitingForFix.append(ask)
        if waitingForFix.count == 1 { manager.requestLocation() }
        if let timeout {
            DispatchQueue.main.asyncAfter(deadline: .now() + max(timeout, 0)) { [weak self] in
                guard let self, ask.reply != nil else { return }
                self.waitingForFix.removeAll { $0 === ask }
                ask.answer(nil, "3")
            }
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        let replies = waitingForFix
        waitingForFix = []
        replies.forEach { $0.answer(Self.position(loc), nil) }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        let denied = (error as? CLError)?.code == .denied
        let replies = waitingForFix
        waitingForFix = []
        replies.forEach { $0.answer(nil, denied ? "1" : "2") }
    }

    private static func position(_ l: CLLocation) -> [String: Any] {
        func num(_ v: Double, valid: Bool) -> Any { valid ? v : NSNull() }
        return [
            "latitude": l.coordinate.latitude, "longitude": l.coordinate.longitude,
            "accuracy": l.horizontalAccuracy,
            "altitude": num(l.altitude, valid: l.verticalAccuracy >= 0),
            "altitudeAccuracy": num(l.verticalAccuracy, valid: l.verticalAccuracy >= 0),
            "heading": num(l.course, valid: l.course >= 0 && l.speed > 0),
            "speed": num(l.speed, valid: l.speed >= 0),
            "timestamp": l.timestamp.timeIntervalSince1970 * 1000,
        ]
    }

    /// Runs in the page: navigator.geolocation answered by the app. watchPosition asks again every few seconds.
    static let script = """
    (function () {
      var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbLocation;
      var G = navigator.geolocation;
      if (!H || !G) return;
      var MSG = { 1: "User denied Geolocation", 2: "Position unavailable", 3: "Timeout expired" };
      function err(code) {
        return { code: code, message: MSG[code], PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 };
      }
      function pos(p) {
        return { timestamp: p.timestamp, coords: { latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy,
          altitude: p.altitude, altitudeAccuracy: p.altitudeAccuracy, heading: p.heading, speed: p.speed } };
      }
      function once(ok, no, opts, alive) {
        opts = opts || {};
        var done = false;
        var finish = function (f, v) { if (done || !alive()) return; done = true; if (f) f(v); };
        var ask = { high: !!opts.enableHighAccuracy, maxAge: +opts.maximumAge || 0 };
        if (isFinite(opts.timeout) && opts.timeout >= 0) ask.timeout = +opts.timeout;
        H.postMessage(ask).then(
          function (p) { finish(ok, pos(p)); },
          function (e) { var c = parseInt(String((e && e.message) || e), 10); finish(no, err(c === 1 || c === 3 ? c : 2)); });
      }
      G.getCurrentPosition = function (ok, no, opts) { once(ok, no, opts, function () { return true; }); };
      var watches = {}, next = 1;
      G.watchPosition = function (ok, no, opts) {
        var id = next++;
        watches[id] = true;
        var alive = function () { return !!watches[id]; };
        var tick = function () {
          if (!alive()) return;
          once(function (p) { ok(p); setTimeout(tick, 5000); }, function (e) { if (no) no(e); setTimeout(tick, 5000); }, opts, alive);
        };
        tick();
        return id;
      };
      G.clearWatch = function (id) { delete watches[id]; };
    })();
    """
}
