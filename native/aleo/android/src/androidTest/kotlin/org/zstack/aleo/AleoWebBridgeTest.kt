package org.zstack.aleo

import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Proves for a page that uses `@z-stack/aleo`, in a web view. */
@RunWith(AndroidJUnit4::class)
class AleoWebBridgeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val results = LinkedBlockingQueue<String>()
    private var bridge: AleoWebBridge? = null
    private lateinit var webView: WebView

    private inner class PageResults {
        @JavascriptInterface
        fun done(result: String) = results.put(result)
    }

    /** Serves the test's files to every origin, and runs the test once its page is there. */
    private inner class Client(private val script: String) : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
            val name = request.url.path!!.trimStart('/')
            if (name.isEmpty()) return WebResourceResponse("text/html", "utf-8", PAGE.byteInputStream())
            if (name == "favicon.ico") return WebResourceResponse("image/x-icon", null, "".byteInputStream())
            val type = if (name.endsWith(".js")) "text/javascript" else "application/json"
            return WebResourceResponse(type, "utf-8", instrumentation.context.assets.open(name))
        }

        override fun onPageFinished(view: WebView, url: String) {
            val result = "(async () => { $script })().then(String, (error) => `failed: \${error.stack}`)"
            view.evaluateJavascript("$result.then((text) => test.done(text))", null)
        }
    }

    /** Runs `script`, the body of an async function, on a page of `origin`, and returns its result. */
    private fun run(origin: String, script: String): String {
        instrumentation.runOnMainSync {
            webView = WebView(instrumentation.targetContext)
            webView.settings.javaScriptEnabled = true
            webView.webViewClient = Client(script)
            webView.addJavascriptInterface(PageResults(), "test")
            bridge = AleoWebBridge.create(webView, "https://wallet.test", MIRROR)
            assertNotNull("This web view is too old", bridge)
            webView.loadUrl("$origin/")
        }
        return results.poll(15, TimeUnit.MINUTES) ?: throw AssertionError("The page did not answer")
    }

    @After
    fun close() = instrumentation.runOnMainSync {
        bridge?.close()
        webView.destroy()
    }

    @Test
    fun provesForThePage() {
        val result = run(
            "https://wallet.test",
            """
            aleoNativeProver.postMessage(new ArrayBuffer(8)); // Ignored.
            const app = aleo.findAleoNativeApp();
            const prover = aleo.createAleoNativeProver(app);
            const fixture = await (await fetch("/transfer.json")).json();
            const seen = new Set();
            await prover.warmUp({ onProgress: ({ stage }) => seen.add(stage) });
            await prover.load(fixture.programs, Object.values(fixture.verifyingKeys));
            const { authorization, fee, height, paths: statePaths } = fixture;
            const quote = await prover.quote(authorization, height);
            const transaction = await prover.prove({ authorization, fee, height, statePaths });
            prover.dispose();
            return JSON.stringify({
              id: JSON.parse(transaction).id,
              threads: app.threads,
              microcredits: typeof quote.microcredits,
              downloading: seen.has("downloading"),
            });
            """,
        )
        assertTrue(result, result.startsWith("{"))
        val json = JSONObject(result)
        assertTrue(json.getString("id").startsWith("at1"))
        assertEquals(AleoProverHost.defaultThreads(), json.getInt("threads"))
        assertEquals("bigint", json.getString("microcredits"))
        assertTrue(json.getBoolean("downloading"))
    }

    @Test
    fun ignoresOtherPages() {
        assertEquals("null", run("https://elsewhere.test", "return aleo.findAleoNativeApp();"))
    }

    private companion object {
        const val PAGE = "<!doctype html><script src=\"/prover.js\"></script>"
        const val MIRROR = "https://s3.us-west-1.amazonaws.com/mainnet.parameters"
    }
}
