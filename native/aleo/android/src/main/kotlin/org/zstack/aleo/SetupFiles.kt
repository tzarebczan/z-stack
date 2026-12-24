package org.zstack.aleo

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

internal class SetupFile(val name: String, val size: Long)

/** A download that would fail again. */
private class RefusedException(message: String) : IOException(message)

/** Aleo's public setup files, kept in [directory]. The prover checks what is in them. */
internal class SetupFiles(private val directory: File, private val url: String) {
    /** Loads what [engine] needs for circuits up to a size, and downloads it first where it has to. */
    fun load(engine: AleoEngine, exponent: Int, isCancelled: () -> Boolean, onProgress: (Long, Long) -> Unit) {
        val files = engine.missing(exponent)
        val total = files.sumOf { it.size }
        var loaded = 0L
        directory.mkdirs()
        for (file in files) {
            val target = File(directory, file.name)
            val cached = target.length() == file.size
            if (!cached) download(file, target, isCancelled) { onProgress(loaded + it, total) }
            try {
                engine.add(file)
            } catch (error: AleoProverException) {
                // It was damaged on the disk, and is deleted by now.
                if (!cached || error.fatal) throw error
                download(file, target, isCancelled) { onProgress(loaded + it, total) }
                engine.add(file)
            }
            loaded += file.size
            onProgress(loaded, total)
        }
    }

    private fun download(file: SetupFile, target: File, isCancelled: () -> Boolean, onProgress: (Long) -> Unit) {
        val part = File(directory, "${file.name}.part")
        var attempt = 1
        while (true) {
            try {
                fetch(file, part, isCancelled, onProgress)
                if (!part.renameTo(target)) throw IOException("Cannot save ${file.name}")
                return
            } catch (error: IOException) {
                part.delete()
                if (isCancelled() || error is RefusedException || attempt == ATTEMPTS) throw error
            }
            Thread.sleep(1000L shl attempt)
            attempt++
        }
    }

    private fun fetch(file: SetupFile, part: File, isCancelled: () -> Boolean, onProgress: (Long) -> Unit) {
        val connection = URL("$url/${file.name}").openConnection() as HttpURLConnection
        connection.connectTimeout = STALL_MS
        connection.readTimeout = STALL_MS
        connection.setRequestProperty("Accept-Encoding", "identity")
        val deadline = System.nanoTime() + LIMIT_NS
        try {
            val status = connection.responseCode
            if (status != 200) {
                val message = "Proving keys are unavailable (HTTP $status)"
                throw if (status >= 500 || status == 429 || status == 408) IOException(message) else RefusedException(message)
            }
            var size = 0L
            connection.inputStream.use { input ->
                part.outputStream().use { output ->
                    val buffer = ByteArray(1 shl 16)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        if (isCancelled()) throw RefusedException("The download was cancelled")
                        if (System.nanoTime() > deadline) throw IOException("The download is too slow")
                        size += count
                        if (size > file.size) throw RefusedException("A proving key file has the wrong size")
                        output.write(buffer, 0, count)
                        onProgress(size)
                    }
                }
            }
            if (size != file.size) throw IOException("A proving key file is incomplete")
        } catch (error: IOException) {
            // Otherwise the next file uses the connection again.
            connection.disconnect()
            throw error
        }
    }

    private companion object {
        const val ATTEMPTS = 4
        const val STALL_MS = 20_000

        /** For one file, of up to 25 MB. */
        const val LIMIT_NS = 600_000_000_000L
    }
}
