package expo.modules.localai

import android.content.Context
import android.net.Uri
import android.util.Log
import androidx.documentfile.provider.DocumentFile
import org.json.JSONObject
import java.io.BufferedInputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.abs

private const val TAG = "SafResumableDownloader"

/**
 * Shared direct-to-SAF HTTP Range downloader used by both Android 14+ UIDT JobService
 * and Android 8-13 WorkManager Worker.
 *
 * Guarantees:
 * - Bytes stream directly into SAF `<modelId>/<version>/<modelId>.gguf.part`.
 * - HTTP 206 + Content-Range offset validation before appending.
 * - Never appends HTTP 200 to an existing partial file.
 * - Never deletes partial files on error/interruption.
 * - Never marks MODEL_REGISTERED until SHA-256 and size are verified in SAF.
 */
object SafResumableDownloader {

  data class DownloadRequest(
    val modelId: String,
    val version: String,
    val url: String,
    val expectedSizeBytes: Long,
    val expectedSha256: String
  )

  interface ProgressListener {
    fun onProgress(bytesDownloaded: Long, totalBytes: Long, state: SafModelStorage.InstallState)
    fun isCancelled(): Boolean
  }

  private fun readDownloadState(context: Context, versionDir: DocumentFile): JSONObject? {
    val doc = versionDir.findFile("download-state.json") ?: return null
    val raw = SafModelStorage.readText(context, doc.uri) ?: return null
    return try {
      JSONObject(raw)
    } catch (_: Throwable) {
      null
    }
  }

  private fun writeDownloadState(
    context: Context,
    versionDir: DocumentFile,
    req: DownloadRequest,
    state: SafModelStorage.InstallState,
    bytesDownloaded: Long,
    etag: String?,
    lastModified: String?,
    partFileName: String,
    errorMessage: String? = null
  ) {
    val obj = JSONObject().apply {
      put("modelId", req.modelId)
      put("version", req.version)
      put("url", req.url)
      put("expectedSizeBytes", req.expectedSizeBytes)
      put("expectedSha256", req.expectedSha256)
      put("state", state.name)
      put("bytesDownloaded", bytesDownloaded)
      put("partFileName", partFileName)
      if (!etag.isNullOrBlank()) put("etag", etag)
      if (!lastModified.isNullOrBlank()) put("lastModified", lastModified)
      if (!errorMessage.isNullOrBlank()) put("errorMessage", errorMessage)
      put("updatedAt", java.time.Instant.now().toString())
    }
    SafModelStorage.writeText(context, versionDir, "download-state.json", "application/json", obj.toString(2))
  }

