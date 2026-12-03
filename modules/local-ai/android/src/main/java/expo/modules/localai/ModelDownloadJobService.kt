package expo.modules.localai

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.*
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean

private const val TAG = "ModelDownloadJobService"
private const val CHANNEL_ID = "thrivefold_ai_model_downloads"
private const val PREFS_JOBS = "thrivefold_saf_download_status"

object SafDownloadCoordinator {
  interface Listener {
    fun onDownloadEvent(event: Map<String, Any?>)
  }

  private val listeners = CopyOnWriteArraySet<Listener>()

  fun addListener(l: Listener) = listeners.add(l)
  fun removeListener(l: Listener) = listeners.remove(l)

  fun emit(context: Context, modelId: String, version: String, bytes: Long, total: Long, state: String, error: String? = null, safUri: String? = null) {
    val prefs = context.getSharedPreferences(PREFS_JOBS, Context.MODE_PRIVATE)
    prefs.edit()
      .putString("${modelId}@${version}_state", state)
      .putLong("${modelId}@${version}_bytes", bytes)
      .putLong("${modelId}@${version}_total", total)
      .apply {
        if (error != null) putString("${modelId}@${version}_error", error) else remove("${modelId}@${version}_error")
        if (safUri != null) putString("${modelId}@${version}_safUri", safUri)
      }
      .apply()

    val payload = mapOf(
      "modelId" to modelId,
      "version" to version,
      "bytesDownloaded" to bytes,
      "totalBytes" to total,
      "state" to state,
      "error" to error,
      "safUri" to safUri
    )
    listeners.forEach { it.onDownloadEvent(payload) }
  }

  fun getStatus(context: Context, modelId: String, version: String): Map<String, Any?> {
    val prefs = context.getSharedPreferences(PREFS_JOBS, Context.MODE_PRIVATE)
    val key = "${modelId}@${version}"
    return mapOf(
      "modelId" to modelId,
      "version" to version,
      "state" to (prefs.getString("${key}_state", "IDLE") ?: "IDLE"),
      "bytesDownloaded" to prefs.getLong("${key}_bytes", 0L),
      "totalBytes" to prefs.getLong("${key}_total", 0L),
      "error" to prefs.getString("${key}_error", null),
      "safUri" to prefs.getString("${key}_safUri", null)
    )
  }

  fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (nm.getNotificationChannel(CHANNEL_ID) == null) {
        val ch = NotificationChannel(CHANNEL_ID, "AI Model Downloads", NotificationManager.IMPORTANCE_LOW).apply {
          description = "Progress for on-device AI model downloads into your persistent folder"
        }
        nm.createNotificationChannel(ch)
      }
    }
  }

  fun buildNotification(context: Context, title: String, text: String, progressPct: Int?): Notification {
    ensureChannel(context)
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(title)
      .setContentText(text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
    if (progressPct != null && progressPct in 0..100) {
      builder.setProgress(100, progressPct, false)
    } else {
      builder.setProgress(100, 0, true)
    }
    return builder.build()
  }

  fun jobIdFor(modelId: String, version: String): Int {
    return 0x410000 or (("${modelId}@${version}".hashCode()) and 0xFFFF)
  }

  fun enqueueDownload(
    context: Context,
    modelId: String,
    version: String,
    url: String,
    title: String,
    expectedSizeBytes: Long,
    expectedSha256: String
  ): String {
    emit(context, modelId, version, 0L, expectedSizeBytes, SafModelStorage.InstallState.DOWNLOADING.name)
    if (Build.VERSION.SDK_INT >= 34) {
      val js = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
      val jobId = jobIdFor(modelId, version)
      val existing = js.getPendingJob(jobId)
      if (existing != null) {
        Log.i(TAG, "Reusing existing UIDT job $jobId for $modelId@$version")
        return "uidt:$jobId"
      }
      val extras = PersistableBundle().apply {
        putString("modelId", modelId)
        putString("version", version)
        putString("url", url)
        putString("title", title)
        putLong("expectedSizeBytes", expectedSizeBytes)
        putString("expectedSha256", expectedSha256)
      }
      val info = JobInfo.Builder(jobId, ComponentName(context, ModelDownloadJobService::class.java))
        .setUserInitiated(true)
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setPersisted(true)
        .setEstimatedNetworkBytes(expectedSizeBytes.coerceAtLeast(1024L), 0L)
        .setExtras(extras)
        .build()
      val res = js.schedule(info)
      if (res != JobScheduler.RESULT_SUCCESS) {
        throw IllegalStateException("Failed to schedule UIDT download job (result=$res)")
      }
      Log.i(TAG, "Scheduled UIDT job $jobId for $modelId@$version")
      return "uidt:$jobId"
    }

    LegacyModelDownloadWorker.enqueue(context, modelId, version, url, title, expectedSizeBytes, expectedSha256)
    return "work:${modelId}@${version}"
  }

  fun cancelDownload(context: Context, modelId: String, version: String) {
    if (Build.VERSION.SDK_INT >= 34) {
      val js = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
      js.cancel(jobIdFor(modelId, version))
    }
    LegacyModelDownloadWorker.cancel(context, modelId, version)
    emit(context, modelId, version, 0L, 0L, SafModelStorage.InstallState.INTERRUPTED.name)
  }
}

