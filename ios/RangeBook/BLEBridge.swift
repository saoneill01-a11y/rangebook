// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import CoreBluetooth
import UIKit
import WebKit

/// The app side of Web Bluetooth (see BluetoothShim.js): does each Bluetooth call the page makes with
/// CoreBluetooth and sends incoming values and dropped links back to the page.
/// Everything runs on the main queue.
final class BLEBridge: NSObject, WKScriptMessageHandlerWithReply, CBCentralManagerDelegate, CBPeripheralDelegate {
    typealias Reply = (Any?, String?) -> Void

    weak var webView: WKWebView?
    weak var presenter: UIViewController?

    private var central: CBCentralManager?
    private var stateWaiters: [() -> Void] = []
    private var known: [UUID: CBPeripheral] = [:]

    // device picker
    private var picker: DevicePickerController?
    private var pickFilters: [[String: Any]] = []
    private var pickAll = false
    private var pickReply: Reply?

    // operations waiting for CoreBluetooth
    private var connectReplies: [UUID: [Reply]] = [:]
    private var servicesLeft: [UUID: Int] = [:]
    private var reads: [ObjectIdentifier: [Reply]] = [:]
    private var writes: [ObjectIdentifier: [Reply]] = [:]
    private var notifies: [ObjectIdentifier: [Reply]] = [:]
    private var waitingToSend: [UUID: [() -> Void]] = [:]

