import CryptoKit
import Foundation
import UIKit
import UniformTypeIdentifiers

private let bookmarkDefaultsKey = "thrivefold.ios.modelLibraryBookmark.v1"

final class IosModelStorage: NSObject, UIDocumentPickerDelegate {
  static let shared = IosModelStorage()

  private var pendingPickerContinuation: (([String: Any]) -> Void)?

  func runtimeModelsDir() -> URL {
    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
    let dir = appSupport.appendingPathComponent("local_ai_models", isDirectory: true)
    if !FileManager.default.fileExists(atPath: dir.path) {
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    return dir
  }

  func resolveBookmarkedFolder() -> URL? {
    guard let data = UserDefaults.standard.data(forKey: bookmarkDefaultsKey) else {
      return nil
    }
    var isStale = false
    guard let url = try? URL(
      resolvingBookmarkData: data,
      options: [],
      relativeTo: nil,
      bookmarkDataIsStale: &isStale
    ) else {
      return nil
    }
    if isStale {
      if let refreshed = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
        UserDefaults.standard.set(refreshed, forKey: bookmarkDefaultsKey)
      }
    }
    return url
  }

  func getStatus() -> [String: Any] {
    guard let folderUrl = resolveBookmarkedFolder() else {
      return [
        "connected": false,
        "treeUri": NSNull(),
        "available": false,
        "availableBytes": freeBytesForUrl(runtimeModelsDir()),
      ]
    }
    let accessed = folderUrl.startAccessingSecurityScopedResource()
    defer { if accessed { folderUrl.stopAccessingSecurityScopedResource() } }
    let exists = FileManager.default.fileExists(atPath: folderUrl.path)
    return [
      "connected": exists,
      "treeUri": folderUrl.absoluteString,
      "available": exists,
      "availableBytes": freeBytesForUrl(exists ? folderUrl : runtimeModelsDir()),
    ]
  }

