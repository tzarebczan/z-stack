package org.zstack.aleo

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

internal class SetupFile(val name: String, val size: Long)

/** A download that would fail again. */
private class RefusedException(message: String) : IOException(message)

/** Coordinates cancellation between callers and a running setup download without doing network I/O on the caller thread. */
internal class Cancellation(
    private val dispatchCancel: (Runnable) -> Unit = { cancelExecutor.execute(it) },
) {
    private val lock = Object()
    @Volatile private var cancelled = false
    private var onCancel: (() -> Unit)? = null

    val isCancelled: Boolean get() = cancelled

    fun cancel() {
        val action = synchronized(lock) {
            if (cancelled) return
            cancelled = true
            lock.notifyAll()
            onCancel.also { onCancel = null }
        }
        if (action != null) {
            dispatchCancel(Runnable { runCatching { action() } })
        }
    }

    /** Registers [action] to run on a worker thread when cancelled (immediately if already cancelled). */
    fun set(action: (() -> Unit)?) {
        val runNow = synchronized(lock) {
            if (cancelled) {
                onCancel = null
                action
            } else {
                onCancel = action
                null
            }
        }
        if (runNow != null) {
            dispatchCancel(Runnable { runCatching { runNow() } })
        }
    }

    /** Sleeps up to [millis] ms, waking immediately on [cancel]. Returns `false` if cancelled. */
    fun sleep(millis: Long): Boolean {
        if (millis <= 0L) return !cancelled
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis)
        synchronized(lock) {
            while (!cancelled) {
                val remainingNs = deadline - System.nanoTime()
                if (remainingNs <= 0L) return true
                val waitMs = remainingNs / 1_000_000L
                val waitNs = (remainingNs % 1_000_000L).toInt()
                try {
                    lock.wait(waitMs, waitNs)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return !cancelled
                }
            }
            return false
        }
    }

    private companion object {
        val cancelExecutor = Executors.newCachedThreadPool { runnable ->
            Thread(runnable, "aleo-cancel").apply { isDaemon = true }
        }
    }
}

