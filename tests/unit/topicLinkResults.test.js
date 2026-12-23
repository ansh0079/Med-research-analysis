'use strict';

const Sqlite = require('better-sqlite3');
const { linkedArticlesForQuery, mergeLinkedArticles, KIND_CAPS } = require('../../server/services/search/topicLinkResults');

function makeDb() {
    const sqlite = new Sqlite(':memory:');
    sqlite.exec(`CREATE TABLE curriculum_topics (id TEXT PRIMARY KEY, display_name TEXT);
        CREATE TABLE topic_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT, guideline_document_id INTEGER, review_state TEXT);
        CREATE TABLE guideline_documents (id INTEGER PRIMARY KEY, pmid TEXT, doi TEXT, title TEXT, source_year INTEGER,
            source_url TEXT, source_body TEXT, evidence_tier TEXT)`);
    sqlite.prepare('INSERT INTO curriculum_topics VALUES (?, ?)').run('t1', 'Acute liver failure: management and prognosis');
    const doc = sqlite.prepare('INSERT INTO guideline_documents (id, pmid, title, source_year, evidence_tier) VALUES (?, ?, ?, ?, ?)');
    const link = sqlite.prepare("INSERT INTO topic_documents (topic_id, guideline_document_id, review_state) VALUES ('t1', ?, ?)");
    const add = (id, pmid, title, year, tier, state = 'confirmed') => { doc.run(id, pmid, title, year, tier); link.run(id, state); };
    const db = {
        normalizeTopic: (s) => s.toLowerCase(),
        async all(sql, p = []) { return sqlite.prepare(sql).all(...p); },
    };
    return { db, sqlite, add };
}

