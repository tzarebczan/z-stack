package org.zstack.aleo

import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Proves a real transfer on the device, with the messages that a page would send. Downloads 91 MB the first time. */
@RunWith(AndroidJUnit4::class)
class AleoProverHostTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val directory = File(instrumentation.targetContext.cacheDir, "aleo-setup")
    private val answers = LinkedBlockingQueue<JSONObject>()
    private val host = AleoProverHost(directory, MIRROR) { _, answer -> answers.add(JSONObject(answer)) }
    private val fixture by lazy {
        JSONObject(instrumentation.context.assets.open("transfer.json").use { String(it.readBytes()) })
    }

    @After
    fun close() {
        host.close()
        assertTrue(host.awaitClosed(30))
    }

    private fun send(session: String, id: Int, call: String, fields: JSONObject = JSONObject()) =
        host.receive(fields.put("session", session).put("id", id).put("call", call).toString())

    /** The answer to a call, after its progress. */
    private fun answer(session: String, id: Int, minutes: Long = 15): JSONObject {
        while (true) {
            val answer = answers.poll(minutes, TimeUnit.MINUTES) ?: throw AssertionError("No answer to call $id")
            assertEquals(session, answer.getString("session"))
            assertEquals(id, answer.getInt("id"))
            if (!answer.has("progress")) return answer
        }
    }

    private fun start(exponent: Int) = JSONObject().put("options", JSONObject().put("setupExponent", exponent))

    private fun load(session: String) {
        send(session, 0, "start", start(19))
        val started = answer(session, 0)
        assertTrue(started.toString(), started.has("result"))
        val keys = fixture.getJSONObject("verifyingKeys")
        val programs = fixture.getJSONArray("programs")
        val known = JSONArray(keys.keys().asSequence().map(keys::getString).toList())
        send(session, 1, "load", JSONObject().put("programs", programs).put("verifyingKeys", known))
        assertTrue(answer(session, 1).has("result"))
    }

    private fun proof() = JSONObject().put(
        "request",
        JSONObject()
            .put("authorization", fixture.getString("authorization"))
            .put("fee", fixture.getString("fee"))
            .put("height", fixture.getInt("height"))
            .put("statePaths", fixture.getJSONArray("paths")),
    )

    @Test
    fun provesATransfer() {
        load("a")
        for (id in 2..3) {
            val start = System.nanoTime()
            send("a", id, "prove", proof())
            val answer = answer("a", id)
            assertTrue(answer.toString().take(500), answer.has("result"))
            val transaction = JSONObject(answer.getString("result"))
            assertTrue(transaction.getString("id").startsWith("at1"))
            assertTrue(transaction.getJSONObject("fee").has("proof"))
            Log.i("AleoProver", "proved in ${(System.nanoTime() - start) / 1_000_000} ms")
        }
    }

    @Test
    fun aNewSessionEndsTheOneBefore() {
        load("a")
        send("a", 2, "prove", proof())
        assertEquals("proving", answers.poll(1, TimeUnit.MINUTES)!!.getJSONObject("progress").getString("stage"))
        Thread.sleep(2_000)
        val start = System.nanoTime()
        send("b", 0, "start", start(16))
        // Nothing more is heard of the first, whose proof would take much longer than this.
        assertTrue(answer("b", 0).has("result"))
        assertTrue(System.nanoTime() - start < 20_000_000_000)
    }

    @Test
    fun replacementWaitsForTheOtherHostAndCanCancelWhileWaiting() {
        // Exponent 15 uses only embedded setup files. Neither host needs a download or a proof.
        send("a", 0, "start", start(15))
        assertTrue(answer("a", 0).has("result"))
        val activity = LinkedBlockingQueue<Boolean>()
        val replies = LinkedBlockingQueue<JSONObject>()
        val next = AleoProverHost(directory, MIRROR, onActive = { activity.add(it) }) { _, text ->
            replies.add(JSONObject(text))
        }
        fun begin(id: String) {
            next.receive(start(15).put("session", id).put("call", "start").put("id", 0).toString())
            assertEquals(true, activity.poll(5, TimeUnit.SECONDS))
            assertNull("The first host still owns the prover", activity.poll(1, TimeUnit.SECONDS))
        }
        try {
            begin("abandoned")
            next.reset()
            assertEquals(false, activity.poll(5, TimeUnit.SECONDS))
            begin("replacement")
            host.close()
            val result = replies.poll(30, TimeUnit.SECONDS) ?: throw AssertionError("The replacement never started")
            assertEquals("replacement", result.getString("session"))
            assertTrue(result.toString(), result.has("result"))
        } finally {
            next.close()
            assertTrue(next.awaitClosed(30))
        }
    }

    @Test
    fun failedStartReleasesTheProverWithoutWaitingForReset() {
        send("a", 0, "start", start(99))
        assertTrue(answer("a", 0).has("error"))
        val replies = LinkedBlockingQueue<JSONObject>()
        val next = AleoProverHost(directory, MIRROR) { _, text -> replies.add(JSONObject(text)) }
        try {
            next.receive(start(15).put("session", "b").put("call", "start").put("id", 0).toString())
            val result = replies.poll(30, TimeUnit.SECONDS) ?: throw AssertionError("The failed start kept the prover")
            assertTrue(result.toString(), result.has("result"))
        } finally {
            next.close()
            assertTrue(next.awaitClosed(30))
        }
    }

    @Test
    fun replacesADamagedFile() {
        // Without files that only the other tests need.
        directory.deleteRecursively()
        send("a", 0, "start", start(16))
        assertTrue(answer("a", 0).has("result"))
        val file = directory.listFiles()!!.first()
        file.writeBytes(ByteArray(file.length().toInt()))
        send("b", 0, "start", start(16))
        assertTrue(answer("b", 0).has("result"))
        assertFalse(file.readBytes().all { it == 0.toByte() })
    }

    @Test
    fun refusesWhatIsNotForPages() {
        send("a", 0, "start", start(16))
        assertTrue(answer("a", 0).has("result"))
        send("a", 1, "start", start(16))
        assertEquals("The prover has already started", answer("a", 1).getString("error"))
        send("a", 2, "add", JSONObject().put("name", "neg-powers-of-beta-15.usrs"))
        assertEquals("There is no call add", answer("a", 2).getString("error"))
        assertTrue(host.isCurrent("a"))
        host.reset()
        assertFalse(host.isCurrent("a"))
    }

    private companion object {
        const val MIRROR = "https://s3.us-west-1.amazonaws.com/mainnet.parameters"
    }
}