    // MARK: - Messages from the page

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping Reply) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
              let op = body["op"] as? String else {
            return fail(reply, "SecurityError", "Bluetooth is only available to Range Book.")
        }
        switch op {
        case "available":
            reply(central.map { $0.state == .poweredOn } ?? true, nil)
        case "request":
            withCentral(reply) { [weak self] c in self?.request(c, body, reply) }
        case "connect":
            withCentral(reply) { [weak self] c in self?.connect(c, body, reply) }
        case "disconnect":
            if let p = peripheral(body) { central?.cancelPeripheralConnection(p) }
            reply(true, nil)
        case "read":
            read(body, reply)
        case "write":
            write(body, reply)
        case "notify":
            notify(body, reply)
        default:
            fail(reply, "NotSupportedError", "Unknown Bluetooth call \(op).")
        }
    }

    private func fail(_ reply: Reply, _ name: String, _ message: String) {
        reply(nil, "\(name): \(message)")
    }

    /// Makes sure Bluetooth is on and allowed, then runs `then`. The iPhone asks for permission the first time.
    private func withCentral(_ reply: @escaping Reply, then: @escaping (CBCentralManager) -> Void) {
        if central == nil { central = CBCentralManager(delegate: self, queue: nil) }
        guard let c = central else { return }
        switch c.state {
        case .poweredOn:
            then(c)
        case .unknown, .resetting:
            stateWaiters.append { [weak self] in self?.withCentral(reply, then: then) }
        case .unauthorized:
            fail(reply, "NotAllowedError",
                 "Range Book isn't allowed to use Bluetooth. Turn it on in the Settings app › Apps › Range Book › Bluetooth.")
        case .poweredOff:
            fail(reply, "NotAllowedError", "Bluetooth is turned off. Turn it on in Control Center or the Settings app.")
        default:
            fail(reply, "NotSupportedError", "This device doesn't support Bluetooth.")
        }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .unknown || central.state == .resetting { return }
        let waiting = stateWaiters
        stateWaiters = []
        waiting.forEach { $0() }
    }

    /// Clears everything when the page reloads or goes to another address: the old page's devices are gone.
    func reset() {
        if let picker { picker.dismiss(animated: false); finishPicking(nil) }
        for p in known.values where p.state != .disconnected { central?.cancelPeripheralConnection(p) }
        known.removeAll()
    }

    // MARK: - Choosing a device

    private func request(_ c: CBCentralManager, _ body: [String: Any], _ reply: @escaping Reply) {
        guard pickReply == nil else { return fail(reply, "InvalidStateError", "A device chooser is already open.") }
        guard let presenter else { return fail(reply, "InvalidStateError", "Range Book isn't on screen.") }
        pickFilters = body["filters"] as? [[String: Any]] ?? []
        pickAll = body["acceptAll"] as? Bool ?? false
        pickReply = reply

        let list = DevicePickerController()
        list.onPick = { [weak self] id in self?.finishPicking(id) }
        list.onCancel = { [weak self] in self?.finishPicking(nil) }
        picker = list
        let nav = UINavigationController(rootViewController: list)
        if let sheet = nav.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
        }
        nav.presentationController?.delegate = list
        var top = presenter
        while let shown = top.presentedViewController { top = shown }
        top.present(nav, animated: true)

        // Peripherals already connected to this iPhone (by another app) don't advertise: list those too.
        let wanted = Set(pickFilters.flatMap { ($0["services"] as? [String] ?? []).map { CBUUID(string: $0) } })
        if !wanted.isEmpty {
            for p in c.retrieveConnectedPeripherals(withServices: Array(wanted)) {
                let name = p.name ?? ""
                if matches(name: name, services: [], connected: true) {
                    known[p.identifier] = p
                    list.add(id: p.identifier, name: name, rssi: nil)
                }
            }
        }
        c.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
    }

    private func finishPicking(_ id: UUID?) {
        central?.stopScan()
        let reply = pickReply, shownName = id.flatMap { picker?.name(for: $0) }
        pickReply = nil
        picker = nil
        guard let reply else { return }
        if let id, let p = known[id] {
            reply(["id": id.uuidString, "name": shownName ?? p.name ?? ""], nil)
        } else {
            fail(reply, "NotFoundError", "User cancelled the requestDevice() chooser.")
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover p: CBPeripheral,
                        advertisementData ad: [String: Any], rssi: NSNumber) {
        guard let picker else { return }
        let name = (ad[CBAdvertisementDataLocalNameKey] as? String) ?? p.name ?? ""
        let services = ((ad[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? [])
            + ((ad[CBAdvertisementDataOverflowServiceUUIDsKey] as? [CBUUID]) ?? [])
        guard matches(name: name, services: services, connected: false) else { return }
        known[p.identifier] = p
        let r = rssi.intValue
        picker.add(id: p.identifier, name: name, rssi: r == 127 ? nil : r)
    }

    /// Does this device pass any of the page's filters (name, name prefix, services)?
    private func matches(name: String, services: [CBUUID], connected: Bool) -> Bool {
        if pickAll { return !name.isEmpty }
        return pickFilters.contains { f in
            if let n = f["name"] as? String, n != name { return false }
            if let pre = f["namePrefix"] as? String, !name.hasPrefix(pre) { return false }
            if let want = f["services"] as? [String], !want.isEmpty, !connected {
                let have = Set(services)
                if !want.allSatisfy({ have.contains(CBUUID(string: $0)) }) { return false }
            }
            return f["name"] != nil || f["namePrefix"] != nil || f["services"] != nil
        }
    }

    // MARK: - Connecting

    private func peripheral(_ body: [String: Any]) -> CBPeripheral? {
        guard let s = body["id"] as? String, let id = UUID(uuidString: s) else { return nil }
        return known[id]
    }

    private func connect(_ c: CBCentralManager, _ body: [String: Any], _ reply: @escaping Reply) {
        guard let p = peripheral(body) else {
            return fail(reply, "NotFoundError", "That Bluetooth device isn't known any more. Choose it again.")
        }
        let id = p.identifier
        if p.state == .connected, servicesLeft[id] == nil, p.services != nil {
            return reply(tree(p), nil)
        }
        let first = connectReplies[id] == nil
        connectReplies[id, default: []].append(reply)
        guard first else { return }
        p.delegate = self
        if p.state == .connected { p.discoverServices(nil) } else { c.connect(p) }
        // CoreBluetooth waits forever for a device that's off; the page expects an answer and retries itself.
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self, self.connectReplies[id] != nil else { return }
            self.central?.cancelPeripheralConnection(p)
            self.finishConnect(id, error: "Connection attempt failed.")
        }
    }

    private func finishConnect(_ id: UUID, error: String?) {
        guard let replies = connectReplies.removeValue(forKey: id) else { return }
        servicesLeft[id] = nil
        if let error {
            replies.forEach { fail($0, "NetworkError", error) }
        } else if let p = known[id] {
            let t = tree(p)
            replies.forEach { $0(t, nil) }
        }
    }

    /// Everything on the device, so the page can look up services and characteristics without asking again.
    private func tree(_ p: CBPeripheral) -> [String: Any] {
        let services: [[String: Any]] = (p.services ?? []).map { s in
            let chars: [[String: Any]] = (s.characteristics ?? []).map { ch in
                let pr = ch.properties
                return ["uuid": ch.uuid.uuidString, "props": [
                    "broadcast": pr.contains(.broadcast), "read": pr.contains(.read),
                    "writeWithoutResponse": pr.contains(.writeWithoutResponse), "write": pr.contains(.write),
                    "notify": pr.contains(.notify), "indicate": pr.contains(.indicate),
                    "authenticatedSignedWrites": pr.contains(.authenticatedSignedWrites),
                ]]
            }
            return ["uuid": s.uuid.uuidString, "chars": chars]
        }
        return ["services": services]
    }

    func centralManager(_ central: CBCentralManager, didConnect p: CBPeripheral) {
        p.delegate = self
        p.discoverServices(nil)
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        finishConnect(p.identifier, error: error?.localizedDescription ?? "Connection attempt failed.")
    }

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        guard connectReplies[p.identifier] != nil else { return }
        if let error { return finishConnect(p.identifier, error: error.localizedDescription) }
        let services = p.services ?? []
        if services.isEmpty { return finishConnect(p.identifier, error: nil) }
        servicesLeft[p.identifier] = services.count
        services.forEach { p.discoverCharacteristics(nil, for: $0) }
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard let left = servicesLeft[p.identifier] else { return }
        if left <= 1 { finishConnect(p.identifier, error: nil) } else { servicesLeft[p.identifier] = left - 1 }
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral p: CBPeripheral,
                        timestamp: CFAbsoluteTime, isReconnecting: Bool, error: Error?) {
        let id = p.identifier
        finishConnect(id, error: "The device disconnected while connecting.")
        for s in p.services ?? [] {
            for ch in s.characteristics ?? [] {
                let k = ObjectIdentifier(ch)
                for table in [\BLEBridge.reads, \BLEBridge.writes, \BLEBridge.notifies] {
                    self[keyPath: table].removeValue(forKey: k)?.forEach {
                        fail($0, "NetworkError", "GATT Server is disconnected.")
                    }
                }
            }
        }
        waitingToSend[id] = nil
        send(["type": "disconnected", "id": id.uuidString])
    }

    // MARK: - Reading, writing, notifications

    private func characteristic(_ body: [String: Any], _ reply: Reply) -> (CBPeripheral, CBCharacteristic)? {
        guard let p = peripheral(body), p.state == .connected else {
            fail(reply, "NetworkError", "GATT Server is disconnected.")
            return nil
        }
        let svc = body["svc"] as? String ?? "", chr = body["ch"] as? String ?? ""
        guard let s = p.services?.first(where: { $0.uuid.uuidString == svc }),
              let ch = s.characteristics?.first(where: { $0.uuid.uuidString == chr }) else {
            fail(reply, "InvalidStateError", "That characteristic is no longer available.")
            return nil
        }
        return (p, ch)
    }

    private func read(_ body: [String: Any], _ reply: @escaping Reply) {
        guard let (p, ch) = characteristic(body, reply) else { return }
        guard ch.properties.contains(.read) else { return fail(reply, "NotSupportedError", "This characteristic can't be read.") }
        reads[ObjectIdentifier(ch), default: []].append(reply)
        p.readValue(for: ch)
    }

    private func write(_ body: [String: Any], _ reply: @escaping Reply) {
        guard let (p, ch) = characteristic(body, reply) else { return }
        let data = Data((body["value"] as? [NSNumber] ?? []).map { $0.uint8Value })
        let pr = ch.properties
        let type: CBCharacteristicWriteType
        switch body["mode"] as? String {
        case "response":
            guard pr.contains(.write) else { return fail(reply, "NotSupportedError", "This characteristic doesn't take writes with a response.") }
            type = .withResponse
        case "noresponse":
            guard pr.contains(.writeWithoutResponse) else { return fail(reply, "NotSupportedError", "This characteristic doesn't take writes without a response.") }
            type = .withoutResponse
        default:
            if pr.contains(.write) { type = .withResponse }
            else if pr.contains(.writeWithoutResponse) { type = .withoutResponse }
            else { return fail(reply, "NotSupportedError", "This characteristic can't be written.") }
        }
        if type == .withResponse {
            writes[ObjectIdentifier(ch), default: []].append(reply)
            p.writeValue(data, for: ch, type: .withResponse)
            return
        }
        let go = { p.writeValue(data, for: ch, type: .withoutResponse); reply(true, nil) }
        if p.canSendWriteWithoutResponse && waitingToSend[p.identifier] == nil { go() }
        else { waitingToSend[p.identifier, default: []].append(go) }
    }

    func peripheralIsReady(toSendWriteWithoutResponse p: CBPeripheral) {
        while p.canSendWriteWithoutResponse, var q = waitingToSend[p.identifier], !q.isEmpty {
            let next = q.removeFirst()
            waitingToSend[p.identifier] = q.isEmpty ? nil : q
            next()
        }
    }

    private func notify(_ body: [String: Any], _ reply: @escaping Reply) {
        guard let (p, ch) = characteristic(body, reply) else { return }
        let on = body["on"] as? Bool ?? true
        guard ch.properties.contains(.notify) || ch.properties.contains(.indicate) else {
            return fail(reply, "NotSupportedError", "This characteristic doesn't send notifications.")
        }
        if ch.isNotifying == on { return reply(true, nil) }
        notifies[ObjectIdentifier(ch), default: []].append(reply)
        p.setNotifyValue(on, for: ch)
    }

    private func pop(_ table: ReferenceWritableKeyPath<BLEBridge, [ObjectIdentifier: [Reply]]>,
                     _ ch: CBCharacteristic) -> Reply? {
        let k = ObjectIdentifier(ch)
        guard var q = self[keyPath: table][k], !q.isEmpty else { return nil }
        let r = q.removeFirst()
        self[keyPath: table][k] = q.isEmpty ? nil : q
        return r
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor ch: CBCharacteristic, error: Error?) {
        let bytes = [UInt8](ch.value ?? Data()).map { Int($0) }
        if let r = pop(\.reads, ch) {   // the answer to readValue()
            if let error { fail(r, "NetworkError", error.localizedDescription) } else { r(bytes, nil) }
            return
        }
        guard error == nil, let s = ch.service else { return }
        send(["type": "value", "id": p.identifier.uuidString, "svc": s.uuid.uuidString,
              "ch": ch.uuid.uuidString, "value": bytes])
    }

    func peripheral(_ p: CBPeripheral, didWriteValueFor ch: CBCharacteristic, error: Error?) {
        guard let r = pop(\.writes, ch) else { return }
        if let error { fail(r, "NetworkError", error.localizedDescription) } else { r(true, nil) }
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor ch: CBCharacteristic, error: Error?) {
        guard let r = pop(\.notifies, ch) else { return }
        if let error { fail(r, "NetworkError", error.localizedDescription) } else { r(true, nil) }
    }

    // MARK: - To the page

    private func send(_ event: [String: Any]) {
        webView?.callAsyncJavaScript("window.__rbBLE && window.__rbBLE.ev(e)", arguments: ["e": event],
                                     in: nil, in: .page, completionHandler: nil)
    }
}

