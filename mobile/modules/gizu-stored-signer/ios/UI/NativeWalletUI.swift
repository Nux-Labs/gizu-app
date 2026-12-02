import UIKit
import UniformTypeIdentifiers

@MainActor internal final class NativeWalletUI: UIViewController, UIDocumentPickerDelegate {
  private let stack = UIStackView()
  private var approval: CheckedContinuation<Void, Error>?
  private var paymentChoice: CheckedContinuation<String?, Error>?
  private var restoreChoice: CheckedContinuation<RestoreSource, Error>?
  private var document: CheckedContinuation<URL, Error>?
  var networkLabel = "GIZU · WALLET"
  var onCancel: (() -> Void)?
  private let ink = UIColor(red: 5 / 255, green: 7 / 255, blue: 6 / 255, alpha: 1)
  private let accent = UIColor(red: 49 / 255, green: 196 / 255, blue: 126 / 255, alpha: 1)
  init() {
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .fullScreen
    isModalInPresentation = true
  }

  required init?(coder: NSCoder) { fatalError("Unavailable") }
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = ink
    overrideUserInterfaceStyle = .dark
    let scroll = UIScrollView()
    scroll.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(scroll)
    stack.axis = .vertical
    stack.spacing = 20
    stack.translatesAutoresizingMaskIntoConstraints = false
    scroll.addSubview(stack)
    NSLayoutConstraint.activate([
      scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
      scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
      scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
      stack.leadingAnchor.constraint(
        equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 20),
      stack.trailingAnchor.constraint(
        equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -20),
      stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 20),
      stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -20),
      stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40),
    ])
  }

  func show(
    _ title: String, _ message: String, action: String? = nil, cancelTitle: String = "Cancel"
  ) {
    loadViewIfNeeded()
    stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    for (text, style) in [
      (networkLabel, UIFont.TextStyle.caption1), (title, .largeTitle), (message, .body),
    ] {
      let label = UILabel()
      label.text = text
      label.numberOfLines = 0
      label.font = .preferredFont(forTextStyle: style)
      label.adjustsFontForContentSizeCategory = true
      label.textColor = style == .caption1 ? accent : .white
      stack.addArrangedSubview(label)
    }

    if let action { button(action, primary: true, selector: #selector(accept)) }
    button(cancelTitle, primary: false, selector: #selector(cancel))
  }

  private func button(_ title: String, primary: Bool, selector: Selector) {
    let button = UIButton(type: .system)
    var config = UIButton.Configuration.filled()
    config.title = title
    config.baseBackgroundColor = primary ? accent : UIColor(white: 0.08, alpha: 1)
    config.baseForegroundColor = primary ? ink : .white
    config.background.cornerRadius = 20
    config.contentInsets = .init(top: 18, leading: 20, bottom: 18, trailing: 20)
    button.configuration = config
    button.titleLabel?.numberOfLines = 0
    button.addTarget(self, action: selector, for: .touchUpInside)
    stack.addArrangedSubview(button)
  }

  enum RestoreSource { case backup, readOnlyCatalogue }

  func chooseRestoreSource(address: String) async throws -> RestoreSource {
    try Task.checkCancellation()
    return try await withCheckedThrowingContinuation { continuation in
      restoreChoice = continuation
      show("Choose how to restore", """
        Account 0: \(address)

        Backup only restores the allocations in your file. You can scan for newer wallets afterward.

        Read-only recovery also downloads your encrypted catalogue. You can view recovered allocations and check supported pending payments. You cannot spend from this wallet on this device, even after a payment confirms. This version has no option to turn spending back on.
        """)
      let cancel = stack.arrangedSubviews.last
      button("Restore backup only", primary: true, selector: #selector(selectBackup))
      button("Restore read-only catalogue", primary: false, selector: #selector(selectCatalogue))
      if let cancel {
        stack.removeArrangedSubview(cancel)
        stack.addArrangedSubview(cancel)
      }
    }
  }

  @objc private func selectBackup() { finishRestoreChoice(.backup) }
  @objc private func selectCatalogue() { finishRestoreChoice(.readOnlyCatalogue) }

  private func finishRestoreChoice(_ source: RestoreSource) {
    guard let choice = restoreChoice else { return }
    restoreChoice = nil
    show("Restoring wallet", "Authorize with your original passkey to continue.")
    choice.resume(returning: source)
  }

  func choosePayment(_ payments: [RestoredPayment], results: [String: String], message: String)
    async throws -> String? {
    try Task.checkCancellation()
    return try await withCheckedThrowingContinuation { continuation in
      paymentChoice = continuation
      show("Pending payments", message, cancelTitle: "Done")
      for payment in payments {
        let label = UILabel()
        label.numberOfLines = 0
        label.adjustsFontForContentSizeCategory = true
        label.font = .preferredFont(forTextStyle: .body)
        let amount = payment.amountMON
        label.text = "\(results[payment.hash] ?? "Pending") · \(amount) MON\nTo \(payment.to)\nMonad testnet"
        stack.insertArrangedSubview(label, at: stack.arrangedSubviews.count - 1)
        if results[payment.hash] == nil {
          let check = UIButton(type: .system, primaryAction: UIAction(title: "Check status") { [weak self] _ in
            self?.finishPaymentChoice(payment.hash)
          })
          check.accessibilityLabel = "Check status for \(amount) MON to \(payment.to)"
          stack.insertArrangedSubview(check, at: stack.arrangedSubviews.count - 1)
        }
      }
    }
  }

  private func finishPaymentChoice(_ hash: String?) {
    guard let callback = paymentChoice else { return }
    paymentChoice = nil
    if hash != nil { show("Checking status", "Waiting for a finalized transaction receipt…", cancelTitle: "Close") }
    callback.resume(returning: hash)
  }

  @objc private func accept() {
    let callback = approval
    approval = nil
    show("Please wait", "Completing the approved operation…")
    callback?.resume()
  }

  @objc private func cancel() {
    if paymentChoice != nil { finishPaymentChoice(nil) } else { onCancel?() }
  }
  func stop() {
    restoreChoice?.resume(throwing: WalletFailure.cancelled)
    restoreChoice = nil
    paymentChoice?.resume(throwing: WalletFailure.cancelled)
    paymentChoice = nil
    let pending = approval
    approval = nil
    pending?.resume(throwing: WalletFailure.cancelled)
    let picker = document
    document = nil
    picker?.resume(throwing: WalletFailure.cancelled)
    presentedViewController?.dismiss(animated: false)
  }

  func confirm(_ title: String, _ message: String, action: String = "Continue") async throws {
    try Task.checkCancellation()
    try await withCheckedThrowingContinuation { continuation in
      approval = continuation
      show(title, message, action: action)
    }
  }
  func pick(exporting url: URL? = nil) async throws -> URL {
    try Task.checkCancellation()
    return try await withCheckedThrowingContinuation { continuation in
      document = continuation
      let picker =
        url.map { UIDocumentPickerViewController(forExporting: [$0], asCopy: true) }
        ?? UIDocumentPickerViewController(forOpeningContentTypes: [.json, .data], asCopy: true)
      picker.delegate = self
      picker.allowsMultipleSelection = false
      picker.isModalInPresentation = true
      present(picker, animated: true)
    }
  }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    let callback = document
    document = nil
    callback?.resume(throwing: WalletFailure.cancelled)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL])
  {
    let callback = document
    document = nil
    guard urls.count == 1 else {
      callback?.resume(throwing: WalletFailure.invalid)
      return
    }

    // Wait for picker dismissal before presenting another system prompt.
    controller.dismiss(animated: true) { callback?.resume(returning: urls[0]) }
  }
}
