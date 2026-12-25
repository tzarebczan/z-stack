package org.zstack.aleo

import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/** A call that the prover refused. After a [fatal] error it answers nothing else. */
class AleoProverException(message: String, val fatal: Boolean) : Exception(message)

/** Internal contract for a native prover engine so host lifecycle and setup tests can run on the JVM. */
internal interface ProverEngine {
    fun call(message: JSONObject): Any
    fun missing(exponent: Int): List<SetupFile>
    fun add(file: SetupFile)
    fun interrupt()
    fun close()
}

/** Proves transactions. Calls block and run one at a time. Only [interrupt] may come from another thread meanwhile. */
internal class AleoEngine(setup: File, threads: Int) : ProverEngine {
    private val engine = AleoProverLibrary.open(setup.path.toByteArray(), threads)
    @Volatile private var closed = false

    init {
        if (engine == 0L) throw AleoProverException("The prover's threads did not start", true)
    }

    /** Returns `result`, which is [JSONObject.NULL] for calls without one. */
    override fun call(message: JSONObject): Any {
        check(!closed)
        val answer = try {
            AleoProverLibrary.call(engine, message.toString().toByteArray())
        } catch (_: OutOfMemoryError) {
            null
        } ?: throw AleoProverException("There is not enough memory", true)
        val json = try {
            JSONObject(String(answer))
        } catch (_: OutOfMemoryError) {
            throw AleoProverException("There is not enough memory", true)
        }
        if (json.has("error")) throw AleoProverException(json.getString("error"), json.optBoolean("fatal"))
        return json.get("result")
    }

    override fun missing(exponent: Int): List<SetupFile> {
        val files = call(JSONObject().put("call", "missing").put("setupExponent", exponent)) as JSONArray
        return List(files.length()) { files.getJSONObject(it) }.map { SetupFile(it.getString("name"), it.getLong("size")) }
    }

    /** Checks a file and loads it. One that is wrong is deleted. */
    override fun add(file: SetupFile) {
        call(JSONObject().put("call", "add").put("name", file.name))
    }

    @Synchronized
    override fun interrupt() {
        if (!closed) AleoProverLibrary.interrupt(engine)
    }

    @Synchronized
    override fun close() {
        if (!closed) AleoProverLibrary.close(engine)
        closed = true
    }
}
