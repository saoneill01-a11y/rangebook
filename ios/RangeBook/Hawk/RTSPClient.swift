// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Foundation
import Network

/// A small RTSP client for one H.264 camera stream over TCP (RTP interleaved in the RTSP connection),
/// enough for the Longshot Hawk (Hikvision-style firmware, no login): DESCRIBE, SETUP, PLAY, then H.264 frames.
/// Everything runs on `queue`; `onFrame` and `onState` are called there too.
final class RTSPClient {
    struct Frame {
        let nals: [Data]          // NAL units without start codes
        let timestamp: UInt32     // RTP time (90 kHz)
        let keyframe: Bool
    }

    var onFrame: ((Frame) -> Void)?
    var onParameterSets: ((Data, Data) -> Void)?   // SPS, PPS (from the SDP, or in the stream)
    var onState: ((String) -> Void)?
    var onClosed: ((String?) -> Void)?

    let url: URL
    let queue: DispatchQueue
    private var conn: NWConnection?
    private var buf = Data()
    private var cseq = 0
    private var session: String?
    private var pending: ((Int, [String: String], Data) -> Void)?
    private var keepAlive: DispatchSourceTimer?
    private var closed = false

    // H.264 from RTP
    private var auNALs: [Data] = []
    private var auTime: UInt32?
    private var fu: Data?
    private var sps: Data?
    private var pps: Data?

    init(url: URL, queue: DispatchQueue) {
        self.url = url
        self.queue = queue
    }

    func start() {
        guard let host = url.host else { return close("No camera address.") }
        let port = NWEndpoint.Port(rawValue: UInt16(url.port ?? 554)) ?? 554
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.connectionTimeout = 6
        let c = NWConnection(host: NWEndpoint.Host(host), port: port, using: NWParameters(tls: nil, tcp: tcp))
        conn = c
        c.stateUpdateHandler = { [weak self] st in
            guard let self else { return }
            switch st {
            case .ready:
                self.onState?("Connected to the camera")
                self.receive()
                self.describe()
            case .waiting(let e):
                // the first time, iOS asks for local network permission and the connection waits here
                self.onState?("Waiting for the camera (\(e.localizedDescription)). If iOS asks about the local network, tap Allow.")
            case .failed(let e):
                self.close("Couldn't reach the camera: \(e.localizedDescription)")
            default: break
            }
        }
        onState?("Connecting to the camera…")
        c.start(queue: queue)
    }

    func stop() {
        if let s = session { send("TEARDOWN", url.absoluteString, ["Session": s]) { _, _, _ in } }
        queue.asyncAfter(deadline: .now() + 0.2) { [weak self] in self?.close(nil) }
    }

    private func close(_ why: String?) {
        guard !closed else { return }
        closed = true
        keepAlive?.cancel()
        conn?.cancel()
        onClosed?(why)
    }

    // MARK: - RTSP requests

    private func send(_ method: String, _ target: String, _ headers: [String: String] = [:],
                      _ done: @escaping (Int, [String: String], Data) -> Void) {
        cseq += 1
        var s = "\(method) \(target) RTSP/1.0\r\nCSeq: \(cseq)\r\nUser-Agent: RangeBook\r\n"
        for (k, v) in headers { s += "\(k): \(v)\r\n" }
        s += "\r\n"
        pending = done
        conn?.send(content: Data(s.utf8), completion: .contentProcessed { [weak self] e in
            if let e { self?.close("Lost the camera: \(e.localizedDescription)") }
        })
    }

    private func describe() {
        send("DESCRIBE", url.absoluteString, ["Accept": "application/sdp"]) { [weak self] code, h, body in
            guard let self else { return }
            guard code == 200 else { return self.close("The camera said \(code) to DESCRIBE.") }
            let sdp = String(decoding: body, as: UTF8.self)
            guard let control = self.videoControl(sdp, base: h["content-base"] ?? h["content-location"]) else {
                return self.close("The camera didn't offer an H.264 video track.")
            }
            self.setup(control)
        }
    }