/** Aleo's public setup files, kept in [directory]. The prover checks what is in them. */
internal class SetupFiles(
    private val directory: File,
    private val url: String,
    private val attempts: Int = ATTEMPTS,
    private val stallMs: Int = STALL_MS,
    private val limitNs: Long = LIMIT_NS,
    private val backoffBaseMs: Long = BACKOFF_BASE_MS,
) {
    /** Loads what [engine] needs for circuits up to a size, and downloads it first where it has to. */
    fun load(engine: ProverEngine, exponent: Int, cancellation: Cancellation, onProgress: (Long, Long) -> Unit) {
        checkNotCancelled(cancellation)
        val files = engine.missing(exponent)
        val total = files.sumOf { it.size }
        var loaded = 0L
        directory.mkdirs()
        for (file in files) {
            checkNotCancelled(cancellation)
            val target = File(directory, file.name)
            val cached = target.length() == file.size
            if (!cached) download(file, target, cancellation) { onProgress(loaded + it, total) }
            checkNotCancelled(cancellation)
            try {
                engine.add(file)
            } catch (error: AleoProverException) {
                // It was damaged on the disk, and is deleted by now.
                if (!cached || error.fatal) throw error
                checkNotCancelled(cancellation)
                download(file, target, cancellation) { onProgress(loaded + it, total) }
                checkNotCancelled(cancellation)
                engine.add(file)
            }
            loaded += file.size
            onProgress(loaded, total)
        }
    }

    private fun download(file: SetupFile, target: File, cancellation: Cancellation, onProgress: (Long) -> Unit) {
        val part = File(directory, "${file.name}.part")
        val deadline = System.nanoTime() + limitNs
        var attempt = 1
        while (true) {
            checkNotCancelled(cancellation)
            if (remainingMs(deadline) <= 0L) throw IOException("The download is too slow")
            try {
                fetch(file, part, cancellation, deadline, onProgress)
                checkNotCancelled(cancellation)
                if (!part.renameTo(target)) throw IOException("Cannot save ${file.name}")
                return
            } catch (error: IOException) {
                part.delete()
                checkNotCancelled(cancellation)
                if (error is RefusedException || attempt == attempts || remainingMs(deadline) <= 0L) throw error
            } catch (error: Throwable) {
                part.delete()
                throw error
            }
            val remaining = remainingMs(deadline)
            if (remaining <= 0L) throw IOException("The download is too slow")
            val delayMs = minOf(backoffBaseMs shl attempt, remaining)
            if (!cancellation.sleep(delayMs)) throw cancelledError()
            checkNotCancelled(cancellation)
            if (remainingMs(deadline) <= 0L) throw IOException("The download is too slow")
            attempt++
        }
    }

    private fun fetch(
        file: SetupFile,
        part: File,
        cancellation: Cancellation,
        deadline: Long,
        onProgress: (Long) -> Unit,
    ) {
        checkNotCancelled(cancellation)
        val initialRemainingMs = remainingMs(deadline)
        if (initialRemainingMs <= 0L) throw IOException("The download is too slow")

        val connection = URL("$url/${file.name}").openConnection() as HttpURLConnection
        val timeoutMs = minOf(stallMs.toLong(), initialRemainingMs).coerceAtLeast(1L).toInt()
        connection.connectTimeout = timeoutMs
        connection.readTimeout = timeoutMs
        connection.setRequestProperty("Accept-Encoding", "identity")

        val done = AtomicBoolean(false)
        val timedOut = AtomicBoolean(false)
        val cancelFollowUp = AtomicReference<ScheduledFuture<*>?>(null)
        val deadlineTask = scheduler.schedule(
            {
                timedOut.set(true)
                runCatching { connection.disconnect() }
            },
            initialRemainingMs,
            TimeUnit.MILLISECONDS,
        )
        cancellation.set {
            runCatching { connection.disconnect() }
            if (!done.get()) {
                // Covers the tiny window if cancellation raced just before connect() created its socket.
                val followUp = scheduler.schedule(
                    { if (!done.get()) runCatching { connection.disconnect() } },
                    CANCEL_FOLLOW_UP_MS,
                    TimeUnit.MILLISECONDS,
                )
                cancelFollowUp.set(followUp)
                if (done.get()) followUp.cancel(false)
            }
        }

        try {
            checkNotCancelled(cancellation)
            val status = connection.responseCode
            checkNotCancelled(cancellation)
            if (timedOut.get() || remainingMs(deadline) <= 0L) throw IOException("The download is too slow")
            if (status != 200) {
                val message = "Proving keys are unavailable (HTTP $status)"
                throw if (status >= 500 || status == 429 || status == 408) IOException(message) else RefusedException(message)
            }
            var size = 0L
            connection.inputStream.use { input ->
                part.outputStream().use { output ->
                    val buffer = ByteArray(1 shl 16)
                    while (true) {
                        checkNotCancelled(cancellation)
                        if (timedOut.get() || remainingMs(deadline) <= 0L) throw IOException("The download is too slow")
                        val count = input.read(buffer)
                        checkNotCancelled(cancellation)
                        if (timedOut.get() || remainingMs(deadline) <= 0L) throw IOException("The download is too slow")
                        if (count < 0) break
                        size += count
                        if (size > file.size) throw RefusedException("A proving key file has the wrong size")
                        output.write(buffer, 0, count)
                        onProgress(size)
                    }
                }
            }
            if (size != file.size) throw IOException("A proving key file is incomplete")
        } catch (error: Throwable) {
            // Otherwise the next file uses the connection again.
            runCatching { connection.disconnect() }
            if (cancellation.isCancelled) throw cancelledError()
            if (error is IOException && (timedOut.get() || remainingMs(deadline) <= 0L)) {
                throw IOException("The download is too slow", error)
            }
            throw error
        } finally {
            done.set(true)
            cancellation.set(null)
            deadlineTask.cancel(false)
            cancelFollowUp.getAndSet(null)?.cancel(false)
        }
    }

    private fun remainingMs(deadline: Long): Long {
        val remainingNs = deadline - System.nanoTime()
        return if (remainingNs <= 0L) 0L else (remainingNs + 999_999L) / 1_000_000L
    }

    private fun checkNotCancelled(cancellation: Cancellation) {
        if (cancellation.isCancelled) throw cancelledError()
    }

    private fun cancelledError() = AleoProverException("The proof was cancelled", true)

    private companion object {
        const val ATTEMPTS = 4
        const val STALL_MS = 20_000
        const val BACKOFF_BASE_MS = 1_000L
        const val CANCEL_FOLLOW_UP_MS = 50L

        /** For one file, of up to 25 MB. */
        const val LIMIT_NS = 600_000_000_000L

        val scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "aleo-setup-deadline").apply { isDaemon = true }
        }
    }
}
