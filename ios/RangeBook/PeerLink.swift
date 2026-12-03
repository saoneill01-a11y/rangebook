// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import CryptoKit
import Foundation
import MultipeerConnectivity
import UIKit
import WebKit

/// A direct link between this app and the Range Book app on another iPhone or iPad close by (see PeerLink.js), so a
/// phone on the scope can be the camera for an iPad with no signal at all: Apple's peer-to-peer Wi-Fi and Bluetooth,
/// no router and no internet needed, and it works while the iPad is joined to a Longshot camera's Wi-Fi.
/// Only devices signed in to the same account on the same Range Book server link up (an account tag, below), and
/// everything is encrypted. This side only carries text messages between the two pages; PeerLink.js does the rest.
final class PeerLink: NSObject, WKScriptMessageHandlerWithReply, MCSessionDelegate,
                      MCNearbyServiceAdvertiserDelegate, MCNearbyServiceBrowserDelegate {
    weak var webView: WKWebView?

    private static let service = "rangebook"            // Info.plist NSBonjourServices: _rangebook._tcp, _rangebook._udp
    private static let peerKey = "peerLinkPeerID"
    /// a random id for this install: the device with the lower one sends the invitation, so the two don't cross
    private static let token: String = {
        if let t = UserDefaults.standard.string(forKey: "peerLinkToken") { return t }
        let t = UUID().uuidString
        UserDefaults.standard.set(t, forKey: "peerLinkToken")
        return t
    }()

    private var me: MCPeerID?
    private var session: MCSession?
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?
    private var tag: String?
    private var name = "device"
    private var seen: [MCPeerID: String] = [:]          // peers of this account → their token
    private var names: [MCPeerID: String] = [:]
    private var connected = Set<MCPeerID>()

    override init() {
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(foreground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(background),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    // MARK: - The page

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
              let op = body["op"] as? String else { return reply(nil, "Bad request") }
        switch op {
        case "start":
            guard let acct = body["acct"] as? String, !acct.isEmpty else { return reply(nil, "Not signed in") }
            let t = SHA256.hash(data: Data(("rangebook|" + acct).utf8)).map { String(format: "%02x", $0) }.joined().prefix(16)
            name = String((body["name"] as? String ?? "device").prefix(20))
            start(tag: String(t))
            reply(connectedList(), nil)
        case "stop":
            stop()
            reply(true, nil)
        case "send":
            guard let to = body["to"] as? String, let text = body["data"] as? String,
                  let s = session, let p = connected.first(where: { seen[$0] == to }) else { return reply(nil, "Not linked") }
            do { try s.send(Data(text.utf8), toPeers: [p], with: .reliable); reply(true, nil) }
            catch { reply(nil, error.localizedDescription) }
        case "peers":
            reply(connectedList(), nil)
        case "log":
            HawkBridge.log("peer " + (body["text"] as? String ?? ""))
            reply(true, nil)
        default:
            reply(nil, "Unknown link call \(op)")
        }
    }

    private func connectedList() -> [[String: String]] {
        connected.compactMap { p in seen[p].map { ["t": $0, "n": names[p] ?? p.displayName] } }
    }

    /// The page went away (reload, another page): drop the link; the new page starts it again if it needs it.
    func reset() { stop() }

    // MARK: - Finding the other device

    private func peerID() -> MCPeerID {
        if let me { return me }
        // the same peer id every time (Apple's advice): a new one each launch leaves old ones showing on the other device
        if let d = UserDefaults.standard.data(forKey: Self.peerKey),
           let p = try? NSKeyedUnarchiver.unarchivedObject(ofClass: MCPeerID.self, from: d) {
            me = p
            return p
        }
        let p = MCPeerID(displayName: "Range Book " + String(Self.token.prefix(6)))
        if let d = try? NSKeyedArchiver.archivedData(withRootObject: p, requiringSecureCoding: true) {
            UserDefaults.standard.set(d, forKey: Self.peerKey)
        }
        me = p
        return p
    }

    private func start(tag t: String) {
        if tag == t, session != nil { return }
        stop()
        tag = t
        let p = peerID()
        let s = MCSession(peer: p, securityIdentity: nil, encryptionPreference: .required)
        s.delegate = self
        session = s
        look()
        HawkBridge.log("peer link on (\(name))")
    }

    /// advertise and browse (again after coming back to the screen: iOS stops both in the background)
    private func look() {
        guard let tag, let me else { return }
        advertiser?.stopAdvertisingPeer()
        browser?.stopBrowsingForPeers()
        let a = MCNearbyServiceAdvertiser(peer: me, discoveryInfo: ["a": tag, "t": Self.token, "n": name], serviceType: Self.service)
        a.delegate = self
        a.startAdvertisingPeer()
        advertiser = a
        let b = MCNearbyServiceBrowser(peer: me, serviceType: Self.service)
        b.delegate = self
        b.startBrowsingForPeers()
        browser = b
    }

    private func stop() {
        advertiser?.stopAdvertisingPeer(); advertiser = nil
        browser?.stopBrowsingForPeers(); browser = nil
        session?.disconnect(); session = nil
        let had = !connected.isEmpty
        connected.removeAll(); seen.removeAll(); names.removeAll()
        tag = nil
        if had { awake() }
    }

    @objc private func foreground() { if session != nil { look() } }
    @objc private func background() {
        advertiser?.stopAdvertisingPeer()
        browser?.stopBrowsingForPeers()
    }

    private func invite(_ p: MCPeerID) {
        guard let s = session, let tag, let b = browser, !connected.contains(p),
              let theirs = seen[p], Self.token < theirs else { return }
        let ctx = try? JSONSerialization.data(withJSONObject: ["a": tag, "t": Self.token, "n": name])
        b.invitePeer(p, to: s, withContext: ctx, timeout: 12)
    }

    func browser(_ browser: MCNearbyServiceBrowser, foundPeer p: MCPeerID, withDiscoveryInfo info: [String: String]?) {
        DispatchQueue.main.async { [weak self] in
            guard let self, browser === self.browser, let info, info["a"] == self.tag, let t = info["t"] else { return }
            self.seen[p] = t
            self.names[p] = info["n"]
            HawkBridge.log("peer found \(info["n"] ?? "?")")
            self.invite(p)
        }
    }

    func browser(_ browser: MCNearbyServiceBrowser, lostPeer p: MCPeerID) {
        // gone out of range: stop inviting it (it's invited again when it's found again)
        DispatchQueue.main.async { [weak self] in
            guard let self, browser === self.browser, !self.connected.contains(p) else { return }
            self.seen.removeValue(forKey: p)
        }
    }

    func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
        HawkBridge.log("peer browse failed: \(error.localizedDescription)")
    }

    func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didReceiveInvitationFromPeer p: MCPeerID,
                    withContext context: Data?, invitationHandler: @escaping (Bool, MCSession?) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let s = self.session, let context,
                  let c = try? JSONSerialization.jsonObject(with: context) as? [String: String],
                  c["a"] == self.tag, let t = c["t"] else { return invitationHandler(false, nil) }
            self.seen[p] = t
            self.names[p] = c["n"]
            invitationHandler(true, s)
        }
    }

    func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
        HawkBridge.log("peer advertise failed: \(error.localizedDescription)")
    }

    // MARK: - The link

    func session(_ session: MCSession, peer p: MCPeerID, didChange state: MCSessionState) {
        DispatchQueue.main.async { [weak self] in
            guard let self, session === self.session, let t = self.seen[p] else { return }
            switch state {
            case .connected:
                self.connected.insert(p)
                HawkBridge.log("peer linked \(self.names[p] ?? "?")")
                self.call("up", [t, self.names[p] ?? "device"])
            case .notConnected:
                guard self.connected.remove(p) != nil else {
                    // an invitation that didn't go through: try again while it's still around
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.invite(p) }
                    return
                }
                HawkBridge.log("peer lost \(self.names[p] ?? "?")")
                self.call("down", [t])
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.invite(p) }
            default:
                break
            }
            self.awake()
        }
    }

    /// Keep the screens on while two devices are linked (the phone on the scope must not lock and drop the link).
    private func awake() {
        UIApplication.shared.isIdleTimerDisabled = !connected.isEmpty
    }

    func session(_ session: MCSession, didReceive data: Data, fromPeer p: MCPeerID) {
        let text = String(decoding: data, as: UTF8.self)
        DispatchQueue.main.async { [weak self] in
            guard let self, session === self.session, let t = self.seen[p] else { return }
            self.call("msg", [t, text])
        }
    }

    func session(_ session: MCSession, didReceive stream: InputStream, withName streamName: String, fromPeer peerID: MCPeerID) {}
    func session(_ session: MCSession, didStartReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, with progress: Progress) {}
    func session(_ session: MCSession, didFinishReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, at localURL: URL?, withError error: Error?) {}
    func session(_ session: MCSession, didReceiveCertificate certificate: [Any]?, fromPeer peerID: MCPeerID,
                 certificateHandler: @escaping (Bool) -> Void) { certificateHandler(true) }

    private func call(_ fn: String, _ args: [Any]) {
        webView?.callAsyncJavaScript("window.__rbPeer && window.__rbPeer.\(fn)(a)", arguments: ["a": args],
                                     in: nil, in: .page, completionHandler: nil)
    }
}
