'use strict';

jest.mock('../../server/services/agentSelfImprovementService', () => ({
    ...jest.requireActual('../../server/services/agentSelfImprovementService'),
    getUserExplanationPreferences: jest.fn().mockResolvedValue({ preferredExplanationLength: 'detailed' }),
}));

const {
    findReusableStoredSynopsis,
    invalidateStoredPaperSynopsis,
    invalidatePaperSynopsisCache,
    runPaperSynopsisGeneration,
} = require('../../server/services/ai/paperSynopsisCore');
const { paperSynopsisJobKey } = require('../../server/services/ai/aiGenerationJobService');
const { dropCompletedSynopsisJobs } = require('../../server/services/ai/synopsisJobInvalidation');

describe('each summary style is stored and rejected on its own', () => {
    const rows = {
        'paper:pmid-1': { objectKey: 'paper:pmid-1', payload: { synopsis: { bottomLine: 'default' } } },
        'paper:pmid-1:style:narrative': { objectKey: 'paper:pmid-1:style:narrative', payload: { synopsis: { bottomLine: 'story' } } },
    };

    test('the default style is read by its own key, not "whichever was written last"', async () => {
        const db = {
            getTeachingObjectByKey: jest.fn().mockResolvedValue(null),
            getTeachingObjectForArticle: jest.fn().mockResolvedValue(rows['paper:pmid-1:style:narrative']),
        };
        await expect(findReusableStoredSynopsis(db, 'pmid-1', { styleArm: 'bottom_line_first' })).resolves.toBeNull();
        expect(db.getTeachingObjectByKey).toHaveBeenCalledWith('paper:pmid-1');
        expect(db.getTeachingObjectForArticle).not.toHaveBeenCalled();
    });

    test('"not helpful" on one style leaves the others alone', async () => {
        const db = {
            getTeachingObjectByKey: jest.fn((key) => Promise.resolve(rows[key] || null)),
            upsertTeachingObject: jest.fn().mockResolvedValue({}),
        };
        await invalidateStoredPaperSynopsis(db, 'pmid-1', { styleArmId: 'narrative' });
        expect(db.upsertTeachingObject.mock.calls.map(([o]) => o.objectKey)).toEqual(['paper:pmid-1:style:narrative']);
    });

    test('a requested style is the one served, with its own cache entry', async () => {
        const cache = {
            getAsync: jest.fn((key) => Promise.resolve(key.endsWith(':sa:narrative')
                ? { synopsis: { bottomLine: 'story' }, audit: { fullTextCoverageRatio: 1 }, evidenceLineage: { snapshotId: 's', status: 'linked' } }
                : null)),
        };
        const db = { get: jest.fn((sql) => Promise.resolve(/withdrawn/.test(sql) ? null : { contract_version: 2 })) };
        const result = await runPaperSynopsisGeneration({
            article: { uid: 'pmid-1', title: 'A trial' },
            provider: 'auto',
            serverConfig: { keys: { gemini: 'test-key' } },
            fetchImpl: jest.fn(),
            cache,
            db,
            synopsisStyleArmId: 'narrative',
        });
        expect(result.synopsis.bottomLine).toBe('story');
    });

    test('the job key differs by requested style and is unchanged without one', () => {
        const article = { uid: 'pmid-1' };
        expect(paperSynopsisJobKey(article, 'm', null, 'u', 'narrative'))
            .not.toBe(paperSynopsisJobKey(article, 'm', null, 'u'));
        expect(paperSynopsisJobKey(article, 'm', null, 'u', null))
            .toBe(paperSynopsisJobKey(article, 'm', null, 'u'));
    });

    test('clearing the cache includes the reader preference-specific entry', async () => {
        const cache = { del: jest.fn().mockResolvedValue(true) };
        await invalidatePaperSynopsisCache({ cache, article: { uid: 'pmid-1' }, selectedModel: 'm', db: {}, userId: 'u' });
        expect(cache.del.mock.calls.some(([key]) => /:ep:[0-9a-f]{8}$/.test(key))).toBe(true);
    });
});

describe('dropCompletedSynopsisJobs', () => {
    test('removes finished jobs for that article only', async () => {
        const jobs = [
            { job_key: 'a', result_payload: JSON.stringify({ articleId: 'pmid-1' }) },
            { job_key: 'b', result_payload: JSON.stringify({ articleId: 'pmid-12' }) },
            { job_key: 'c', result_payload: 'not json' },
        ];
        const db = { all: jest.fn().mockResolvedValue(jobs), run: jest.fn().mockResolvedValue({}) };
        const cache = { redis: { del: jest.fn().mockResolvedValue(1) } };

        await expect(dropCompletedSynopsisJobs({ db, cache, articleId: 'pmid-1' })).resolves.toBe(1);

        expect(db.run.mock.calls).toEqual([['DELETE FROM ai_generation_jobs WHERE job_key = ?', ['a']]]);
        expect(cache.redis.del).toHaveBeenCalledWith('job:claim:a');
    });
});
