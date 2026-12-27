'use strict';

/** The six searches reviewed on 2026-12-27, against titles as they are stored in the library. */

const { matchLibraryGuidelines, conditionLevels } = require('../../server/services/search/libraryGuidelineMatch');

const ROWS = [
    [196, 2024, 'ACG Clinical Guideline: Alcohol-Associated Liver Disease.'],
    [5465, 2024, 'AASLD Practice Guideline on Alcohol-Associated Liver Disease.'],
    [8186, 2019, 'AASLD 2019 Alcohol-Associated Liver Disease'],
    [1546, 2023, 'Quality standards for the management of alcohol-related liver disease: consensus recommendations'],
    [1315, 2023, 'EASL Clinical Practice Guidelines on acute-on-chronic liver failure.'],
    [2429, 2026, 'ERS/EULAR clinical practice guidelines for connective tissue disease-associated interstitial lung disease'],
    [2559, 2026, 'EULAR recommendations for the management of rheumatoid arthritis with synthetic and biologic disease-modifying antirheumatic drugs'],
    [1980, 2023, 'EULAR recommendations for the management of rheumatoid arthritis with synthetic and biological disease-modifying drugs'],
    [9339, 2021, '2021 American College of Rheumatology Guideline for the Treatment of Rheumatoid Arthritis'],
    [6623, 2016, '2015 American College of Rheumatology Guideline for the Treatment of Rheumatoid Arthritis'],
    [2719, 2026, '2026 ESC Guidelines for the management of heart failure.'],
    [1907, 2022, 'ERC-ESICM guidelines on temperature control after cardiac arrest in adults.'],
    [2465, 2025, 'Part 11: Post-Cardiac Arrest Care: 2025 American Heart Association Guidelines'],
    [1755, 2019, 'Pediatric Post-Cardiac Arrest Care: A Scientific Statement From the American Heart Association.'],
    [7091, 2021, 'Diagnosis, Evaluation, and Management of Ascites, Spontaneous Bacterial Peritonitis and Hepatorenal Syndrome: 2021 Practice Guidance'],
].map(([id, source_year, title]) => ({ id, source_year, title, evidence_tier: 'guideline' }));

const ids = async (query) => (await matchLibraryGuidelines(
    { all: async () => ROWS },
    query,
    { shortForms: { aclf: ['acute-on-chronic liver failure'] } },
)).map((row) => row.id);

describe('matchLibraryGuidelines', () => {
    test.each([
        ['alcoholic hepatitis', [5465, 196]],
        ['ACLF', [1315]],
        ['rheumatoid arthritis', [2559, 9339]],
        ['SGLT2 inhibitors in heart failure with preserved ejection fraction', [2719]],
        ['temperature control after cardiac arrest', [1907, 2465]],
        ['albumin dose in spontaneous bacterial peritonitis', [7091]],
    ])('%s', async (query, expected) => {
        expect(await ids(query)).toEqual(expected);
    });

    test('a side subject is returned when the query asks for it', async () => {
        expect(await ids('pediatric post-cardiac arrest')).toContain(1755);
        expect(await ids('interstitial lung disease')).toContain(2429);
    });

    test('words that name no condition in any title match nothing', async () => {
        for (const query of ['diagnosis', 'management', 'liver', 'ra', '%', '']) {
            expect(await ids(query)).toEqual([]);
        }
    });

    test('a short word left over from a longer query is not a condition', () => {
        expect(conditionLevels('statins in the old')).not.toContain('old');
    });
});
