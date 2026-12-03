import ExpoModulesCore
import Foundation

public class LocalAIModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LocalAI")

    Events("onToken", "onStreamComplete", "onStreamError", "onModelLoadProgress", "onSafDownloadProgress")

    OnCreate {
      IosBackgroundDownloader.shared.onProgress = { [weak self] event in
        self?.sendEvent("onSafDownloadProgress", event)
      }
    }

    // Native GGUF llama.cpp XCFramework is not linked on iOS yet; report availability honestly.
    Constant("isSupported") { false }
    Constant("nativeEngine") { "ios-storage-vision" }
    Constant("sdkVersion") { "1.0.0-ios" }

    Function("isAvailable") { () -> Bool in
      return false
    }

    Function("getRuntimeStatus") { () -> [String: Any] in
      return [
        "isSupported": false,
        "isLoaded": false,
        "isGenerating": false,
        "loadedModelPath": "",
        "loadedFileName": "",
        "modelSizeBytes": 0,
        "modelSizeMb": 0,
        "nativeEngine": "ios-storage-vision",
        "sdkVersion": "1.0.0-ios",
      ]
    }

    Function("getDeviceCapabilities") { () -> [String: Any] in
      let totalRamMb = Int(ProcessInfo.processInfo.physicalMemory / (1024 * 1024))
      let freeBytes = IosModelStorage.shared.freeBytesForUrl(IosModelStorage.shared.runtimeModelsDir())
      return [
        "totalRamMb": totalRamMb,
        "availableStorageMb": Int(freeBytes / (1024 * 1024)),
        "recommendedMaxModelSizeMb": totalRamMb >= 6000 ? 1500 : 800,
      ]
    }

    AsyncFunction("verifyModelChecksum") { (filePath: String, expectedSha256: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let url = filePath.hasPrefix("file://") ? URL(string: filePath)! : URL(fileURLWithPath: filePath)
          let actual = try IosModelStorage.shared.computeSha256(fileUrl: url)
          let matches = expectedSha256.isEmpty || actual.lowercased() == expectedSha256.lowercased()
          promise.resolve(["valid": matches, "actualSha256": actual, "expectedSha256": expectedSha256])
        } catch {
          promise.reject("CHECKSUM_ERROR", error.localizedDescription)
        }
      }
    }

    Function("listCachedModels") { () -> [[String: Any]] in
      let dir = IosModelStorage.shared.runtimeModelsDir()
      let fm = FileManager.default
      guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey]) else {
        return []
      }
      return files.filter { $0.pathExtension == "gguf" }.map { url in
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        return [
          "fileName": url.lastPathComponent,
          "filePath": url.path,
          "sizeBytes": size,
        ]
      }
    }

    Function("deleteCachedModel") { (fileName: String) -> Bool in
      let target = IosModelStorage.shared.runtimeModelsDir().appendingPathComponent(fileName)
      return (try? FileManager.default.removeItem(at: target)) != nil
    }

    Function("isLoaded") { () -> Bool in false }
    Function("isGenerating") { () -> Bool in false }
    Function("updateParams") { (_: [String: Any]) -> Bool in false }
    Function("startStream") { (_: String, _: String, _: String?, _: String?) -> Bool in false }
    Function("cancelGeneration") { () -> Bool in false }

    AsyncFunction("loadModel") { (_: String, _: Bool, _: [String: Any]?, promise: Promise) in
      promise.reject("UNSUPPORTED_IOS_RUNTIME", "On-device GGUF inference requires linking llama.cpp XCFramework on iOS.")
    }

    AsyncFunction("unloadModel") { (promise: Promise) in
      promise.resolve(true)
    }

    AsyncFunction("generateText") { (_: String, _: String?, _: String?, promise: Promise) in
      promise.reject("UNSUPPORTED_IOS_RUNTIME", "On-device GGUF inference requires linking llama.cpp XCFramework on iOS.")
    }

    AsyncFunction("generateStructured") { (_: String, _: String?, _: String?, _: String?, promise: Promise) in
      promise.reject("UNSUPPORTED_IOS_RUNTIME", "On-device GGUF inference requires linking llama.cpp XCFramework on iOS.")
    }

    AsyncFunction("embed") { (_: String, promise: Promise) in
      promise.reject("UNSUPPORTED_IOS_RUNTIME", "On-device embeddings require linking llama.cpp XCFramework on iOS.")
    }

    AsyncFunction("extractDocumentText") { (uri: String, mime: String?, script: String?, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let result = try IosDocumentExtractor.extractText(uriString: uri, mime: mime, script: script)
          promise.resolve(result)
        } catch {
          promise.reject("OCR_ERROR", error.localizedDescription)
        }
      }
    }

    // Persistent iOS Model Library (Files / iCloud Drive + security-scoped bookmarks)
    Function("getSafStatus") { () -> [String: Any] in
      return IosModelStorage.shared.getStatus()
    }

    AsyncFunction("pickSafModelDirectory") { (promise: Promise) in
      IosModelStorage.shared.pickDirectory { result in
        promise.resolve(result)
      }
    }

    AsyncFunction("scanSafModels") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        promise.resolve(IosModelStorage.shared.scanModels())
      }
    }

    AsyncFunction("stageSafModelToRuntime") { (safUri: String, modelId: String, expectedSizeBytes: Int64, expectedSha256: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let res = try IosModelStorage.shared.stageToRuntime(
            safUri: safUri,
            modelId: modelId,
            expectedSizeBytes: expectedSizeBytes,
            expectedSha256: expectedSha256
          )
          promise.resolve(res)
        } catch {
          promise.reject("STAGE_ERROR", error.localizedDescription)
        }
      }
    }

    Function("startSafDownload") { (modelId: String, version: String, url: String, _: String, expectedSizeBytes: Int64, expectedSha256: String) -> String in
      return IosBackgroundDownloader.shared.startDownload(
        modelId: modelId,
        version: version,
        urlString: url,
        expectedSizeBytes: expectedSizeBytes,
        expectedSha256: expectedSha256
      )
    }

    Function("getSafDownloadStatus") { (modelId: String, version: String) -> [String: Any] in
      return IosBackgroundDownloader.shared.getStatus(modelId: modelId, version: version)
    }

    Function("cancelSafDownload") { (modelId: String, version: String) -> Bool in
      return IosBackgroundDownloader.shared.cancelDownload(modelId: modelId, version: version)
    }
  }
}
