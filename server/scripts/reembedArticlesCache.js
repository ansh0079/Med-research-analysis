'use strict';

// Recomputes every stored article vector with the current embedding model. Needed once after changing
// model, because vectors from two models cannot be compared. Dry run unless --write is given.

const db = require('../../database');
const { articleToEmbedText, EMBEDDING_DIM } = require('../embeddings');
const { embedLocalBatch, MODEL_ID } = require('../localEmbeddings');

const WRITE = process.argv.includes('--write');
const PAGE = 200;

(async () => {
    await db.connect();
    const pool = db.pgVectorPool;
    if (!pool) throw new Error('pgvector is not connected; nothing to re-embed');
    const total = Number((await pool.query('SELECT COUNT(*) AS c FROM articles_cache WHERE embedding IS NOT NULL')).rows[0].c);
    console.log(`${total} stored vectors; model ${MODEL_ID}; ${WRITE ? 'writing' : 'dry run'}`);
    if (!WRITE) process.exit(0);

    let after = '';
    let done = 0;
    for (;;) {
        const { rows } = await pool.query(
            'SELECT external_id, data FROM articles_cache WHERE embedding IS NOT NULL AND external_id > $1 ORDER BY external_id LIMIT $2',
            [after, PAGE]
        );
        if (!rows.length) break;
        const texts = rows.map((r) => articleToEmbedText(typeof r.data === 'string' ? JSON.parse(r.data) : r.data || {}));
        const vectors = await embedLocalBatch(texts);
        for (let i = 0; i < rows.length; i += 1) {
            if (vectors[i].length !== EMBEDDING_DIM) throw new Error('unexpected vector size');
            await pool.query('UPDATE articles_cache SET embedding = $1::vector, updated_at = NOW() WHERE external_id = $2', [
                `[${Array.from(vectors[i]).join(',')}]`,
                rows[i].external_id,
            ]);
        }
        after = rows[rows.length - 1].external_id;
        done += rows.length;
        console.log(`  ${done}/${total}`);
    }
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
