package app.pitwall.android

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews

/** Home-screen widget: what's on track now and a live countdown to the next qualifying session. */
class NextRaceWidget : AppWidgetProvider() {
    override fun onUpdate(c: Context, mgr: AppWidgetManager, ids: IntArray) {
        ids.forEach { mgr.updateAppWidget(it, render(c)) }
        ScheduleSyncWorker.now(c)
    }

    override fun onEnabled(c: Context) = ScheduleSyncWorker.start(c)

    companion object {
        fun refreshAll(c: Context) {
            val mgr = AppWidgetManager.getInstance(c)
            val ids = mgr.getAppWidgetIds(ComponentName(c, NextRaceWidget::class.java))
            if (ids.isEmpty()) return
            val views = render(c)
            ids.forEach { mgr.updateAppWidget(it, views) }
        }

        fun render(c: Context): RemoteViews {
            val v = RemoteViews(c.packageName, R.layout.widget_next_race)
            val open = Intent(c, MainActivity::class.java).putExtra(Alerts.EXTRA_PATH, "/schedule")
            v.setOnClickPendingIntent(R.id.widget_root,
                PendingIntent.getActivity(c, 7, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))

            val info = ScheduleStore.load(c)
            if (info == null) {
                v.setTextViewText(R.id.widget_status, c.getString(R.string.widget_waiting))
                v.setTextViewText(R.id.widget_track, c.getString(R.string.widget_open_app))
                v.setViewVisibility(R.id.widget_countdown, View.GONE)
                v.setViewVisibility(R.id.widget_live_dot, View.GONE)
                return v
            }
            val nowMs = System.currentTimeMillis()
            val next = info.next(info.serverNowAt(nowMs))
            // a phase older than ~20 min is stale: say nothing rather than claim a race is live
            val fresh = nowMs - info.fetchedAtMs < 20 * 60 * 1000
            val live = fresh && info.isLive
            v.setViewVisibility(R.id.widget_live_dot, if (live) View.VISIBLE else View.GONE)
            v.setTextViewText(R.id.widget_status,
                if (live) c.getString(R.string.widget_live, ScheduleInfo.phaseLabel(info.phase))
                else if (next != null) c.getString(R.string.widget_next) else c.getString(R.string.widget_tomorrow))
            if (next != null) {
                val idx = info.races.indexOf(next) + 1
                v.setTextViewText(R.id.widget_track, c.getString(R.string.widget_race_line, idx, next.label))
                val untilMs = info.localMs(next.qualiAt) - nowMs
                v.setChronometer(R.id.widget_countdown, SystemClock.elapsedRealtime() + untilMs, null, true)
                v.setChronometerCountDown(R.id.widget_countdown, true)
                v.setViewVisibility(R.id.widget_countdown, View.VISIBLE)
            } else {
                v.setTextViewText(R.id.widget_track, c.getString(R.string.widget_tomorrow_line))
                v.setViewVisibility(R.id.widget_countdown, View.GONE)
            }
            return v
        }
    }
}
