package expo.modules.localai

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.launch
import java.io.File

private const val TAG = "AnvaykoshAIModule"
private const val REQUEST_SAF_TREE = 9482

/**
 * Anvaykosh AI Native Expo Module.
 *
 * Provides the unified Kotlin bridge for on-device mobile AI in Thrivefold:
 * - On-device GGUF quantized model execution via AnvaykoshAiEngine
 * - Memory headroom safety validation via LlmMemoryGuard
 * - Model download integrity and atomic promotion via AssetModelExtractor
 * - Native semantic text chunking & BM25 preprocessing via AnvaykoshDocumentProcessor
 * - Reactive token streaming with tokens-per-second (TPS) metrics
 * - Conversational barge-in cancellation
 */
class LocalAIModule : Module() {

  private val engine = AnvaykoshAiEngine()
  private var pendingSafPromise: Promise? = null
  private val safListener = object : SafDownloadCoordinator.Listener {
    override fun onDownloadEvent(event: Map<String, Any?>) {
      val bundle = Bundle().apply {
        putString("modelId", event["modelId"] as? String ?: "")
        putString("version", event["version"] as? String ?: "")
        putDouble("bytesDownloaded", ((event["bytesDownloaded"] as? Number)?.toDouble() ?: 0.0))
        putDouble("totalBytes", ((event["totalBytes"] as? Number)?.toDouble() ?: 0.0))
        putString("state", event["state"] as? String ?: "")
        (event["error"] as? String)?.let { putString("error", it) }
        (event["safUri"] as? String)?.let { putString("safUri", it) }
      }
      runCatching { sendEvent("onSafDownloadProgress", bundle) }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("LocalAI")

    Events(
      "onToken",
      "onStreamComplete",
      "onStreamError",
      "onModelLoadProgress",
      "onSafDownloadProgress"
    )

    OnCreate {
      SafDownloadCoordinator.addListener(safListener)
    }

    OnDestroy {
      SafDownloadCoordinator.removeListener(safListener)
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == REQUEST_SAF_TREE) {
        val promise = pendingSafPromise
        pendingSafPromise = null
        if (promise == null) return@OnActivityResult
        if (payload.resultCode != Activity.RESULT_OK || payload.data?.data == null) {
          promise.resolve(mapOf("cancelled" to true, "connected" to false))
          return@OnActivityResult
        }
        val ctx = appContext.reactContext
        val uri = payload.data?.data
        if (ctx == null || uri == null) {
          promise.reject("CONTEXT_NULL", "ReactContext is unavailable", null)
          return@OnActivityResult
        }
        try {
          val status = SafModelStorage.saveTreeUri(ctx, uri)
          promise.resolve(status + ("cancelled" to false))
        } catch (e: Throwable) {
          promise.reject("SAF_PICK_FAILED", e.message ?: "Selected folder cannot be used", e)
        }
      }
    }

    Constant("isSupported") { true }
    Constant("nativeEngine") { "Anvaykosh AI (Llamatik/llama.cpp)" }
    Constant("engineBranding") { "Anvaykosh AI" }
    Constant("sdkVersion") { "1.0.0" }

    /**
     * Checks if native shared libraries are linked and operational.
     */
    Function("isAvailable") {
      try {
        Class.forName("com.llamatik.library.platform.LlamaBridge") != null
      } catch (e: Throwable) {
        Log.e(TAG, "LlamaBridge is unavailable: ${e.message}", e)
        false
      }
    }

    /**
     * Returns runtime diagnostics and active model metadata.
     */
    Function("getRuntimeStatus") {
      mapOf(
        "isSupported" to true,
        "isLoaded" to engine.isModelLoaded.get(),
        "isGenerating" to engine.isGenerating.get(),
        "loadedModelPath" to (engine.loadedModelPath ?: ""),
        "loadedFileName" to (engine.loadedFileName ?: ""),
        "modelSizeBytes" to engine.loadedModelSizeBytes,
        "modelSizeMb" to (engine.loadedModelSizeBytes / (1024 * 1024)),
        "nativeEngine" to "Anvaykosh AI (Llamatik/llama.cpp)",
        "sdkVersion" to "1.0.0"
      )
    }

    /**
     * Inspects device RAM, CPU cores, ARM64 capability, and storage capacity.
     */
    Function("getDeviceCapabilities") {
      val ctx = appContext.reactContext ?: throw IllegalStateException("ReactContext is unavailable")
      LlmMemoryGuard.getDeviceCapabilities(ctx)
    }

    /**
     * Verifies post-download file integrity against an expected SHA-256 hash.
     */
    // ---- Durable downloads through Android's DownloadManager: they keep going after the app is
    // closed or killed, and survive restarts. Files land in this app's own external files folder
    // (removed on uninstall); native verifies size + SHA-256 and atomically promotes into filesDir.
    Function("dmEnqueue") { url: String, fileName: String, title: String ->
      val ctx = appContext.reactContext ?: throw IllegalStateException("No context")
      val dm = ctx.getSystemService(android.content.Context.DOWNLOAD_SERVICE) as android.app.DownloadManager
      val dir = ctx.getExternalFilesDir("model_downloads") ?: throw IllegalStateException("No storage")
      if (!dir.exists()) dir.mkdirs()
      File(dir, fileName).delete()
      val req = android.app.DownloadManager.Request(android.net.Uri.parse(url))
        .setTitle(title)
        .setDescription("On-device AI model for Thrivefold")
        .setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE)
        .setDestinationInExternalFilesDir(ctx, "model_downloads", fileName)
        .setAllowedOverMetered(true)
        .setAllowedOverRoaming(false)
      val id = dm.enqueue(req)
      Log.i(TAG, "DownloadManager enqueued id=$id fileName=$fileName")
      id.toDouble()
    }

