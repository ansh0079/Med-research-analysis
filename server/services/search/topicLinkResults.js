'use strict';

/**
 * Put a topic's CONFIRMED library documents at the front of its search results.
 *
 * A search that names a topic exactly is answered first from the documents a reviewer (or the owner's rules) linked to
 * that topic, newest first, then from live retrieval. Unreviewed and rejected links are never used. It never throws: a
 * search without a library match behaves exactly as before.
 */

const { topicKeysForName } = require('../topicDocuments');
const { matchesPopulationFilter } = require('../evidenceBouquet/queryRelevance');

/** How many documents of each kind a single search shows from the library. */
const KIND_CAPS = Object.freeze({ guideline: 6, meta_analysis: 4, landmark_trial: 4, review: 4 });

function kindOf(tier) {
    const t = String(tier || '').toLowerCase();
    if (t === 'guideline' || t === 'consensus' || t === 'tier_1_guideline') return 'guideline';
    if (t === 'meta-analysis' || t === 'systematic review' || t === 'systematic_review') return 'meta_analysis';
    if (t === 'landmark_trial') return 'landmark_trial';
    if (t === 'review') return 'review';
    return null;
}

const PUBTYPES = Object.freeze({
    guideline: ['Practice Guideline'],
    meta_analysis: ['Meta-Analysis'],
    landmark_trial: ['Randomized Controlled Trial'],
    review: ['Review'],
});

/** Keys for the topic a query names: the exact name, or a curriculum topic whose heading before ':' is the query. */
async function topicKeysForQuery(db, query) {
    const name = String(query || '').trim();
    if (!name || name.length > 200) return [];
    const keys = await topicKeysForName(db, name);
    const headed = await db.all(
        "SELECT id FROM curriculum_topics WHERE lower(display_name) LIKE ? ESCAPE '!'",
        [`${name.toLowerCase().replace(/[!%_]/g, '!$&')}:%`],
    );
    return [...new Set([...keys, ...headed.map((row) => String(row.id))])];
}

function toArticle(row, kind) {
    const pmid = /^\d+$/.test(String(row.pmid || '')) ? String(row.pmid) : null;
    const url = row.source_url
        || (pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : null)
        || (row.doi ? `https://doi.org/${row.doi}` : null);
    const year = Number(row.source_year) || null;
    return {
        uid: pmid || `library:${row.id}`,
        pmid,
        doi: row.doi || null,
        title: row.title,
        abstract: '',
        year,
        pubdate: year ? String(year) : null,
        url,
        journal: row.source_body || null,
        source: 'library',
        pubtype: PUBTYPES[kind],
        _topicLinkMatch: true,
        _eligibilityRoute: 'topic_link',
        ...(kind === 'landmark_trial' ? { _pinnedLandmark: true } : {}),
    };
}

async function linkedArticlesForQuery(db, query, { env = process.env } = {}) {
    if (String(env.TOPIC_LINK_SEARCH || '').toLowerCase() === 'false') return [];
    try {
        if (!db || typeof db.all !== 'function') return [];
        const keys = await topicKeysForQuery(db, query);
        if (!keys.length) return [];
        const rows = await db.all(
            `SELECT g.id, g.pmid, g.doi, g.title, g.source_year, g.source_url, g.source_body, g.evidence_tier
             FROM topic_documents d
             JOIN guideline_documents g ON g.id = d.guideline_document_id
             WHERE d.topic_id IN (${keys.map(() => '?').join(', ')}) AND d.review_state = 'confirmed'`,
            keys,
        );
        const seen = new Set();
        const taken = {};
        return rows
            // Newest first; an undated document sorts last on both SQLite and Postgres.
            .sort((a, b) => (Number(b.source_year) || 0) - (Number(a.source_year) || 0) || Number(b.id) - Number(a.id))
            .flatMap((row) => {
                const kind = kindOf(row.evidence_tier);
                const title = String(row.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                if (!kind || !title || seen.has(title) || (taken[kind] || 0) >= KIND_CAPS[kind]) return [];
                const article = toArticle(row, kind);
                if (!matchesPopulationFilter(article, query)) return [];
                seen.add(title);
                taken[kind] = (taken[kind] || 0) + 1;
                return [article];
            });
    } catch {
        return [];
    }
}

function titleKey(article) {
    return String(article?.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Linked documents go first. A retrieved copy of the same paper keeps its richer record (abstract, citations) and is
 * marked as linked, so it is not shown twice.
 */
function mergeLinkedArticles(articles = [], linked = [], { limit = 20 } = {}) {
    if (!linked.length) return articles;
    const used = new Set();
    const front = linked.map((doc) => {
        const match = articles.find((a) => !used.has(a) && (
            (doc.pmid && String(a.pmid || a.uid || '').replace(/^pmid:/, '') === doc.pmid)
            || titleKey(a) === titleKey(doc)
        ));
        if (!match) return doc;
        used.add(match);
        return { ...match, _topicLinkMatch: true, _eligibilityRoute: 'topic_link' };
    });
    // Live retrieval keeps at least half the page, so new papers are not crowded out by the library.
    const reserved = Math.min(front.length, Math.max(1, Math.floor(limit / 2)));
    return [...front.slice(0, reserved), ...articles.filter((a) => !used.has(a))].slice(0, limit);
}

module.exports = { KIND_CAPS, kindOf, topicKeysForQuery, linkedArticlesForQuery, mergeLinkedArticles };
