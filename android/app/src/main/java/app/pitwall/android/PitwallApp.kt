package app.pitwall.android

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.webkit.WebView
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

class PitwallApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Alerts.createChannels(this)
        ScheduleSyncWorker.start(this)
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)   // chrome://inspect on debug builds
        publishShortcuts()
    }

    /** Long-press the launcher icon: jump straight to the race, the markets or the practice track. */
    private fun publishShortcuts() {
        fun sc(id: String, short: Int, long: Int, icon: Int, uri: String) =
            ShortcutInfoCompat.Builder(this, id)
                .setShortLabel(getString(short)).setLongLabel(getString(long))
                .setIcon(IconCompat.createWithResource(this, icon))
                .setIntent(Intent(Intent.ACTION_VIEW, Uri.parse(uri), this, MainActivity::class.java))
                .build()
        runCatching {
            ShortcutManagerCompat.setDynamicShortcuts(this, listOf(
                sc("live", R.string.nav_live, R.string.shortcut_live, R.drawable.ic_shortcut_live, "pitwall://"),
                sc("markets", R.string.nav_markets, R.string.shortcut_markets, R.drawable.ic_shortcut_markets, "pitwall://markets"),
                sc("practice", R.string.more_practice, R.string.shortcut_practice, R.drawable.ic_shortcut_practice, "pitwall://practice"),
            ))
        }
    }
}