    Function("dmQuery") { id: Double ->
      val ctx = appContext.reactContext ?: throw IllegalStateException("No context")
      val dm = ctx.getSystemService(android.content.Context.DOWNLOAD_SERVICE) as android.app.DownloadManager
      val c = dm.query(android.app.DownloadManager.Query().setFilterById(id.toLong()))
      c.use {
        if (!it.moveToFirst()) return@Function mapOf("status" to "missing")
        val st = it.getInt(it.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_STATUS))
        val done = it.getLong(it.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR))
        val total = it.getLong(it.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_TOTAL_SIZE_BYTES))
        val local = it.getString(it.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_LOCAL_URI)) ?: ""
        val reason = it.getInt(it.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_REASON))
        val status = when (st) {
          android.app.DownloadManager.STATUS_SUCCESSFUL -> "done"
          android.app.DownloadManager.STATUS_FAILED -> "failed"
          android.app.DownloadManager.STATUS_PAUSED -> "paused"
          android.app.DownloadManager.STATUS_PENDING -> "pending"
          else -> "running"
        }
        mapOf(
          "status" to status,
          "bytes" to done.toDouble(),
          "total" to total.toDouble(),
          "localUri" to local,
          "reason" to reason,
        )
      }
    }

    Function("dmRemove") { id: Double ->
      val ctx = appContext.reactContext ?: return@Function false
      val dm = ctx.getSystemService(android.content.Context.DOWNLOAD_SERVICE) as android.app.DownloadManager
      Log.i(TAG, "DownloadManager removing id=${id.toLong()}")
      dm.remove(id.toLong()) > 0
    }

    AsyncFunction("dmInstallModel") { localUri: String, modelId: String, expectedSizeBytes: Double, expectedSha256: String, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("CONTEXT_NULL", "ReactContext is not available", null)
        return@AsyncFunction
      }
      engine.scope.launch {
        try {
          val modelsDir = AssetModelExtractor.getModelsDirectory(ctx)
          val stageFile = File(modelsDir, "$modelId.install.tmp")
          val finalFile = File(modelsDir, "$modelId.gguf")
          if (stageFile.exists()) stageFile.delete()

          val parsedUri = android.net.Uri.parse(localUri)
          if (parsedUri.scheme == "content") {
            ctx.contentResolver.openInputStream(parsedUri)?.use { input ->
              stageFile.outputStream().use { out ->
                input.copyTo(out, bufferSize = 64 * 1024)
              }
            } ?: throw IllegalStateException("Unable to open DownloadManager content URI: $localUri")
          } else {
            val srcFile = File(localUri.removePrefix("file://"))
            if (!srcFile.exists() || !srcFile.isFile) {
              throw IllegalStateException("Downloaded file not found at ${srcFile.absolutePath}")
            }
            srcFile.inputStream().use { input ->
              stageFile.outputStream().use { out ->
                input.copyTo(out, bufferSize = 64 * 1024)
              }
            }
          }

          val actualSize = stageFile.length()
          val expSize = expectedSizeBytes.toLong()
          if (actualSize <= 0 || (expSize > 0 && kotlin.math.abs(actualSize - expSize) > expSize * 0.01)) {
            stageFile.delete()
            throw IllegalStateException("Downloaded model size mismatch: actual=$actualSize expected=$expSize")
          }

          if (expectedSha256.isNotBlank()) {
            val actualHash = AssetModelExtractor.computeSha256(stageFile)
            if (!actualHash.equals(expectedSha256.trim(), ignoreCase = true)) {
              stageFile.delete()
              throw IllegalStateException("Model SHA-256 mismatch: actual=$actualHash expected=$expectedSha256")
            }
          }

          if (finalFile.exists()) finalFile.delete()
          if (!stageFile.renameTo(finalFile)) {
            stageFile.copyTo(finalFile, overwrite = true)
            stageFile.delete()
          }

          Log.i(TAG, "Atomically installed model $modelId (${finalFile.length()} bytes) at ${finalFile.absolutePath}")
          promise.resolve(
            mapOf(
              "filePath" to finalFile.absolutePath,
              "sizeBytes" to finalFile.length().toDouble()
            )
          )
        } catch (e: Throwable) {
          Log.e(TAG, "dmInstallModel failed for $modelId: ${e.message}", e)
          promise.reject("INSTALL_FAILED", e.message ?: "Failed to install model", e)
        }
      }
    }

    AsyncFunction("verifyModelChecksum") { filePath: String, expectedSha256: String, promise: Promise ->
      engine.scope.launch {
        try {
          val cleanPath = filePath.removePrefix("file://")
          val file = File(cleanPath)
          if (!file.exists() || !file.isFile) {
            promise.reject("FILE_NOT_FOUND", "File does not exist at $cleanPath", null)
            return@launch
          }
          val actualHash = AssetModelExtractor.computeSha256(file)
          val matches = actualHash.equals(expectedSha256.trim(), ignoreCase = true)
          promise.resolve(
            mapOf(
              "matches" to matches,
              "actualSha256" to actualHash,
              "expectedSha256" to expectedSha256
            )
          )
        } catch (e: Throwable) {
          promise.reject("CHECKSUM_ERROR", e.message ?: "Failed to verify checksum", e)
        }
      }
    }

    /**
     * Lists models stored locally in app-private storage.
     */
    Function("listCachedModels") {
      val ctx = appContext.reactContext ?: return@Function emptyList<Map<String, Any>>()
      AssetModelExtractor.listCachedModels(ctx)
    }

    /**
     * Deletes a model file from app-private storage.
     */
    Function("deleteCachedModel") { fileName: String ->
      val ctx = appContext.reactContext ?: return@Function false
      AssetModelExtractor.deleteCachedModel(ctx, fileName)
    }

    Function("isLoaded") {
      engine.isModelLoaded.get()
    }

    Function("isGenerating") {
      engine.isGenerating.get()
    }

    /**
     * Lazily loads a quantized GGUF model into native memory:
     * - Validates RAM headroom via LlmMemoryGuard
     * - Runs on background thread to prevent UI jank
     */
    AsyncFunction("loadModel") { modelPathOrAsset: String, isAsset: Boolean, options: Map<String, Any>?, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("CONTEXT_NULL", "ReactContext is not available", null)
        return@AsyncFunction
      }

      engine.scope.launch {
        try {
          sendProgress(0.2f, "Resolving model path...")
          val file = AssetModelExtractor.resolveModelPath(ctx, modelPathOrAsset, isAsset)
          val fileSize = file.length()

          if (!file.exists() || fileSize == 0L) {
            promise.reject("MODEL_NOT_FOUND", "Model file at ${file.absolutePath} is missing or empty.", null)
            return@launch
          }

          // RAM Headroom safety check
          val force = options?.get("force") as? Boolean ?: false
          val memCheck = LlmMemoryGuard.checkMemorySafety(ctx, fileSize)

          if (!memCheck.isSafe && !force) {
            promise.reject(
              "INSUFFICIENT_MEMORY",
              memCheck.warningMessage ?: "Model requires more RAM than safely available.",
              null
            )
            return@launch
          }

          sendProgress(0.6f, "Loading model weights into Anvaykosh AI engine...")

          val temperature = (options?.get("temperature") as? Number)?.toFloat() ?: 0.7f
          val maxTokens = (options?.get("maxTokens") as? Number)?.toInt() ?: 512
          val topP = (options?.get("topP") as? Number)?.toFloat() ?: 0.9f
          val topK = (options?.get("topK") as? Number)?.toInt() ?: 40
          val repeatPenalty = (options?.get("repeatPenalty") as? Number)?.toFloat() ?: 1.1f

          val result = engine.loadModel(
            modelFile = file,
            temperature = temperature,
            maxTokens = maxTokens,
            topP = topP,
            topK = topK,
            repeatPenalty = repeatPenalty
          )

          result.onSuccess { durationMs ->
            sendProgress(1.0f, "Ready")
            promise.resolve(
              mapOf(
                "success" to true,
                "modelPath" to file.absolutePath,
                "fileName" to file.name,
                "sizeBytes" to fileSize,
                "sizeMb" to (fileSize / (1024 * 1024)),
                "durationMs" to durationMs,
                "engine" to "Anvaykosh AI"
              )
            )
          }.onFailure { err ->
            promise.reject("LOAD_FAILED", err.message ?: "Failed to initialize Anvaykosh AI model", err)
          }
        } catch (e: Throwable) {
          Log.e(TAG, "Failed to load model: ${e.message}", e)
          promise.reject("LOAD_EXCEPTION", e.message ?: "Unknown model loading exception", e)
        }
      }
    }

    /**
     * Unloads model from RAM.
     */
    AsyncFunction("unloadModel") { promise: Promise ->
      engine.scope.launch {
        val success = engine.unload()
        promise.resolve(success)
      }
    }

    /**
     * Synchronous complete text generation.
     */
    AsyncFunction("generateText") { prompt: String, context: String?, system: String?, promise: Promise ->
      engine.scope.launch {
        val startTime = System.currentTimeMillis()
        val res = engine.generateText(prompt, context, system)
        val elapsed = System.currentTimeMillis() - startTime
        res.onSuccess { text ->
          promise.resolve(
            mapOf(
              "text" to text,
              "durationMs" to elapsed
            )
          )
        }.onFailure { err ->
          promise.reject("GENERATE_FAILED", err.message ?: "Inference error", err)
        }
      }
    }

    /**
     * Structured JSON generation with schema constraint.
     */
    AsyncFunction("generateStructured") { prompt: String, schema: String?, context: String?, system: String?, promise: Promise ->
      engine.scope.launch {
        val startTime = System.currentTimeMillis()
        val res = engine.generateJson(prompt, schema, context, system)
        val elapsed = System.currentTimeMillis() - startTime
        res.onSuccess { json ->
          promise.resolve(
            mapOf(
              "json" to json,
              "durationMs" to elapsed
            )
          )
        }.onFailure { err ->
          promise.reject("GENERATE_JSON_FAILED", err.message ?: "JSON Inference error", err)
        }
      }
    }

    /**
     * Token-by-token streaming inference.
     */
    Function("startStream") { turnId: String, prompt: String, context: String?, system: String? ->
      engine.startStream(
        prompt = prompt,
        context = context,
        system = system,
        onDelta = { token ->
          val bundle = Bundle().apply {
            putString("turnId", turnId)
            putString("token", token)
          }
          sendEvent("onToken", bundle)
        },
        onComplete = { fullText, tokenCount, durationMs, tps ->
          val bundle = Bundle().apply {
            putString("turnId", turnId)
            putString("fullText", fullText)
            putInt("tokenCount", tokenCount)
            putLong("durationMs", durationMs)
            putDouble("tokensPerSecond", tps)
          }
          sendEvent("onStreamComplete", bundle)
        },
        onError = { err ->
          val bundle = Bundle().apply {
            putString("turnId", turnId)
            putString("error", err)
          }
          sendEvent("onStreamError", bundle)
        }
      )
      true
    }

    /**
     * Cancels an ongoing generation (barge-in interruption).
     */
    Function("cancelGeneration") {
      engine.cancel()
    }

    /**
     * Generates dense embedding vector on device.
     */
    AsyncFunction("embed") { text: String, promise: Promise ->
      engine.scope.launch {
        val res = engine.embed(text)
        res.onSuccess { floatArray ->
          val list = floatArray.map { it.toDouble() }
          promise.resolve(list)
        }.onFailure { err ->
          promise.reject("EMBED_FAILED", err.message ?: "Embedding error", err)
        }
      }
    }

    /**
     * Fast native semantic chunking for document ingestion & offline RAG.
     */
    /**
     * Reads the text of a picked file (PDF, photo, text, HTML) on the phone, page by page.
     * The file is read in place through its content URI; nothing is copied or uploaded.
     */
    AsyncFunction("extractDocumentText") { uri: String, mime: String?, script: String?, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("no_context", "ReactContext is unavailable", null)
        return@AsyncFunction
      }
      Thread({
        try {
          promise.resolve(DocumentTextExtractor.extract(ctx, uri, mime, script))
        } catch (e: Throwable) {
          promise.reject("extract_failed", e.message ?: "Could not read this file", e)
        }
      }, "AnvaykoshDocReader").start()
    }

    /** Translates text on the phone (ML Kit; the language model downloads once, then offline). */
    AsyncFunction("translateText") { text: String, target: String, source: String?, promise: Promise ->
      Thread({
        try {
          promise.resolve(OnDeviceTranslator.translate(text, target, source))
        } catch (e: Throwable) {
          promise.reject("translate_failed", e.message ?: "Could not translate", e)
        }
      }, "AnvaykoshTranslate").start()
    }

    Function("chunkDocument") { text: String, targetChunkSize: Int?, overlapChars: Int? ->
      val chunks = AnvaykoshDocumentProcessor.chunkDocument(
        text = text,
        targetChunkSize = targetChunkSize ?: 320,
        overlapChars = overlapChars ?: 40
      )
      chunks.map { c ->
        mapOf(
          "index" to c.index,
          "text" to c.text,
          "startOffset" to c.startOffset,
          "endOffset" to c.endOffset,
          "tokenEstimate" to c.tokenEstimate
        )
      }
    }

    /**
     * Fast native term frequency computation for BM25 ranking.
     */
    Function("computeTermFrequencies") { text: String ->
      AnvaykoshDocumentProcessor.computeTermFrequencies(text)
    }

    // ---- Persistent SAF AI Model Library (survives uninstall/reinstall) ----

    Function("getSafStatus") {
      val ctx = appContext.reactContext ?: return@Function mapOf("connected" to false, "available" to false, "availableBytes" to 0L)
      SafModelStorage.getSafStatus(ctx)
    }

    AsyncFunction("pickSafModelDirectory") { promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("NO_ACTIVITY", "Current activity is unavailable", null)
        return@AsyncFunction
      }
      if (pendingSafPromise != null) {
        promise.reject("PICKER_BUSY", "Folder picker is already open", null)
        return@AsyncFunction
      }
      pendingSafPromise = promise
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
        addFlags(
          Intent.FLAG_GRANT_READ_URI_PERMISSION or
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        )
      }
      activity.startActivityForResult(intent, REQUEST_SAF_TREE)
    }

    AsyncFunction("scanSafModels") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("CONTEXT_NULL", "ReactContext is unavailable", null)
        return@AsyncFunction
      }
      engine.scope.launch {
        try {
          promise.resolve(SafModelStorage.scanSafModels(ctx))
        } catch (e: Throwable) {
          promise.reject("SAF_SCAN_FAILED", e.message ?: "Failed to scan SAF model library", e)
        }
      }
    }

    AsyncFunction("stageSafModelToRuntime") { safUri: String, modelId: String, expectedSizeBytes: Double, expectedSha256: String, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("CONTEXT_NULL", "ReactContext is unavailable", null)
        return@AsyncFunction
      }
      engine.scope.launch {
        try {
          val file = SafModelStorage.stageModelToRuntime(ctx, safUri, modelId, expectedSizeBytes.toLong(), expectedSha256)
          promise.resolve(mapOf("filePath" to file.absolutePath, "sizeBytes" to file.length().toDouble()))
        } catch (e: Throwable) {
          promise.reject("SAF_STAGE_FAILED", e.message ?: "Failed to stage model to runtime", e)
        }
      }
    }

    AsyncFunction("migrateLocalModelToSaf") { localPath: String, modelId: String, expectedSha256: String?, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("CONTEXT_NULL", "ReactContext is unavailable", null)
        return@AsyncFunction
      }
      engine.scope.launch {
        try {
          val file = File(localPath.removePrefix("file://"))
          promise.resolve(SafModelStorage.migrateLocalModelToSaf(ctx, file, modelId, expectedSha256))
        } catch (e: Throwable) {
          promise.reject("SAF_MIGRATE_FAILED", e.message ?: "Failed to migrate model to SAF", e)
        }
      }
    }

    Function("startSafDownload") { modelId: String, version: String, url: String, title: String, expectedSizeBytes: Double, expectedSha256: String ->
      val ctx = appContext.reactContext ?: throw IllegalStateException("ReactContext is unavailable")
      SafDownloadCoordinator.enqueueDownload(ctx, modelId, version, url, title, expectedSizeBytes.toLong(), expectedSha256)
    }

    Function("getSafDownloadStatus") { modelId: String, version: String ->
      val ctx = appContext.reactContext ?: return@Function mapOf("state" to "IDLE")
      SafDownloadCoordinator.getStatus(ctx, modelId, version)
    }

    Function("cancelSafDownload") { modelId: String, version: String ->
      val ctx = appContext.reactContext ?: return@Function false
      SafDownloadCoordinator.cancelDownload(ctx, modelId, version)
      true
    }

    OnActivityDestroys {
      engine.scope.launch {
        engine.unload()
      }
    }
  }

  private fun sendProgress(progress: Float, status: String) {
    val bundle = Bundle().apply {
      putFloat("progress", progress)
      putString("status", status)
    }
    sendEvent("onModelLoadProgress", bundle)
  }
}
