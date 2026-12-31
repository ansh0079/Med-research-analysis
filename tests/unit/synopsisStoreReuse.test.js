'use strict';

/**
 * Synopses are not personalised: the same paper yields the same summary for
 * every reader, so one stored copy should serve everyone until it ages out.
 *
 * Before this, only a 7-day Redis cache was consulted before generating. The
 * durable store (teaching_objects) held 3,754 paper synopses that the generator
 * never read, and the Redis key varied by training stage, explanation
 * preferences and style arm -- so each reader paid for their own copy of an
 * identical summary, and every copy was regenerated once the key aged out.
 */

const {
    findReusableStoredSynopsis,
    SYNOPSIS_REUSE_MAX_AGE_DAYS,
} = require('../../server/services/ai/paperSynopsisCore');
const {
    paperTeachingObjectKey,
    DEFAULT_SYNOPSIS_STYLE_ARM,
} = require('../../server/services/ai/teachingObjectService');
const { getPromptVersion } = require('../../server/prompts/promptVersions');

const NOW = Date.parse('2026-09-07T12:00:00.000Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();

function dbWith(object) {
    return {
        getTeachingObjectForArticle: jest.fn().mockResolvedValue(object),
        get: jest.fn().mockResolvedValue({ contract_version: 2 }),
    };
}

function storedSynopsis(over = {}) {
    return {
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        generatedAt: daysAgo(1),
        updatedAt: daysAgo(1),
        lineageStatus: 'linked',
        evidenceSnapshotId: 'snap-1',
        payload: {
            kind: 'paper_teaching_object',
            generatedAt: daysAgo(1),
            // These cases are about the age ceiling and arm keying, so they hold
            // the prompt version fixed at the current one. Provenance-driven
            // rejection is covered in synopsisReusePromptVersion.test.js.
            promptVersion: getPromptVersion('synopsis'),
            synopsis: { bottomLine: 'Consider steroids in vasopressor-dependent septic shock [1].' },
        },
        ...over,
    };
}

describe('findReusableStoredSynopsis', () => {
    test('reuses a recent stored synopsis', async () => {
        const result = await findReusableStoredSynopsis(dbWith(storedSynopsis()), 'pmid-1', { now: NOW });
        expect(result).toBeTruthy();
        expect(result.synopsis.bottomLine).toMatch(/septic shock/);
        expect(result.ageDays).toBeCloseTo(1, 0);
    });

    test('refuses unlinked, invalid, missing, and non-replayable snapshots', async () => {
        for (const object of [
            storedSynopsis({ lineageStatus: 'legacy_unlinked', evidenceSnapshotId: null }),
            storedSynopsis({ lineageStatus: 'invalid' }),
            storedSynopsis({ evidenceSnapshotId: null }),
        ]) {
            expect(await findReusableStoredSynopsis(dbWith(object), 'pmid-1', { now: NOW })).toBeNull();
        }
        const missing = dbWith(storedSynopsis());
        missing.get.mockResolvedValue(null);
        expect(await findReusableStoredSynopsis(missing, 'pmid-1', { now: NOW })).toBeNull();
        const oldContract = dbWith(storedSynopsis());
        oldContract.get.mockResolvedValue({ contract_version: 1 });
        expect(await findReusableStoredSynopsis(oldContract, 'pmid-1', { now: NOW })).toBeNull();
    });

    test('refuses one past the age ceiling', async () => {
        const stale = storedSynopsis({
            generatedAt: daysAgo(SYNOPSIS_REUSE_MAX_AGE_DAYS + 1),
            payload: { synopsis: { bottomLine: 'old' }, generatedAt: daysAgo(SYNOPSIS_REUSE_MAX_AGE_DAYS + 1) },
        });
        expect(await findReusableStoredSynopsis(dbWith(stale), 'pmid-1', { now: NOW })).toBeNull();
    });

    test('reuses one exactly at the ceiling boundary', async () => {
        const edge = storedSynopsis({
            generatedAt: daysAgo(SYNOPSIS_REUSE_MAX_AGE_DAYS),
            payload: {
                synopsis: { bottomLine: 'edge' },
                generatedAt: daysAgo(SYNOPSIS_REUSE_MAX_AGE_DAYS),
                promptVersion: getPromptVersion('synopsis'),
            },
        });
        expect(await findReusableStoredSynopsis(dbWith(edge), 'pmid-1', { now: NOW })).toBeTruthy();
    });

    test('honours an explicit maxAgeDays override', async () => {
        const db = dbWith(storedSynopsis({
            generatedAt: daysAgo(10),
            payload: {
                synopsis: { bottomLine: 'x' },
                generatedAt: daysAgo(10),
                promptVersion: getPromptVersion('synopsis'),
            },
        }));
        expect(await findReusableStoredSynopsis(db, 'pmid-1', { now: NOW, maxAgeDays: 5 })).toBeNull();
        expect(await findReusableStoredSynopsis(db, 'pmid-1', { now: NOW, maxAgeDays: 30 })).toBeTruthy();
    });

    describe('rows that must not count as a hit', () => {
        test('a paper row written by search persistence, which has no synopsis', async () => {
            // persistSearchedArticles writes `paper` rows with provider pubmed /
            // openalex and no synopsis. Treating those as a hit would serve an
            // empty summary and suppress generation entirely.
            const bare = { provider: 'openalex', model: null, generatedAt: daysAgo(1), payload: { kind: 'paper_teaching_object', paper: { uid: 'x' } } };
            expect(await findReusableStoredSynopsis(dbWith(bare), 'pmid-1', { now: NOW })).toBeNull();
        });

        test('an empty synopsis object', async () => {
            const empty = storedSynopsis({ payload: { synopsis: {}, generatedAt: daysAgo(1) } });
            expect(await findReusableStoredSynopsis(dbWith(empty), 'pmid-1', { now: NOW })).toBeNull();
        });

        test('a missing or unparseable timestamp is treated as too old, not reused forever', async () => {
            for (const stamp of [null, '', 'not-a-date']) {
                const undated = { provider: 'gemini', generatedAt: stamp, updatedAt: stamp, payload: { synopsis: { bottomLine: 'x' }, generatedAt: stamp } };
                expect(await findReusableStoredSynopsis(dbWith(undated), 'pmid-1', { now: NOW })).toBeNull();
            }
        });

        test('no stored object at all', async () => {
            expect(await findReusableStoredSynopsis(dbWith(null), 'pmid-1', { now: NOW })).toBeNull();
        });

        test('a db lookup that throws does not break generation', async () => {
            const db = { getTeachingObjectForArticle: jest.fn().mockRejectedValue(new Error('db down')) };
            expect(await findReusableStoredSynopsis(db, 'pmid-1', { now: NOW })).toBeNull();
        });

        test('a withdrawn synopsis is never reused, however warm the cache or keying', async () => {
            const withdrawn = storedSynopsis({ reviewState: 'withdrawn' });
            expect(await findReusableStoredSynopsis(dbWith(withdrawn), 'pmid-1', { now: NOW })).toBeNull();
            // Non-default style arms resolve through getTeachingObjectByKey, which returns
            // withdrawn records; the reuse decision must reject the review state itself.
            const armDb = {
                getTeachingObjectForArticle: jest.fn().mockResolvedValue(null),
                getTeachingObjectByKey: jest.fn().mockResolvedValue(withdrawn),
            };
            expect(await findReusableStoredSynopsis(armDb, 'pmid-1', {
                now: NOW, styleArm: 'narrative',
            })).toBeNull();
        });
    });

    describe('guards against being called wrong', () => {
        test('missing articleId or db does not query', async () => {
            const db = dbWith(storedSynopsis());
            expect(await findReusableStoredSynopsis(db, '', { now: NOW })).toBeNull();
            expect(db.getTeachingObjectForArticle).not.toHaveBeenCalled();
            expect(await findReusableStoredSynopsis(null, 'pmid-1', { now: NOW })).toBeNull();
            expect(await findReusableStoredSynopsis({}, 'pmid-1', { now: NOW })).toBeNull();
        });
    });

    test('the ceiling is configurable and sane by default', () => {
        expect(SYNOPSIS_REUSE_MAX_AGE_DAYS).toBeGreaterThan(0);
        expect(Number.isFinite(SYNOPSIS_REUSE_MAX_AGE_DAYS)).toBe(true);
    });
});

describe('per-style-arm storage', () => {
    // The style A/B needs genuine variation across readers, but regenerating per
    // reader is what made synopses expensive. One stored copy per (article, arm)
    // gives the experiment real variance at ~1 extra generation per explored
    // arm, not one per user. The bandit only explores off the default ~10% of
    // the time, so most articles still store exactly one object.
    test('the default arm keeps the historic key, so existing rows still resolve', () => {
        expect(paperTeachingObjectKey('pmid-1')).toBe('paper:pmid-1');
        expect(paperTeachingObjectKey('pmid-1', DEFAULT_SYNOPSIS_STYLE_ARM)).toBe('paper:pmid-1');
        expect(paperTeachingObjectKey('pmid-1', null)).toBe('paper:pmid-1');
    });

    test('experiment arms get their own key', () => {
        expect(paperTeachingObjectKey('pmid-1', 'narrative')).toBe('paper:pmid-1:style:narrative');
        expect(paperTeachingObjectKey('pmid-1', 'pico_structured')).toBe('paper:pmid-1:style:pico_structured');
    });

    test('the default arm is fetched by its own key, not "latest for the article"', async () => {
        const db = {
            get: jest.fn().mockResolvedValue({ contract_version: 2 }),
            getTeachingObjectForArticle: jest.fn().mockResolvedValue(null),
            getTeachingObjectByKey: jest.fn().mockResolvedValue(storedSynopsis()),
        };
        const result = await findReusableStoredSynopsis(db, 'pmid-1', { now: NOW, styleArm: DEFAULT_SYNOPSIS_STYLE_ARM });
        expect(result).toBeTruthy();
        expect(db.getTeachingObjectByKey).toHaveBeenCalledWith('paper:pmid-1');
        expect(db.getTeachingObjectForArticle).not.toHaveBeenCalled();
    });

    test('an experiment arm is fetched by its own key', async () => {
        // getTeachingObjectForArticle returns whichever arm was written most
        // recently, so an experiment arm must not be looked up that way -- a
        // reader assigned `narrative` would otherwise be served another arm.
        const db = {
            get: jest.fn().mockResolvedValue({ contract_version: 2 }),
            getTeachingObjectForArticle: jest.fn().mockResolvedValue(storedSynopsis()),
            getTeachingObjectByKey: jest.fn().mockResolvedValue(storedSynopsis({
                payload: {
                    synopsis: { bottomLine: 'narrative variant' },
                    generatedAt: daysAgo(1),
                    promptVersion: getPromptVersion('synopsis'),
                },
            })),
        };
        const result = await findReusableStoredSynopsis(db, 'pmid-1', { now: NOW, styleArm: 'narrative' });
        expect(db.getTeachingObjectByKey).toHaveBeenCalledWith('paper:pmid-1:style:narrative');
        expect(db.getTeachingObjectForArticle).not.toHaveBeenCalled();
        expect(result.synopsis.bottomLine).toBe('narrative variant');
    });

    test('a missing variant returns null so that arm gets generated once', async () => {
        const db = {
            get: jest.fn().mockResolvedValue({ contract_version: 2 }),
            getTeachingObjectForArticle: jest.fn().mockResolvedValue(storedSynopsis()),
            getTeachingObjectByKey: jest.fn().mockResolvedValue(null),
        };
        expect(await findReusableStoredSynopsis(db, 'pmid-1', { now: NOW, styleArm: 'teaching_points' })).toBeNull();
    });
});
