// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Foundation
import Network
import NetworkExtension
import UIKit
import WebKit

/// Longshot target camera video for the page (see HawkPlayer.js): joins the camera's own Wi-Fi, reads its RTSP
/// stream and hands the page fragmented MP4 to play in a <video> through Media Source. Nothing is decoded here.
/// (Internal names say "Hawk", the first model it was built for; the person only ever sees "Longshot".)
final class HawkBridge: NSObject, WKScriptMessageHandlerWithReply {

    // MARK: - Longshot models and their Wi-Fi

    /// Each Longshot model makes its own Wi-Fi, named with a model prefix. iOS can't list nearby networks for an
    /// app, and a join attempt for a network that isn't there shows an "Unable to join" alert, so the person picks
    /// their model once (remembered) instead of the app trying every name. Passwords are tried in order:
    /// Longshot's instructions say "longshot"; Sean's Hawk has none.
    struct Model {
        let key: String, name: String, prefix: String
        let passwords: [String?]
    }
    static let models: [Model] = [
        Model(key: "hawk", name: "Hawk", prefix: "HAWK", passwords: [nil, "longshot"]),
        Model(key: "ranger", name: "Ranger, or Ranger+ receiver", prefix: "RNGR-", passwords: ["longshot", nil]),
        Model(key: "rangerc", name: "Ranger+ camera (next to the target)", prefix: "RNGR_C", passwords: ["longshot", nil]),
        Model(key: "lr3", name: "LR-3 receiver", prefix: "LR3-R", passwords: ["longshot", nil]),
        Model(key: "lr3c", name: "LR-3 camera (next to the target)", prefix: "LR3-C", passwords: ["longshot", nil]),
        Model(key: "marksman", name: "Marksman", prefix: "MARKS-", passwords: ["longshot", nil]),
    ]
    private static let modelKey = "longshotModel"
    private static var savedModel: Model? {
        get { models.first { $0.key == UserDefaults.standard.string(forKey: modelKey) } }
        set { UserDefaults.standard.set(newValue?.key, forKey: modelKey) }
    }

    // MARK: - The camera on that Wi-Fi

    /// Where the camera may be. The Hawk is at 10.0.5.1; other models aren't known yet, so the usual camera-router
    /// addresses are tried too, all at once, and the one that answers is remembered.
    private static let hostGuesses = ["10.0.5.1", "192.168.1.1", "192.168.0.1", "192.168.42.1", "192.168.10.1",
                                      "192.168.100.1", "192.168.8.1", "10.0.0.1", "172.16.0.1"]
    /// RTSP paths to try in order (Hikvision-style first: that's what the Hawk uses); the one that works is remembered.
    private static let pathGuesses = [
        "main": ["/h264/ch1/main/av_stream", "/stream0", "/live/main", "/live", "/11", "/ch0_0.h264", "/"],
        "sub": ["/h264/ch1/sub/av_stream", "/stream1", "/live/sub", "/12", "/ch0_1.h264"],
    ]
    private static let hostKey = "longshotHost", pathKey = "longshotPath."
    private var host: String { UserDefaults.standard.string(forKey: Self.hostKey) ?? Self.hostGuesses[0] }

