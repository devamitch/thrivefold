package expo.modules.localai

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.system.Os
import android.util.Log
import androidx.documentfile.provider.DocumentFile
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import kotlin.math.abs

private const val TAG = "SafModelStorage"
private const val PREFS_NAME = "thrivefold_saf_prefs"
private const val KEY_TREE_URI = "tree_uri"
private const val SAF_MARGIN_BYTES = 64L * 1024L * 1024L
private const val RUNTIME_MARGIN_BYTES = 128L * 1024L * 1024L

private val CLOUD_AUTHORITIES = setOf(
  "com.google.android.apps.docs.storage",
  "com.google.android.apps.docs.storage.legacy",
  "com.microsoft.skydrive.content.StorageAccessProvider",
  "com.dropbox.android.provider",
  "com.box.android.documents",
  "com.owncloud.android.documents",
  "com.nextcloud.android.documents"
)

object SafModelStorage {

  enum class InstallState {
    DISCOVERED,
    DOWNLOADING,
    DOWNLOAD_COMPLETE,
    INTEGRITY_VERIFIED,
    MODEL_REGISTERED,
    RUNTIME_STAGING,
    RUNTIME_VALIDATED,
    READY,
    INTERRUPTED,
    FAILED
  }

  fun getSavedTreeUri(context: Context): Uri? {
    val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_TREE_URI, null) ?: return null
    val uri = Uri.parse(raw)
    val persisted = context.contentResolver.persistedUriPermissions.any {
      it.uri == uri && it.isReadPermission && it.isWritePermission
    }
    return if (persisted) uri else null
  }

  fun saveTreeUri(context: Context, uri: Uri): Map<String, Any?> {
    val authority = uri.authority ?: ""
    if (CLOUD_AUTHORITIES.contains(authority)) {
      throw IllegalArgumentException(
        "Cloud-backed storage providers ($authority) are not supported for on-device AI models. Choose a folder on your phone or SD card."
      )
    }

    val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    context.contentResolver.takePersistableUriPermission(uri, flags)

    val root = DocumentFile.fromTreeUri(context, uri)
      ?: throw IllegalArgumentException("Selected folder is not accessible.")
    if (!root.exists() || !root.isDirectory || !root.canRead() || !root.canWrite()) {
      throw IllegalArgumentException("Selected folder must be readable and writable.")
    }

    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString(KEY_TREE_URI, uri.toString())
      .apply()

    val aiDir = ensureAiModelsDir(context, uri)
      ?: throw IllegalStateException("Could not initialize ThriveFold/AIModels directory.")

    Log.i(TAG, "Persisted SAF tree URI: $uri (aiModels=${aiDir.uri})")
    return getSafStatus(context)
  }

  fun getSafStatus(context: Context): Map<String, Any?> {
    val uri = getSavedTreeUri(context)
    if (uri == null) {
      return mapOf(
        "connected" to false,
        "treeUri" to null,
        "available" to false,
        "availableBytes" to 0L
      )
    }
    val doc = DocumentFile.fromTreeUri(context, uri)
    val available = doc != null && doc.exists() && doc.canRead() && doc.canWrite()
    val freeBytes = if (available) getSafAvailableBytes(context, uri) else 0L
    return mapOf(
      "connected" to true,
      "treeUri" to uri.toString(),
      "available" to available,
      "availableBytes" to freeBytes
    )
  }

  fun ensureAiModelsDir(context: Context, treeUri: Uri): DocumentFile? {
    val root = DocumentFile.fromTreeUri(context, treeUri) ?: return null
    if (!root.exists() || !root.canWrite()) return null

    val name = root.name ?: ""
    return when {
      name.equals("AIModels", ignoreCase = true) -> root
      name.equals("ThriveFold", ignoreCase = true) -> findOrCreateDir(root, "AIModels")
      else -> {
        val tf = findOrCreateDir(root, "ThriveFold") ?: return null
        findOrCreateDir(tf, "AIModels")
      }
    }
  }

  fun findOrCreateDir(parent: DocumentFile, name: String): DocumentFile? {
    val existing = parent.findFile(name)
    if (existing != null) {
      return if (existing.isDirectory) existing else null
    }
    return parent.createDirectory(name)
  }

  fun ensureModelVersionDir(context: Context, treeUri: Uri, modelId: String, version: String): DocumentFile? {
    val aiDir = ensureAiModelsDir(context, treeUri) ?: return null
    val modelsDir = findOrCreateDir(aiDir, "models") ?: return null
    val modelDir = findOrCreateDir(modelsDir, modelId) ?: return null
    return findOrCreateDir(modelDir, version)
  }

  fun getSafAvailableBytes(context: Context, treeUri: Uri): Long {
    try {
      val docId = DocumentsContract.getTreeDocumentId(treeUri)
      val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
      context.contentResolver.openFileDescriptor(docUri, "r")?.use { pfd ->
        val stat = Os.fstatvfs(pfd.fileDescriptor)
        return stat.f_bavail * stat.f_frsize
      }
    } catch (_: Throwable) {
      // Fallback to primary shared storage StatFs
    }
    return try {
      val stat = StatFs(Environment.getExternalStorageDirectory().absolutePath)
      stat.availableBlocksLong * stat.blockSizeLong
    } catch (_: Throwable) {
      0L
    }
  }

  fun checkSafDownloadSpace(context: Context, treeUri: Uri, remainingBytes: Long) {
    val avail = getSafAvailableBytes(context, treeUri)
    val needed = remainingBytes.coerceAtLeast(0L) + SAF_MARGIN_BYTES
    if (avail in 1 until needed) {
      val availMb = avail / (1024 * 1024)
      val needMb = needed / (1024 * 1024)
      throw IllegalStateException(
        "Insufficient shared storage for model download. Available: ${availMb} MB, Required: ${needMb} MB."
      )
    }
  }

  fun checkRuntimeStagingSpace(context: Context, modelSizeBytes: Long) {
    val internalAvail = LlmMemoryGuard.getAvailableStorageBytes(context)
    val modelsDir = AssetModelExtractor.getModelsDirectory(context)
    val tempBytes = modelsDir.listFiles { f ->
      f.isFile && (f.name.endsWith(".stage.tmp") || f.name.endsWith(".install.tmp"))
    }?.sumOf { it.length() } ?: 0L

    val required = modelSizeBytes + tempBytes + RUNTIME_MARGIN_BYTES
    if (internalAvail in 1 until required) {
      val availMb = internalAvail / (1024 * 1024)
      val reqMb = required / (1024 * 1024)
      throw IllegalStateException(
        "Insufficient internal storage for runtime staging. Available: ${availMb} MB, Required: ${reqMb} MB."
      )
    }
  }

  fun computeSha256(context: Context, uri: Uri): String {
    val digest = MessageDigest.getInstance("SHA-256")
    context.contentResolver.openInputStream(uri)?.use { input ->
      val buffer = ByteArray(64 * 1024)
      var read: Int
      while (input.read(buffer).also { read = it } != -1) {
        digest.update(buffer, 0, read)
      }
    } ?: throw IllegalStateException("Unable to open SAF input stream for $uri")
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  fun readText(context: Context, uri: Uri): String? {
    return try {
      context.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
    } catch (_: Throwable) {
      null
    }
  }

  fun writeText(context: Context, parent: DocumentFile, fileName: String, mime: String, content: String): DocumentFile {
    val existing = parent.findFile(fileName)
    val target = existing ?: parent.createFile(mime, fileName)
      ?: throw IllegalStateException("Failed to create $fileName in SAF directory")
    context.contentResolver.openOutputStream(target.uri, "wt")?.use { out ->
      out.write(content.toByteArray(Charsets.UTF_8))
      out.flush()
    } ?: throw IllegalStateException("Failed to open output stream for $fileName")
    return target
  }

  fun supportsRename(context: Context, docUri: Uri): Boolean {
    return try {
      context.contentResolver.query(
        docUri,
        arrayOf(DocumentsContract.Document.COLUMN_FLAGS),
        null,
        null,
        null
      )?.use { c ->
        if (c.moveToFirst()) {
          val flags = c.getInt(0)
          (flags and DocumentsContract.Document.FLAG_SUPPORTS_RENAME) != 0
        } else false
      } ?: false
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Promotes a verified `.part` document to `<finalName>` inside [versionDir],
   * handling providers that mint a new URI on rename or lack rename support.
   */
  fun promotePartToFinal(
    context: Context,
    versionDir: DocumentFile,
    partDoc: DocumentFile,
    finalName: String,
    expectedSha256: String
  ): DocumentFile {
    val existingFinal = versionDir.findFile(finalName)
    if (existingFinal != null && existingFinal.isFile && existingFinal.length() > 0) {
      if (expectedSha256.isBlank() || computeSha256(context, existingFinal.uri).equals(expectedSha256, true)) {
        return existingFinal
      }
      // Existing file is invalid; keep it by renaming with .corrupt suffix rather than deleting
      if (supportsRename(context, existingFinal.uri)) {
        DocumentsContract.renameDocument(context.contentResolver, existingFinal.uri, "$finalName.corrupt.${System.currentTimeMillis()}")
      }
    }

    if (supportsRename(context, partDoc.uri)) {
      val renamedUri = try {
        DocumentsContract.renameDocument(context.contentResolver, partDoc.uri, finalName)
      } catch (_: Throwable) {
        null
      }
      if (renamedUri != null) {
        val doc = DocumentFile.fromSingleUri(context, renamedUri)
        if (doc != null && doc.exists() && doc.length() > 0) {
          return doc
        }
      }
    }

    // Fallback: stream copy within the same SAF folder and verify
    val finalDoc = versionDir.createFile("application/octet-stream", finalName)
      ?: throw IllegalStateException("Failed to create final model file $finalName in SAF")
    context.contentResolver.openInputStream(partDoc.uri)?.use { input ->
      context.contentResolver.openOutputStream(finalDoc.uri, "wt")?.use { out ->
        input.copyTo(out, bufferSize = 64 * 1024)
        out.flush()
      } ?: throw IllegalStateException("Failed to open SAF output stream for $finalName")
    } ?: throw IllegalStateException("Failed to open SAF input stream for ${partDoc.uri}")

    if (expectedSha256.isNotBlank()) {
      val hash = computeSha256(context, finalDoc.uri)
      if (!hash.equals(expectedSha256, ignoreCase = true)) {
        throw IllegalStateException("Promoted SAF model SHA-256 mismatch: $hash")
      }
    }
    return finalDoc
  }

  fun writeModelManifestAndCatalog(
    context: Context,
    treeUri: Uri,
    versionDir: DocumentFile,
    modelId: String,
    version: String,
    fileName: String,
    sizeBytes: Long,
    sha256: String,
    state: InstallState,
    source: String = "catalog"
  ) {
    val now = java.time.Instant.now().toString()
    val manifest = JSONObject().apply {
      put("schemaVersion", 1)
      put("modelId", modelId)
      put("version", version)
      put("fileName", fileName)
      put("sizeBytes", sizeBytes)
      put("sha256", sha256)
      put("format", "gguf")
      put("state", state.name)
      put("source", source)
      put("updatedAt", now)
    }
    writeText(context, versionDir, "manifest.json", "application/json", manifest.toString(2))

    val integrity = JSONObject().apply {
      put("modelId", modelId)
      put("version", version)
      put("sha256", sha256)
      put("sizeBytes", sizeBytes)
      put("verifiedAt", now)
    }
    writeText(context, versionDir, "integrity.json", "application/json", integrity.toString(2))

    val aiDir = ensureAiModelsDir(context, treeUri) ?: return
    val catalogDir = findOrCreateDir(aiDir, "catalog") ?: return
    val existingRaw = catalogDir.findFile("models.json")?.let { readText(context, it.uri) }
    val catalogJson = try {
      if (existingRaw != null) JSONObject(existingRaw) else JSONObject()
    } catch (_: Throwable) {
      JSONObject()
    }
    if (!catalogJson.has("schemaVersion")) catalogJson.put("schemaVersion", 1)
    val modelsObj = catalogJson.optJSONObject("models") ?: JSONObject()
    val key = "$modelId@$version"
    modelsObj.put(key, manifest)
    catalogJson.put("models", modelsObj)
    catalogJson.put("updatedAt", now)
    writeText(context, catalogDir, "models.json", "application/json", catalogJson.toString(2))
  }

  fun scanSafModels(context: Context): List<Map<String, Any?>> {
    val treeUri = getSavedTreeUri(context) ?: return emptyList()
    val aiDir = ensureAiModelsDir(context, treeUri) ?: return emptyList()
    val modelsDir = aiDir.findFile("models") ?: return emptyList()
    if (!modelsDir.isDirectory) return emptyList()

    val results = mutableListOf<Map<String, Any?>>()
    for (modelFolder in modelsDir.listFiles()) {
      if (!modelFolder.isDirectory) continue
      for (versionFolder in modelFolder.listFiles()) {
        if (!versionFolder.isDirectory) continue
        val manifestDoc = versionFolder.findFile("manifest.json") ?: continue
        val raw = readText(context, manifestDoc.uri) ?: continue
        val json = try {
          JSONObject(raw)
        } catch (_: Throwable) {
          continue
        }
        val modelId = json.optString("modelId", modelFolder.name ?: "")
        val version = json.optString("version", versionFolder.name ?: "")
        val fileName = json.optString("fileName", "$modelId.gguf")
        val expectedSize = json.optLong("sizeBytes", 0L)
        val sha256 = json.optString("sha256", "")
        val state = json.optString("state", InstallState.DISCOVERED.name)
        val ggufDoc = versionFolder.findFile(fileName)
        val actualSize = ggufDoc?.length() ?: 0L
        val fileValid = ggufDoc != null && ggufDoc.exists() && actualSize > 0L &&
          (expectedSize <= 0L || abs(actualSize - expectedSize) <= expectedSize * 0.01)

        val runtimeFile = File(AssetModelExtractor.getModelsDirectory(context), "$modelId.gguf")
        val runtimeStaged = runtimeFile.exists() && runtimeFile.length() > 0L &&
          (expectedSize <= 0L || abs(runtimeFile.length() - expectedSize) <= expectedSize * 0.01)

        results.add(
          mapOf(
            "modelId" to modelId,
            "version" to version,
            "fileName" to fileName,
            "sizeBytes" to actualSize,
            "expectedSizeBytes" to expectedSize,
            "sha256" to sha256,
            "state" to state,
            "safUri" to ggufDoc?.uri?.toString(),
            "fileValid" to fileValid,
            "runtimeStaged" to runtimeStaged,
            "runtimePath" to runtimeFile.absolutePath
          )
        )
      }
    }
    return results
  }

  /**
   * Copies a verified SAF model into `filesDir/local_ai_models/<modelId>.gguf` for `llama_mmap`.
   * Never deletes or modifies the SAF source.
   */
  fun stageModelToRuntime(
    context: Context,
    safUriString: String,
    modelId: String,
    expectedSizeBytes: Long,
    expectedSha256: String
  ): File {
    val modelsDir = AssetModelExtractor.getModelsDirectory(context)
    val finalFile = File(modelsDir, "$modelId.gguf")

    if (finalFile.exists() && finalFile.isFile && finalFile.length() > 0L) {
      val sizeOk = expectedSizeBytes <= 0L || abs(finalFile.length() - expectedSizeBytes) <= expectedSizeBytes * 0.01
      if (sizeOk) {
        if (expectedSha256.isBlank() || AssetModelExtractor.computeSha256(finalFile).equals(expectedSha256, true)) {
          return finalFile
        }
      }
    }

    checkRuntimeStagingSpace(context, expectedSizeBytes)

    val stageFile = File(modelsDir, "$modelId.stage.tmp")
    if (stageFile.exists()) stageFile.delete()

    val safUri = Uri.parse(safUriString)
    context.contentResolver.openInputStream(safUri)?.use { input ->
      stageFile.outputStream().use { out ->
        input.copyTo(out, bufferSize = 64 * 1024)
        out.flush()
      }
    } ?: throw IllegalStateException("Unable to read model from SAF URI: $safUriString")

    val actualSize = stageFile.length()
    if (actualSize <= 0L || (expectedSizeBytes > 0L && abs(actualSize - expectedSizeBytes) > expectedSizeBytes * 0.01)) {
      stageFile.delete()
      throw IllegalStateException("Staged model size mismatch: actual=$actualSize expected=$expectedSizeBytes")
    }

    if (expectedSha256.isNotBlank()) {
      val hash = AssetModelExtractor.computeSha256(stageFile)
      if (!hash.equals(expectedSha256, ignoreCase = true)) {
        stageFile.delete()
        throw IllegalStateException("Staged model SHA-256 mismatch: $hash")
      }
    }

    if (finalFile.exists()) {
      val backup = File(modelsDir, "$modelId.gguf.prev.${System.currentTimeMillis()}")
      finalFile.renameTo(backup)
    }
    if (!stageFile.renameTo(finalFile)) {
      stageFile.copyTo(finalFile, overwrite = true)
      stageFile.delete()
    }

    Log.i(TAG, "Staged SAF model $modelId to ${finalFile.absolutePath} (${finalFile.length()} bytes)")
    return finalFile
  }

  /**
   * Migrates an existing app-private model into SAF:
   * Copy → Verify → Register → Retain original.
   */
  fun migrateLocalModelToSaf(
    context: Context,
    localFile: File,
    modelId: String,
    expectedSha256: String?
  ): Map<String, Any?> {
    val treeUri = getSavedTreeUri(context)
      ?: throw IllegalStateException("Persistent AI model folder is not connected.")
    if (!localFile.exists() || !localFile.isFile || localFile.length() <= 0L) {
      throw IllegalArgumentException("Source model file does not exist: ${localFile.absolutePath}")
    }

    val sha = if (!expectedSha256.isNullOrBlank()) expectedSha256 else AssetModelExtractor.computeSha256(localFile)
    val version = sha.take(12)
    val versionDir = ensureModelVersionDir(context, treeUri, modelId, version)
      ?: throw IllegalStateException("Unable to create SAF version directory for $modelId/$version")

    val finalName = "$modelId.gguf"
    val existing = versionDir.findFile(finalName)
    if (existing != null && existing.isFile && existing.length() == localFile.length()) {
      if (computeSha256(context, existing.uri).equals(sha, ignoreCase = true)) {
        writeModelManifestAndCatalog(
          context, treeUri, versionDir, modelId, version, finalName,
          existing.length(), sha, InstallState.MODEL_REGISTERED, "migrated"
        )
        return mapOf("modelId" to modelId, "version" to version, "safUri" to existing.uri.toString(), "alreadyPresent" to true)
      }
    }

    checkSafDownloadSpace(context, treeUri, localFile.length())

    val partName = "$finalName.migrate.part"
    val partDoc = versionDir.findFile(partName) ?: versionDir.createFile("application/octet-stream", partName)
      ?: throw IllegalStateException("Could not create SAF migration file for $modelId")

    localFile.inputStream().use { input ->
      context.contentResolver.openOutputStream(partDoc.uri, "wt")?.use { out ->
        input.copyTo(out, bufferSize = 64 * 1024)
        out.flush()
      } ?: throw IllegalStateException("Could not open SAF output stream for migration")
    }

    val copiedHash = computeSha256(context, partDoc.uri)
    if (!copiedHash.equals(sha, ignoreCase = true)) {
      throw IllegalStateException("Migrated SAF file checksum mismatch for $modelId")
    }

    val finalDoc = promotePartToFinal(context, versionDir, partDoc, finalName, sha)
    writeModelManifestAndCatalog(
      context, treeUri, versionDir, modelId, version, finalName,
      finalDoc.length(), sha, InstallState.MODEL_REGISTERED, "migrated"
    )

    Log.i(TAG, "Migrated $modelId@$version to SAF (original retained at ${localFile.absolutePath})")
    return mapOf("modelId" to modelId, "version" to version, "safUri" to finalDoc.uri.toString(), "alreadyPresent" to false)
  }
}
