'use strict';

const Sqlite = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const { ingestPart4Sources, rollbackLabel } = require('../../scripts/ingest_part4_sources');
const { loadPart4Questions, rollbackPart4 } = require('../../scripts/load_part4_questions');

const read = (name) => fs.readFileSync(path.join(__dirname, '../../database/migrations', name), 'utf8');
const SENTENCES = [
    'The panel recommends treatment after confirmation because the expected clinical benefit outweighs the foreseeable harm.',
    'Monitoring should continue for at least twelve months after the final dose because late relapse is common in this group.',
    'Dose reduction should be considered when the serum concentration rises above the agreed upper reference limit.',
    'Patients with severe renal impairment need a specialist review before any change in the established treatment plan.',
    'Screening is advised at the first visit and then repeated every year for as long as the condition remains active.',
];
const TEXT = `${'Background sentence that is only here to make the document long enough. '.repeat(60)}${SENTENCES.join(' ')}`;
const TOPIC = { topicId: 'ct-1', topic: 'Test topic' };

function makeDb() {
    const sqlite = new Sqlite(':memory:');
    sqlite.exec(`CREATE TABLE guideline_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, pmcid TEXT UNIQUE, pmid TEXT, doi TEXT, title TEXT,
        source_body TEXT, source_year INTEGER, source_url TEXT, document_label TEXT, evidence_tier TEXT, full_text TEXT, full_text_source TEXT,
        word_count INTEGER, fetched_at TEXT, created_at TEXT, updated_at TEXT)`);
    sqlite.exec('CREATE TABLE topic_guidelines (id INTEGER PRIMARY KEY, document_id INTEGER)');
    sqlite.exec(read('121_generation_evidence_registry.sql').replace('id SERIAL PRIMARY KEY', 'id INTEGER PRIMARY KEY AUTOINCREMENT'));
    sqlite.exec(read('122_evidence_locked_mcq_drafts.sql').replace('id SERIAL PRIMARY KEY', 'id INTEGER PRIMARY KEY AUTOINCREMENT'));
    sqlite.exec(read('125_evidence_locked_mcq_draft_promotion.sql'));
    sqlite.exec(`CREATE TABLE teaching_objects (id INTEGER PRIMARY KEY AUTOINCREMENT, object_key TEXT UNIQUE, object_type TEXT, topic TEXT,
        object_payload TEXT, review_state TEXT, curriculum_topic_id TEXT)`);
    sqlite.exec(`CREATE TABLE topic_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT NOT NULL, topic TEXT NOT NULL, pmid TEXT NOT NULL,
        doc_kind TEXT, fit TEXT, source_batch TEXT, note TEXT, review_state TEXT NOT NULL DEFAULT 'unreviewed', reviewed_by TEXT, reviewed_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, guideline_document_id INTEGER, UNIQUE (topic_id, pmid))`);
    sqlite.exec('CREATE TABLE topic_mentor_drafts (topic_id TEXT PRIMARY KEY, topic TEXT, page_json TEXT, evidence_json TEXT, status TEXT)');
    const db = {
        async get(sql, p = []) { return sqlite.prepare(sql).get(...p); },
        async all(sql, p = []) { return sqlite.prepare(sql).all(...p); },
        async run(sql, p = []) { const r = sqlite.prepare(sql).run(...p); return { changes: r.changes }; },
        async upsertTeachingObject(o) {
            sqlite.prepare(`INSERT INTO teaching_objects (object_key, object_type, topic, object_payload, review_state)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT(object_key) DO UPDATE SET object_payload = excluded.object_payload,
                review_state = excluded.review_state, topic = excluded.topic`)
                .run(o.objectKey, o.objectType, o.topic, JSON.stringify(o.payload), o.reviewState);
        },
    };
    return { db, sqlite };
}

const doc = (over = {}) => ({
    catalogue_id: '1', title: 'A guideline document for the part four ingest test', pmid: '12345678', source_year: 2024, source_body: 'Test Body',
    evidence_tier: 'guideline', document_label: 'ingest-test', full_text_source: 'offline_extract', full_text: TEXT, ...over,
});