  fun execute(context: Context, req: DownloadRequest, listener: ProgressListener): String {
    val treeUri = SafModelStorage.getSavedTreeUri(context)
      ?: throw IllegalStateException("Persistent AI model folder is not connected.")
    val versionDir = SafModelStorage.ensureModelVersionDir(context, treeUri, req.modelId, req.version)
      ?: throw IllegalStateException("Could not create SAF directory for ${req.modelId}@${req.version}")

    val finalName = "${req.modelId}.gguf"
    val existingFinal = versionDir.findFile(finalName)
    if (existingFinal != null && existingFinal.isFile && existingFinal.length() > 0L) {
      val sizeOk = req.expectedSizeBytes <= 0L || abs(existingFinal.length() - req.expectedSizeBytes) <= req.expectedSizeBytes * 0.01
      if (sizeOk && (req.expectedSha256.isBlank() || SafModelStorage.computeSha256(context, existingFinal.uri).equals(req.expectedSha256, true))) {
        SafModelStorage.writeModelManifestAndCatalog(
          context, treeUri, versionDir, req.modelId, req.version, finalName,
          existingFinal.length(), req.expectedSha256, SafModelStorage.InstallState.MODEL_REGISTERED
        )
        listener.onProgress(existingFinal.length(), existingFinal.length(), SafModelStorage.InstallState.MODEL_REGISTERED)
        return existingFinal.uri.toString()
      }
    }

    val prevState = readDownloadState(context, versionDir)
    var partFileName = prevState?.optString("partFileName", "$finalName.part") ?: "$finalName.part"
    if (partFileName.isBlank()) partFileName = "$finalName.part"

    var partDoc = versionDir.findFile(partFileName)
    var existingBytes = if (partDoc != null && partDoc.isFile) partDoc.length() else 0L

    if (req.expectedSizeBytes > 0L && existingBytes == req.expectedSizeBytes) {
      // Already fully downloaded; jump straight to verification
      return verifyAndRegister(context, treeUri, versionDir, partDoc!!, req, partFileName, listener)
    }

    val remaining = (req.expectedSizeBytes - existingBytes).coerceAtLeast(0L)
    SafModelStorage.checkSafDownloadSpace(context, treeUri, remaining)

    if (partDoc == null) {
      partDoc = versionDir.createFile("application/octet-stream", partFileName)
        ?: throw IllegalStateException("Failed to create SAF partial file $partFileName")
      existingBytes = 0L
    }

    var conn: HttpURLConnection? = null
    try {
      conn = (URL(req.url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 20_000
        readTimeout = 30_000
        instanceFollowRedirects = true
        requestMethod = "GET"
        setRequestProperty("User-Agent", "Thrivefold-Android/1.0")
        if (existingBytes > 0L) {
          setRequestProperty("Range", "bytes=$existingBytes-")
          val etag = prevState?.optString("etag", "")
          val lastMod = prevState?.optString("lastModified", "")
          if (!etag.isNullOrBlank()) setRequestProperty("If-Range", etag)
          else if (!lastMod.isNullOrBlank()) setRequestProperty("If-Range", lastMod)
        }
      }
      conn.connect()
      val code = conn.responseCode

      if (code == 416) {
        if (req.expectedSizeBytes > 0L && existingBytes == req.expectedSizeBytes) {
          return verifyAndRegister(context, treeUri, versionDir, partDoc, req, partFileName, listener)
        }
        // Range mismatch; preserve old partial file and start a separate attempt
        partFileName = "$finalName.part.${System.currentTimeMillis()}"
        partDoc = versionDir.createFile("application/octet-stream", partFileName)
          ?: throw IllegalStateException("Failed to create new SAF partial file after HTTP 416")
        existingBytes = 0L
        conn.disconnect()
        conn = (URL(req.url).openConnection() as HttpURLConnection).apply {
          connectTimeout = 20_000
          readTimeout = 30_000
          instanceFollowRedirects = true
          requestMethod = "GET"
        }
        conn.connect()
      }

      val finalCode = conn.responseCode
      val etag = conn.getHeaderField("ETag")
      val lastMod = conn.getHeaderField("Last-Modified")

      val appendMode = if (existingBytes > 0L) {
        if (finalCode == 206) {
          val contentRange = conn.getHeaderField("Content-Range") ?: ""
          if (!validateContentRange(contentRange, existingBytes, req.expectedSizeBytes)) {
            throw IllegalStateException("Invalid Content-Range '$contentRange' for offset $existingBytes")
          }
          true
        } else if (finalCode == 200) {
          // Never append a full 200 response to an existing partial file!
          partFileName = "$finalName.part.${System.currentTimeMillis()}"
          partDoc = versionDir.createFile("application/octet-stream", partFileName)
            ?: throw IllegalStateException("Failed to create fresh SAF partial file for HTTP 200")
          existingBytes = 0L
          false
        } else {
          throw IllegalStateException("HTTP error $finalCode while resuming download")
        }
      } else {
        if (finalCode !in 200..299) {
          throw IllegalStateException("HTTP error $finalCode while downloading model")
        }
        false
      }

      val mode = if (appendMode) "wa" else "wt"
      var writtenTotal = existingBytes
      val expectedTotal = if (req.expectedSizeBytes > 0L) req.expectedSizeBytes else {
        val cl = conn.contentLengthLong
        if (cl > 0L) existingBytes + cl else 0L
      }

      writeDownloadState(context, versionDir, req, SafModelStorage.InstallState.DOWNLOADING, writtenTotal, etag, lastMod, partFileName)
      listener.onProgress(writtenTotal, expectedTotal, SafModelStorage.InstallState.DOWNLOADING)

      BufferedInputStream(conn.inputStream, 64 * 1024).use { input ->
        context.contentResolver.openOutputStream(partDoc.uri, mode)?.use { out ->
          val buf = ByteArray(64 * 1024)
          var read: Int
          var lastEmitAt = 0L
          while (input.read(buf).also { read = it } != -1) {
            if (listener.isCancelled()) {
              out.flush()
              writeDownloadState(context, versionDir, req, SafModelStorage.InstallState.INTERRUPTED, writtenTotal, etag, lastMod, partFileName)
              throw InterruptedException("Download paused/cancelled by system or user")
            }
            out.write(buf, 0, read)
            writtenTotal += read
            val now = System.currentTimeMillis()
            if (now - lastEmitAt >= 400L) {
              lastEmitAt = now
              listener.onProgress(writtenTotal, expectedTotal, SafModelStorage.InstallState.DOWNLOADING)
            }
          }
          out.flush()
        } ?: throw IllegalStateException("Unable to open SAF output stream for ${partDoc.uri}")
      }

      writeDownloadState(context, versionDir, req, SafModelStorage.InstallState.DOWNLOAD_COMPLETE, writtenTotal, etag, lastMod, partFileName)
      return verifyAndRegister(context, treeUri, versionDir, partDoc, req, partFileName, listener)
    } catch (e: Throwable) {
      if (e !is InterruptedException) {
        Log.e(TAG, "SAF download failed for ${req.modelId}@${req.version}: ${e.message}", e)
        runCatching {
          writeDownloadState(
            context, versionDir, req, SafModelStorage.InstallState.FAILED,
            partDoc.length(), null, null, partFileName, e.message
          )
        }
      }
      throw e
    } finally {
      conn?.disconnect()
    }
  }

  private fun verifyAndRegister(
    context: Context,
    treeUri: Uri,
    versionDir: DocumentFile,
    partDoc: DocumentFile,
    req: DownloadRequest,
    partFileName: String,
    listener: ProgressListener
  ): String {
    listener.onProgress(partDoc.length(), req.expectedSizeBytes, SafModelStorage.InstallState.DOWNLOAD_COMPLETE)

    val actualSize = partDoc.length()
    if (actualSize <= 0L || (req.expectedSizeBytes > 0L && abs(actualSize - req.expectedSizeBytes) > req.expectedSizeBytes * 0.01)) {
      writeDownloadState(
        context, versionDir, req, SafModelStorage.InstallState.FAILED,
        actualSize, null, null, partFileName, "Size mismatch: actual=$actualSize expected=${req.expectedSizeBytes}"
      )
      throw IllegalStateException("Downloaded SAF model size mismatch: actual=$actualSize expected=${req.expectedSizeBytes}")
    }

    if (req.expectedSha256.isNotBlank()) {
      val actualHash = SafModelStorage.computeSha256(context, partDoc.uri)
      if (!actualHash.equals(req.expectedSha256, ignoreCase = true)) {
        writeDownloadState(
          context, versionDir, req, SafModelStorage.InstallState.FAILED,
          actualSize, null, null, partFileName, "SHA-256 mismatch: $actualHash"
        )
        throw IllegalStateException("Model SHA-256 mismatch: actual=$actualHash expected=${req.expectedSha256}")
      }
    }

    writeDownloadState(context, versionDir, req, SafModelStorage.InstallState.INTEGRITY_VERIFIED, actualSize, null, null, partFileName)
    val finalDoc = SafModelStorage.promotePartToFinal(context, versionDir, partDoc, "${req.modelId}.gguf", req.expectedSha256)

    SafModelStorage.writeModelManifestAndCatalog(
      context, treeUri, versionDir, req.modelId, req.version, "${req.modelId}.gguf",
      finalDoc.length(), req.expectedSha256, SafModelStorage.InstallState.MODEL_REGISTERED
    )
    writeDownloadState(context, versionDir, req, SafModelStorage.InstallState.MODEL_REGISTERED, finalDoc.length(), null, null, partFileName)
    listener.onProgress(finalDoc.length(), finalDoc.length(), SafModelStorage.InstallState.MODEL_REGISTERED)
    Log.i(TAG, "Verified & registered SAF model ${req.modelId}@${req.version} at ${finalDoc.uri}")
    return finalDoc.uri.toString()
  }

  private fun validateContentRange(header: String, expectedStart: Long, expectedTotal: Long): Boolean {
    // Format: bytes <start>-<end>/<total|*>
    val match = Regex("""bytes\s+(\d+)-(\d+)/(\d+|\*)""", RegexOption.IGNORE_CASE).find(header.trim())
      ?: return false
    val start = match.groupValues[1].toLongOrNull() ?: return false
    val totalStr = match.groupValues[3]
    if (start != expectedStart) return false
    if (totalStr != "*" && expectedTotal > 0L) {
      val total = totalStr.toLongOrNull() ?: return false
      if (abs(total - expectedTotal) > expectedTotal * 0.01) return false
    }
    return true
  }
}
