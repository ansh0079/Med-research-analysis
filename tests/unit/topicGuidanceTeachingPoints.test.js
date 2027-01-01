const { createSearchTopicHelpers } = require('../../server/routes/search/topicIntelligence');

describe('buildAgentGuidance teaching points', () => {
    const { buildAgentGuidance } = createSearchTopicHelpers({ db: {}, logger: {}, serverConfig: {} });

    it.each(['teachingPoints', 'coreTeachingPoints'])('returns every stored point from %s', (field) => {
        const points = Array.from({ length: 21 }, (_, i) => ({ claim: `Point ${i + 1}` }));
        const guidance = buildAgentGuidance({ topic: 'Monoarthritis', knowledge: { [field]: points } });
        expect(guidance.teachingPoints).toEqual(points);
    });
});