describe('ingest_part4_sources', () => {
    test('dry run writes nothing; apply inserts; a second run is a no-op', async () => {
        const { db, sqlite } = makeDb();
        try {
            const dry = await ingestPart4Sources({ db, docs: [doc()], apply: false });
            expect(dry.totals.wouldInsert).toBe(1);
            expect(sqlite.prepare('SELECT COUNT(*) n FROM guideline_documents').get().n).toBe(0);
            const applied = await ingestPart4Sources({ db, docs: [doc()], apply: true });
            expect(applied.totals.inserted).toBe(1);
            const row = sqlite.prepare('SELECT * FROM guideline_documents').get();
            expect(row.evidence_tier).toBe('guideline');
            expect(row.document_label).toBe('ingest-test');
            const again = await ingestPart4Sources({ db, docs: [doc()], apply: true });
            expect(again.totals.inserted).toBe(0);
            expect(again.totals.alreadyStored).toBe(1);
        } finally { sqlite.close(); }
    });

    test('rejects an unknown tier and a too-short text, and never touches an abstract-only match', async () => {
        const { db, sqlite } = makeDb();
        try {
            sqlite.prepare("INSERT INTO guideline_documents (title, full_text, full_text_source) VALUES (?, 'short abstract', 'abstract')")
                .run('A guideline document for the part four ingest test');
            const r = await ingestPart4Sources({
                db, apply: true,
                docs: [doc({ evidence_tier: 'literature' }), doc({ title: 'Another sufficiently long document title here', full_text: 'too short' }), doc()],
            });
            expect(r.totals.rejected).toBe(2);
            expect(r.totals.abstractOnlyExisting).toBe(1);
            expect(sqlite.prepare('SELECT full_text FROM guideline_documents').get().full_text).toBe('short abstract');
        } finally { sqlite.close(); }
    });

    test('a short title is accepted only when the document has an identifier', async () => {
        const { db, sqlite } = makeDb();
        try {
            const r = await ingestPart4Sources({
                db, apply: true,
                docs: [
                    doc({ title: 'Work-related asthma.', pmid: '34406224' }),
                    doc({ title: 'Aspiration pneumonia.', pmid: null, pmcid: null, doi: null }),
                ],
            });
            expect(r.totals.inserted).toBe(1);
            expect(r.totals.rejected).toBe(1);
            expect(r.docs[1].result).toMatch(/no PMID\/PMCID\/DOI/);
            // the identifier, not the short title, finds it again
            const again = await ingestPart4Sources({ db, apply: true, docs: [doc({ title: 'Work-related asthma.', pmid: '34406224' })] });
            expect(again.totals.alreadyStored).toBe(1);
            expect(again.docs[0].matchedBy).toBe('pmid');
        } finally { sqlite.close(); }
    });

    test('rollback removes uncited rows and keeps a row a draft cites', async () => {
        const { db, sqlite } = makeDb();
        try {
            await ingestPart4Sources({ db, apply: true, docs: [doc(), doc({ title: 'Second document title long enough for the check', pmid: '87654321' })] });
            const first = sqlite.prepare('SELECT id FROM guideline_documents ORDER BY id').get().id;
            sqlite.prepare(`INSERT INTO evidence_locked_mcq_drafts (draft_key, batch_id, topic, normalized_topic, source_object_key, source_question_index,
                replacement_payload, guideline_document_ids, generated_at) VALUES ('k', 'b', 't', 't', 's', 0, '{}', ?, '2026-12-06')`).run(`[${first}]`);
            const dry = await rollbackLabel({ db, label: 'ingest-test', apply: false });
            expect(dry.removable).toHaveLength(1);
            expect(dry.blocked).toHaveLength(1);
            await rollbackLabel({ db, label: 'ingest-test', apply: true });
            expect(sqlite.prepare('SELECT COUNT(*) n FROM guideline_documents').get().n).toBe(1);
        } finally { sqlite.close(); }
    });
});

