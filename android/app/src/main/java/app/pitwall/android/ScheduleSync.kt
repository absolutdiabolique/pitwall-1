package app.pitwall.android

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.TimeUnit

/**
 * Keeps the phone in step with the race server without any push service or credentials:
 * every 15 minutes (and on launch, boot and settings changes) it reads /api/schedule,
 * re-arms the session alarms and repaints the home-screen widget.
 */
class ScheduleSyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val c = applicationContext
        try {
            val api = Config.resolveApi(c)
            if (api.isEmpty()) return@withContext Result.success()
            val info = ScheduleInfo.parse(Http.get("$api/api/schedule"))
            ScheduleStore.save(c, info)
            Alerts.arm(c, info)
            NextRaceWidget.refreshAll(c)
            Result.success()
        } catch (e: Exception) {
            Log.w(TAG, "schedule sync failed: ${e.message}")
            NextRaceWidget.refreshAll(c)     // repaint from the cache so countdowns stay right
            if (runAttemptCount < 3) Result.retry() else Result.success()
        }
    }

    companion object {
        private const val TAG = "PitwallSync"

        fun start(c: Context) {
            val net = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
            WorkManager.getInstance(c).enqueueUniquePeriodicWork(
                "schedule-periodic", ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<ScheduleSyncWorker>(15, TimeUnit.MINUTES).setConstraints(net).build(),
            )
            now(c)
        }

        fun now(c: Context) {
            val net = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
            WorkManager.getInstance(c).enqueueUniqueWork(
                "schedule-now", ExistingWorkPolicy.REPLACE,
                OneTimeWorkRequestBuilder<ScheduleSyncWorker>().setConstraints(net).build(),
            )
        }
    }
}

object ScheduleStore {
    private const val K = "schedule_cache"
    fun save(c: Context, info: ScheduleInfo) = Config.prefs(c).edit().putString(K, info.toJson()).apply()
    fun load(c: Context): ScheduleInfo? =
        Config.prefs(c).getString(K, null)?.let { runCatching { ScheduleInfo.parse(it) }.getOrNull() }
}