/// "Choose your chronograph": the devices found so far, updated as they're heard.
final class DevicePickerController: UITableViewController, UIAdaptivePresentationControllerDelegate {
    var onPick: ((UUID) -> Void)?
    var onCancel: (() -> Void)?
    private var items: [(id: UUID, name: String, rssi: Int?)] = []
    private var done = false

    func name(for id: UUID) -> String? { items.first { $0.id == id }?.name }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Choose your chronograph"
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.close(nil)
        })
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "c")
        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.startAnimating()
        let label = UILabel()
        label.text = "Searching… Make sure your chronograph is switched on and nearby."
        label.numberOfLines = 0
        label.font = .preferredFont(forTextStyle: .footnote)
        label.textColor = .secondaryLabel
        label.adjustsFontForContentSizeCategory = true
        let footer = UIStackView(arrangedSubviews: [spinner, label])
        footer.spacing = 10
        footer.alignment = .center
        footer.isLayoutMarginsRelativeArrangement = true
        footer.directionalLayoutMargins = .init(top: 16, leading: 20, bottom: 16, trailing: 20)
        footer.frame.size.height = 72
        tableView.tableFooterView = footer
    }

    func add(id: UUID, name: String, rssi: Int?) {
        if let i = items.firstIndex(where: { $0.id == id }) {
            let changed = items[i].name != name || (items[i].rssi.map { abs($0 - (rssi ?? $0)) >= 6 } ?? false)
            items[i] = (id, name.isEmpty ? items[i].name : name, rssi ?? items[i].rssi)
            if changed && isViewLoaded { tableView.reloadRows(at: [IndexPath(row: i, section: 0)], with: .none) }
        } else {
            items.append((id, name, rssi))
            if isViewLoaded { tableView.insertRows(at: [IndexPath(row: items.count - 1, section: 0)], with: .automatic) }
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { items.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "c", for: indexPath)
        let it = items[indexPath.row]
        var cfg = UIListContentConfiguration.subtitleCell()
        cfg.text = it.name.isEmpty ? "Unnamed device" : it.name
        if let r = it.rssi {
            cfg.secondaryText = r > -60 ? "Strong signal" : r > -80 ? "Good signal" : "Weak signal"
        } else {
            cfg.secondaryText = "Connected"
        }
        cfg.secondaryTextProperties.color = .secondaryLabel
        cfg.image = UIImage(systemName: "dot.radiowaves.left.and.right")
        cell.contentConfiguration = cfg
        cell.accessoryType = .none
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        close(items[indexPath.row].id)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if !done { done = true; onCancel?() }
    }

    private func close(_ id: UUID?) {
        guard !done else { return }
        done = true
        dismiss(animated: true)
        if let id { onPick?(id) } else { onCancel?() }
    }
}