describe('load_part4_questions', () => {
    const pack = (docId) => ({
        batchId: 'test-batch',
        topics: [{
            ...TOPIC, docId,
            mcqs: SENTENCES.map((s, i) => ({
                stem: `Question ${i + 1} about the guideline?`,
                options: ['A: First option', 'B: Second option', 'C: Third option', 'D: Fourth option'],
                answer: 'ABCD'[i % 4], explanation: 'Stated in the source.', quote: s,
            })),
        }],
    });

    async function seed(db, sqlite) {
        await ingestPart4Sources({ db, apply: true, docs: [doc()] });
        const docId = sqlite.prepare('SELECT id FROM guideline_documents').get().id;
        // an existing, unreviewed draft of the same topic that the new batch must retire
        sqlite.prepare(`INSERT INTO evidence_locked_mcq_drafts (draft_key, batch_id, topic, normalized_topic, curriculum_topic_id, source_object_key,
            source_question_index, replacement_payload, guideline_document_ids, generated_at, review_state)
            VALUES ('oldkey0000000000aaaa', 'old', 'Test topic', 'test topic', 'ct-1', 's', 0, ?, ?, '2026-11-01', 'unreviewed')`)
            .run(JSON.stringify({
                question: 'Old?', options: ['A: a', 'B: b', 'C: c', 'D: d'], correctAnswer: 'A', explanation: 'x',
                answerEvidenceAnchor: { documentId: docId, exactQuote: SENTENCES[0] }, explanationEvidenceAnchors: [{ documentId: docId, exactQuote: SENTENCES[0] }],
            }), JSON.stringify([docId]));
        return docId;
    }

    test('dry run changes nothing; apply stores verified drafts, retires the old one, serves them as needs_review; rollback restores', async () => {
        const { db, sqlite } = makeDb();
        try {
            const docId = await seed(db, sqlite);
            const dry = await loadPart4Questions({ db, pack: pack(docId), apply: false });
            expect(dry.totals.wouldLoad).toBe(1);
            expect(dry.topics[0].questionsVerified).toBe('5/5');
            expect(dry.topics[0].existingDrafts).toBe(1);
            expect(sqlite.prepare("SELECT COUNT(*) n FROM evidence_locked_mcq_drafts WHERE batch_id = 'test-batch'").get().n).toBe(0);

            const applied = await loadPart4Questions({ db, pack: pack(docId), apply: true, now: '2026-12-06T12:00:00.000Z' });
            expect(applied.topics[0].questionsStored).toBe(5);
            expect(applied.topics[0].retired).toBe(1);
            expect(sqlite.prepare("SELECT review_state FROM evidence_locked_mcq_drafts WHERE draft_key = 'oldkey0000000000aaaa'").get().review_state).toBe('needs_changes');
            const mine = sqlite.prepare("SELECT review_state, promoted_at FROM evidence_locked_mcq_drafts WHERE batch_id = 'test-batch'").all();
            expect(mine).toHaveLength(5);
            expect(mine.every((r) => r.review_state === 'unreviewed' && r.promoted_at)).toBe(true);
            const served = JSON.parse(sqlite.prepare("SELECT object_payload FROM teaching_objects WHERE object_key LIKE 'verified-mcq:%'").get().object_payload).mcqs;
            expect(served).toHaveLength(5);
            expect(served.every((q) => q.reviewStatus === 'needs_review')).toBe(true);
            const link = sqlite.prepare("SELECT * FROM topic_documents WHERE topic_id = 'ct-1'").get();
            expect(link).toMatchObject({ guideline_document_id: docId, pmid: '12345678', review_state: 'confirmed', source_batch: 'test-batch' });

            await rollbackPart4(db, { batchId: 'test-batch', apply: true, now: '2026-12-06T13:00:00.000Z' });
            expect(sqlite.prepare("SELECT review_state FROM evidence_locked_mcq_drafts WHERE draft_key = 'oldkey0000000000aaaa'").get().review_state).toBe('unreviewed');
            expect(sqlite.prepare("SELECT COUNT(*) n FROM evidence_locked_mcq_drafts WHERE batch_id = 'test-batch' AND review_state = 'needs_changes'").get().n).toBe(5);
        } finally { sqlite.close(); }
    });

    test('a question whose quote is not in the stored text is rejected and the topic is skipped below the minimum', async () => {
        const { db, sqlite } = makeDb();
        try {
            const docId = await seed(db, sqlite);
            const p = pack(docId);
            p.topics[0].mcqs[0].quote = 'This sentence does not appear anywhere in the stored document text at all.';
            const r = await loadPart4Questions({ db, pack: p, apply: true });
            expect(r.topics[0].questionsVerified).toBe('4/5');
            expect(r.topics[0].result).toMatch(/^skipped/);
            expect(sqlite.prepare("SELECT COUNT(*) n FROM evidence_locked_mcq_drafts WHERE batch_id = 'test-batch'").get().n).toBe(0);
        } finally { sqlite.close(); }
    });

    test('multi-document topic loads and links every used document; a quote not in its own document is rejected', async () => {
        const { db, sqlite } = makeDb();
        try {
            const doc1Id = await seed(db, sqlite);
            const secondSentence = 'Second document guidance recommends checking baseline hepatic transaminases prior to starting therapy.';
            await ingestPart4Sources({
                db,
                apply: true,
                docs: [doc({
                    catalogue_id: '2',
                    title: 'Second guideline document for multi-document topic loading',
                    pmid: '87654321',
                    full_text: `${'Filler background text that is only here to make the second document long enough. '.repeat(60)}${secondSentence}`,
                })],
            });
            const doc2Id = sqlite.prepare("SELECT id FROM guideline_documents WHERE pmid = '87654321'").get().id;

            const multiPack = {
                batchId: 'multi-doc-batch',
                topics: [{
                    ...TOPIC,
                    docId: doc1Id,
                    mcqs: [
                        ...SENTENCES.slice(0, 4).map((s, i) => ({
                            stem: `Doc1 question ${i + 1}?`,
                            options: ['A: First option', 'B: Second option', 'C: Third option', 'D: Fourth option'],
                            answer: 'ABCD'[i % 4],
                            explanation: 'From doc 1.',
                            quote: s,
                        })),
                        {
                            stem: 'Doc2 question 5?',
                            options: ['A: First option', 'B: Second option', 'C: Third option', 'D: Fourth option'],
                            answer: 'A',
                            explanation: 'From doc 2.',
                            quote: secondSentence,
                            docId: doc2Id,
                        },
                    ],
                }],
            };

            const loaded = await loadPart4Questions({ db, pack: multiPack, apply: true, now: '2026-12-10T12:00:00.000Z' });
            expect(loaded.topics[0].result).toBe('loaded');
            expect(loaded.topics[0].questionsVerified).toBe('5/5');
            expect(loaded.topics[0].questionsStored).toBe(5);
            const links = sqlite.prepare("SELECT guideline_document_id, pmid, review_state FROM topic_documents WHERE topic_id = 'ct-1' ORDER BY guideline_document_id").all();
            expect(links).toEqual([
                { guideline_document_id: doc1Id, pmid: '12345678', review_state: 'confirmed' },
                { guideline_document_id: doc2Id, pmid: '87654321', review_state: 'confirmed' },
            ]);

            // Now point q5 to doc1Id while keeping secondSentence (which is only in doc2Id) -> rejected!
            const mismatchPack = JSON.parse(JSON.stringify(multiPack));
            mismatchPack.batchId = 'mismatch-batch';
            mismatchPack.topics[0].mcqs[4].docId = doc1Id;
            const rejectedRes = await loadPart4Questions({ db, pack: mismatchPack, apply: true, now: '2026-12-10T12:05:00.000Z' });
            expect(rejectedRes.topics[0].questionsVerified).toBe('4/5');
            expect(rejectedRes.topics[0].rejected).toEqual([{ index: 4, why: 'quote not found in stored text' }]);
            expect(rejectedRes.topics[0].result).toMatch(/^skipped/);
            expect(sqlite.prepare("SELECT COUNT(*) n FROM evidence_locked_mcq_drafts WHERE batch_id = 'mismatch-batch'").get().n).toBe(0);
        } finally { sqlite.close(); }
    });
});
