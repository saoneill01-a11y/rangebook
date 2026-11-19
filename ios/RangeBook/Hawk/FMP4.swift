// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Foundation

/// What an H.264 SPS says about the picture: size, profile, and the codec string for Media Source.
struct H264Info {
    var width = 0, height = 0
    var profile: UInt8 = 0, compat: UInt8 = 0, level: UInt8 = 0
    var chromaFormat = 1, bitDepthLuma = 8, bitDepthChroma = 8

    var codec: String { String(format: "avc1.%02x%02x%02x", profile, compat, level) }
    static let highProfiles: Set<UInt8> = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]

    init?(sps: Data) {
        // drop emulation-prevention bytes (00 00 03 → 00 00)
        var rbsp: [UInt8] = []
        var zeros = 0
        for b in sps.dropFirst() {
            if zeros >= 2 && b == 3 { zeros = 0; continue }
            rbsp.append(b)
            zeros = b == 0 ? zeros + 1 : 0
        }
        guard rbsp.count >= 4 else { return nil }
        var r = Bits(rbsp)
        profile = UInt8(r.u(8)); compat = UInt8(r.u(8)); level = UInt8(r.u(8))
        _ = r.ue()   // seq_parameter_set_id
        if Self.highProfiles.contains(profile) {
            chromaFormat = r.ue()
            if chromaFormat == 3 { _ = r.u(1) }
            bitDepthLuma = r.ue() + 8
            bitDepthChroma = r.ue() + 8
            _ = r.u(1)
            if r.u(1) == 1 {   // scaling matrices
                for i in 0..<(chromaFormat == 3 ? 12 : 8) where r.u(1) == 1 {
                    var last = 8, next = 8
                    for _ in 0..<(i < 6 ? 16 : 64) where next != 0 {
                        next = (last + r.se() + 256) % 256
                        last = next == 0 ? last : next
                    }
                }
            }
        }
        _ = r.ue()   // log2_max_frame_num
        let poc = r.ue()
        if poc == 0 { _ = r.ue() } else if poc == 1 {
            _ = r.u(1); _ = r.se(); _ = r.se()
            for _ in 0..<r.ue() { _ = r.se() }
        }
        _ = r.ue(); _ = r.u(1)
        let wMbs = r.ue() + 1, hMap = r.ue() + 1
        let frameMbsOnly = r.u(1)
        if frameMbsOnly == 0 { _ = r.u(1) }
        _ = r.u(1)
        var cl = 0, cr = 0, ct = 0, cb = 0
        if r.u(1) == 1 { cl = r.ue(); cr = r.ue(); ct = r.ue(); cb = r.ue() }
        let cx = chromaFormat == 0 ? 1 : (chromaFormat == 3 ? 1 : 2)
        let cy = (chromaFormat == 1 ? 2 : 1) * (2 - frameMbsOnly)
        width = wMbs * 16 - (cl + cr) * cx
        height = (2 - frameMbsOnly) * hMap * 16 - (ct + cb) * cy
        guard width > 0, height > 0, !r.overrun else { return nil }
    }

    private struct Bits {
        let a: [UInt8]
        var pos = 0
        var overrun = false
        init(_ a: [UInt8]) { self.a = a }
        mutating func u(_ n: Int) -> Int {
            var v = 0
            for _ in 0..<n {
                let byte = pos >> 3
                if byte >= a.count { overrun = true; return v }
                v = v << 1 | Int((a[byte] >> (7 - UInt8(pos & 7))) & 1)
                pos += 1
            }
            return v
        }
        mutating func ue() -> Int {
            var z = 0
            while u(1) == 0 && !overrun && z < 32 { z += 1 }
            return (1 << z) - 1 + u(z)
        }
        mutating func se() -> Int { let k = ue(); return k & 1 == 1 ? (k + 1) / 2 : -(k / 2) }
    }
}

/// Fragmented MP4 for Media Source: one init segment, then one small fragment per frame (lowest delay).
/// The H.264 is copied as it is, not decoded.
final class FMP4Muxer {
    let info: H264Info
    private let sps: Data, pps: Data
    private var seq: UInt32 = 0
    private var first: UInt32?
    private var lastTS: UInt32?
    private var unwrap: UInt64 = 0     // 32-bit RTP time carried into 64 bits
    private var lastDuration: UInt32 = 3750   // 90000 / 24 fps

    init?(sps: Data, pps: Data) {
        guard let i = H264Info(sps: sps) else { return nil }
        info = i
        self.sps = sps
        self.pps = pps
    }

    // MARK: boxes

    private func box(_ type: String, _ parts: Data...) -> Data {
        var body = Data()
        parts.forEach { body.append($0) }
        var d = Data()
        d.u32(UInt32(8 + body.count))
        d.append(Data(type.utf8))
        d.append(body)
        return d
    }
    private func full(_ type: String, _ version: UInt8, _ flags: UInt32, _ parts: Data...) -> Data {
        var h = Data([version]); h.u24(flags)
        var body = h
        parts.forEach { body.append($0) }
        return box(type, body)
    }
    private static let matrix: Data = {
        var d = Data()
        [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].forEach { d.u32(UInt32($0)) }
        return d
    }()

