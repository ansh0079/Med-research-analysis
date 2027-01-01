'use strict';

// Batch embeddings for the question-to-topic index. Same local model as server/embeddings.js, so vectors
// made here are comparable with the ones the search index holds.

const { embedLocalBatch, EMBEDDING_DIM, MODEL_ID } = require('../../localEmbeddings');

/** One normalised Float32Array per text, in order. A failure throws, so an index is never half built. */
async function embedBatch(texts, options = {}) {
    return embedLocalBatch(texts, options);
}

module.exports = { EMBEDDING_DIM, MODEL_ID, embedBatch };
