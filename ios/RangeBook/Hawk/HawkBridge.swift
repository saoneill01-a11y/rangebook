// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Foundation
import Network
import WebKit

/// Longshot Hawk video for the page (see HawkPlayer.js): reads the camera's RTSP stream on its own Wi-Fi
/// and hands the page fragmented MP4 to play in a <video> through Media Source. Nothing is decoded here.
final class HawkBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let host = "10.0.5.1"
    static let paths = ["main": "/h264/ch1/main/av_stream", "sub": "/h264/ch1/sub/av_stream"]

    weak var webView: WKWebView?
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
            probe { reply($0, nil) }
        case "start":
            let id = body["id"] as? Int ?? 0
            let stream = body["stream"] as? String ?? "main"
            let host = body["host"] as? String ?? Self.host
            start(id: id, url: URL(string: "rtsp://\(host):554\(Self.paths[stream] ?? Self.paths["main"]!)")!)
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
            reply(nil, "Unknown Hawk call \(op)")
        }
    }

    /// The page went away: stop reading the camera.
    func stopAll() {
        queue.async { [weak self] in self?.client?.stop(); self?.client = nil; self?.sessionId = -1 }
    }

    /// Is a Hawk answering on this Wi-Fi? (a quick connection to its video port)
    private func probe(_ done: @escaping (Bool) -> Void) {
        let tcp = NWProtocolTCP.Options()
        tcp.connectionTimeout = 2
        let c = NWConnection(host: NWEndpoint.Host(Self.host), port: 554, using: NWParameters(tls: nil, tcp: tcp))
        var answered = false
        let finish: (Bool) -> Void = { ok in
            guard !answered else { return }
            answered = true
            c.cancel()
            DispatchQueue.main.async { done(ok) }
        }
        c.stateUpdateHandler = { st in
            switch st {
            case .ready: finish(true)
            case .failed: finish(false)
            default: break
            }
        }
        c.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 2.5) { finish(false) }
    }

    private func start(id: Int, url: URL) {
        queue.async { [weak self] in
            guard let self else { return }
            self.client?.stop()
            self.sessionId = id
            self.inFlight = 0
            self.waitForKey = true
            var mux: FMP4Muxer?
            var sentInit = false
            let c = RTSPClient(url: url, queue: self.queue)
            c.onState = { [weak self] s in self?.call("state", id, [s]) }
            c.onClosed = { [weak self] why in self?.call("closed", id, [why ?? ""]) }
            c.onParameterSets = { s, p in
                if mux == nil { mux = FMP4Muxer(sps: s, pps: p) }
            }
            c.onFrame = { [weak self] f in
                guard let self, let m = mux, id == self.sessionId else { return }
                if !sentInit {
                    guard f.keyframe else { return }
                    sentInit = true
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
            self.client = c
            c.start()
        }
    }

    private func call(_ fn: String, _ id: Int, _ args: [Any], done: (() -> Void)? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let web = self?.webView else { done?(); return }
            web.callAsyncJavaScript("window.__rbHawk && window.__rbHawk.\(fn)(id, a)", arguments: ["id": id, "a": args],
                                    in: nil, in: .page) { _ in done?() }
        }
    }

    /// Test notes, readable from the Mac with devicectl (Documents/hawk-test.log).
    static func log(_ text: String) {
        let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("hawk-test.log")
        let line = ISO8601DateFormatter().string(from: Date()) + " " + text + "\n"
        if let h = try? FileHandle(forWritingTo: url) {
            h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close()
        } else {
            try? Data(line.utf8).write(to: url)
        }
    }
}
