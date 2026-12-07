package app.pitwall.android

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import androidx.preference.PreferenceManager
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Where the app gets its pages and its data. Nothing about the race server is hard-wired:
 *  - the site (default pitwalls.vercel.app) is loaded live, so every site deploy reaches the app at once;
 *  - the API is whatever the site's own /config.js points at, unless Settings overrides it,
 *    so when the server moves (Eric's PC today, Railway tomorrow) the app follows the site.
 */
object Config {
    const val ASSET_HOST = "appassets.androidplatform.net"
    const val BUNDLED_ORIGIN = "https://$ASSET_HOST"

    const val K_SITE = "site_url"
    const val K_API = "api_url"
    const val K_SOURCE = "site_source"          // "live" | "bundled"
    const val K_API_CACHE = "api_resolved"      // last API found in the site's config.js
    const val K_NOTIFY_QUALI = "notify_quali"
    const val K_NOTIFY_LIGHTS = "notify_lights"
    const val K_LEAD_MIN = "notify_lead_min"
    const val K_KEEP_AWAKE = "keep_awake_live"
    const val K_IMMERSIVE = "immersive_landscape"
    const val K_HAPTICS = "haptics"

    fun prefs(c: Context): SharedPreferences = PreferenceManager.getDefaultSharedPreferences(c)

    fun siteUrl(c: Context): String =
        prefs(c).getString(K_SITE, null)?.trim()?.trimEnd('/')?.takeIf { it.startsWith("http") }
            ?: BuildConfig.DEFAULT_SITE.trimEnd('/')

    /** The API the user typed in Settings (or baked in at build time), or "" to follow the site. */
    fun apiOverride(c: Context): String =
        (prefs(c).getString(K_API, null)?.trim()?.takeIf { it.isNotEmpty() } ?: BuildConfig.DEFAULT_API).trimEnd('/')

    fun bundled(c: Context): Boolean = prefs(c).getString(K_SOURCE, "live") == "bundled"

    /** The origin the WebView loads: the live site, or the copy of static/ inside the APK. */
    fun startOrigin(c: Context): String = if (bundled(c)) BUNDLED_ORIGIN else siteUrl(c)

    fun isOwnHost(c: Context, uri: Uri): Boolean {
        val host = uri.host ?: return false
        return host == ASSET_HOST || host == Uri.parse(siteUrl(c)).host
    }

    fun leadMinutes(c: Context): Int = prefs(c).getString(K_LEAD_MIN, "5")?.toIntOrNull() ?: 5

    /**
     * The race server's base URL. Override first; otherwise read the site's /config.js
     * (window.PITWALL_API = "..." or window.PITWALL_API_SOURCE = a JSON {"api": ...}). Blocking: call off the main thread.
     */
    fun resolveApi(c: Context): String {
        apiOverride(c).takeIf { it.isNotEmpty() }?.let { return it }
        val p = prefs(c)
        return try {
            val js = Http.get(siteUrl(c) + "/config.js?t=" + System.currentTimeMillis())
            val found = parseConfigJs(js)
            if (found != null) {
                p.edit().putString(K_API_CACHE, found).apply()
                found
            } else p.getString(K_API_CACHE, "") ?: ""
        } catch (e: Exception) {
            p.getString(K_API_CACHE, "") ?: ""
        }
    }

    private val API_RE = Regex("""PITWALL_API\s*=\s*["'`]([^"'`]+)["'`]""")
    private val SRC_RE = Regex("""PITWALL_API_SOURCE\s*=\s*["'`]([^"'`]+)["'`]""")

    fun parseConfigJs(js: String): String? {
        API_RE.find(js)?.let { return it.groupValues[1].trim().trimEnd('/') }
        SRC_RE.find(js)?.let { m ->
            val body = Http.get(m.groupValues[1] + (if ('?' in m.groupValues[1]) "&" else "?") + "t=" + System.currentTimeMillis())
            return JSONObject(body).optString("api").trim().trimEnd('/').ifEmpty { null }
        }
        return null
    }

    /** The /config.js the app serves when it decides the API itself (override set, or the built-in copy). */
    fun configJs(api: String): String =
        if (api.isEmpty()) "/* Pitwall app: API not known yet, the viewer falls back to sample data */\n"
        else "window.PITWALL_API = ${JSONObject.quote(api)};\n"
}

object Http {
    fun get(url: String, timeoutMs: Int = 10_000): String {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = timeoutMs
        conn.readTimeout = timeoutMs
        conn.setRequestProperty("Accept", "application/json, text/javascript, */*")
        conn.setRequestProperty("User-Agent", "PitwallAndroid/" + BuildConfig.VERSION_NAME)
        try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) throw java.io.IOException("HTTP $code from $url")
            return text
        } finally {
            conn.disconnect()
        }
    }
}
