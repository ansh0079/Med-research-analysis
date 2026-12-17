'use strict';

const {
    rankLocalArticlesHybrid,
    searchLocalArticleCache,
} = require('../../server/services/localRetrievalService');

describe('localRetrievalService', () => {
    test('retrieves topic documents with stored text and rejects unrelated documents', async () => {
        const db = { getLocalTopicDocuments: jest.fn(async () => [
            { id: 1, pmid: '123', title: 'EASL guidelines on ascites', text_excerpt: 'Ascites management', full_text_source: 'jats' },
            { id: 2, pmid: '456', title: 'Diabetes treatment', text_excerpt: 'Glucose control' },
        ]) };
        const result = await searchLocalArticleCache(db, { query: 'ascites management' });
        expect(result.articles).toHaveLength(1);
        expect(result.articles[0]).toMatchObject({ documentId: 1, pmid: '123', fullTextSource: 'jats' });
    });
    test('hybrid reranking prefers title and abstract matches over weak cached rows', () => {
        const ranked = rankLocalArticlesHybrid([
            { uid: 'weak', title: 'Cell culture cytokine pathway', abstract: 'mouse model', pubdate: '1999' },
            { uid: 'strong', title: 'ARDS low tidal volume ventilation trial', abstract: 'Adults with ARDS mortality', pubdate: '2024', pmcrefcount: 100 },
        ], 'ARDS low tidal volume mortality', 2);
        expect(ranked[0].uid).toBe('strong');
        expect(ranked[0]._localRetrievalMode).toBe('hybrid_lexical_semantic_lite');
    });

    test('fetches a deeper local pool and returns capped hybrid results', async () => {
        const db = {
            searchCachedArticlesLocal: jest.fn().mockResolvedValue([
                { uid: 'a', title: 'Heart failure guideline', abstract: 'current treatment', pubdate: '2024' },
                { uid: 'b', title: 'Unrelated', abstract: 'other', pubdate: '2000' },
            ]),
        };
        const result = await searchLocalArticleCache(db, { query: 'current heart failure treatment', limit: 1 });
        expect(db.searchCachedArticlesLocal).toHaveBeenCalledWith('current heart failure treatment', { limit: 4 });
        expect(result.used).toBe(true);
        expect(result.articles).toHaveLength(1);
        expect(result.articles[0].uid).toBe('a');
    });

    test('drops cached guidelines that only share words with the query in their abstract', async () => {
        const db = { searchCachedArticlesLocal: jest.fn(async () => [
            { uid: 'akd', title: 'Acute kidney disease and renal recovery: consensus report', abstract: 'Acute kidney injury and chronic kidney disease; liver failure.' },
            { uid: 'af', title: 'Practical guide on oral anticoagulants in atrial fibrillation', abstract: 'Chronic liver disease, acute coronary syndrome, heart failure.' },
            { uid: 'easl', title: 'EASL guidelines on acute-on-chronic liver failure', abstract: '' },
            { uid: 'short', title: 'The Global ACLF Consensus', abstract: '' },
        ]) };
        const result = await searchLocalArticleCache(db, { query: 'Acute-On-Chronic Liver Failure (ACLF)' });
        expect(result.articles.map((a) => a.uid).sort()).toEqual(['easl', 'short']);
    });
});
