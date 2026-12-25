import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
  private let appGroupId = "group.com.txiong.tau-mobile"
  private let maxFileBytes: Int64 = 50 * 1024 * 1024
  private let maxStreams = 14
  private var handled = false
  private let statusLabel = UILabel()
  private let doneButton = UIButton(type: .system)

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    statusLabel.text = localized("share.preparing", "Preparing your share…")
    statusLabel.numberOfLines = 0
    statusLabel.textAlignment = .center
    doneButton.setTitle(localized("share.done", "Done"), for: .normal)
    doneButton.addTarget(self, action: #selector(finish), for: .touchUpInside)
    doneButton.isHidden = true
    let stack = UIStackView(arrangedSubviews: [statusLabel, doneButton])
    stack.axis = .vertical
    stack.spacing = 20
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
      stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
    ])
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !handled else { return }
    handled = true
    processShare()
  }

  private func localized(_ key: String, _ fallback: String) -> String {
    NSLocalizedString(key, bundle: .main, value: fallback, comment: "")
  }

  private func showFailure(_ message: String) {
    if !Thread.isMainThread {
      DispatchQueue.main.async { self.showFailure(message) }
      return
    }
    statusLabel.text = message
    doneButton.isHidden = false
  }

  private func processShare() {
    guard
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId),
      let items = extensionContext?.inputItems as? [NSExtensionItem]
    else {
      showFailure(localized("share.unavailable", "Sharing is unavailable. Open Tau and try again."))
      return
    }
    DispatchQueue.global(qos: .userInitiated).async { self.stageShare(container: container, items: items) }
  }

  private func stageShare(container: URL, items: [NSExtensionItem]) {
    let batchId = UUID().uuidString
    let root = container.appendingPathComponent("IncomingShare", isDirectory: true)
    let batchDir = root.appendingPathComponent(batchId, isDirectory: true)
    ShareIntakeSupport.pruneExpired(in: root)
    let batchLease: ShareDirectoryLease
    do {
      try FileManager.default.createDirectory(at: batchDir, withIntermediateDirectories: true)
      batchLease = try ShareDirectoryLease(directory: batchDir)
    } catch {
      showFailure(localized("share.failed", "Could not prepare this share. Please try again."))
      return
    }

    let group = DispatchGroup()
    let lock = NSLock()
    var texts: [(Int, String)] = []
    var urls: [(Int, String)] = []
    var files: [(Int, [String: Any])] = []
    var failedCount = 0
    var fileCount = 0
    var truncatedCount = 0
    let providers = items.flatMap { $0.attachments ?? [] }

    for (index, provider) in providers.enumerated() {
      let kind = ShareIntakeSupport.kind(of: provider)
      switch kind {
      case .fileURL, .file:
        if fileCount >= maxStreams {
          truncatedCount += 1
          continue
        }
        fileCount += 1
        group.enter()
        let receive: (URL?) -> Void = { fileURL in
          defer { group.leave() }
          let entry = fileURL.flatMap {
            self.stageFile(url: $0, name: provider.suggestedName, batchDir: batchDir, index: index)
          }
          lock.lock()
          defer { lock.unlock() }
          if let entry { files.append((index, entry)) } else { failedCount += 1 }
        }
        if kind == .fileURL {
          provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { raw, _ in
            receive(raw as? URL)
          }
        } else if case .file(let identifier) = kind {
          // 临时 representation 只在回调内有效，必须在返回前完成复制。
          provider.loadFileRepresentation(forTypeIdentifier: identifier) { url, _ in receive(url) }
        }
      case .webURL:
        group.enter()
        provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { raw, _ in
          defer { group.leave() }
          lock.lock()
          defer { lock.unlock() }
          if let url = raw as? URL, !url.isFileURL { urls.append((index, url.absoluteString)) }
          else { failedCount += 1 }
        }
      case .text:
        group.enter()
        provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { raw, _ in
          defer { group.leave() }
          lock.lock()
          defer { lock.unlock() }
          if let text = raw as? String, text.utf8.count <= 1024 * 1024 {
            texts.append((index, text))
          } else { failedCount += 1 }
        }
      case .unsupported:
        failedCount += 1
      }
    }

    group.notify(queue: .main) {
      let subject = items.first?.attributedTitle?.string.trimmingCharacters(in: .whitespacesAndNewlines)
      var manifest: [String: Any] = [
        "files": files.sorted { $0.0 < $1.0 }.map { $0.1 },
        "failedCount": failedCount,
        "truncatedCount": truncatedCount,
      ]
      if let subject, !subject.isEmpty { manifest["subject"] = subject }
      if !texts.isEmpty { manifest["text"] = texts.sorted { $0.0 < $1.0 }.map { $0.1 }.joined(separator: "\n") }
      if let firstURL = urls.sorted(by: { $0.0 < $1.0 }).first { manifest["url"] = firstURL.1 }
      do {
        let data = try JSONSerialization.data(withJSONObject: manifest)
        guard data.count <= 2 * 1024 * 1024 else { throw CocoaError(.fileWriteOutOfSpace) }
        try data.write(to: batchDir.appendingPathComponent("manifest.json"), options: .atomic)
        batchLease.release()
      } catch {
        try? FileManager.default.removeItem(at: batchDir)
        batchLease.release()
        self.showFailure(self.localized("share.failed", "Could not prepare this share. Please try again."))
        return
      }
      guard let url = URL(string: "tau://share?id=\(batchId)") else { return }
      self.extensionContext?.open(url) { opened in
        DispatchQueue.main.async {
          if opened { self.finish() }
          else {
            self.showFailure(self.localized("share.openTau", "Your share is ready. Open Tau within an hour to finish saving it."))
          }
        }
      }
    }
  }

  private func stageFile(url: URL, name: String?, batchDir: URL, index: Int) -> [String: Any]? {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let proposed = name.flatMap { $0.isEmpty ? nil : $0 } ?? url.lastPathComponent
    var fileName = URL(fileURLWithPath: proposed).lastPathComponent
    if fileName.isEmpty { fileName = "file_\(index)" }
    if URL(fileURLWithPath: fileName).pathExtension.isEmpty && !url.pathExtension.isEmpty {
      fileName += ".\(url.pathExtension)"
    }
    let target = batchDir.appendingPathComponent("\(index)_\(fileName)")
    let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
    let reportedSize = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
    var size = reportedSize
    var limit = maxFileBytes
    if #available(iOS 17.0, *), fileName.lowercased().hasSuffix(".pdf") {
      limit = 2 * 1024 * 1024 * 1024
    }
    if reportedSize > limit {
      guard FileManager.default.createFile(atPath: target.path, contents: Data()) else { return nil }
    } else {
      guard let input = InputStream(url: url), let output = OutputStream(url: target, append: false) else { return nil }
      input.open()
      output.open()
      defer { input.close(); output.close() }
      var buffer = [UInt8](repeating: 0, count: 16384)
      var copied: Int64 = 0
      while copied <= limit {
        let count = input.read(&buffer, maxLength: min(buffer.count, Int(limit - copied + 1)))
        if count < 0 { try? FileManager.default.removeItem(at: target); return nil }
        if count == 0 { break }
        copied += Int64(count)
        if copied > limit { break }
        var written = 0
        while written < count {
          let result = buffer.withUnsafeBufferPointer { pointer in
            guard let base = pointer.baseAddress else { return -1 }
            return output.write(base + written, maxLength: count - written)
          }
          if result <= 0 { try? FileManager.default.removeItem(at: target); return nil }
          written += result
        }
      }
      size = max(reportedSize, copied)
      if copied > limit {
        output.close()
        do { try Data().write(to: target) } catch { return nil }
      }
    }
    let mime = UTType(filenameExtension: URL(fileURLWithPath: fileName).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    return ["fileName": fileName, "mimeType": mime, "localPath": target.lastPathComponent, "size": size]
  }

  @objc private func finish() {
    extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
  }
}