    weak var webView: WKWebView?
    weak var presenter: UIViewController?
    private let queue = DispatchQueue(label: "rangebook.hawk")
    private var client: RTSPClient?
    private var sessionId = 0
    private var inFlight = 0              // frames sent to the page and not yet taken
    private var waitForKey = true

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
              let op = body["op"] as? String else { return reply(nil, "Bad request") }
        switch op {
        case "probe":
            findCamera { h in Self.log("probe: " + (h ?? "no camera")); reply(h != nil, nil) }
        case "join":
            join(reply)
        case "leave":
            forget { reply(true, nil) }
        case "start":
            let id = body["id"] as? Int ?? 0
            let stream = body["stream"] as? String ?? "main"
            Self.log("start \(id) \(stream) on \(body["host"] as? String ?? host)")
            start(id: id, host: body["host"] as? String ?? host, stream: stream)
            reply(true, nil)
        case "stop":
            let id = body["id"] as? Int ?? 0
            queue.async { [weak self] in
                guard let self, id == self.sessionId else { return }
                self.client?.stop(); self.client = nil
            }
            reply(true, nil)
        case "log":
            Self.log(body["text"] as? String ?? "")
            reply(true, nil)
        default:
            reply(nil, "Unknown Longshot call \(op)")
        }
    }

    /// The page went away: stop reading the camera.
    func stopAll() {
        queue.async { [weak self] in self?.client?.stop(); self?.client = nil; self?.sessionId = -1 }
    }

    // MARK: - Joining

    /// Joins the Longshot camera's Wi-Fi (iOS asks the person once), then waits for the camera to answer.
    /// Replies true when the camera answers, false when it doesn't; an error message when joining fails.
    private func join(_ reply: @escaping (Any?, String?) -> Void) {
        findCamera { [weak self] found in
            guard let self else { return }
            if found != nil { return reply(true, nil) }   // already on the camera's Wi-Fi
            self.pickModel { model in
                guard let model else { return reply(nil, "No Longshot camera was picked.") }
                self.tryJoin(model, passwords: model.passwords, reply) { ok in
                    // nothing worked: ask which model again next time, in case the wrong one was picked
                    if !ok { Self.savedModel = nil }
                    reply(ok, nil)
                }
            }
        }
    }

    /// The remembered model, or ask: "Which Longshot camera?"
    private func pickModel(_ done: @escaping (Model?) -> Void) {
        if let m = Self.savedModel { return done(m) }
        DispatchQueue.main.async { [weak self] in
            guard var top = self?.presenter ?? self?.webView?.window?.rootViewController else { return done(Self.models[0]) }
            while let shown = top.presentedViewController { top = shown }
            let a = UIAlertController(title: "Which Longshot camera?",
                                      message: "Range Book joins its Wi-Fi for you. It asks once and remembers.",
                                      preferredStyle: .actionSheet)
            for m in Self.models {
                a.addAction(UIAlertAction(title: m.name, style: .default) { _ in Self.savedModel = m; done(m) })
            }
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in done(nil) })
            a.popoverPresentationController?.sourceView = top.view
            a.popoverPresentationController?.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 1, height: 1)
            a.popoverPresentationController?.permittedArrowDirections = []
            top.present(a, animated: true)
        }
    }

    /// Tries each password in turn (nil = an open network) until the camera answers.
    private func tryJoin(_ m: Model, passwords: [String?], _ reply: @escaping (Any?, String?) -> Void,
                         done: @escaping (Bool) -> Void) {
        guard let pw = passwords.first else { return done(false) }
        forget {
            let cfg = pw.map { NEHotspotConfiguration(ssidPrefix: m.prefix, passphrase: $0, isWEP: false) }
                ?? NEHotspotConfiguration(ssidPrefix: m.prefix)
            self.apply(cfg, reply) { [weak self] ok in
                if ok { Self.log("joined \(m.prefix)… " + (pw == nil ? "(open)" : "(password)")); return done(true) }
                self?.tryJoin(m, passwords: Array(passwords.dropFirst()), reply, done: done)
            }
        }
    }

    /// Applies one way of joining; `then` gets whether the camera answers afterwards.
    /// (iOS can report success even when it couldn't join, so the camera answering is the real test.)
    private func apply(_ cfg: NEHotspotConfiguration, _ reply: @escaping (Any?, String?) -> Void,
                       then: @escaping (Bool) -> Void) {
        cfg.joinOnce = false   // stay on it while the app is in the background (a locked screen, another app)
        NEHotspotConfigurationManager.shared.apply(cfg) { [weak self] err in
            if let e = err as NSError?, e.domain == NEHotspotConfigurationErrorDomain,
               e.code != NEHotspotConfigurationError.alreadyAssociated.rawValue {
                switch NEHotspotConfigurationError(rawValue: e.code) {
                case .userDenied:
                    return DispatchQueue.main.async { reply(nil, "Range Book wasn't allowed to join the Longshot camera's Wi-Fi.") }
                case .internal, .pending:
                    return DispatchQueue.main.async { reply(nil, "iOS is busy joining a network. Try again in a moment.") }
                default:
                    return DispatchQueue.main.async { then(false) }
                }
            } else if err != nil {
                return DispatchQueue.main.async { then(false) }
            }
            // the network takes a few seconds to be ready; look for the camera until it answers
            self?.waitForCamera(tries: 7) { then($0) }
        }
    }

    /// Forgets the Longshot networks this app added (a wrong setting would stop the next join, and leaving
    /// lets the device go back to its usual Wi-Fi).
    private func forget(_ then: @escaping () -> Void) {
        NEHotspotConfigurationManager.shared.getConfiguredSSIDs { ssids in
            for s in ssids where Self.models.contains(where: { s.hasPrefix($0.prefix) }) {
                NEHotspotConfigurationManager.shared.removeConfiguration(forSSID: s)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { then() }
        }
    }

    private func waitForCamera(tries: Int, _ done: @escaping (Bool) -> Void) {
        findCamera { [weak self] found in
            if found != nil || tries <= 1 { return done(found != nil) }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self?.waitForCamera(tries: tries - 1, done) }
        }
    }

    // MARK: - Finding the camera

    /// Which address answers on the video port (554)? The remembered one first, then the usual ones, all at once.
    private func findCamera(_ done: @escaping (String?) -> Void) {
        // Only on a Longshot's own Wi-Fi are the usual router addresses tried: at home one of them could be a security
        // camera or recorder. The Hawk's own address (10.0.5.1) is always tried.
        NEHotspotNetwork.fetchCurrent { [weak self] net in
            let ssid = net?.ssid ?? ""
            let onLongshot = Self.models.contains { ssid.hasPrefix($0.prefix) }
            var hosts = onLongshot ? Self.hostGuesses : [Self.hostGuesses[0]]
            if onLongshot, let h = UserDefaults.standard.string(forKey: Self.hostKey) { hosts.removeAll { $0 == h }; hosts.insert(h, at: 0) }
            guard let self else { return }
            self.queue.async { self.probeHosts(hosts, done) }
        }
    }

    private func probeHosts(_ hosts: [String], _ done: @escaping (String?) -> Void) {
        var answers = [String: Bool](), finished = false
        let finish: () -> Void = {
            // the first address in order that answered (or none, once all have answered or timed out)
            guard !finished else { return }
            for h in hosts {
                guard let ok = answers[h] else { return }   // still waiting on an earlier one
                if ok {
                    finished = true
                    UserDefaults.standard.set(h, forKey: Self.hostKey)
                    return DispatchQueue.main.async { done(h) }
                }
            }
            finished = true
            DispatchQueue.main.async { done(nil) }
        }
        for h in hosts {
            let tcp = NWProtocolTCP.Options()
            tcp.connectionTimeout = 2
            let c = NWConnection(host: NWEndpoint.Host(h), port: 554, using: NWParameters(tls: nil, tcp: tcp))
            let settle: (Bool) -> Void = { ok in
                guard answers[h] == nil else { return }
                answers[h] = ok
                c.cancel()
                finish()
            }
            c.stateUpdateHandler = { st in
                switch st {
                case .ready: settle(true)
                case .failed: settle(false)
                default: break
                }
            }
            c.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 2.5) { settle(false) }
        }
    }

    // MARK: - Video

    /// Plays the camera, trying the known video paths until one gives a picture (the working one is remembered).
    private func start(id: Int, host: String, stream: String) {
        var paths = Self.pathGuesses[stream] ?? Self.pathGuesses["main"]!
        let key = Self.pathKey + stream + "." + host
        if let p = UserDefaults.standard.string(forKey: key) { paths.removeAll { $0 == p }; paths.insert(p, at: 0) }
        queue.async { [weak self] in
            guard let self else { return }
            self.client?.stop()
            self.sessionId = id
            self.attempt(id: id, host: host, paths: paths, key: key, lastError: nil)
        }
    }

    private func attempt(id: Int, host: String, paths: [String], key: String, lastError: String?) {
        guard id == sessionId else { return }
        guard let path = paths.first, let url = URL(string: "rtsp://\(host):554\(path)") else {
            return call("closed", id, [lastError ?? "Couldn't find the Longshot camera's video."])
        }
        inFlight = 0
        waitForKey = true
        var mux: FMP4Muxer?
        var sentInit = false
        Self.log("try \(url.absoluteString)")
        let c = RTSPClient(url: url, queue: queue)
        c.onState = { [weak self] s in self?.call("state", id, [s]) }
        c.onClosed = { [weak self] why in
            guard let self, id == self.sessionId else { return }
            // no picture on this path: the camera said no to it, so try the next one
            if !sentInit, let why, why.contains("said") {
                return self.attempt(id: id, host: host, paths: Array(paths.dropFirst()), key: key, lastError: why)
            }
            self.call("closed", id, [why ?? ""])
        }
        c.onParameterSets = { s, p in
            if mux == nil { mux = FMP4Muxer(sps: s, pps: p) }
        }
        c.onFrame = { [weak self] f in
            guard let self, let m = mux, id == self.sessionId else { return }
            if !sentInit {
                guard f.keyframe else { return }
                sentInit = true
                UserDefaults.standard.set(path, forKey: key)
                self.waitForKey = false
                self.call("init", id, [m.info.codec, m.info.width, m.info.height,
                                       m.initSegment().base64EncodedString()])
            }
            // the page is falling behind: skip to the next keyframe rather than pile up delay
            if self.inFlight > 6 { self.waitForKey = true }
            if self.waitForKey && !f.keyframe { return }
            self.waitForKey = false
            self.inFlight += 1
            self.call("seg", id, [m.fragment(f).base64EncodedString(), f.keyframe]) { [weak self] in
                self?.queue.async { self?.inFlight -= 1 }
            }
        }
        client = c
        c.start()
    }

    private func call(_ fn: String, _ id: Int, _ args: [Any], done: (() -> Void)? = nil) {
        if fn == "init" { Self.log("init \(id) \(args[0]) \(args[1])x\(args[2])") }
        else if fn != "seg" { Self.log("\(fn) \(id): \(args.first.map { "\($0)" } ?? "")") }
        DispatchQueue.main.async { [weak self] in
            guard let web = self?.webView else { done?(); return }
            web.callAsyncJavaScript("window.__rbHawk && window.__rbHawk.\(fn)(id, a)", arguments: ["id": id, "a": args],
                                    in: nil, in: .page) { _ in done?() }
        }
    }

    /// Longshot notes, readable from the Mac with devicectl (Documents/hawk-test.log): each step of finding the camera
    /// and playing its video, so a failure at the range can be looked at afterwards.
    static func log(_ text: String) {
        let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("hawk-test.log")
        let line = ISO8601DateFormatter().string(from: Date()) + " " + text + "\n"
        // keep it small: start over past 200 KB
        if let n = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int, n > 200_000 { try? FileManager.default.removeItem(at: url) }
        if let h = try? FileHandle(forWritingTo: url) {
            h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close()
        } else {
            try? Data(line.utf8).write(to: url)
        }
    }
}