    func initSegment() -> Data {
        var ftyp = Data("isom".utf8); ftyp.u32(0x200)
        ["isom", "iso6", "avc1", "mp41"].forEach { ftyp.append(Data($0.utf8)) }

        var mvhd = Data(); mvhd.u32(0); mvhd.u32(0); mvhd.u32(1000); mvhd.u32(0)
        mvhd.u32(0x00010000); mvhd.u16(0x0100); mvhd.append(Data(count: 10)); mvhd.append(Self.matrix)
        mvhd.append(Data(count: 24)); mvhd.u32(2)

        var tkhd = Data(); tkhd.u32(0); tkhd.u32(0); tkhd.u32(1); tkhd.u32(0); tkhd.u32(0)
        tkhd.append(Data(count: 8)); tkhd.u16(0); tkhd.u16(0); tkhd.u16(0); tkhd.u16(0)
        tkhd.append(Self.matrix); tkhd.u32(UInt32(info.width) << 16); tkhd.u32(UInt32(info.height) << 16)

        var mdhd = Data(); mdhd.u32(0); mdhd.u32(0); mdhd.u32(90000); mdhd.u32(0); mdhd.u16(0x55C4); mdhd.u16(0)
        var hdlr = Data(); hdlr.u32(0); hdlr.append(Data("vide".utf8)); hdlr.append(Data(count: 12))
        hdlr.append(Data("Hawk\0".utf8))
        var vmhd = Data(); vmhd.u16(0); vmhd.append(Data(count: 6))
        var url = Data(); url.append(full("url ", 0, 1))
        var dref = Data(); dref.u32(1); dref.append(url)

        var avcC = Data([1, info.profile, info.compat, info.level, 0xFF, 0xE1])
        avcC.u16(UInt16(sps.count)); avcC.append(sps)
        avcC.append(1); avcC.u16(UInt16(pps.count)); avcC.append(pps)
        if H264Info.highProfiles.contains(info.profile) {
            avcC.append(contentsOf: [0xFC | UInt8(info.chromaFormat & 3), 0xF8 | UInt8((info.bitDepthLuma - 8) & 7),
                                     0xF8 | UInt8((info.bitDepthChroma - 8) & 7), 0])
        }
        var avc1 = Data(count: 6); avc1.u16(1); avc1.append(Data(count: 16))
        avc1.u16(UInt16(info.width)); avc1.u16(UInt16(info.height))
        avc1.u32(0x00480000); avc1.u32(0x00480000); avc1.u32(0); avc1.u16(1)
        avc1.append(Data(count: 32)); avc1.u16(0x0018); avc1.u16(0xFFFF)
        avc1.append(box("avcC", avcC))
        var stsd = Data(); stsd.u32(1); stsd.append(box("avc1", avc1))
        var zero = Data(); zero.u32(0)
        var stsz = Data(); stsz.u32(0); stsz.u32(0)
        var trex = Data(); trex.u32(1); trex.u32(1); trex.u32(0); trex.u32(0); trex.u32(0)

        let stbl = box("stbl", full("stsd", 0, 0, stsd), full("stts", 0, 0, zero), full("stsc", 0, 0, zero),
                       full("stsz", 0, 0, stsz), full("stco", 0, 0, zero))
        let minf = box("minf", full("vmhd", 0, 1, vmhd), box("dinf", full("dref", 0, 0, dref)), stbl)
        let mdia = box("mdia", full("mdhd", 0, 0, mdhd), full("hdlr", 0, 0, hdlr), minf)
        let trak = box("trak", full("tkhd", 0, 3, tkhd), mdia)
        let moov = box("moov", full("mvhd", 0, 0, mvhd), trak, box("mvex", full("trex", 0, 0, trex)))
        return box("ftyp", ftyp) + moov
    }

    /// One frame as moof + mdat.
    func fragment(_ f: RTSPClient.Frame) -> Data {
        // decode time from the RTP clock, carried past the 32-bit wrap
        if let last = lastTS {
            let delta = f.timestamp &- last
            if delta > 0 && delta < 90000 { lastDuration = delta }
            unwrap &+= UInt64(delta)
        } else {
            first = f.timestamp
        }
        lastTS = f.timestamp
        seq += 1

        var mdat = Data()
        for n in f.nals { mdat.u32(UInt32(n.count)); mdat.append(n) }

        func moof(_ offset: UInt32) -> Data {
            var mfhd = Data(); mfhd.u32(seq)
            var tfhd = Data(); tfhd.u32(1)
            var tfdt = Data(); tfdt.u64(unwrap)
            var trun = Data(); trun.u32(1); trun.u32(offset)
            trun.u32(lastDuration); trun.u32(UInt32(mdat.count)); trun.u32(f.keyframe ? 0x02000000 : 0x01010000)
            return box("moof", full("mfhd", 0, 0, mfhd),
                       box("traf", full("tfhd", 0, 0x020000, tfhd), full("tfdt", 1, 0, tfdt), full("trun", 0, 0x000701, trun)))
        }
        let size = moof(0).count
        return moof(UInt32(size + 8)) + box("mdat", mdat)
    }
}

private extension Data {
    mutating func u16(_ v: UInt16) { append(contentsOf: [UInt8(v >> 8), UInt8(v & 0xFF)]) }
    mutating func u24(_ v: UInt32) { append(contentsOf: [UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF)]) }
    mutating func u32(_ v: UInt32) { append(contentsOf: [UInt8(v >> 24), UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF)]) }
    mutating func u64(_ v: UInt64) { u32(UInt32(v >> 32)); u32(UInt32(v & 0xFFFF_FFFF)) }
}
