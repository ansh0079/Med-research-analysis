'use strict';

jest.mock('@huggingface/transformers', () => ({
    env: {},
    pipeline: jest.fn(async () => {
        // Each text becomes a unit vector pointing at its own length, so order can be checked.
        const extractor = jest.fn(async (texts) => {
            const data = new Float32Array(texts.length * 384);
            texts.forEach((t, i) => { data[i * 384 + (t.length % 384)] = 1; });
            return { dims: [texts.length, 384], data };
        });
        global.__extractor = extractor;
        return extractor;
    }),
}));

const { embedBatch, EMBEDDING_DIM } = require('../../server/services/questionIndex/batchEmbed');
const { generateEmbedding } = require('../../server/embeddings');

describe('local embeddings', () => {
    test('texts are embedded in batches, in order', async () => {
        const texts = Array.from({ length: 70 }, (_, i) => 'x'.repeat(i + 1));
        const progress = jest.fn();
        const out = await embedBatch(texts, { batchSize: 32, onProgress: progress });
        expect(global.__extractor).toHaveBeenCalledTimes(3);
        expect(out).toHaveLength(70);
        expect(out[69][70]).toBe(1);
        expect(out[0]).toHaveLength(EMBEDDING_DIM);
        expect(progress).toHaveBeenLastCalledWith(70, 70);
    });

    test('a single text needs no API key and returns a plain array', async () => {
        const vector = await generateEmbedding('abc');
        expect(Array.isArray(vector)).toBe(true);
        expect(vector[3]).toBe(1);
    });
});
