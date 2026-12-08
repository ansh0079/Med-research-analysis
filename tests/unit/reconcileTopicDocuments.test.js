'use strict';

const Sqlite = require('better-sqlite3');
const { reconcileTopicDocuments, rollbackReconcile } = require('../../scripts/reconcile_topic_documents');

function makeDb() {
    const sqlite = new Sqlite(':memory:');
    sqlite.exec(`CREATE TABLE topic_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT NOT NULL, topic TEXT NOT NULL, pmid TEXT NOT NULL,
        doc_kind TEXT, fit TEXT, source_batch TEXT, note TEXT, review_state TEXT NOT NULL DEFAULT 'unreviewed', reviewed_by TEXT, reviewed_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, guideline_document_id INTEGER, UNIQUE (topic_id, pmid))`);
    sqlite.exec('CREATE TABLE guideline_documents (id INTEGER PRIMARY KEY, evidence_tier TEXT, updated_at TEXT)');
    const db = {
        async get(sql, p = []) { return sqlite.prepare(sql).get(...p); },
        async all(sql, p = []) { return sqlite.prepare(sql).all(...p); },
        async run(sql, p = []) { const r = sqlite.prepare(sql).run(...p); return { changes: r.changes }; },
    };
    return { db, sqlite };
}

const T = '2026-12-08T00:00:00.000Z';
const seed = (sqlite) => {
    const ins = sqlite.prepare(`INSERT INTO topic_documents (topic_id, topic, pmid, review_state, reviewed_by, created_at, updated_at, guideline_document_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run('t1', 'Topic one', '111', 'unreviewed', null, T, T, null);        // matched by PMID, gets the doc id + confirmed
    ins.run('t1', 'Topic one', 'DOC20', 'confirmed', 'clinician', T, T, 20);  // reviewer-confirmed, rule now rejects
    ins.run('t1', 'Topic one', '222', 'unreviewed', null, T, T, 20);          // duplicate of the same document
    sqlite.prepare('INSERT INTO guideline_documents (id, evidence_tier) VALUES (10, ?), (20, ?), (30, ?)').run('literature', 'literature', 'guideline');
};
const links = [
    { topic_id: 't1', topic: 'Topic one', guideline_document_id: 10, pmid_key: '111', doc_kind: 'review', review_state: 'confirmed', note: 'quoted' },
    { topic_id: 't1', topic: 'Topic one', guideline_document_id: 20, pmid_key: 'DOC20', doc_kind: 'case report', review_state: 'rejected', note: 'case report' },
    { topic_id: 't2', topic: 'Topic two', guideline_document_id: 30, pmid_key: '333', doc_kind: 'guideline', review_state: 'confirmed', note: 'new' },
    { topic_id: 't2', topic: 'Topic two', guideline_document_id: null, pmid_key: '', review_state: 'confirmed' },
];
const tiers = [{ id: 10, from_tier: 'literature', to_tier: 'review' }, { id: 30, from_tier: 'literature', to_tier: 'review' }];

describe('reconcile_topic_documents', () => {
    test('dry run reports and writes nothing', async () => {
        const { db, sqlite } = makeDb();
        try {
            seed(sqlite);
            const r = await reconcileTopicDocuments({ db, links, tiers, label: 'test-label', now: T });
            expect(r.totals).toMatchObject({ insert: 1, update: 2, duplicatesMarked: 1, invalid: 1, reviewerConfirmedNowRejected: 1, tiersRelabel: 1, tiersSkipped: 1 });
            expect(sqlite.prepare('SELECT COUNT(*) n FROM topic_documents').get().n).toBe(3);
            expect(sqlite.prepare("SELECT evidence_tier t FROM guideline_documents WHERE id = 10").get().t).toBe('literature');
        } finally { sqlite.close(); }
    });

    test('apply writes, never deletes, and rollback restores', async () => {
        const { db, sqlite } = makeDb();
        try {
            seed(sqlite);
            await reconcileTopicDocuments({ db, links, tiers, label: 'test-label', apply: true, now: T });
            const rows = sqlite.prepare('SELECT * FROM topic_documents ORDER BY id').all();
            expect(rows).toHaveLength(4);
            expect(rows[0]).toMatchObject({ review_state: 'confirmed', guideline_document_id: 10, doc_kind: 'review' });
            expect(rows[1]).toMatchObject({ review_state: 'rejected' });
            expect(rows[2].review_state).toBe('rejected');
            expect(rows[2].note).toMatch(/duplicate of row 2/);
            expect(rows[3]).toMatchObject({ topic_id: 't2', pmid: '333', source_batch: 'test-label', review_state: 'confirmed' });
            expect(sqlite.prepare('SELECT evidence_tier t FROM guideline_documents WHERE id = 10').get().t).toBe('review');

            await rollbackReconcile({ db, label: 'test-label', apply: true });
            const after = sqlite.prepare('SELECT * FROM topic_documents ORDER BY id').all();
            expect(after).toHaveLength(3);
            expect(after.map((r) => r.review_state)).toEqual(['unreviewed', 'confirmed', 'unreviewed']);
            expect(after[0].guideline_document_id).toBeNull();
            expect(sqlite.prepare('SELECT evidence_tier t FROM guideline_documents WHERE id = 10').get().t).toBe('literature');
        } finally { sqlite.close(); }
    });

    test('a second apply with the same label is refused (backup table exists)', async () => {
        const { db, sqlite } = makeDb();
        try {
            seed(sqlite);
            await reconcileTopicDocuments({ db, links, tiers, label: 'test-label', apply: true, now: T });
            await expect(reconcileTopicDocuments({ db, links, tiers, label: 'test-label', apply: true, now: T })).rejects.toThrow();
        } finally { sqlite.close(); }
    });
});
