// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import Foundation

/// Remembers which Range Book server this phone uses.
enum ServerStore {
    private static let key = "serverURL"
    private static let resetKey = "changeServer"   // switch in Settings.bundle

    static var url: URL? {
        get { UserDefaults.standard.string(forKey: key).flatMap(URL.init(string:)) }
        set { UserDefaults.standard.set(newValue?.absoluteString, forKey: key) }
    }

    /// If the "Change server" switch is on in the Settings app, forget the server and turn the switch off.
    @discardableResult
    static func applySettingsReset() -> Bool {
        let d = UserDefaults.standard
        guard d.bool(forKey: resetKey) else { return false }
        d.set(false, forKey: resetKey)
        return true
    }

    /// Turns what the person typed into a server address: adds https:// when missing, drops a trailing slash.
    static func normalize(_ typed: String) -> URL? {
        var s = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.lowercased().hasPrefix("http://") && !s.lowercased().hasPrefix("https://") { s = "https://" + s }
        while s.hasSuffix("/") { s.removeLast() }
        guard let u = URL(string: s), let host = u.host, !host.isEmpty else { return nil }
        return u
    }

    struct Check: Decodable { let version: String? }

    /// Asks the server for /api/public/config to make sure it really is Range Book.
    static func check(_ base: URL) async throws -> String {
        var req = URLRequest(url: base.appendingPathComponent("api/public/config"))
        req.timeoutInterval = 12
        req.cachePolicy = .reloadIgnoringLocalCacheData
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200,
              let c = try? JSONDecoder().decode(Check.self, from: data), let v = c.version else {
            throw URLError(.badServerResponse)
        }
        return v
    }
}
