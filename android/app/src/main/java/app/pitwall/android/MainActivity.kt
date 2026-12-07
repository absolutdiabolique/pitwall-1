package app.pitwall.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.View
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.PopupMenu
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.bottomnavigation.BottomNavigationView
import com.google.android.material.progressindicator.LinearProgressIndicator
import java.io.ByteArrayInputStream

/**
 * The Pitwall app: the live site in a tuned WebView (WebGL 3D, AudioWorklet engines, WebSocket feed),
 * with a native bottom bar, deep links, downloads/uploads, immersive landscape, and session alerts.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var web: WebView
    private lateinit var nav: BottomNavigationView
    private lateinit var progress: LinearProgressIndicator
    private lateinit var offline: View
    private lateinit var site: BundledSite

    private var loadedOrigin = ""
    private var loadedApi = ""
    private var forceBundled = false     // this run only: the live site was unreachable and the user chose the built-in copy
    private var routeName = ""
    private var routePath = "/"
    private var syncingNav = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data))
        fileCallback = null
    }
    private val askNotify = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    private val origin get() = if (forceBundled) Config.BUNDLED_ORIGIN else Config.startOrigin(this)

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        site = BundledSite(this)
        web = findViewById(R.id.web)
        nav = findViewById(R.id.bottom_nav)
        progress = findViewById(R.id.progress)
        offline = findViewById(R.id.offline)

        val root = findViewById<View>(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val bottom = if (nav.visibility == View.VISIBLE) 0 else bars.bottom
            v.setPadding(bars.left, bars.top, bars.right, bottom)
            insets
        }

        setupWeb()
        setupNav()
        findViewById<Button>(R.id.offline_retry).setOnClickListener { offline.visibility = View.GONE; web.reload() }
        findViewById<Button>(R.id.offline_bundled).setOnClickListener {
            forceBundled = true; offline.visibility = View.GONE; load(routePath)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (offline.visibility == View.VISIBLE) { offline.visibility = View.GONE; return }
                if (web.canGoBack()) web.goBack() else finish()
            }
        })

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        if (web.url == null) load(pathFrom(intent) ?: "/")
        maybeAskForNotifications()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWeb() {
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false      // engine sound starts with the race
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = true
            loadWithOverviewMode = true
            useWideViewPort = true
            textZoom = 100                                // the timing tower is laid out on a fixed type scale
            userAgentString = "$userAgentString PitwallApp/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        web.setBackgroundColor(ContextCompat.getColor(this, R.color.pw_ink))
        web.addJavascriptInterface(NativeBridge(this), NativeBridge.NAME)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, NativeBridge.BOOT_JS, setOf("*"))
        }
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
        web.setDownloadListener { url, ua, disposition, mime, _ ->
            if (url.startsWith("data:") || url.startsWith("blob:")) return@setDownloadListener   // handled in BOOT_JS
            val name = URLUtil.guessFileName(url, disposition, mime)
            val req = DownloadManager.Request(Uri.parse(url))
                .setMimeType(mime).addRequestHeader("User-Agent", ua)
                .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Pitwall/$name")
            getSystemService(DownloadManager::class.java).enqueue(req)
            Toast.makeText(this, getString(R.string.downloading, name), Toast.LENGTH_SHORT).show()
        }
    }

    private val navRoutes = mapOf(
        R.id.nav_live to "/", R.id.nav_markets to "/markets", R.id.nav_schedule to "/schedule", R.id.nav_standings to "/standings",
    )

    private fun setupNav() {
        nav.setOnItemSelectedListener { item ->
            if (syncingNav) return@setOnItemSelectedListener true
            if (item.itemId == R.id.nav_more) { showMore(); return@setOnItemSelectedListener false }
            navRoutes[item.itemId]?.let { go(it) }
            true
        }
        nav.setOnItemReselectedListener { item ->
            if (item.itemId == R.id.nav_more) showMore() else navRoutes[item.itemId]?.let { go(it) }
        }
    }

    private fun showMore() {
        val anchor = nav.findViewById<View>(R.id.nav_more) ?: nav
        PopupMenu(this, anchor).apply {
            menuInflater.inflate(R.menu.more, menu)
            setOnMenuItemClickListener {
                when (it.itemId) {
                    R.id.more_practice -> go("/practice")
                    R.id.more_rules -> go("/rules")
                    R.id.more_api -> go("/docs/api/v2")
                    R.id.more_share -> sharePage()
                    R.id.more_reload -> web.reload()
                    R.id.more_settings -> openSettings()
                }
                true
            }
            show()
        }
    }

    /** Client-side navigation through the viewer's own router (no reload, the live feed keeps running). */
    private fun go(path: String) {
        val here = Uri.parse(web.url ?: "")
        if (here.host != null && Config.isOwnHost(this, here)) {
            web.evaluateJavascript("window.__pwGo ? __pwGo(${org.json.JSONObject.quote(path)}) : location.assign(${org.json.JSONObject.quote(path)})", null)
        } else load(path)
    }

    private fun load(path: String) {
        loadedOrigin = origin
        loadedApi = Config.apiOverride(this)
        web.loadUrl(origin + (if (path.startsWith("/")) path else "/$path"))
    }

    private fun sharePage() {
        val p = Uri.parse(web.url ?: "").let { (it.path ?: "/") + (it.query?.let { q -> "?$q" } ?: "") }
        val url = Config.siteUrl(this) + p
        startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url), null))
    }

    fun openSettings() = startActivity(Intent(this, SettingsActivity::class.java))

    // ------------------------------------------------------------------ route-driven chrome
    fun onRoute(path: String, name: String) {
        routePath = path; routeName = name
        val id = when {
            path == "/" -> R.id.nav_live
            path.startsWith("/markets") -> R.id.nav_markets
            path.startsWith("/schedule") || path.startsWith("/race") -> R.id.nav_schedule
            path.startsWith("/standings") || path.startsWith("/team") -> R.id.nav_standings
            else -> R.id.nav_more
        }
        if (nav.selectedItemId != id) { syncingNav = true; nav.selectedItemId = id; syncingNav = false }
        applyChrome()
    }

    private fun applyChrome() {
        val p = Config.prefs(this)
        val live = routeName == "live"
        if (live && p.getBoolean(Config.K_KEEP_AWAKE, true)) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val landscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        val immersive = landscape && live && p.getBoolean(Config.K_IMMERSIVE, true)
        val ctl = WindowCompat.getInsetsController(window, window.decorView)
        if (immersive) {
            ctl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            ctl.hide(WindowInsetsCompat.Type.systemBars())
        } else ctl.show(WindowInsetsCompat.Type.systemBars())
        // landscape: the broadcast gets the whole screen and the site's own top bar does the navigating
        val showNav = !landscape
        nav.visibility = if (showNav) View.VISIBLE else View.GONE
        web.evaluateJavascript("window.__pwSetNav && __pwSetNav($showNav)", null)
        ViewCompat.requestApplyInsets(findViewById(R.id.root))
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyChrome()
    }

    // ------------------------------------------------------------------ lifecycle
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        pathFrom(intent)?.let { go(it) }
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        // settings changed what the app points at: start over on the same page
        if (loadedOrigin.isNotEmpty() && (loadedOrigin != origin || loadedApi != Config.apiOverride(this))) load(routePath)
    }

    override fun onPause() {
        web.onPause()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    /** pitwall://markets, https://pitwalls.vercel.app/race/..., or a notification/widget's "path" extra. */
    private fun pathFrom(i: Intent?): String? {
        i ?: return null
        i.getStringExtra(Alerts.EXTRA_PATH)?.let { return it }
        val d = i.data ?: return null
        return when (d.scheme) {
            "pitwall" -> "/" + listOfNotNull(d.host, d.path?.trimStart('/')).filter { it.isNotEmpty() }.joinToString("/")
            "http", "https" -> (d.path ?: "/") + (d.query?.let { "?$it" } ?: "")
            else -> null
        }
    }

    private fun maybeAskForNotifications() {
        if (Build.VERSION.SDK_INT < 33) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        val p = Config.prefs(this)
        if (p.getBoolean("asked_notify", false)) return
        p.edit().putBoolean("asked_notify", true).apply()
        askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    // ------------------------------------------------------------------ WebView clients
    private inner class Client : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val u = request.url
            if (u.host == Config.ASSET_HOST) return site.serve(u)
            // a server override set in Settings wins over the live site's own config.js
            if (u.path == "/config.js" && u.host == Uri.parse(Config.siteUrl(this@MainActivity)).host) {
                val api = Config.apiOverride(this@MainActivity)
                if (api.isNotEmpty()) {
                    return WebResourceResponse("text/javascript", "utf-8", 200, "OK",
                        mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(Config.configJs(api).toByteArray()))
                }
            }
            return null
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val u = request.url
            if ((u.scheme == "http" || u.scheme == "https") && Config.isOwnHost(this@MainActivity, u)) return false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE))
            } catch (_: ActivityNotFoundException) {
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            progress.visibility = View.VISIBLE
        }

        override fun onPageFinished(view: WebView, url: String) {
            progress.visibility = View.GONE
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) view.evaluateJavascript(NativeBridge.BOOT_JS, null)
            view.evaluateJavascript("window.__pwSetNav && __pwSetNav(${nav.visibility == View.VISIBLE})", null)
            Uri.parse(url).path?.let { if (routePath != it) onRoute(it, routeName) }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            findViewById<TextView>(R.id.offline_detail).text =
                getString(R.string.offline_detail, Uri.parse(Config.siteUrl(this@MainActivity)).host, error.description)
            offline.visibility = View.VISIBLE
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            recreate()      // the GPU process died (a long 3D session on a small phone): start fresh, not crash
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            progress.setProgressCompat(newProgress, true)
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            val pick = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            // .py has no reliable MIME type on Android: only filter for images (livery), let bot uploads pick any file
            val accept = params.acceptTypes.filter { it.isNotBlank() }
            if (accept.isNotEmpty() && accept.all { it.startsWith("image/") }) {
                pick.type = "image/*"
                pick.putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
            }
            return try {
                pickFiles.launch(Intent.createChooser(pick, params.title ?: getString(R.string.choose_file)))
                true
            } catch (e: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }
    }
}