    /// The video track's address, and its SPS/PPS from sprop-parameter-sets.
    private func videoControl(_ sdp: String, base: String?) -> String? {
        var inVideo = false, control: String?, h264 = false
        for raw in sdp.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.hasPrefix("m=") { if inVideo && control != nil { break }; inVideo = line.hasPrefix("m=video"); continue }
            guard inVideo else { continue }
            if line.lowercased().contains("h264/") { h264 = true }
            if line.hasPrefix("a=control:") { control = String(line.dropFirst("a=control:".count)) }
            if line.hasPrefix("a=fmtp:"), let r = line.range(of: "sprop-parameter-sets=") {
                let sets = line[r.upperBound...].split(separator: ";")[0].split(separator: ",")
                    .compactMap { Data(base64Encoded: String($0).trimmingCharacters(in: .whitespaces)) }
                for s in sets where !s.isEmpty { take(s) }
            }
        }
        guard h264, let c = control else { return nil }
        if c.lowercased().hasPrefix("rtsp://") { return c }
        if c == "*" { return base ?? url.absoluteString }
        var b = base ?? url.absoluteString
        if !b.hasSuffix("/") { b += "/" }
        return b + c
    }

    private func setup(_ control: String) {
        send("SETUP", control, ["Transport": "RTP/AVP/TCP;unicast;interleaved=0-1"]) { [weak self] code, h, _ in
            guard let self else { return }
            guard code == 200, let s = h["session"] else { return self.close("The camera said \(code) to SETUP.") }
            let parts = s.split(separator: ";")
            self.session = String(parts[0]).trimmingCharacters(in: .whitespaces)
            var timeout = 60.0
            for p in parts.dropFirst() where p.trimmingCharacters(in: .whitespaces).hasPrefix("timeout=") {
                timeout = Double(p.split(separator: "=")[1]) ?? 60
            }
            self.play(keepAliveEvery: max(10, timeout / 2))
        }
    }

    private func play(keepAliveEvery: Double) {
        send("PLAY", url.absoluteString, ["Session": session ?? "", "Range": "npt=0.000-"]) { [weak self] code, _, _ in
            guard let self else { return }
            guard code == 200 else { return self.close("The camera said \(code) to PLAY.") }
            self.onState?("Playing")
            let t = DispatchSource.makeTimerSource(queue: self.queue)
            t.schedule(deadline: .now() + keepAliveEvery, repeating: keepAliveEvery)
            t.setEventHandler { [weak self] in
                guard let self, let s = self.session else { return }
                self.send("GET_PARAMETER", self.url.absoluteString, ["Session": s]) { _, _, _ in }
            }
            t.resume()
            self.keepAlive = t
        }
    }

    // MARK: - Reading: RTSP replies and '$' interleaved RTP packets

    private func receive() {
        conn?.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { [weak self] data, _, done, err in
            guard let self, !self.closed else { return }
            if let data, !data.isEmpty { self.buf.append(data); self.parse() }
            if let err { return self.close("Lost the camera: \(err.localizedDescription)") }
            if done { return self.close("The camera closed the connection.") }
            self.receive()
        }
    }

    private func parse() {
        while !buf.isEmpty {
            let b = buf.startIndex
            if buf[b] == 0x24 {   // '$' channel length(2) packet
                guard buf.count >= 4 else { return }
                let ch = buf[b + 1], len = Int(buf[b + 2]) << 8 | Int(buf[b + 3])
                guard buf.count >= 4 + len else { return }
                let pkt = buf.subdata(in: (b + 4)..<(b + 4 + len))
                buf.removeSubrange(b..<(b + 4 + len))
                if ch == 0 { rtp(pkt) }
                continue
            }
            // an RTSP reply: headers, then Content-Length bytes
            guard let end = buf.range(of: Data("\r\n\r\n".utf8)) else {
                if buf.count > 64 * 1024 { buf.removeAll() }
                return
            }
            let head = String(decoding: buf[b..<end.lowerBound], as: UTF8.self)
            var headers: [String: String] = [:]
            var code = 0
            for (i, line) in head.components(separatedBy: "\r\n").enumerated() {
                if i == 0 { code = Int(line.split(separator: " ").dropFirst().first ?? "") ?? 0; continue }
                if let c = line.firstIndex(of: ":") {
                    headers[line[..<c].lowercased()] = line[line.index(after: c)...].trimmingCharacters(in: .whitespaces)
                }
            }
            let bodyLen = Int(headers["content-length"] ?? "0") ?? 0
            guard buf.count >= end.upperBound - b + bodyLen else { return }
            let body = buf.subdata(in: end.upperBound..<(end.upperBound + bodyLen))
            buf.removeSubrange(b..<(end.upperBound + bodyLen))
            if !head.hasPrefix("RTSP/") { continue }   // a request from the camera: ignore
            let p = pending
            pending = nil
            p?(code, headers, body)
        }
    }

    // MARK: - RTP → H.264 access units

    private func rtp(_ p: Data) {
        let a = [UInt8](p)
        guard a.count >= 12, a[0] >> 6 == 2 else { return }
        let padding = a[0] & 0x20 != 0, ext = a[0] & 0x10 != 0, cc = Int(a[0] & 0x0F)
        let marker = a[1] & 0x80 != 0
        let ts = UInt32(a[4]) << 24 | UInt32(a[5]) << 16 | UInt32(a[6]) << 8 | UInt32(a[7])
        var i = 12 + cc * 4
        if ext {
            guard a.count >= i + 4 else { return }
            i += 4 + (Int(a[i + 2]) << 8 | Int(a[i + 3])) * 4
        }
        var end = a.count
        if padding, let last = a.last { end -= Int(last) }
        guard end > i else { return }
        if let t = auTime, t != ts { flush() }
        auTime = ts
        let pl = Array(a[i..<end])
        let type = pl[0] & 0x1F
        switch type {
        case 1...23:
            add(Data(pl))
        case 24:   // STAP-A: several small NALs
            var j = 1
            while j + 2 <= pl.count {
                let n = Int(pl[j]) << 8 | Int(pl[j + 1])
                j += 2
                guard j + n <= pl.count else { break }
                add(Data(pl[j..<(j + n)]))
                j += n
            }
        case 28:   // FU-A: one NAL in pieces
            guard pl.count > 2 else { return }
            let start = pl[1] & 0x80 != 0, stop = pl[1] & 0x40 != 0
            if start { fu = Data([(pl[0] & 0xE0) | (pl[1] & 0x1F)]) }
            guard fu != nil else { return }
            fu!.append(contentsOf: pl[2...])
            if stop, let n = fu { add(n); fu = nil }
        default:
            break
        }
        if marker { flush() }
    }

    private func take(_ nal: Data) {
        guard let t = nal.first.map({ $0 & 0x1F }) else { return }
        if t == 7 { sps = nal } else if t == 8 { pps = nal } else { return }
        if let s = sps, let p = pps { onParameterSets?(s, p) }
    }

    private func add(_ nal: Data) {
        guard let t = nal.first.map({ $0 & 0x1F }) else { return }
        if t == 7 || t == 8 { if nal != (t == 7 ? sps : pps) { take(nal) }; return }
        if t == 9 { return }   // access unit delimiter: not needed in MP4
        auNALs.append(nal)
    }

    private func flush() {
        defer { auNALs = []; fu = nil }
        guard !auNALs.isEmpty, let ts = auTime else { return }
        let key = auNALs.contains { ($0.first ?? 0) & 0x1F == 5 }
        onFrame?(Frame(nals: auNALs, timestamp: ts, keyframe: key))
    }
}
