package org.zstack.aleo

import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AleoProverHostUnitTest {
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("aleo-prover-host-test").toFile()
    }

    @After
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    private class FakeEngine(
        private val missingProvider: (Int) -> List<SetupFile> = { emptyList() },
        private val onCall: (JSONObject) -> Any = { call ->
            when (call.getString("call")) {
                "start" -> JSONObject().put("threads", 2).put("gpu", false)
                else -> JSONObject.NULL
            }
        },
    ) : ProverEngine {
        val added = mutableListOf<String>()
        val interrupted = AtomicInteger(0)
        val closed = AtomicInteger(0)

        override fun call(message: JSONObject): Any = onCall(message)
        override fun missing(exponent: Int): List<SetupFile> = missingProvider(exponent)
        override fun add(file: SetupFile) {
            added.add(file.name)
        }
        override fun interrupt() {
            interrupted.incrementAndGet()
        }
        override fun close() {
            closed.incrementAndGet()
        }
    }

    private fun startMsg(session: String, id: Int = 0, exponent: Int = 16): String =
        JSONObject()
            .put("session", session)
            .put("id", id)
            .put("call", "start")
            .put("options", JSONObject().put("setupExponent", exponent))
            .toString()

    private fun callMsg(session: String, id: Int, call: String, extra: JSONObject = JSONObject()): String =
        extra.put("session", session).put("id", id).put("call", call).toString()

    private fun verifyReplacementAcquiresSlotImmediately() {
        val replies = LinkedBlockingQueue<JSONObject>()
        val replacement = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = "http://127.0.0.1:1",
            threads = 1,
            onActive = {},
            reply = { _, text -> replies.add(JSONObject(text)) },
            setup = SetupFiles(tempDir, "http://127.0.0.1:1"),
            openEngine = { _, _ -> FakeEngine() },
        )
        try {
            replacement.receive(startMsg("replacement", 0, 15))
            val answer = replies.poll(3, TimeUnit.SECONDS)
                ?: throw AssertionError("Replacement host could not acquire prover slot promptly")
            assertEquals("replacement", answer.getString("session"))
            assertTrue("Expected replacement start to succeed: $answer", answer.has("result"))
        } finally {
            replacement.close()
            assertTrue(replacement.awaitClosed(5))
        }
    }

    @Test
    fun cancelDuringRetryBackoffAbortsImmediatelyWithoutSecondRequestAndReleasesSlot() {
        val requestCount = AtomicInteger(0)
        val firstRequestHandled = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
        server.createContext("/") { exchange ->
            requestCount.incrementAndGet()
            exchange.sendResponseHeaders(503, -1)
            exchange.close()
            firstRequestHandled.countDown()
        }
        server.start()
        val url = "http://127.0.0.1:${server.address.port}"
        val engine = FakeEngine(missingProvider = { listOf(SetupFile("powers.usrs", 16)) })
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = url,
            threads = 1,
            onActive = {},
            reply = { _, _ -> },
            // 3s base => first retry sleep is 6s if backoff is not interruptible.
            setup = SetupFiles(tempDir, url, attempts = 4, stallMs = 5_000, backoffBaseMs = 3_000L),
            openEngine = { _, _ -> engine },
        )
        try {
            host.receive(startMsg("s1"))
            assertTrue("First HTTP request never arrived", firstRequestHandled.await(3, TimeUnit.SECONDS))
            // Allow worker to enter retry sleep.
            Thread.sleep(60)
            val cancelStart = System.nanoTime()
            host.close()
            assertTrue("Cancelled host stayed blocked in retry sleep", host.awaitClosed(2))
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStart)
            assertTrue("Expected fast wake-up from backoff sleep, took ${elapsedMs}ms", elapsedMs < 1_500)
            assertEquals("Cancelled download must not start a second HTTP attempt", 1, requestCount.get())
            assertEquals(1, engine.closed.get())

            verifyReplacementAcquiresSlotImmediately()
        } finally {
            host.close()
            server.stop(0)
        }
    }

    @Test
    fun cancelDuringStalledResponseHeadersDisconnectsAndReleasesSlotPromptly() {
        val connected = CountDownLatch(1)
        val sockets = mutableListOf<Socket>()
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        val acceptor = Thread {
            runCatching {
                val client = server.accept()
                synchronized(sockets) { sockets.add(client) }
                connected.countDown()
                // Hold connection open without sending any response headers.
                client.getInputStream().read()
            }
        }.apply { isDaemon = true; start() }

        val url = "http://127.0.0.1:${server.localPort}"
        val engine = FakeEngine(missingProvider = { listOf(SetupFile("stalled.usrs", 16)) })
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = url,
            threads = 1,
            onActive = {},
            reply = { _, _ -> },
            setup = SetupFiles(tempDir, url, attempts = 3, stallMs = 20_000, backoffBaseMs = 2_000L),
            openEngine = { _, _ -> engine },
        )
        try {
            host.receive(startMsg("s-stall"))
            assertTrue("Worker never connected to stalled server", connected.await(3, TimeUnit.SECONDS))
            val cancelStart = System.nanoTime()
            host.close()
            assertTrue("Cancelled host held prover slot waiting on stalled headers", host.awaitClosed(3))
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStart)
            assertTrue("Expected prompt cancel on stalled headers, took ${elapsedMs}ms", elapsedMs < 2_500)
            assertEquals(1, engine.closed.get())

            verifyReplacementAcquiresSlotImmediately()
        } finally {
            host.close()
            runCatching { server.close() }
            synchronized(sockets) { sockets.forEach { runCatching { it.close() } } }
            acceptor.join(1_000)
        }
    }

    @Test
    fun overallDeadlineCoversConnectionAndResponseHeaders() {
        val connected = CountDownLatch(1)
        val sockets = mutableListOf<Socket>()
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        val acceptor = Thread {
            runCatching {
                val client = server.accept()
                synchronized(sockets) { sockets.add(client) }
                connected.countDown()
                Thread.sleep(10_000)
            }
        }.apply { isDaemon = true; start() }

        val url = "http://127.0.0.1:${server.localPort}"
        val replies = LinkedBlockingQueue<JSONObject>()
        val engine = FakeEngine(missingProvider = { listOf(SetupFile("slow-headers.usrs", 16)) })
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = url,
            threads = 1,
            onActive = {},
            reply = { _, text -> replies.add(JSONObject(text)) },
            // Overall deadline is 250ms while per-socket stall timeout is 20s.
            setup = SetupFiles(tempDir, url, attempts = 1, stallMs = 20_000, limitNs = TimeUnit.MILLISECONDS.toNanos(250)),
            openEngine = { _, _ -> engine },
        )
        try {
            val startedAt = System.nanoTime()
            host.receive(startMsg("s-deadline"))
            assertTrue(connected.await(3, TimeUnit.SECONDS))
            val answer = replies.poll(3, TimeUnit.SECONDS)
                ?: throw AssertionError("Download did not obey overall deadline during response headers")
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt)
            assertTrue("Expected deadline failure well before 20s stall timeout, took ${elapsedMs}ms", elapsedMs < 3_000)
            assertTrue("Expected error reply: $answer", answer.has("error"))
            assertEquals("The download is too slow", answer.getString("error"))
            assertEquals(1, engine.closed.get())

            verifyReplacementAcquiresSlotImmediately()
        } finally {
            host.close()
            assertTrue(host.awaitClosed(3))
            runCatching { server.close() }
            synchronized(sockets) { sockets.forEach { runCatching { it.close() } } }
            acceptor.join(1_000)
        }
    }

    @Test
    fun cancelDuringPostStartSetupCallReleasesSlotPromptly() {
        val connected = CountDownLatch(1)
        val sockets = mutableListOf<Socket>()
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        val acceptor = Thread {
            runCatching {
                val client = server.accept()
                synchronized(sockets) { sockets.add(client) }
                connected.countDown()
                client.getInputStream().read()
            }
        }.apply { isDaemon = true; start() }

        val url = "http://127.0.0.1:${server.localPort}"
        val replies = LinkedBlockingQueue<JSONObject>()
        val engine = FakeEngine(missingProvider = { exp ->
            if (exp <= 15) emptyList() else listOf(SetupFile("late.usrs", 16))
        })
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = url,
            threads = 1,
            onActive = {},
            reply = { _, text -> replies.add(JSONObject(text)) },
            setup = SetupFiles(tempDir, url, attempts = 3, stallMs = 20_000),
            openEngine = { _, _ -> engine },
        )
        try {
            host.receive(startMsg("s-setup", 0, 15))
            assertTrue(replies.poll(3, TimeUnit.SECONDS)!!.has("result"))

            host.receive(callMsg("s-setup", 1, "setup", JSONObject().put("setupExponent", 19)))
            assertTrue(connected.await(3, TimeUnit.SECONDS))
            host.close()
            assertTrue("Host stayed blocked after cancelling post-start setup", host.awaitClosed(3))
            assertEquals(1, engine.closed.get())

            verifyReplacementAcquiresSlotImmediately()
        } finally {
            host.close()
            runCatching { server.close() }
            synchronized(sockets) { sockets.forEach { runCatching { it.close() } } }
            acceptor.join(1_000)
        }
    }

    @Test
    fun outOfMemoryErrorDuringCallReleasesSlotAndReturnsRecoverableFatalError() {
        val replies = LinkedBlockingQueue<JSONObject>()
        val engine = FakeEngine(onCall = { call ->
            when (call.getString("call")) {
                "start" -> JSONObject().put("threads", 2).put("gpu", false)
                "prove" -> throw OutOfMemoryError("simulated Java byte[] allocation failure")
                else -> JSONObject.NULL
            }
        })
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = "http://127.0.0.1:1",
            threads = 1,
            onActive = {},
            reply = { _, text -> replies.add(JSONObject(text)) },
            setup = SetupFiles(tempDir, "http://127.0.0.1:1"),
            openEngine = { _, _ -> engine },
        )
        try {
            host.receive(startMsg("oom", 0, 15))
            assertTrue(replies.poll(3, TimeUnit.SECONDS)!!.has("result"))

            host.receive(callMsg("oom", 1, "prove"))
            // Skip "proving" progress message.
            val progress = replies.poll(3, TimeUnit.SECONDS)!!
            assertTrue(progress.has("progress"))
            val answer = replies.poll(3, TimeUnit.SECONDS)
                ?: throw AssertionError("OutOfMemoryError did not produce a recoverable reply")
            assertEquals("There is not enough memory", answer.getString("error"))
            assertTrue(answer.getBoolean("fatal"))
            assertEquals("Engine must be closed immediately on OOM", 1, engine.closed.get())

            // Dead session must reject any further calls without reacquiring the prover.
            host.receive(callMsg("oom", 2, "quote"))
            val afterDead = replies.poll(3, TimeUnit.SECONDS)!!
            assertTrue(afterDead.has("error"))
            assertTrue(afterDead.getBoolean("fatal"))

            // Prover slot must already be free for a replacement host even before host.close().
            verifyReplacementAcquiresSlotImmediately()
        } finally {
            host.close()
            assertTrue(host.awaitClosed(5))
        }
    }

    @Test
    fun fatalMemoryExceptionFromClearedJniNullResultReleasesSlotImmediately() {
        val replies = LinkedBlockingQueue<JSONObject>()
        val engine = FakeEngine(onCall = { call ->
            when (call.getString("call")) {
                "start" -> JSONObject().put("threads", 2).put("gpu", false)
                // Exact exception AleoEngine.call throws when JNI clears OOM and returns null.
                "quote" -> throw AleoProverException("There is not enough memory", true)
                else -> JSONObject.NULL
            }
        })
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = "http://127.0.0.1:1",
            threads = 1,
            onActive = {},
            reply = { _, text -> replies.add(JSONObject(text)) },
            setup = SetupFiles(tempDir, "http://127.0.0.1:1"),
            openEngine = { _, _ -> engine },
        )
        try {
            host.receive(startMsg("jni-null", 0, 15))
            assertTrue(replies.poll(3, TimeUnit.SECONDS)!!.has("result"))

            host.receive(callMsg("jni-null", 1, "quote"))
            val answer = replies.poll(3, TimeUnit.SECONDS)!!
            assertEquals("There is not enough memory", answer.getString("error"))
            assertTrue(answer.getBoolean("fatal"))
            assertEquals(1, engine.closed.get())

            verifyReplacementAcquiresSlotImmediately()
        } finally {
            host.close()
            assertTrue(host.awaitClosed(5))
        }
    }

    @Test
    fun nonFatalErrorKeepsSessionAliveAndCancelDispatchesOffCallerThread() {
        val replies = LinkedBlockingQueue<JSONObject>()
        val engine = FakeEngine()
        val host = AleoProverHost(
            setupDirectory = tempDir,
            setupUrl = "http://127.0.0.1:1",
            threads = 1,
            onActive = {},
            reply = { _, text -> replies.add(JSONObject(text)) },
            setup = SetupFiles(tempDir, "http://127.0.0.1:1"),
            openEngine = { _, _ -> engine },
        )
        try {
            host.receive(startMsg("ok", 0, 15))
            assertTrue(replies.poll(3, TimeUnit.SECONDS)!!.has("result"))

            host.receive(callMsg("ok", 1, "add"))
            val refused = replies.poll(3, TimeUnit.SECONDS)!!
            assertEquals("There is no call add", refused.getString("error"))
            assertFalse(refused.getBoolean("fatal"))
            assertEquals(0, engine.closed.get())

            host.receive(callMsg("ok", 2, "quote"))
            assertTrue(replies.poll(3, TimeUnit.SECONDS)!!.has("result"))
        } finally {
            host.close()
            assertTrue(host.awaitClosed(5))
        }

        // Verify Cancellation runs disconnect callbacks on a worker thread, not the caller thread.
        val callerThread = Thread.currentThread()
        val ranOn = AtomicReference<Thread>()
        val ran = CountDownLatch(1)
        val cancellation = Cancellation()
        cancellation.set {
            ranOn.set(Thread.currentThread())
            ran.countDown()
        }
        cancellation.cancel()
        assertTrue(ran.await(2, TimeUnit.SECONDS))
        assertNotEquals("Cancel disconnect action must not run on the caller/UI thread", callerThread, ranOn.get())
    }
}
