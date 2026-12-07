package app.pitwall.android

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.text.DateFormat
import java.util.Date

/** Session alarms: "qualifying in N minutes" and "lights out", set on the phone from the synced schedule. */
object Alerts {
    const val CH_SESSIONS = "sessions"
    private const val K_ARMED = "alarms_armed"
    private const val HORIZON_MS = 26L * 3600 * 1000
    const val EXTRA_KIND = "kind"
    const val EXTRA_TITLE = "title"
    const val EXTRA_TEXT = "text"
    const val EXTRA_RACE = "race"
    const val EXTRA_PATH = "path"

    fun createChannels(c: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CH_SESSIONS, c.getString(R.string.channel_sessions), NotificationManager.IMPORTANCE_HIGH)
                .apply { description = c.getString(R.string.channel_sessions_desc) },
        )
    }

    private data class Planned(val key: String, val atMs: Long, val kind: String, val title: String, val text: String, val raceId: String)

    private fun plan(c: Context, info: ScheduleInfo): List<Planned> {
        val p = Config.prefs(c)
        val lead = Config.leadMinutes(c)
        val nowMs = System.currentTimeMillis()
        val out = ArrayList<Planned>()
        val clock = DateFormat.getTimeInstance(DateFormat.SHORT)
        info.races.forEachIndexed { i, s ->
            val raceNo = i + 1
            if (p.getBoolean(Config.K_NOTIFY_QUALI, true)) {
                val at = info.localMs(s.qualiAt - lead * 60)
                out += Planned("q:${s.raceId}", at, "quali",
                    c.getString(R.string.alert_quali_title, raceNo, s.label),
                    c.getString(R.string.alert_quali_text, lead, clock.format(Date(info.localMs(s.qualiAt)))), s.raceId)
            }
            if (p.getBoolean(Config.K_NOTIFY_LIGHTS, true)) {
                val at = info.localMs(s.lightsAt - 60)
                out += Planned("l:${s.raceId}", at, "lights",
                    c.getString(R.string.alert_lights_title, raceNo, s.label),
                    c.getString(R.string.alert_lights_text), s.raceId)
            }
        }
        return out.filter { it.atMs > nowMs && it.atMs < nowMs + HORIZON_MS }
    }

    private fun pending(c: Context, key: String, extras: Planned?): PendingIntent {
        val i = Intent(c, AlertReceiver::class.java).setAction("app.pitwall.ALERT/$key")
        if (extras != null) {
            i.putExtra(EXTRA_KIND, extras.kind).putExtra(EXTRA_TITLE, extras.title)
                .putExtra(EXTRA_TEXT, extras.text).putExtra(EXTRA_RACE, extras.raceId)
        }
        return PendingIntent.getBroadcast(c, key.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /** Re-arms every alarm for the next ~day; alarms for slots that moved or vanished are cancelled. */
    fun arm(c: Context, info: ScheduleInfo) {
        val am = c.getSystemService(AlarmManager::class.java)
        val p = Config.prefs(c)
        val planned = plan(c, info)
        val keep = planned.map { it.key }.toSet()
        for (old in p.getStringSet(K_ARMED, emptySet()).orEmpty()) {
            if (old !in keep) am.cancel(pending(c, old, null))
        }
        val exact = Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()
        for (a in planned) {
            val pi = pending(c, a.key, a)
            if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, a.atMs, pi)
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, a.atMs, pi)
        }
        p.edit().putStringSet(K_ARMED, keep).apply()
    }

    fun post(c: Context, id: Int, title: String, text: String, path: String = "/") {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val open = Intent(c, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_PATH, path)
        val pi = PendingIntent.getActivity(c, id, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(c, CH_SESSIONS)
            .setSmallIcon(R.drawable.ic_stat_pitwall)
            .setColor(ContextCompat.getColor(c, R.color.pw_accent))
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_EVENT)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .addAction(R.drawable.ic_nav_live, c.getString(R.string.action_watch), pi)
            .build()
        try {
            NotificationManagerCompat.from(c).notify(id, n)
        } catch (_: SecurityException) {
        }
    }
}

class AlertReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        val title = i.getStringExtra(Alerts.EXTRA_TITLE) ?: return
        val text = i.getStringExtra(Alerts.EXTRA_TEXT) ?: ""
        val race = i.getStringExtra(Alerts.EXTRA_RACE) ?: ""
        Alerts.post(c, ("alert:" + race).hashCode(), title, text, "/")
        ScheduleSyncWorker.now(c)            // the next alarm uses fresh times (sessions run back to back)
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        ScheduleSyncWorker.start(c)
    }
}
