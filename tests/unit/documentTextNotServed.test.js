const express = require('express');
const request = require('supertest');
const { registerGuidelineRoutes } = require('../../server/routes/guidelines');
const { searchLocalArticleCache } = require('../../server/services/localRetrievalService');

describe('stored document text stays inside the app', () => {
    it('caps the abstract of a stored document returned by local retrieval', async () => {
        const db = {
            getLocalTopicDocuments: async () => [{
                id: 1, pmid: '1', title: 'Sarcoidosis treatment guideline',
                text_excerpt: 'sarcoidosis treatment '.repeat(1000),
            }],
        };
        const { articles } = await searchLocalArticleCache(db, { query: 'sarcoidosis treatment', enabled: true });
        expect(articles).toHaveLength(1);
        expect(articles[0].abstract.length).toBeLessThanOrEqual(3000);
    });

    it('ignores a request for full text on the public document route', async () => {
        const app = express();
        const db = { getGuidelineDocumentWithSynopsis: jest.fn(async () => ({ id: 1, title: 'x' })) };
        const pass = (req, res, next) => next();
        registerGuidelineRoutes(app, {
            db, serverConfig: {}, cache: {}, rateLimit: () => pass,
            requireAuthJwt: pass, requireRole: () => pass, requireJson: pass,
        });
        const res = await request(app).get('/api/guideline-documents/1?fullText=true');
        expect(res.status).toBe(200);
        expect(db.getGuidelineDocumentWithSynopsis).toHaveBeenCalledWith('1');
    });
});
