package org.zstack.aleo

import java.io.Closeable
import java.io.File
import java.util.concurrent.Executors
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
class AleoProverHost(
    setupDirectory: File,
    setupUrl: String,
    private val threads: Int = defaultThreads(),
    private val onActive: (Boolean) -> Unit = {},
    private val reply: (session: String, answer: String) -> Unit,
) : Closeable {
    private class Session(val id: String) {
        @Volatile var cancelled = false
        var engine: AleoEngine? = null
    }

    private val directory = setupDirectory
    private val setup = SetupFiles(setupDirectory, setupUrl)

    /** Runs the calls of all sessions in turn, so that there is never memory for two provers. */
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
        ended.cancelled = true
        synchronized(ended) { ended.engine }?.interrupt()
        worker.execute { synchronized(ended) { ended.engine }?.close() }
    }

    private fun answer(session: Session, call: JSONObject) {
        if (session.cancelled) return
        val answer = JSONObject().put("session", session.id).put("id", call.optInt("id"))
        onActive(true)
        try {
            answer.put("result", run(session, call))
        } catch (_: LinkageError) {
            answer.put("error", "This app was built without its prover for this device").put("fatal", true)
        } catch (error: Exception) {
            val fatal = (error as? AleoProverException)?.fatal ?: false
            answer.put("error", error.message ?: error.toString()).put("fatal", fatal)
        } finally {
            onActive(false)
        }
        if (!session.cancelled) reply(session.id, answer.toString())
    }

    private fun run(session: Session, call: JSONObject): Any = when (val name = call.getString("call")) {
        "start" -> {
            if (session.engine != null) throw AleoProverException("The prover has already started", false)
            val engine = AleoEngine(directory, threads)
            synchronized(session) { session.engine = engine }
            // It may have ended before there was an engine to interrupt.
            if (session.cancelled) engine.interrupt()
            val started = engine.call(JSONObject().put("call", "start"))
            load(session, engine, call, call.getJSONObject("options").getInt("setupExponent"))
            started
        }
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

    private fun engine(session: Session) =
        session.engine ?: throw AleoProverException("The prover has not started", true)

    private fun load(session: Session, engine: AleoEngine, call: JSONObject, exponent: Int) {
        var reported = System.nanoTime() - PROGRESS_NS
        setup.load(engine, exponent, { session.cancelled }) { loaded, total ->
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
        private const val PROGRESS_NS = 100_000_000L

        /** More threads than this gain little and cost memory. */
        private const val MAX_THREADS = 16

        /** One per core. */
        fun defaultThreads(): Int = Runtime.getRuntime().availableProcessors().coerceIn(1, MAX_THREADS)
    }
}
