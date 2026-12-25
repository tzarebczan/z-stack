package org.zstack.aleo

import java.io.Closeable
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.json.JSONException
import org.json.JSONObject

/**
 * Proves for the page in an app's web view, which uses `createAleoNativeProver` of `@z-stack/aleo`.
 *
 * [receive] takes the page's messages, and [reply] gets a session's answers, on another thread. Connect them only to a page
 * that may prove. The prover never sees the key that spends.
 *
 * @param setupDirectory where to keep up to 91 MB of public files, such as in the app's cache directory
 * @param setupUrl where to download them, which any mirror will do for: their hashes are built in
 * @param onActive whether a call is running, for example to keep the screen on
 */
class AleoProverHost internal constructor(
    setupDirectory: File,
    setupUrl: String,
    private val threads: Int,
    private val onActive: (Boolean) -> Unit,
    private val reply: (session: String, answer: String) -> Unit,
    private val setup: SetupFiles,
    private val openEngine: (File, Int) -> ProverEngine,
) : Closeable {
    constructor(
        setupDirectory: File,
        setupUrl: String,
        threads: Int = defaultThreads(),
        onActive: (Boolean) -> Unit = {},
        reply: (session: String, answer: String) -> Unit,
    ) : this(
        setupDirectory = setupDirectory,
        setupUrl = setupUrl,
        threads = threads,
        onActive = onActive,
        reply = reply,
        setup = SetupFiles(setupDirectory, setupUrl),
        openEngine = { dir, count -> AleoEngine(dir, count) },
    )

    private class Session(val id: String) {
        val cancellation = Cancellation()
        val cancelled: Boolean get() = cancellation.isCancelled
        var engine: ProverEngine? = null
        var ownsSlot = false // Only the worker acquires and releases it.
        var terminated = false // Only the worker reads and sets it.
    }

    private val directory = setupDirectory

    /** Runs this host's calls and cleanup in turn. Other hosts may still be shutting down. */
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "aleo-prover") }
    private var session: Session? = null

    /** Ignores what is not a message of `createAleoNativeProver`. */
    @Synchronized
    fun receive(message: String) {
        if (worker.isShutdown) return
        val call = try {
            JSONObject(message).apply { getString("call") }
        } catch (_: JSONException) {
            return
        }
        val id = call.optString("session")
        val current = session
        if (call.getString("call") == "close") {
            if (current?.id == id) end()
            return
        }
        val target = if (current?.id == id) current else {
            end()
            Session(id).also { session = it }
        }
        worker.execute { answer(target, call) }
    }

    /** Whether a session goes on. Its answers must not reach the page that comes after its own. */
    @Synchronized
    fun isCurrent(session: String): Boolean = this.session?.id == session

    /** Stops what is running and frees the prover's memory. The page's next call fails, and the one after starts anew. */
    @Synchronized
    fun reset() = end()

    @Synchronized
    override fun close() {
        end()
        worker.shutdown()
    }

    /** Waits until the memory is free after [close]. */
    fun awaitClosed(seconds: Long): Boolean = worker.awaitTermination(seconds, TimeUnit.SECONDS)

    private fun end() {
        val ended = session ?: return
        session = null
        ended.cancellation.cancel()
        synchronized(ended) { ended.engine?.interrupt() }
        worker.execute { release(ended) }
    }

    /** Wait on the worker only. A reset must not sit behind another host's entire proof. */
    private fun acquire(session: Session) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60)
        while (!session.cancelled) {
            if (slot.tryAcquire(100, TimeUnit.MILLISECONDS)) {
                session.ownsSlot = true
                return
            }
            if (System.nanoTime() - deadline >= 0) throw AleoProverException("Another prover is busy", true)
        }
        throw AleoProverException("The proof was cancelled", true)
    }

    /** Failed startup, fatal errors, and a queued reset can all reach here. Never hold a lock across native teardown. */
    private fun release(session: Session) {
        if (!session.ownsSlot) return
        val engine = synchronized(session) { session.engine.also { session.engine = null } }
        try {
            engine?.close()
        } finally {
            session.ownsSlot = false
            slot.release()
        }
    }

    private fun answer(session: Session, call: JSONObject) {
        if (session.cancelled) {
            release(session)
            return
        }
        val answer = JSONObject().put("session", session.id).put("id", call.optInt("id"))
        var terminate = false
        onActive(true)
        try {
            answer.put("result", run(session, call))
        } catch (_: LinkageError) {
            terminate = true
            answer.put("error", "This app was built without its prover for this device").put("fatal", true)
        } catch (_: OutOfMemoryError) {
            terminate = true
            // Release native memory and the prover slot before allocating the error reply.
            release(session)
            answer.put("error", "There is not enough memory").put("fatal", true)
        } catch (error: Exception) {
            val fatal = (error as? AleoProverException)?.fatal ?: false
            if (fatal) terminate = true
            answer.put("error", error.message ?: error.toString()).put("fatal", fatal)
        } finally {
            if (terminate) session.terminated = true
            if (terminate || session.cancelled) release(session)
            onActive(false)
        }
        if (!session.cancelled) reply(session.id, answer.toString())
    }

    private fun run(session: Session, call: JSONObject): Any {
        if (session.terminated) throw AleoProverException("The prover session has ended", true)
        return when (val name = call.getString("call")) {
            "start" -> start(session, call)
            "setup" -> {
                load(session, engine(session), call, call.getInt("setupExponent"))
                JSONObject.NULL
            }
            "load", "quote", "prove", "prepare" -> {
                if (name == "prove") report(session, call, JSONObject().put("stage", "proving"))
                engine(session).call(call)
            }
            // The engine has more, which are not for pages.
            else -> throw AleoProverException("There is no call $name", false)
        }
    }

    private fun start(session: Session, call: JSONObject): Any {
        if (session.engine != null) throw AleoProverException("The prover has already started", false)
        acquire(session)
        try {
            if (session.cancelled) throw AleoProverException("The proof was cancelled", true)
            val engine = openEngine(directory, threads)
            synchronized(session) { session.engine = engine }
            // A reset during construction had no engine to interrupt.
            if (session.cancelled) throw AleoProverException("The proof was cancelled", true)
            val started = engine.call(JSONObject().put("call", "start"))
            load(session, engine, call, call.getJSONObject("options").getInt("setupExponent"))
            return started
        } catch (error: Throwable) {
            release(session)
            throw error
        }
    }

    private fun engine(session: Session) =
        session.engine ?: throw AleoProverException("The prover has not started", true)

    private fun load(session: Session, engine: ProverEngine, call: JSONObject, exponent: Int) {
        var reported = System.nanoTime() - PROGRESS_NS
        setup.load(engine, exponent, session.cancellation) { loaded, total ->
            val now = System.nanoTime()
            if (loaded == total || now - reported > PROGRESS_NS) {
                reported = now
                val progress = JSONObject().put("stage", "downloading").put("loadedBytes", loaded).put("totalBytes", total)
                report(session, call, progress)
            }
        }
    }

    private fun report(session: Session, call: JSONObject, progress: JSONObject) {
        if (session.cancelled) return
        reply(session.id, JSONObject().put("session", session.id).put("id", call.optInt("id")).put("progress", progress).toString())
    }

    companion object {
        // One native engine per process, from construction through close, including all setup file writes.
        private val slot = Semaphore(1, true)
        private const val PROGRESS_NS = 100_000_000L

        /** More threads than this gain little and cost memory. */
        private const val MAX_THREADS = 16

        /** One per core. */
        fun defaultThreads(): Int = Runtime.getRuntime().availableProcessors().coerceIn(1, MAX_THREADS)
    }
}
