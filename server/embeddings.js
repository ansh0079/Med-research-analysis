/**
 * Embedding generation for articles_cache (384-dim, matching the pgvector column).
 * Set EMBEDDING_PROVIDER=local | openai (default: local, computed on this server by localEmbeddings.js)
 *
 * IMPORTANT: there is deliberately no automatic cross-provider fallback.
 * Vectors from different embedding models occupy different spaces, so a cosine
 * similarity between a Gemini vector and an OpenAI one is meaningless -- a
 * fallback would silently poison the index with incomparable vectors and
 * produce plausible-looking but wrong similarity scores. Failing loudly is
 * correct here. Switching provider is an explicit config change, and requires
 * re-indexing everything already stored.
 */
const fetch = globalThis.fetch;

const { embedLocalBatch } = require('./localEmbeddings');

const EMBEDDING_DIM = 384;

function normalizeL2(vec) {
    const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
    return vec.map((x) => x / n);
}


/**
 * OpenAI text-embedding-3-small with dimensions=384 to match MiniLM / pgvector schema
 */
async function embedOpenAI(text, openaiKey) {
    if (!openaiKey) {
        throw new Error('OPENAI_KEY or OPENAI_API_KEY is required for OpenAI embeddings');
    }
    const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${openaiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: 'text-embedding-3-small',
            input: String(text).slice(0, 8000),
            dimensions: EMBEDDING_DIM,
        }),
    });
    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenAI embeddings failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    const arr = data.data?.[0]?.embedding;
    if (!Array.isArray(arr) || arr.length !== EMBEDDING_DIM) {
        throw new Error('OpenAI returned unexpected embedding size');
    }
    return normalizeL2(arr);
}

/**
 * @param {string} text
 * @param {{ openaiKey?: string }=} keys
 * @returns {Promise<number[]>}
 */
async function generateEmbedding(text, keys = {}) {
    const provider = process.env.EMBEDDING_PROVIDER || 'local';
    if (provider === 'openai') {
        const key = keys.openaiKey || process.env.OPENAI_KEY || process.env.OPENAI_API_KEY;
        return embedOpenAI(text, key);
    }
    const [vector] = await embedLocalBatch([text]);
    return Array.from(vector);
}

function articleToEmbedText(article) {
    const t = [article.title, article.abstract || '', article.doi || '']
        .filter(Boolean)
        .join('\n\n');
    return t.slice(0, 8000);
}

// One id for every articles_cache writer. Search indexing keyed uid-first and the
// embedding job doi-first, so the same paper could be embedded and stored twice.
// DOI first: it is stable across PubMed/OpenAlex/S2 and keys most existing rows.
function articleVectorId(article) {
    const doi = article?.doi ? String(article.doi).trim().toLowerCase() : '';
    return doi || String(article?.uid ?? article?.pmid ?? article?.title ?? '').trim() || null;
}

module.exports = {
    generateEmbedding,
    articleToEmbedText,
    articleVectorId,
    EMBEDDING_DIM,
};
