'use strict';

/**
 * Load hand-written, evidence-anchored MCQs (no synopsis points) as REVIEW-PENDING drafts.
 *
 *   node scripts/load_part4_questions.js --file pack.json [--apply] [--min-mcqs 5] [--report out.json]
 *   node scripts/load_part4_questions.js --rollback BATCH_ID [--topic-id ID] [--apply]
 *
 * Pack: { batchId, topics: [{ topicId, topic, docId, mcqs: [{ stem, options: ["A: ..",..4], answer, explanation, quote, docId? }] }] }
 *  - Each question may carry its own docId (falling back to the topic docId) for the production guideline_documents id whose stored full text holds its quote.
 *  - Every question is verified again by storeVerifiedDraft (exact quote in stored full text); a failing question is rejected.
 *  - New drafts are stored as review_state 'unreviewed'; promotion serves them labelled "Needs review".
 *  - Mentor pages are never touched. A topic whose existing MCQ drafts include a clinician-approved draft keeps that draft.
 *  - Before anything changes, the topic's mentor rows and MCQ drafts are copied into offline_pack_replacements (database), so
 *    --rollback restores them. Old drafts are retired (needs_changes), never deleted, and only if the new batch stored >= --min-mcqs.
 * Dry run unless --apply.
 */

const fs = require('fs');

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function loadPart4Questions({ db, pack, apply = false, minMcqs = 5, now = new Date().toISOString(), backupPath = null }) {
    const rep = require('../server/services/offlinePackReplace');
    const { storeVerifiedDraft } = require('../server/services/evidenceLockedMcqDraftService');
    const { promoteTopic } = require('../server/services/mcqDraftPromotionService');
    if (!pack || !pack.batchId || !Array.isArray(pack.topics)) throw new Error('pack needs batchId and topics');
    if (apply) await rep.ensureReplacementTable(db);

    const report = { apply, batchId: pack.batchId, topics: [], totals: {} };
    const backupRows = [];
    for (const t of pack.topics) {
        const entry = { topic: t.topic, topicId: t.topicId, docId: t.docId };
        const docCache = new Map();
        const getDoc = async (docId) => {
            const key = String(docId);
            if (!docCache.has(key)) {
                const doc = await db.get('SELECT id, title, full_text, full_text_source FROM guideline_documents WHERE id = ?', [docId]);
                docCache.set(key, { doc, text: doc ? norm(doc.full_text) : '' });
            }
            return docCache.get(key);
        };
        const verified = [];
        const rejected = [];
        for (let i = 0; i < t.mcqs.length; i++) {
            const q = t.mcqs[i];
            const qDocId = q.docId ?? t.docId;
            if (!qDocId) { rejected.push({ index: i, why: 'missing document id' }); continue; }
            const cached = await getDoc(qDocId);
            if (!cached.doc) { rejected.push({ index: i, why: `document ${qDocId} not found` }); continue; }
            if (norm(q.quote).length < 40 || !cached.text.includes(norm(q.quote))) { rejected.push({ index: i, why: 'quote not found in stored text' }); continue; }
            if (!Array.isArray(q.options) || q.options.length !== 4 || !/^[A-D]$/.test(q.answer)) { rejected.push({ index: i, why: 'bad options or answer' }); continue; }
            verified.push({
                index: i,
                docId: qDocId,
                replacement: {
                    questionType: 'clinical_application', difficulty: 'medium', question: q.stem, options: q.options,
                    correctAnswer: q.answer, explanation: q.explanation,
                    answerEvidenceAnchor: { documentId: qDocId, exactQuote: norm(q.quote) },
                    explanationEvidenceAnchors: [{ documentId: qDocId, exactQuote: norm(q.quote) }],
                },
            });
        }
        entry.questionsVerified = `${verified.length}/${t.mcqs.length}`;
        if (rejected.length) entry.rejected = rejected.slice(0, 5);
        const oldRows = await rep.findMcqDrafts(db, t.topicId, t.topic);
        const mentorRows = await rep.findMentorDrafts(db, t.topicId, t.topic);
        entry.existingDrafts = oldRows.length;
        entry.existingApproved = oldRows.filter((r) => r.review_state === 'approved').length;
        entry.mentorPages = mentorRows.map((r) => r.status);
        if (verified.length < minMcqs) { entry.result = `skipped: only ${verified.length} verified questions (need ${minMcqs})`; report.topics.push(entry); continue; }
        entry.wouldRetire = oldRows.filter((r) => r.review_state !== 'approved' && !(r.review_state === 'needs_changes' && /superseded/i.test(r.reviewer_notes || ''))).length;
        entry.result = apply ? 'loaded' : 'would load';
        if (apply) {
            const replacementId = await rep.backupTopic(db, { batchId: pack.batchId, topicId: t.topicId, topic: t.topic, mentorRows: [], mcqRows: oldRows, now });
            backupRows.push({ topic_id: t.topicId, replacement_id: replacementId, evidence_locked_mcq_drafts: oldRows });
            if (backupPath) { try { fs.writeFileSync(backupPath, JSON.stringify(backupRows, null, 2)); } catch { /* database copy is authoritative */ } }
            let stored = 0;
            const usedDocIds = new Set();
            for (const q of verified) {
                try {
                    await storeVerifiedDraft(db, { batchId: pack.batchId, topic: t.topic, curriculumTopicId: t.topicId, sourceObjectKey: `${pack.batchId}:${t.topicId}`, sourceQuestionIndex: q.index, replacement: q.replacement });
                    stored++;
                    usedDocIds.add(q.docId);
                } catch (e) { (entry.storeErrors ||= []).push(String(e.message).slice(0, 140)); }
            }
            entry.questionsStored = stored;
            if (stored) {
                const { linkTopicDocuments } = require('../server/services/topicDocumentLinks');
                entry.documentLinks = await linkTopicDocuments(db, { topicId: t.topicId, topic: t.topic, documentIds: [...usedDocIds], batchId: pack.batchId, usedBy: 'questions', now });
            }
            if (stored >= minMcqs) {
                const fresh = await rep.findMcqDrafts(db, t.topicId, t.topic);
                const retired = await rep.retireOldMcqDrafts(db, { mcqRows: fresh.filter((r) => oldRows.some((o) => o.id === r.id)), keepBatchId: pack.batchId, now });
                await rep.setRetiredIds(db, replacementId, retired);
                // Old drafts may sit under variant topic names (same curriculum id, different normalized_topic): rebuild every live set they fed.
                const keys = new Set([rep.normalizeTopic(t.topic), ...oldRows.map((r) => r.normalized_topic).filter(Boolean)]);
                entry.rebuilt = [];
                for (const normalizedTopic of keys) {
                    const promo = await promoteTopic(db, { normalizedTopic, now });
                    entry.rebuilt.push({ topic: normalizedTopic, served: promo.promoted });
                }
                entry.retired = retired.length;
                entry.servedNow = entry.rebuilt.reduce((n, x) => n + Number(x.served || 0), 0);
            } else {
                entry.result = `stored ${stored} but fewer than ${minMcqs}: old questions kept`;
            }
        }
        report.topics.push(entry);
    }
    report.totals = {
        topics: pack.topics.length,
        loaded: report.topics.filter((x) => x.result === 'loaded').length,
        wouldLoad: report.topics.filter((x) => x.result === 'would load').length,
        skipped: report.topics.filter((x) => x.result.startsWith('skipped') || x.result.startsWith('stored')).length,
    };
    return report;
}