describe('topicLinkResults', () => {
    test('returns only confirmed documents, newest first with undated last', async () => {
        const { db, sqlite, add } = makeDb();
        try {
            add(1, '111', 'Old guideline', 2011, 'guideline');
            add(2, '222', 'New guideline', 2024, 'guideline');
            add(3, null, 'Undated review', null, 'review');
            add(4, '444', 'Unreviewed guideline', 2025, 'guideline', 'unreviewed');
            add(5, '555', 'Rejected guideline', 2025, 'guideline', 'rejected');
            add(6, '666', 'A case report', 2025, 'case report');
            const out = await linkedArticlesForQuery(db, 'Acute liver failure');
            expect(out.map((a) => a.title)).toEqual(['New guideline', 'Old guideline', 'Undated review']);
            expect(out[0]).toMatchObject({ uid: '222', url: 'https://pubmed.ncbi.nlm.nih.gov/222/', pubtype: ['Practice Guideline'] });
            expect(out[2].uid).toBe('library:3');
        } finally { sqlite.close(); }
    });

    test('caps each kind and shows one copy of a repeated title', async () => {
        const { db, sqlite, add } = makeDb();
        try {
            for (let i = 1; i <= KIND_CAPS.guideline + 3; i += 1) add(i, String(i), `Guideline ${i}`, 2000 + i, 'guideline');
            add(50, '50', 'Guideline 9', 2009, 'guideline');
            const out = await linkedArticlesForQuery(db, 'acute liver failure: management and prognosis');
            expect(out).toHaveLength(KIND_CAPS.guideline);
            expect(new Set(out.map((a) => a.title)).size).toBe(out.length);
        } finally { sqlite.close(); }
    });

    test('a query that names no topic, a wildcard query and the off switch return nothing', async () => {
        const { db, sqlite, add } = makeDb();
        try {
            add(1, '111', 'A guideline', 2020, 'guideline');
            expect(await linkedArticlesForQuery(db, 'liver')).toEqual([]);
            expect(await linkedArticlesForQuery(db, '%')).toEqual([]);
            expect(await linkedArticlesForQuery(db, 'Acute liver failure', { env: { TOPIC_LINK_SEARCH: 'false' } })).toEqual([]);
        } finally { sqlite.close(); }
    });

    test('never throws when the lookup fails', async () => {
        await expect(linkedArticlesForQuery({ all: async () => { throw new Error('boom'); } }, 'x')).resolves.toEqual([]);
    });

    test('merge keeps the retrieved record for the same paper and leaves room for live results', () => {
        const retrieved = [{ uid: 'a', pmid: '222', title: 'New guideline', abstract: 'text' }, { uid: 'b', title: 'Live paper' }, { uid: 'c', title: 'Another' }];
        const linked = [{ uid: '222', pmid: '222', title: 'New guideline' }, { uid: 'x', title: 'Library only' }, { uid: 'y', title: 'Third' }];
        const out = mergeLinkedArticles(retrieved, linked, { limit: 4 });
        expect(out.map((a) => a.uid)).toEqual(['a', 'x', 'b', 'c']);
        expect(out[0]).toMatchObject({ abstract: 'text', _topicLinkMatch: true });
    });

    test('an undated retrieved copy takes the library year, a dated one keeps its own', () => {
        const linked = [{ uid: '1', pmid: '1', title: 'A', year: 2022, pubdate: '2022' }, { uid: '2', pmid: '2', title: 'B', year: 2020, pubdate: '2020' }];
        const out = mergeLinkedArticles([{ uid: '1', pmid: '1', title: 'A', pubdate: '' }, { uid: '2', pmid: '2', title: 'B', pubdate: '2021 Mar' }], linked);
        expect(out[0]).toMatchObject({ year: 2022, pubdate: '2022' });
        expect(out[1].pubdate).toBe('2021 Mar');
        expect(out[1].year).toBeUndefined();
    });

    test('short forms and free-text guideline queries resolve to confirmed topic documents', async () => {
        const sqlite = new Sqlite(':memory:');
        sqlite.exec(`CREATE TABLE curriculum_topics (id TEXT PRIMARY KEY, display_name TEXT);
            CREATE TABLE topic_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT, guideline_document_id INTEGER, review_state TEXT);
            CREATE TABLE guideline_documents (id INTEGER PRIMARY KEY, pmid TEXT, doi TEXT, title TEXT, source_year INTEGER,
                source_url TEXT, source_body TEXT, evidence_tier TEXT)`);
        sqlite.prepare('INSERT INTO curriculum_topics VALUES (?, ?)').run('t-dka', 'Diabetic ketoacidosis DKA: fluid protocols, insulin infusion, potassium replacement');
        sqlite.prepare('INSERT INTO curriculum_topics VALUES (?, ?)').run('t-aclf', 'Acute-on-chronic liver failure (ACLF)');
        sqlite.prepare('INSERT INTO curriculum_topics VALUES (?, ?)').run('t-hf', 'Heart failure');
        const doc = sqlite.prepare('INSERT INTO guideline_documents (id, pmid, title, source_year, evidence_tier) VALUES (?, ?, ?, ?, ?)');
        const link = sqlite.prepare('INSERT INTO topic_documents (topic_id, guideline_document_id, review_state) VALUES (?, ?, ?)');
        doc.run(7478, '38907161', 'Hyperglycemic crises in adults: A look at the 2024 consensus report.', 2025, 'guideline');
        link.run('t-dka', 7478, 'confirmed');
        doc.run(1315, '37364791', 'EASL Clinical Practice Guidelines on acute-on-chronic liver failure.', 2023, 'guideline');
        link.run('t-aclf', 1315, 'confirmed');
        doc.run(2719, '39000001', '2026 ESC Guidelines for the management of heart failure.', 2026, 'guideline');
        link.run('t-hf', 2719, 'confirmed');
        const db = {
            normalizeTopic: (s) => s.toLowerCase(),
            async all(sql, p = []) { return sqlite.prepare(sql).all(...p); },
        };
        try {
            const dkaOut = await linkedArticlesForQuery(db, 'DKA');
            expect(dkaOut.map((a) => a.title)).toContain('Hyperglycemic crises in adults: A look at the 2024 consensus report.');

            const dkaFreeText = await linkedArticlesForQuery(db, 'DKA ADA 2024');
            expect(dkaFreeText.map((a) => a.title)).toContain('Hyperglycemic crises in adults: A look at the 2024 consensus report.');

            const aclfOut = await linkedArticlesForQuery(db, 'ACLF');
            expect(aclfOut.map((a) => a.title)).toContain('EASL Clinical Practice Guidelines on acute-on-chronic liver failure.');

            const hfOut = await linkedArticlesForQuery(db, 'heart failure ESC 2023');
            expect(hfOut.map((a) => a.title)).toContain('2026 ESC Guidelines for the management of heart failure.');
        } finally {
            sqlite.close();
        }
    });
});
