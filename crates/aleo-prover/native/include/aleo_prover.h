#ifndef ALEO_PROVER_H
#define ALEO_PROVER_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// Proves Aleo transactions, with threads and memory of its own. See `Call` in src/engine.rs for what it can be asked.
typedef struct AleoProver AleoProver;

/// `setup` is a directory with setup files, which the app downloads. Returns NULL if the threads do not start.
AleoProver *aleo_prover_open(const char *setup, uint32_t threads);

/// Answers a call, both JSON in UTF-8. Blocks, for up to minutes. Free the answer with `aleo_prover_free_text`.
char *aleo_prover_call(const AleoProver *prover, const char *message);
void aleo_prover_free_text(char *text);

/// Ends the running call soon, from any thread. All later calls fail.
void aleo_prover_interrupt(const AleoProver *prover);

/// Frees the prover. No call may be running.
void aleo_prover_close(AleoProver *prover);

#ifdef __cplusplus
}
#endif

#endif
