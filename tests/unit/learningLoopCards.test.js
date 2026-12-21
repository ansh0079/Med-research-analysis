'use strict';

const { reviewCardNodeId } = require('../../server/services/learning/reviewCardId');
const { summariseRecentSessions } = require('../../server/services/learningDifficultyService');

describe('reviewCardNodeId', () => {
    test('gives one card per question', () => {
        expect(reviewCardNodeId({ outlineNodeId: 'curated:set:1', claimKey: 'k' })).toBe('claim:k');
        expect(reviewCardNodeId({ outlineNodeId: 'claim:k', claimKey: 'k' })).toBe('claim:k');
        expect(reviewCardNodeId({ outlineNodeId: 'node-3', claimKey: 'k' })).toBe('node-3');
        expect(reviewCardNodeId({ outlineNodeId: 'curated:set:1' })).toBe('curated:set:1');
        expect(reviewCardNodeId({ claimKey: 'k' })).toBe('claim:k');
        expect(reviewCardNodeId({})).toBeNull();
    });
});

describe('summariseRecentSessions', () => {
    const at = (created_at, is_correct) => ({ created_at, is_correct });

    test('four answers in one sitting are one session', () => {
        const rows = [at('2026-12-20 10:00:03', 1), at('2026-12-20 10:00:02', 1), at('2026-12-20 10:00:01', 0), at('2026-12-20 10:00:00', 0)];
        expect(summariseRecentSessions(rows)).toEqual({ sessionCount: 1, recentAccuracy: 50 });
    });

    test('scores the newest sittings whatever the order, across date formats', () => {
        const rows = [
            at('2026-12-01 09:00:00', 0),
            at(new Date('2026-12-04T09:00:00Z'), 1),
            at('2026-12-02T09:00:00.000Z', 1),
            at('2026-12-03 09:00:00+00', 1),
        ];
        expect(summariseRecentSessions(rows)).toEqual({ sessionCount: 4, recentAccuracy: 100 });
    });

    test('no attempts', () => {
        expect(summariseRecentSessions([])).toEqual({ sessionCount: 0, recentAccuracy: 0 });
    });
});
