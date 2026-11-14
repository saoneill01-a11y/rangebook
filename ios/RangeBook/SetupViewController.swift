// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import UIKit

/// First-run screen: "What's your Range Book server's address?"
final class SetupViewController: UIViewController, UITextFieldDelegate {
    var onConnected: ((URL) -> Void)?

    private let prefill: String?
    private let field = UITextField()
    private let button = UIButton(type: .system)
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
        let intro = label("Enter the address of your Range Book server — the same address you open in Safari.",
                          font: .preferredFont(forTextStyle: .body))
        intro.textColor = .secondaryLabel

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
        field.text = prefill
        field.accessibilityLabel = "Server address"
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true

        var cfg = UIButton.Configuration.filled()
        cfg.title = "Connect"
        cfg.baseBackgroundColor = UIColor(red: 0x0e / 255, green: 0x5a / 255, blue: 0x61 / 255, alpha: 1)
        cfg.cornerStyle = .large
        cfg.buttonSize = .large
        button.configuration = cfg
        button.addTarget(self, action: #selector(connect), for: .touchUpInside)

        errorLabel.numberOfLines = 0
        errorLabel.textColor = .systemRed
        errorLabel.font = .preferredFont(forTextStyle: .footnote)
        errorLabel.adjustsFontForContentSizeCategory = true
        errorLabel.isHidden = true

        spinner.hidesWhenStopped = true

        let note = label("Range Book is free software you run on your own computer or server. "
                         + "This app needs a Range Book server that you, or someone you know, runs.",
                         font: .preferredFont(forTextStyle: .footnote))
        note.textColor = .secondaryLabel

        let iconWrap = UIStackView(arrangedSubviews: [icon, UIView()])
        let stack = UIStackView(arrangedSubviews: [iconWrap, title, intro, field, button, spinner, errorLabel, note])
        stack.axis = .vertical
        stack.spacing = 16
        stack.alignment = .fill
        stack.setCustomSpacing(8, after: title)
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

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if (field.text ?? "").isEmpty { field.becomeFirstResponder() }
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool { connect(); return true }

    @objc private func connect() {
        guard task == nil else { return }
        guard let url = ServerStore.normalize(field.text ?? "") else {
            show(error: "Type your server's address, for example rangebook.example.com.")
            return
        }
        field.resignFirstResponder()
        errorLabel.isHidden = true
        button.isEnabled = false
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
