# The JavaScript bridge is called by name from the page.
-keepclassmembers class app.pitwall.android.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