  func freeBytesForUrl(_ url: URL) -> Int64 {
    let vals = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey])
    if let important = vals?.volumeAvailableCapacityForImportantUsage, important > 0 {
      return important
    }
    if let cap = vals?.volumeAvailableCapacity {
      return Int64(cap)
    }
    return 0
  }

  func pickDirectory(completion: @escaping ([String: Any]) -> Void) {
    DispatchQueue.main.async {
      guard let rootVC = Self.topViewController() else {
        completion(["connected": false, "cancelled": true, "available": false, "availableBytes": 0])
        return
      }
      self.pendingPickerContinuation = completion
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
      picker.delegate = self
      picker.allowsMultipleSelection = false
      rootVC.present(picker, animated: true)
    }
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    let cb = pendingPickerContinuation
    pendingPickerContinuation = nil
    guard let url = urls.first else {
      cb?(["connected": false, "cancelled": true, "available": false, "availableBytes": 0])
      return
    }
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }

    do {
      let bookmark = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
      UserDefaults.standard.set(bookmark, forKey: bookmarkDefaultsKey)
      _ = try? ensureAiModelsSubdir(baseUrl: url)
      var status = getStatus()
      status["cancelled"] = false
      cb?(status)
    } catch {
      cb?(["connected": false, "cancelled": false, "available": false, "availableBytes": 0])
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    let cb = pendingPickerContinuation
    pendingPickerContinuation = nil
    var status = getStatus()
    status["cancelled"] = true
    cb?(status)
  }

  func ensureAiModelsSubdir(baseUrl: URL) throws -> URL {
    let modelsDir = baseUrl
      .appendingPathComponent("ThriveFold", isDirectory: true)
      .appendingPathComponent("AIModels", isDirectory: true)
      .appendingPathComponent("models", isDirectory: true)
    if !FileManager.default.fileExists(atPath: modelsDir.path) {
      try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)
    }
    return modelsDir
  }

  /// Ensures a file (including iCloud Drive placeholders) is actually downloaded locally before returning true.
  func ensureLocalOfflineAvailability(fileUrl: URL) -> Bool {
    guard let vals = try? fileUrl.resourceValues(forKeys: [.isUbiquitousItemKey, .ubiquitousItemDownloadingStatusKey]) else {
      return FileManager.default.fileExists(atPath: fileUrl.path)
    }
    if vals.isUbiquitousItem == true {
      if vals.ubiquitousItemDownloadingStatus != .current {
        try? FileManager.default.startDownloadingUbiquitousItem(at: fileUrl)
        return false
      }
    }
    return FileManager.default.fileExists(atPath: fileUrl.path)
  }

  func computeSha256(fileUrl: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: fileUrl)
    defer { try? handle.close() }
    var hasher = SHA256()
    while autoreleasepool(invoking: {
      let data = handle.readData(ofLength: 1024 * 1024)
      if data.isEmpty { return false }
      hasher.update(data: data)
      return true
    }) {}
    let digest = hasher.finalize()
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  func scanModels() -> [[String: Any]] {
    guard let baseUrl = resolveBookmarkedFolder() else { return [] }
    let accessed = baseUrl.startAccessingSecurityScopedResource()
    defer { if accessed { baseUrl.stopAccessingSecurityScopedResource() } }

    guard let modelsRoot = try? ensureAiModelsSubdir(baseUrl: baseUrl) else { return [] }
    let fm = FileManager.default
    guard let modelDirs = try? fm.contentsOfDirectory(at: modelsRoot, includingPropertiesForKeys: nil) else {
      return []
    }

    var results: [[String: Any]] = []
    for modelDir in modelDirs where modelDir.hasDirectoryPath {
      let modelId = modelDir.lastPathComponent
      guard let versionDirs = try? fm.contentsOfDirectory(at: modelDir, includingPropertiesForKeys: nil) else { continue }
      for versionDir in versionDirs where versionDir.hasDirectoryPath {
        let version = versionDir.lastPathComponent
        let manifestUrl = versionDir.appendingPathComponent("manifest.json")
        var expectedSize: Int64 = 0
        var expectedSha = ""
        var fileName = "\(modelId).gguf"
        if let raw = try? Data(contentsOf: manifestUrl),
           let obj = try? JSONSerialization.jsonObject(with: raw) as? [String: Any] {
          expectedSize = (obj["sizeBytes"] as? NSNumber)?.int64Value ?? 0
          expectedSha = (obj["sha256"] as? String) ?? ""
          if let fn = obj["fileName"] as? String, !fn.isEmpty {
            fileName = fn
          }
        }
        let ggufUrl = versionDir.appendingPathComponent(fileName)
        let isLocal = ensureLocalOfflineAvailability(fileUrl: ggufUrl)
        let attrs = try? fm.attributesOfItem(atPath: ggufUrl.path)
        let actualSize = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        let runtimeFile = runtimeModelsDir().appendingPathComponent("\(modelId).gguf")
        let runtimeStaged = fm.fileExists(atPath: runtimeFile.path)
        results.append([
          "modelId": modelId,
          "version": version,
          "fileName": fileName,
          "sizeBytes": actualSize,
          "expectedSizeBytes": expectedSize,
          "sha256": expectedSha,
          "state": isLocal && actualSize > 0 ? "MODEL_REGISTERED" : "DOWNLOADING",
          "safUri": ggufUrl.absoluteString,
          "fileValid": isLocal && actualSize > 0 && (expectedSize <= 0 || abs(actualSize - expectedSize) <= Int64(Double(expectedSize) * 0.01)),
          "runtimeStaged": runtimeStaged,
          "runtimePath": runtimeFile.path,
        ])
      }
    }
    return results
  }

  func stageToRuntime(safUri: String, modelId: String, expectedSizeBytes: Int64, expectedSha256: String) throws -> [String: Any] {
    guard let sourceUrl = URL(string: safUri) else {
      throw NSError(domain: "LocalAI", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid model URL"])
    }
    let bookmarked = resolveBookmarkedFolder()
    let accessed = bookmarked?.startAccessingSecurityScopedResource() ?? false
    defer { if accessed { bookmarked?.stopAccessingSecurityScopedResource() } }

    guard ensureLocalOfflineAvailability(fileUrl: sourceUrl) else {
      throw NSError(domain: "LocalAI", code: 2, userInfo: [NSLocalizedDescriptionKey: "Model is not yet downloaded locally from iCloud Drive."])
    }

    let destUrl = runtimeModelsDir().appendingPathComponent("\(modelId).gguf")
    let fm = FileManager.default
    var coordinatorError: NSError?
    var copyError: Error?

    NSFileCoordinator().coordinate(readingItemAt: sourceUrl, options: [], error: &coordinatorError) { coordUrl in
      do {
        if fm.fileExists(atPath: destUrl.path) {
          try fm.removeItem(at: destUrl)
        }
        try fm.copyItem(at: coordUrl, to: destUrl)
      } catch {
        copyError = error
      }
    }
    if let err = coordinatorError ?? copyError { throw err }

    if !expectedSha256.isEmpty {
      let actualSha = try computeSha256(fileUrl: destUrl)
      if actualSha.lowercased() != expectedSha256.lowercased() {
        try? fm.removeItem(at: destUrl)
        throw NSError(domain: "LocalAI", code: 3, userInfo: [NSLocalizedDescriptionKey: "SHA-256 mismatch after staging"])
      }
    }

    let attrs = try fm.attributesOfItem(atPath: destUrl.path)
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    return ["filePath": destUrl.path, "sizeBytes": size]
  }

  private static func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let root = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }?.rootViewController
    var current = root
    while let presented = current?.presentedViewController {
      current = presented
    }
    return current
  }
}
