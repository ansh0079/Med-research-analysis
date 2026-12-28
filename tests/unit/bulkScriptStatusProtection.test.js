const m01 = require('fs').readFileSync(require.resolve('../../database/mixins/m01-search-topic-knowledge'), 'utf8');
const m12 = require('fs').readFileSync(require.resolve('../../database/mixins/m12-topic-knowledge'), 'utf8');

// Pages relabelled from the bulk-script 'human_reviewed' must stay protected from automatic overwrite.
describe('unreviewed_bulk_script pages', () => {
    test.each([['m01', m01], ['m12', m12]])('%s still protects them', (_name, source) => {
        expect(source).toMatch(/\['human_reviewed', 'unreviewed_bulk_script', 'locked', 'verified'\]/);
    });
});
