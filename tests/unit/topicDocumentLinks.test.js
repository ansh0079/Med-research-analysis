'use strict';

const Sqlite = require('better-sqlite3');
const { linkTopicDocument, linkTopicDocuments } = require('../../server/services/topicDocumentLinks');

function makeDb() {
    const sqlite = new Sqlite(':memory:');
    sqlite.exec(`CREATE TABLE topic_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT NOT NULL, topic TEXT NOT NULL, pmid TEXT NOT NULL,
        doc_kind TEXT, fit TEXT, source_batch TEXT, note TEXT, review_state TEXT NOT NULL DEFAULT 'unreviewed', reviewed_by TEXT, reviewed_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, guideline_document_id INTEGER, UNIQUE (topic_id, pmid))`);
    sqlite.exec('CREATE TABLE guideline_documents (id INTEGER PRIMARY KEY, pmid TEXT, evidence_tier TEXT)');
    sqlite.prepare('INSERT INTO guideline_documents (id, pmid, evidence_tier) VALUES (1, ?, ?), (2, NULL, ?), (3, ?, ?)')
        .run('12345678', 'guideline', 'review', '87654321', 'case report');
    const db = {
        async get(sql, p = []) { return sqlite.prepare(sql).get(...p); },
        async run(sql, p = []) { const r = sqlite.prepare(sql).run(...p); return { changes: r.changes }; },
    };
    return { db, sqlite };
}
const T = '2026-12-08T00:00:00.000Z';
const row = (sqlite, docId) => sqlite.prepare('SELECT * FROM topic_documents WHERE guideline_document_id = ?').get(docId);

describe('topicDocumentLinks', () => {
    test('inserts confirmed for an allowed tier, keyed by PMID or DOC<id>', async () => {
        const { db, sqlite } = makeDb();
        try {
            const out = await linkTopicDocuments(db, { topicId: 't1', topic: 'Topic', documentIds: [1, 2, 2], batchId: 'b1', usedBy: 'questions', now: T });
            expect(out).toHaveLength(2);
            expect(row(sqlite, 1)).toMatchObject({ pmid: '12345678', review_state: 'confirmed', reviewed_by: 'loader:b1', source_batch: 'b1' });
            expect(row(sqlite, 2)).toMatchObject({ pmid: 'DOC2', review_state: 'confirmed' });
        } finally { sqlite.close(); }
    });

    test('a disallowed tier is inserted unreviewed and flagged', async () => {
        const { db, sqlite } = makeDb();
        try {
            const r = await linkTopicDocument(db, { topicId: 't1', topic: 'Topic', documentId: 3, batchId: 'b1', now: T });
            expect(r.result).toMatch(/flagged/);
            expect(row(sqlite, 3)).toMatchObject({ review_state: 'unreviewed', reviewed_by: null });
            expect(row(sqlite, 3).note).toMatch(/not allowed as evidence/);
        } finally { sqlite.close(); }
    });

    test('confirms an existing unreviewed row matched by PMID and never overturns a rejection', async () => {
        const { db, sqlite } = makeDb();
        try {
            sqlite.prepare(`INSERT INTO topic_documents (topic_id, topic, pmid, review_state, created_at, updated_at) VALUES
                ('t1', 'Topic', '12345678', 'unreviewed', ?, ?), ('t2', 'Topic 2', 'DOC2', 'rejected', ?, ?)`).run(T, T, T, T);
            expect((await linkTopicDocument(db, { topicId: 't1', topic: 'Topic', documentId: 1, batchId: 'b1', now: T })).result).toBe('confirmed');
            expect(sqlite.prepare("SELECT review_state, guideline_document_id FROM topic_documents WHERE topic_id = 't1'").get())
                .toEqual({ review_state: 'confirmed', guideline_document_id: 1 });
            expect((await linkTopicDocument(db, { topicId: 't2', topic: 'Topic 2', documentId: 2, batchId: 'b1', now: T })).result).toBe('kept rejected');
            expect(sqlite.prepare("SELECT review_state FROM topic_documents WHERE topic_id = 't2'").get().review_state).toBe('rejected');
            expect(sqlite.prepare('SELECT COUNT(*) n FROM topic_documents').get().n).toBe(2);
        } finally { sqlite.close(); }
    });
});
