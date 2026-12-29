package com.spencer.echopanel

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import kotlin.math.PI
import kotlin.math.sin

private const val DEFAULT_PANEL_URL = "https://assistant.ts.blasters.app/?panel=echo-show"
private const val PREFS = "echo-panel"
private const val TAG = "MainActivity"

/**
 * The panel, full screen, as the device's home screen.
 *
 * A WebView and nothing else: no microphone, no service, nothing running
 * while the screen is not this one. The one thing the page is handed that a
 * browser would not give it is a chime for a timer that has ended, because
 * the Echo's amplifier needs a lead-in a web page cannot give it.
 */
class MainActivity : Activity() {
    private lateinit var webView: WebView
    private lateinit var status: TextView
    private var chime: AudioTrack? = null
    private var destroyed = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_MUSIC
        applyIntentSettings(intent)
        webView = WebView(this)
        status = TextView(this).apply {
            text = "Loading Echo Panel..."
            setTextColor(0xffffffff.toInt())
            setBackgroundColor(0xff08090c.toInt())
            textSize = 18f
            gravity = Gravity.CENTER
        }
        val root = FrameLayout(this)
        val fill = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        root.addView(webView, fill)
        root.addView(status, fill)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        webView.keepScreenOn = true
        setContentView(root)
        hideSystemUi()
        configureWebView()
        webView.addJavascriptInterface(NativeBridge(), "CiscoNavigatorAndroid")
        prepareChime()
        webView.loadUrl(panelUrl())
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (applyIntentSettings(intent)) webView.loadUrl(panelUrl())
    }

    override fun onDestroy() {
        destroyed = true
        chime?.release()
        webView.destroy()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemUi()
    }

    override fun onBackPressed() {
        webView.evaluateJavascript("document.querySelector('[role=dialog] [aria-label=Close]')?.click()", null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            setSupportZoom(false)
        }
        webView.webChromeClient = object : WebChromeClient() {
            // The panel uses neither the microphone nor the camera, and the
            // app holds no permission for either: whatever a page asks for is refused.
            override fun onPermissionRequest(request: PermissionRequest) {
                request.deny()
            }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = !trusted(request.url)

            override fun onPageFinished(view: WebView, url: String) {
                status.visibility = View.GONE
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (request.method != "GET" || !trusted(request.url)) return null
                val path = request.url.path ?: return null
                val asset = when {
                    path == "/" || path == "/index.html" -> "panel/index.html"
                    path.startsWith("/a/") && !path.contains("..") -> "panel" + path
                    else -> return null
                }
                val mime = when {
                    asset.endsWith(".html") -> "text/html"
                    asset.endsWith(".js") -> "application/javascript"
                    asset.endsWith(".css") -> "text/css"
                    asset.endsWith(".woff2") -> "font/woff2"
                    asset.endsWith(".svg") -> "image/svg+xml"
                    else -> "application/octet-stream"
                }
                return runCatching {
                    WebResourceResponse(mime, "utf-8", 200, "OK", mapOf("Cache-Control" to "no-store"), assets.open(asset))
                }.getOrNull()
            }
        }
    }

    private fun trusted(uri: Uri): Boolean {
        val panel = Uri.parse(panelUrl())
        return uri.scheme == panel.scheme && uri.host == panel.host && uri.port == panel.port
    }

    private fun panelUrl(): String =
        getSharedPreferences(PREFS, MODE_PRIVATE).getString("panel_url", DEFAULT_PANEL_URL) ?: DEFAULT_PANEL_URL

    /**
     * The setting sent with `adb shell am start ... --es panel_url <value>`.
     *
     * This activity is exported -- it is the launcher and the HOME screen -- so
     * any app on the device can send it the same intent. The panel URL is not
     * an ordinary setting: its origin is the one this WebView trusts, which is
     * served the panel's bundled client and handed the native bridge. So a
     * change of ORIGIN is never applied silently. It is put on the screen and
     * applied only when somebody at the device accepts it, which costs one tap
     * when provisioning over adb and stops another app repointing the panel at
     * a page of its own. A change within the same origin (a different
     * `?panel=` id, say) cannot move that trust and is applied directly.
     *
     * Returns true when something was applied now; an origin change applies
     * later, from the dialog.
     */
    private fun applyIntentSettings(intent: Intent?): Boolean {
        if (intent == null) return false
        var changed = false

        intent.getStringExtra("panel_url")?.trim()?.takeIf { it.isNotEmpty() }?.let { requested ->
            when {
                !requested.startsWith("https://") -> Log.w(TAG, "Ignoring panel_url: only https:// is accepted")
                sameOrigin(Uri.parse(requested), Uri.parse(panelUrl())) -> {
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("panel_url", requested).apply()
                    changed = true
                }
                else -> confirmPanelUrl(requested)
            }
        }

        // Consumed. getIntent() is read again whenever the activity is
        // recreated, and must neither ask a second time nor re-apply a value
        // that has been changed since.
        intent.removeExtra("panel_url")
        return changed
    }

    private fun sameOrigin(a: Uri, b: Uri): Boolean =
        a.scheme == b.scheme && a.host == b.host && a.port == b.port

    /** Ask on the screen before trusting a different server. See applyIntentSettings. */
    private fun confirmPanelUrl(requested: String) {
        val current = Uri.parse(panelUrl()).host ?: "the current server"
        val next = Uri.parse(requested).host ?: requested
        AlertDialog.Builder(this)
            .setTitle("Change the panel's server?")
            .setMessage(
                "Something on this device asked to load the panel from\n\n$requested\n\n" +
                    "instead of $current. This screen will show whatever that server sends.",
            )
            .setPositiveButton("Use $next") { _, _ ->
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("panel_url", requested).apply()
                if (::webView.isInitialized) webView.loadUrl(panelUrl())
            }
            .setNegativeButton("Keep $current", null)
            .show()
    }

    private inner class NativeBridge {
        /** A timer on the panel has ended. Called every two seconds until it is dismissed. */
        @JavascriptInterface fun playTimerAlert() { runOnUiThread { if (!destroyed) playChime() } }
    }

    private fun prepareChime() {
        runCatching {
            val rate = 48000
            // Include a short lead-in and tail so the Echo amplifier has time to wake.
            val pcm = ShortArray(rate * 600 / 1000) { i ->
                val t = i.toDouble() / rate - 0.06
                if (t < 0 || t > 0.22) 0 else {
                    val envelope = sin(PI * t / 0.22)
                    (sin(2 * PI * (880 * t + 700 * t * t)) * envelope * 18000).toInt().toShort()
                }
            }
            chime = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                .setAudioFormat(AudioFormat.Builder().setSampleRate(rate).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(pcm.size * 2).build().also {
                    check(it.write(pcm, 0, pcm.size) == pcm.size)
                }
        }.onFailure { Log.e(TAG, "Chime initialization failed", it) }
    }

    private fun playChime() {
        runCatching {
            chime?.apply { stop(); reloadStaticData(); setPlaybackHeadPosition(0); play() }
        }.onFailure { Log.e(TAG, "Chime playback failed", it) }
    }

    private fun hideSystemUi() {
        if (Build.VERSION.SDK_INT >= 30) window.decorView.windowInsetsController?.hide(WindowInsets.Type.systemBars())
        else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        }
    }
}
