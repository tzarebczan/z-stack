package org.zstack.aleo

import android.app.ActivityManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.Closeable
import java.io.File

/**
 * Lets a page prove with this app: `findAleoNativeApp` of `@z-stack/aleo` finds the bridge there.
 *
 * Create it before the web view loads anything, and call [reset] from `WebViewClient.onPageStarted`, both on the main
 * thread. Pages of other origins, and frames, get no answers.
 *
 * @param origin the only one whose page may prove, such as `https://wallet.example`
 * @param onActive whether a call is running, on the main thread, for example to keep the screen on
 */
class AleoWebBridge private constructor(
    webView: WebView,
    origin: String,
    setupUrl: String,
    threads: Int,
    onActive: (Boolean) -> Unit,
) : Closeable {
    private var page: JavaScriptReplyProxy? = null

    /** `webView.post` would wait until the web view is in a window. */
    private val main = Handler(Looper.getMainLooper())
    private val host: AleoProverHost = AleoProverHost(
        File(webView.context.cacheDir, "aleo-setup"),
        setupUrl,
        threads,
        onActive = { active -> main.post { onActive(active) } },
        reply = ::send,
    )

    init {
        val origins = setOf(origin)
        WebViewCompat.addWebMessageListener(webView, "aleoNativeProver", origins) { _, message, _, isMainFrame, reply ->
            // Reading the text of another type throws.
            if (isMainFrame && message.type == WebMessageCompat.TYPE_STRING) {
                page = reply
                message.data?.let(host::receive)
            }
        }
        val info = "{ protocol: 1, threads: $threads, lowMemory: ${hasLowMemory(webView.context)} }"
        val script = "if (window === window.top) window.aleoNativeProverInfo = $info;"
        WebViewCompat.addDocumentStartJavaScript(webView, script, origins)
    }

    /** [reset] runs on the main thread too, so that no answer reaches a later page. */
    private fun send(session: String, answer: String) {
        main.post { if (host.isCurrent(session)) page?.postMessage(answer) }
    }

    /** Ends the proofs of the page that was there before. */
    fun reset() {
        page = null
        host.reset()
    }

    override fun close() {
        reset()
        host.close()
    }

    companion object {
        /** Phones sold with 4 GB report less. A proof takes about 1.3 GB. */
        private const val ENOUGH_BYTES = 3_000_000_000L

        /** Returns null if the phone's web view is too old. The page then proves without the app. */
        fun create(
            webView: WebView,
            origin: String,
            setupUrl: String,
            threads: Int = AleoProverHost.defaultThreads(),
            onActive: (Boolean) -> Unit = {},
        ): AleoWebBridge? {
            val features = listOf(WebViewFeature.WEB_MESSAGE_LISTENER, WebViewFeature.DOCUMENT_START_SCRIPT)
            if (!features.all(WebViewFeature::isFeatureSupported)) return null
            return AleoWebBridge(webView, origin, setupUrl, threads, onActive)
        }

        private fun hasLowMemory(context: Context): Boolean {
            val manager = context.getSystemService(ActivityManager::class.java)
            val memory = ActivityManager.MemoryInfo().also(manager::getMemoryInfo)
            return manager.isLowRamDevice || memory.totalMem < ENOUGH_BYTES
        }
    }
}
