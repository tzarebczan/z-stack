package org.zstack.aleo

import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/** A call that the prover refused. After a [fatal] error it answers nothing else. */
class AleoProverException(message: String, val fatal: Boolean) : Exception(message)

/** Proves transactions. Calls block and run one at a time. Only [interrupt] may come from another thread meanwhile. */
internal class AleoEngine(setup: File, threads: Int) {
    private val engine = AleoProverLibrary.open(setup.path.toByteArray(), threads)
    @Volatile private var closed = false

    init {
        if (engine == 0L) throw AleoProverException("The prover's threads did not start", true)
    }

    /** Returns `result`, which is [JSONObject.NULL] for calls without one. */
    fun call(message: JSONObject): Any {
        check(!closed)
        val answer = AleoProverLibrary.call(engine, message.toString().toByteArray())
            ?: throw AleoProverException("There is not enough memory", true)
        val json = JSONObject(String(answer))
        if (json.has("error")) throw AleoProverException(json.getString("error"), json.optBoolean("fatal"))
        return json.get("result")
    }

    fun missing(exponent: Int): List<SetupFile> {
        val files = call(JSONObject().put("call", "missing").put("setupExponent", exponent)) as JSONArray
        return List(files.length()) { files.getJSONObject(it) }.map { SetupFile(it.getString("name"), it.getLong("size")) }
    }

    /** Checks a file and loads it. One that is wrong is deleted. */
    fun add(file: SetupFile) {
        call(JSONObject().put("call", "add").put("name", file.name))
    }

    @Synchronized
    fun interrupt() {
        if (!closed) AleoProverLibrary.interrupt(engine)
    }

    @Synchronized
    fun close() {
        if (!closed) AleoProverLibrary.close(engine)
        closed = true
    }
}
