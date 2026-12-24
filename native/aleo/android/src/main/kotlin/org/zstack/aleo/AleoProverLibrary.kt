package org.zstack.aleo

/** The functions of `crates/aleo-prover/native/src/jni.rs`. Text is UTF-8. */
internal object AleoProverLibrary {
    init {
        System.loadLibrary("aleo_prover_native")
    }

    /** Returns 0 if the threads do not start. */
    @JvmStatic external fun open(setup: ByteArray, threads: Int): Long

    /** Blocks, for up to minutes. Returns null without memory for the answer. */
    @JvmStatic external fun call(engine: Long, message: ByteArray): ByteArray?

    /** Ends the running call soon, from any thread. All later calls fail. */
    @JvmStatic external fun interrupt(engine: Long)

    /** Frees the engine. No call may be running. */
    @JvmStatic external fun close(engine: Long)
}
