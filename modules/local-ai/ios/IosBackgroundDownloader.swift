import Foundation

final class IosBackgroundDownloader: NSObject, URLSessionDownloadDelegate {
  static let shared = IosBackgroundDownloader()

  var onProgress: (([String: Any]) -> Void)?

  private struct ActiveTaskMeta {
    let modelId: String
    let version: String
    let expectedSizeBytes: Int64
    let expectedSha256: String
  }

  private var taskMeta: [Int: ActiveTaskMeta] = [:]
  private var latestStatus: [String: [String: Any]] = [:]

  private lazy var session: URLSession = {
    let config = URLSessionConfiguration.background(withIdentifier: "com.amit.thrivefold.localai.downloads")
    config.sessionSendsLaunchEvents = true
    config.isDiscretionary = false
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  private func key(_ modelId: String, _ version: String) -> String {
    return "\(modelId)@\(version)"
  }

  func startDownload(modelId: String, version: String, urlString: String, expectedSizeBytes: Int64, expectedSha256: String) -> String {
    guard let url = URL(string: urlString) else { return "" }
    let task = session.downloadTask(with: url)
    taskMeta[task.taskIdentifier] = ActiveTaskMeta(
      modelId: modelId,
      version: version,
      expectedSizeBytes: expectedSizeBytes,
      expectedSha256: expectedSha256
    )
    let status: [String: Any] = [
      "modelId": modelId,
      "version": version,
      "state": "DOWNLOADING",
      "bytesDownloaded": 0,
      "totalBytes": expectedSizeBytes,
    ]
    latestStatus[key(modelId, version)] = status
    onProgress?(status)
    task.resume()
    return "\(task.taskIdentifier)"
  }

  func getStatus(modelId: String, version: String) -> [String: Any] {
    return latestStatus[key(modelId, version)] ?? [
      "modelId": modelId,
      "version": version,
      "state": "NOT_STARTED",
      "bytesDownloaded": 0,
      "totalBytes": 0,
    ]
  }

  func cancelDownload(modelId: String, version: String) -> Bool {
    var cancelled = false
    for (taskId, meta) in taskMeta where meta.modelId == modelId && meta.version == version {
      session.getAllTasks { tasks in
        tasks.first { $0.taskIdentifier == taskId }?.cancel()
      }
      cancelled = true
    }
    return cancelled
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
    guard let meta = taskMeta[downloadTask.taskIdentifier] else { return }
    let total = meta.expectedSizeBytes > 0 ? meta.expectedSizeBytes : totalBytesExpectedToWrite
    let status: [String: Any] = [
      "modelId": meta.modelId,
      "version": meta.version,
      "bytesDownloaded": totalBytesWritten,
      "totalBytes": total,
      "state": "DOWNLOADING",
    ]
    latestStatus[key(meta.modelId, meta.version)] = status
    onProgress?(status)
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
    guard let meta = taskMeta[downloadTask.taskIdentifier] else { return }
    let runtimeDest = IosModelStorage.shared.runtimeModelsDir().appendingPathComponent("\(meta.modelId).gguf")
    let fm = FileManager.default
    do {
      if fm.fileExists(atPath: runtimeDest.path) {
        try fm.removeItem(at: runtimeDest)
      }
      try fm.moveItem(at: location, to: runtimeDest)
      if !meta.expectedSha256.isEmpty {
        let sha = try IosModelStorage.shared.computeSha256(fileUrl: runtimeDest)
        if sha.lowercased() != meta.expectedSha256.lowercased() {
          throw NSError(domain: "LocalAI", code: 4, userInfo: [NSLocalizedDescriptionKey: "SHA-256 verification failed"])
        }
      }
      let status: [String: Any] = [
        "modelId": meta.modelId,
        "version": meta.version,
        "bytesDownloaded": meta.expectedSizeBytes,
        "totalBytes": meta.expectedSizeBytes,
        "state": "MODEL_REGISTERED",
        "safUri": runtimeDest.absoluteString,
      ]
      latestStatus[key(meta.modelId, meta.version)] = status
      onProgress?(status)
    } catch {
      let status: [String: Any] = [
        "modelId": meta.modelId,
        "version": meta.version,
        "bytesDownloaded": 0,
        "totalBytes": meta.expectedSizeBytes,
        "state": "FAILED",
        "error": error.localizedDescription,
      ]
      latestStatus[key(meta.modelId, meta.version)] = status
      onProgress?(status)
    }
    taskMeta.removeValue(forKey: downloadTask.taskIdentifier)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let error = error, let meta = taskMeta[task.taskIdentifier] else { return }
    let status: [String: Any] = [
      "modelId": meta.modelId,
      "version": meta.version,
      "bytesDownloaded": 0,
      "totalBytes": meta.expectedSizeBytes,
      "state": "INTERRUPTED",
      "error": error.localizedDescription,
    ]
    latestStatus[key(meta.modelId, meta.version)] = status
    onProgress?(status)
    taskMeta.removeValue(forKey: task.taskIdentifier)
  }
}
