'use strict';

/**
 * Embeddings computed on this server, with no API call: all-MiniLM-L6-v2, 384 dimensions, which is the
 * size of the pgvector column. The model files are baked into the Docker image at build time
 * (server/scripts/fetchEmbeddingModel.js); outside production they are fetched on first use.
 */
const path = require('path');

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const EMBEDDING_DIM = 384;
const MAX_CHARS = 8000;

const modelDir = () => process.env.EMBEDDING_MODEL_DIR || path.join(__dirname, '..', 'models');

let extractorPromise = null;

// Neither a live server nor a test run may reach out for model files.
const mayDownload = () => !['production', 'test'].includes(process.env.NODE_ENV);

function loadExtractor({ allowDownload = mayDownload() } = {}) {
    if (!extractorPromise) {
        extractorPromise = (async () => {
            const { pipeline, env } = require('@huggingface/transformers'); // lazy: heavy native module
            env.cacheDir = modelDir();
            env.allowRemoteModels = allowDownload;
            return pipeline('feature-extraction', MODEL_ID, { dtype: 'fp32' });
        })().catch((err) => {
            extractorPromise = null; // a failed load is retried on the next call
            throw err;
        });
    }
    return extractorPromise;
}

/** One unit-length Float32Array per text, in order. */
async function embedLocalBatch(texts, { batchSize = 32, onProgress = null } = {}) {
    const extractor = await loadExtractor();
    const out = new Array(texts.length);
    for (let start = 0; start < texts.length; start += batchSize) {
        const slice = texts.slice(start, start + batchSize).map((t) => String(t || ' ').slice(0, MAX_CHARS));
        const tensor = await extractor(slice, { pooling: 'mean', normalize: true });
        if (tensor.dims[1] !== EMBEDDING_DIM) {
            throw new Error(`Local model returned size ${tensor.dims[1]}, expected ${EMBEDDING_DIM}`);
        }
        for (let i = 0; i < slice.length; i += 1) {
            out[start + i] = Float32Array.from(tensor.data.subarray(i * EMBEDDING_DIM, (i + 1) * EMBEDDING_DIM));
        }
        onProgress?.(Math.min(start + batchSize, texts.length), texts.length);
    }
    return out;
}

module.exports = { MODEL_ID, EMBEDDING_DIM, loadExtractor, embedLocalBatch };
