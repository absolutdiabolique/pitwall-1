package app.pitwall.android

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.FileNotFoundException

/**
 * Serves the copy of static/ that ships in the APK at https://appassets.androidplatform.net/,
 * the way Vercel serves it: real files by path, every other path falls back to index.html (the viewer
 * routes on the client), and /config.js is written by the app so it points at the right race server.
 */
class BundledSite(private val ctx: Context) {
    fun serve(uri: Uri): WebResourceResponse {
        var path = (uri.path ?: "/").trimStart('/')
        if (path == "config.js") {
            return text("text/javascript", Config.configJs(Config.resolveApi(ctx)))
        }
        val last = path.substringAfterLast('/')
        if (path.isEmpty() || !last.contains('.')) path = "index.html"
        return try {
            val stream = ctx.assets.open("www/$path")
            WebResourceResponse(mime(path), if (isText(path)) "utf-8" else null, 200, "OK", headers(), stream)
        } catch (e: FileNotFoundException) {
            WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers(), ByteArrayInputStream(ByteArray(0)))
        }
    }

    private fun text(mime: String, body: String) =
        WebResourceResponse(mime, "utf-8", 200, "OK", headers(), ByteArrayInputStream(body.toByteArray()))

    private fun headers() = mapOf("Access-Control-Allow-Origin" to "*", "Cache-Control" to "no-cache")

    companion object {
        private val TYPES = mapOf(
            "html" to "text/html", "js" to "text/javascript", "mjs" to "text/javascript", "css" to "text/css",
            "json" to "application/json", "svg" to "image/svg+xml", "png" to "image/png", "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg", "webp" to "image/webp", "gif" to "image/gif", "ico" to "image/x-icon",
            "glb" to "model/gltf-binary", "gltf" to "model/gltf+json", "wasm" to "application/wasm",
            "woff" to "font/woff", "woff2" to "font/woff2", "ttf" to "font/ttf", "mp3" to "audio/mpeg",
            "ogg" to "audio/ogg", "wav" to "audio/wav", "txt" to "text/plain", "py" to "text/plain", "md" to "text/plain",
        )
        fun mime(path: String) = TYPES[path.substringAfterLast('.', "").lowercase()] ?: "application/octet-stream"
        private fun isText(path: String) = mime(path).let { it.startsWith("text/") || it.endsWith("json") || it.endsWith("svg+xml") }
    }
}
