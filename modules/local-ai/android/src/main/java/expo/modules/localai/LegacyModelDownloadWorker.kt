package expo.modules.localai

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import androidx.work.*
import java.util.concurrent.atomic.AtomicBoolean

private const val TAG = "LegacyModelDownloadWorker"

/**
 * Android 8-13 (API 26-33) WorkManager downloader delegating to SafResumableDownloader.
 */
class LegacyModelDownloadWorker(
  appContext: Context,
  params: WorkerParameters
) : CoroutineWorker(appContext, params) {

  private val cancelled = AtomicBoolean(false)

  override suspend fun doWork(): Result {
    val modelId = inputData.getString("modelId") ?: return Result.failure()
    val version = inputData.getString("version") ?: return Result.failure()
    val url = inputData.getString("url") ?: return Result.failure()
    val title = inputData.getString("title") ?: modelId
    val expectedSize = inputData.getLong("expectedSizeBytes", 0L)
    val expectedSha = inputData.getString("expectedSha256") ?: ""

    val notifId = SafDownloadCoordinator.jobIdFor(modelId, version)
    setForeground(createForegroundInfo(notifId, title, 0))

    return try {
      val safUri = SafResumableDownloader.execute(
        applicationContext,
        SafResumableDownloader.DownloadRequest(modelId, version, url, expectedSize, expectedSha),
        object : SafResumableDownloader.ProgressListener {
          override fun onProgress(bytesDownloaded: Long, totalBytes: Long, state: SafModelStorage.InstallState) {
            val pct = if (totalBytes > 0L) ((bytesDownloaded * 100) / totalBytes).toInt().coerceIn(0, 100) else null
            SafDownloadCoordinator.emit(applicationContext, modelId, version, bytesDownloaded, totalBytes, state.name)
            setForegroundAsync(createForegroundInfo(notifId, title, pct))
          }

          override fun isCancelled(): Boolean = cancelled.get() || isStopped
        }
      )
      SafDownloadCoordinator.emit(applicationContext, modelId, version, expectedSize, expectedSize, SafModelStorage.InstallState.MODEL_REGISTERED.name, safUri = safUri)
      Result.success()
    } catch (e: InterruptedException) {
      SafDownloadCoordinator.emit(applicationContext, modelId, version, 0L, expectedSize, SafModelStorage.InstallState.INTERRUPTED.name)
      Result.retry()
    } catch (e: Throwable) {
      Log.e(TAG, "WorkManager download failed for $modelId@$version: ${e.message}", e)
      SafDownloadCoordinator.emit(applicationContext, modelId, version, 0L, expectedSize, SafModelStorage.InstallState.FAILED.name, error = e.message)
      Result.failure()
    }
  }

  private fun createForegroundInfo(notifId: Int, title: String, pct: Int?): ForegroundInfo {
    val notif = SafDownloadCoordinator.buildNotification(
      applicationContext,
      "Downloading $title",
      "Saving to your persistent AI folder…",
      pct
    )
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ForegroundInfo(notifId, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      ForegroundInfo(notifId, notif)
    }
  }

  companion object {
    private fun uniqueName(modelId: String, version: String) = "saf_model_dl_${modelId}@${version}"

    fun enqueue(
      context: Context,
      modelId: String,
      version: String,
      url: String,
      title: String,
      expectedSizeBytes: Long,
      expectedSha256: String
    ) {
      val data = workDataOf(
        "modelId" to modelId,
        "version" to version,
        "url" to url,
        "title" to title,
        "expectedSizeBytes" to expectedSizeBytes,
        "expectedSha256" to expectedSha256
      )
      val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()
      val req = OneTimeWorkRequestBuilder<LegacyModelDownloadWorker>()
        .setInputData(data)
        .setConstraints(constraints)
        .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        .build()
      WorkManager.getInstance(context).enqueueUniqueWork(
        uniqueName(modelId, version),
        ExistingWorkPolicy.KEEP,
        req
      )
    }

    fun cancel(context: Context, modelId: String, version: String) {
      WorkManager.getInstance(context).cancelUniqueWork(uniqueName(modelId, version))
    }
  }
}
