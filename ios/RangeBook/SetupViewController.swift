// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import UIKit

/// First-run screen: Range Book Online (app.rangebook.org), or the address of your own Range Book server.
final class SetupViewController: UIViewController, UITextFieldDelegate {
    var onConnected: ((URL) -> Void)?

    private let prefill: String?
    private let field = UITextField()
    private let button = UIButton(type: .system)
    private let onlineButton = UIButton(type: .system)
    static let online = URL(string: "https://app.rangebook.org")!
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let errorLabel = UILabel()
    private var task: Task<Void, Never>?

    init(prefill: String?) {
        self.prefill = prefill
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let icon = UIImageView(image: UIImage(named: "SetupIcon"))
        icon.contentMode = .scaleAspectFit
        icon.layer.cornerRadius = 18
        icon.clipsToBounds = true
        icon.widthAnchor.constraint(equalToConstant: 84).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 84).isActive = true

        let title = label("Range Book", font: .preferredFont(forTextStyle: .largeTitle), weight: .bold)
        let intro = label("Use Range Book Online, or connect to your own Range Book server.",
                          font: .preferredFont(forTextStyle: .body))
        intro.textColor = .secondaryLabel

        // Range Book Online: the hosted Range Book, nothing to set up
        var oc = UIButton.Configuration.filled()
        oc.title = "Range Book Online"
        oc.subtitle = "Sign in or create an account"
        oc.titleAlignment = .center
        oc.baseBackgroundColor = UIColor(red: 0x0e / 255, green: 0x5a / 255, blue: 0x61 / 255, alpha: 1)
        oc.cornerStyle = .large
        oc.buttonSize = .large
        onlineButton.configuration = oc
        onlineButton.accessibilityHint = "Opens app.rangebook.org"
        onlineButton.addTarget(self, action: #selector(connectOnline), for: .touchUpInside)

        let or = label("Or use your own server", font: .preferredFont(forTextStyle: .headline))

        field.placeholder = "rangebook.example.com"
        field.borderStyle = .roundedRect
        field.keyboardType = .URL
        field.textContentType = .URL
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.returnKeyType = .go
        field.clearButtonMode = .whileEditing
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.delegate = self
        field.text = prefill?.contains(Self.online.host!) == true ? nil : prefill   // the online one has its own button
        field.accessibilityLabel = "Server address"
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true

        var cfg = UIButton.Configuration.gray()
        cfg.title = "Connect"
        cfg.cornerStyle = .large
        cfg.buttonSize = .large
        button.configuration = cfg
        button.addTarget(self, action: #selector(connectTyped), for: .touchUpInside)

        errorLabel.numberOfLines = 0
        errorLabel.textColor = .systemRed
        errorLabel.font = .preferredFont(forTextStyle: .footnote)
        errorLabel.adjustsFontForContentSizeCategory = true
        errorLabel.isHidden = true

        spinner.hidesWhenStopped = true

        let note = label("Range Book Online is run for you: nothing to set up. "
                         + "Range Book is also free software you can run on your own computer or server; "
                         + "type its address above, the same one you open in Safari.",
                         font: .preferredFont(forTextStyle: .footnote))
        note.textColor = .secondaryLabel

        let iconWrap = UIStackView(arrangedSubviews: [icon, UIView()])
        let stack = UIStackView(arrangedSubviews: [iconWrap, title, intro, onlineButton, or, field, button, spinner, errorLabel, note])
        stack.axis = .vertical
        stack.spacing = 16
        stack.alignment = .fill
        stack.setCustomSpacing(8, after: title)
        stack.setCustomSpacing(32, after: onlineButton)
        stack.setCustomSpacing(8, after: or)
        stack.setCustomSpacing(28, after: errorLabel)

        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        scroll.addSubview(stack)
        let g = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            stack.topAnchor.constraint(equalTo: g.topAnchor, constant: 48),
            stack.bottomAnchor.constraint(equalTo: g.bottomAnchor, constant: -24),
            // full width on a phone, a centred 520-point column on an iPad
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: view.layoutMarginsGuide.leadingAnchor, constant: 8),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: view.layoutMarginsGuide.trailingAnchor, constant: -8),
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 520),
            { let c = stack.widthAnchor.constraint(equalToConstant: 520); c.priority = .defaultHigh; return c }(),
        ])
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool { connectTyped(); return true }

    @objc private func connectOnline() { connect(to: Self.online) }

    @objc private func connectTyped() {
        guard let url = ServerStore.normalize(field.text ?? "") else {
            show(error: "Type your server's address, for example rangebook.example.com.")
            return
        }
        connect(to: url)
    }

    private func connect(to url: URL) {
        guard task == nil else { return }
        field.resignFirstResponder()
        errorLabel.isHidden = true
        button.isEnabled = false
        onlineButton.isEnabled = false
        spinner.startAnimating()
        task = Task { [weak self] in
            defer { Task { @MainActor in self?.task = nil } }
            do {
                _ = try await ServerStore.check(url)
                await MainActor.run {
                    self?.spinner.stopAnimating()
                    self?.onConnected?(url)
                }
            } catch {
                await MainActor.run {
                    self?.spinner.stopAnimating()
                    self?.button.isEnabled = true
                    self?.onlineButton.isEnabled = true
                    self?.show(error: "Couldn't reach a Range Book server at \(url.absoluteString). "
                               + "Check the address, and that this phone can open it in Safari.")
                }
            }
        }
    }

    private func show(error: String) {
        errorLabel.text = error
        errorLabel.isHidden = false
        UIAccessibility.post(notification: .announcement, argument: error)
    }

    private func label(_ text: String, font: UIFont, weight: UIFont.Weight? = nil) -> UILabel {
        let l = UILabel()
        l.text = text
        l.numberOfLines = 0
        if let weight {
            l.font = UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: .systemFont(ofSize: 34, weight: weight))
        } else {
            l.font = font
        }
        l.adjustsFontForContentSizeCategory = true
        return l
    }
}
