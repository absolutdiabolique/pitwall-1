package app.pitwall.android

import android.content.ContentValues
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.widget.Toast
import java.io.File

/**
 * window.PitwallAndroid: what the page can ask of the phone. The page works without it
 * (it is the same site as the browser), so each call is a progressive enhancement.
 */
class NativeBridge(private val act: MainActivity) {
    private val main = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun version(): String = BuildConfig.VERSION_NAME

    /** The viewer fires pw:route on every page change: native nav, screen-on and immersive mode follow it. */
    @JavascriptInterface
    fun onRoute(path: String, name: String) {
        main.post { act.onRoute(path, name) }
    }

    @JavascriptInterface
    fun vibrate(ms: Int) {
        if (!Config.prefs(act).getBoolean(Config.K_HAPTICS, true)) return
        val v = act.getSystemService(Vibrator::class.java) ?: return
        v.vibrate(VibrationEffect.createOneShot(ms.coerceIn(5, 400).toLong(), VibrationEffect.DEFAULT_AMPLITUDE))
    }

    @JavascriptInterface
    fun share(title: String, url: String) {
        main.post {
            val send = Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_SUBJECT, title).putExtra(Intent.EXTRA_TEXT, url)
            act.startActivity(Intent.createChooser(send, title))
        }
    }

    @JavascriptInterface
    fun openSettings() {
        main.post { act.openSettings() }
    }

    /** <a download href="data:..."> (the livery template) and blob: downloads, which a WebView drops on its own. */
    @JavascriptInterface
    fun saveDataUrl(name: String, dataUrl: String) {
        val comma = dataUrl.indexOf(',')
        if (!dataUrl.startsWith("data:") || comma < 0) return
        val meta = dataUrl.substring(5, comma)
        val mime = meta.substringBefore(';').ifEmpty { "application/octet-stream" }
        val bytes = if (meta.endsWith(";base64")) Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
        else java.net.URLDecoder.decode(dataUrl.substring(comma + 1), "UTF-8").toByteArray()
        val safe = name.replace(Regex("[^A-Za-z0-9._ -]"), "_").ifEmpty { "pitwall-download" }
        val ok = runCatching { write(safe, mime, bytes) }.isSuccess
        main.post {
            Toast.makeText(act, if (ok) act.getString(R.string.saved_download, safe) else act.getString(R.string.save_failed), Toast.LENGTH_SHORT).show()
        }
    }

    private fun write(name: String, mime: String, bytes: ByteArray) {
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Pitwall")
            }
            val uri = act.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("no uri")
            act.contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
        } else {
            val dir = act.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: act.filesDir
            File(dir, name).writeBytes(bytes)
        }
    }

    companion object {
        const val NAME = "PitwallAndroid"

        /** Runs before the page's own scripts (or right after load on old WebViews). */
        val BOOT_JS = """
            (function () {
              if (window.__pwApp) return; window.__pwApp = true;
              var B = window.$NAME;
              window.PITWALL_NATIVE = { platform: "android", version: B ? B.version() : "" };
              var root = document.documentElement;
              root.classList.add("pw-app");
              var st = document.createElement("style");
              st.textContent = "html.pw-bottomnav .topbar__nav{display:none!important}";
              (document.head || root).appendChild(st);
              window.__pwSetNav = function (on) { root.classList.toggle("pw-bottomnav", !!on); };
              window.__pwGo = function (p) {
                if (location.pathname + location.search === p) return;
                history.pushState(null, "", p);
                dispatchEvent(new PopStateEvent("popstate"));
              };
              function report() { try { B.onRoute(location.pathname, (document.body && document.body.dataset.route) || ""); } catch (_) {} }
              addEventListener("pw:route", function (e) {
                try { B.onRoute(e.detail.path, e.detail.name || ""); } catch (_) {}
              });
              addEventListener("popstate", function () { setTimeout(report, 50); });
              function save(a) {
                var h = a.href || "", n = a.getAttribute("download") || "pitwall-download";
                if (h.indexOf("data:") === 0) { B.saveDataUrl(n, h); return true; }
                if (h.indexOf("blob:") === 0) {
                  fetch(h).then(function (r) { return r.blob(); }).then(function (b) {
                    var f = new FileReader(); f.onload = function () { B.saveDataUrl(n, f.result); }; f.readAsDataURL(b);
                  });
                  return true;
                }
                return false;
              }
              var click = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function () {
                if (this.hasAttribute("download") && save(this)) return;
                return click.apply(this, arguments);
              };
              document.addEventListener("click", function (e) {
                var a = e.target && e.target.closest && e.target.closest("a[download]");
                if (a && save(a)) e.preventDefault();
              }, true);
            })();
        """.trimIndent()
    }
}