/** Undo a batch. The live sets are rebuilt for every topic key the restored drafts feed, not only the display name. */
async function rollbackPart4(db, { batchId, topicId = null, apply = false, now = new Date().toISOString() }) {
    const rep = require('../server/services/offlinePackReplace');
    const { promoteTopic } = require('../server/services/mcqDraftPromotionService');
    const reps = await db.all(
        `SELECT topic, mcq_drafts_json FROM offline_pack_replacements WHERE batch_id = ? AND rolled_back_at IS NULL ${topicId ? 'AND topic_id = ?' : ''}`,
        topicId ? [batchId, String(topicId)] : [batchId],
    ).catch(() => []);
    const keys = new Set();
    for (const r of reps) {
        keys.add(rep.normalizeTopic(r.topic));
        let rows = [];
        try { rows = JSON.parse(r.mcq_drafts_json || '[]'); } catch { rows = []; }
        for (const d of rows) if (d.normalized_topic) keys.add(d.normalized_topic);
    }
    const result = await rep.rollbackBatch(db, { batchId, topicId, apply, now, promote: null });
    if (apply) {
        result.rebuilt = [];
        for (const normalizedTopic of keys) {
            const promo = await promoteTopic(db, { normalizedTopic, now });
            result.rebuilt.push({ topic: normalizedTopic, served: promo.promoted });
        }
    }
    return result;
}

async function main() {
    const args = process.argv.slice(2);
    const arg = (n, f = null) => (args.includes(n) ? args[args.indexOf(n) + 1] : f);
    const APPLY = args.includes('--apply');
    const { loadEnv } = require('../config');
    loadEnv();
    const db = require('../database');
    await db.connect();
    const rollback = arg('--rollback');
    if (rollback) {
        const result = await rollbackPart4(db, { batchId: rollback, topicId: arg('--topic-id'), apply: APPLY });
        console.log(JSON.stringify(result, null, 2));
        if (!APPLY) console.log('Dry run: add --apply to restore these topics.');
        await db.close?.();
        return;
    }
    const file = arg('--file');
    if (!file) throw new Error('--file required');
    const report = await loadPart4Questions({ db, pack: JSON.parse(fs.readFileSync(file, 'utf8')), apply: APPLY, minMcqs: Number(arg('--min-mcqs', 5)), backupPath: arg('--backup', `/tmp/load_part4_questions_rollback_${Date.now()}.json`) });
    if (arg('--report')) fs.writeFileSync(arg('--report'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report.totals));
    for (const e of report.topics) console.log(`${e.result} | q ${e.questionsVerified || '-'}${e.questionsStored != null ? ` stored ${e.questionsStored}` : ''} | old ${e.existingDrafts ?? '-'} retire ${e.retired ?? e.wouldRetire ?? '-'} | ${String(e.topic).slice(0, 50)}`);
    if (!APPLY) console.log('Dry run: add --apply to write.');
    await db.close?.();
}

module.exports = { loadPart4Questions, rollbackPart4 };
if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