/**
 * Android 14+ (API 34+) User-Initiated Data Transfer JobService.
 * Streams directly to SAF without 10-minute job quotas or Android 15 dataSync FGS limits.
 */
class ModelDownloadJobService : JobService() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val cancelled = AtomicBoolean(false)
  private var activeJob: Job? = null

  override fun onStartJob(params: JobParameters): Boolean {
    val extras = params.extras
    val modelId = extras.getString("modelId") ?: return false
    val version = extras.getString("version") ?: return false
    val url = extras.getString("url") ?: return false
    val title = extras.getString("title") ?: modelId
    val expectedSize = extras.getLong("expectedSizeBytes", 0L)
    val expectedSha = extras.getString("expectedSha256") ?: ""

    cancelled.set(false)
    if (Build.VERSION.SDK_INT >= 34) {
      setNotification(
        params,
        params.jobId,
        SafDownloadCoordinator.buildNotification(this, "Downloading $title", "Saving to your persistent AI folder…", 0),
        JOB_END_NOTIFICATION_POLICY_DETACH
      )
    }

    activeJob = scope.launch {
      try {
        val safUri = SafResumableDownloader.execute(
          this@ModelDownloadJobService,
          SafResumableDownloader.DownloadRequest(modelId, version, url, expectedSize, expectedSha),
          object : SafResumableDownloader.ProgressListener {
            override fun onProgress(bytesDownloaded: Long, totalBytes: Long, state: SafModelStorage.InstallState) {
              val pct = if (totalBytes > 0L) ((bytesDownloaded * 100) / totalBytes).toInt().coerceIn(0, 100) else null
              SafDownloadCoordinator.emit(this@ModelDownloadJobService, modelId, version, bytesDownloaded, totalBytes, state.name)
              if (Build.VERSION.SDK_INT >= 34) {
                val label = if (state == SafModelStorage.InstallState.DOWNLOAD_COMPLETE) "Verifying checksum…" else "Downloading $title (${pct ?: 0}%)"
                setNotification(
                  params,
                  params.jobId,
                  SafDownloadCoordinator.buildNotification(this@ModelDownloadJobService, label, "Persistent AI library", pct),
                  JOB_END_NOTIFICATION_POLICY_DETACH
                )
              }
            }

            override fun isCancelled(): Boolean = cancelled.get()
          }
        )
        SafDownloadCoordinator.emit(this@ModelDownloadJobService, modelId, version, expectedSize, expectedSize, SafModelStorage.InstallState.MODEL_REGISTERED.name, safUri = safUri)
        jobFinished(params, false)
      } catch (e: InterruptedException) {
        SafDownloadCoordinator.emit(this@ModelDownloadJobService, modelId, version, 0L, expectedSize, SafModelStorage.InstallState.INTERRUPTED.name)
        jobFinished(params, true)
      } catch (e: Throwable) {
        Log.e(TAG, "UIDT download failed: ${e.message}", e)
        SafDownloadCoordinator.emit(this@ModelDownloadJobService, modelId, version, 0L, expectedSize, SafModelStorage.InstallState.FAILED.name, error = e.message)
        jobFinished(params, false)
      }
    }
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    cancelled.set(true)
    activeJob?.cancel()
    return true // Reschedule to resume via HTTP Range
  }

  override fun onDestroy() {
    super.onDestroy()
    scope.cancel()
  }
}
