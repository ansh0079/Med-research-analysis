'use strict';

/**
 * Keep topic_documents (the single topic <-> document list) in step with content loads.
 *
 * Called by the offline content loaders after they store a synopsis or questions whose quotes come from a stored
 * document. Rules (owner, December 2026):
 *   - quoted by content and the document's tier is allowed as evidence  -> confirmed
 *   - quoted by content but the tier is not allowed (trial that is not landmark, case report, ...) -> unreviewed, flagged
 *   - an existing row a reviewer or the owner rejected is never overturned (reported instead)
 * The PMID column holds the document's PMID, or "DOC<id>" when it has none (the table's convention). Nothing is deleted.
 */

const ALLOWED_TIERS = new Set([
    'guideline', 'consensus', 'review', 'systematic review', 'systematic_review', 'meta-analysis',
    'tier_1_guideline', 'landmark_trial',
]);

async function linkTopicDocument(db, { topicId, topic, documentId, batchId, usedBy, now = new Date().toISOString() }) {
    const docId = Number(documentId);
    if (!topicId || !docId) return { result: 'skipped: topic id and document id required' };
    const doc = await db.get('SELECT id, pmid, evidence_tier FROM guideline_documents WHERE id = ?', [docId]);
    if (!doc) return { result: `skipped: document ${docId} not found` };
    const pmid = String(doc.pmid || '').trim();
    const key = /^\d+$/.test(pmid) ? pmid : `DOC${docId}`;
    const tier = String(doc.evidence_tier || '').toLowerCase();
    const allowed = ALLOWED_TIERS.has(tier);
    const state = allowed ? 'confirmed' : 'unreviewed';
    const note = allowed
        ? `quoted by ${usedBy || 'loaded content'} (${batchId})`
        : `quoted by ${usedBy || 'loaded content'} (${batchId}) but tier '${tier || 'none'}' is not allowed as evidence: owner review`;
    const reviewedBy = allowed ? `loader:${batchId}` : null;

    const existing = await db.get(
        'SELECT id, review_state FROM topic_documents WHERE topic_id = ? AND (guideline_document_id = ? OR pmid = ?) ORDER BY id LIMIT 1',
        [String(topicId), docId, key],
    );
    if (existing) {
        if (existing.review_state === 'rejected') return { result: 'kept rejected', id: existing.id, documentId: docId, tier };
        if (existing.review_state === 'confirmed' || !allowed) {
            await db.run('UPDATE topic_documents SET guideline_document_id = ?, updated_at = ? WHERE id = ?', [docId, now, existing.id]);
            return { result: allowed ? 'already confirmed' : 'flagged: tier not allowed', id: existing.id, documentId: docId, tier };
        }
        await db.run(
            `UPDATE topic_documents SET review_state = ?, guideline_document_id = ?, doc_kind = COALESCE(doc_kind, ?), note = ?,
                 reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`,
            [state, docId, tier || null, note, reviewedBy, now, now, existing.id],
        );
        return { result: 'confirmed', id: existing.id, documentId: docId, tier };
    }
    await db.run(
        `INSERT INTO topic_documents (topic_id, topic, pmid, doc_kind, fit, source_batch, note, review_state, reviewed_by, reviewed_at,
             created_at, updated_at, guideline_document_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [String(topicId), topic || '', key, tier || null, 'content-load', batchId || null, note, state, reviewedBy, reviewedBy ? now : null, now, now, docId],
    );
    return { result: allowed ? 'inserted confirmed' : 'inserted, flagged: tier not allowed', documentId: docId, tier };
}

/** Link every distinct document a topic's loaded content quotes. Returns one result per document. */
async function linkTopicDocuments(db, { topicId, topic, documentIds, batchId, usedBy, now }) {
    const out = [];
    for (const id of [...new Set((documentIds || []).map(Number).filter(Boolean))]) {
        out.push(await linkTopicDocument(db, { topicId, topic, documentId: id, batchId, usedBy, now }));
    }
    return out;
}

module.exports = { linkTopicDocument, linkTopicDocuments, ALLOWED_TIERS };
