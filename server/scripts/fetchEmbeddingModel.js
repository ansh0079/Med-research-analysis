'use strict';

// Downloads the local embedding model into EMBEDDING_MODEL_DIR. Run once, at image build time.
const { loadExtractor, embedLocalBatch, MODEL_ID } = require('../localEmbeddings');

(async () => {
    await loadExtractor({ allowDownload: true });
    const [vector] = await embedLocalBatch(['model check']);
    console.log(`${MODEL_ID} ready (${vector.length} dimensions)`);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
